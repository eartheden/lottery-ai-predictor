#!/usr/bin/env node
/**
 * 开奖结果 / 下期预测的通知发送器。通道：邮件。
 *
 * 触发规则：
 *   - 不带参数：data/offline.json 里的最新期号比 data/notify-state.json 记录的更新时才发
 *   - --prediction：发送最新一批下期预测号码
 * 同一期/同一批次重复跑不会重复轰炸。
 *
 * 顺序铁律：下期预测必须晚于它基于的那一期开奖结果（见 baseIssue 守卫）。
 *
 * 邮件通道（按优先级）：
 *   1) AgentMail 队列 —— 把邮件写成 data/outbox/*.json，由 agent 用 AgentMail 投递（默认，无需任何邮箱授权码）
 *   2) SMTP —— 仅当你确实要用某个邮箱身份直发时，配 data/wecom-config.json 的 email.pass（该邮箱的客户端授权码）
 *
 * 用法：
 *   node scripts/notify.mjs                # 有新期号就发开奖结果
 *   node scripts/notify.mjs --prediction   # 发送最新一批下期预测号码
 *   node scripts/notify.mjs --batch-id <id># 指定预测批次（配合 --prediction）
 *   node scripts/notify.mjs --dry-run      # 只打印消息，不发送、不写状态
 *   node scripts/notify.mjs --force        # 忽略已通知记录，强制再发一次
 *   node scripts/notify.mjs --push-status failed   # 在邮件里带上推送状态
 */
import fs from 'node:fs';
import integrity from './integrity.cjs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SNAPSHOT = path.join(ROOT, 'data', 'offline.json');
const PREDICTIONS = path.join(ROOT, 'data', 'predictions.json');
const STATE_FILE = path.join(ROOT, 'data', 'notify-state.json');
const CONFIG_FILE = path.join(ROOT, 'data', 'wecom-config.json');
const OUTBOX_DIR = path.join(ROOT, 'data', 'outbox');
const SITE = 'https://eartheden.github.io/lottery-ai-predictor/';

const DEFAULT_EMAIL = { to: 'loeloop@163.com', host: 'smtp.163.com', port: 465 };

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const FORCE = argv.includes('--force');
const PREDICTION_MODE = argv.includes('--prediction');
const batchIdArg = (() => {
  const i = argv.indexOf('--batch-id');
  if (i < 0) return '';
  const value = argv[i + 1];
  return value && !value.startsWith('--') ? value : '';
})();
const pushStatusArg = (() => {
  const i = argv.indexOf('--push-status');
  return i >= 0 ? argv[i + 1] : '';
})();

// 与 server.mjs 的 DLT_TIERS 保持一致（超级大乐透现行 7 个奖级）
const DLT_TIERS = {
  '5+2': '一等奖',
  '5+1': '二等奖',
  '5+0': '三等奖',
  '4+2': '三等奖',
  '4+1': '四等奖',
  '4+0': '五等奖',
  '3+2': '五等奖',
  '3+1': '六等奖',
  '2+2': '六等奖',
  '3+0': '七等奖',
  '2+1': '七等奖',
  '1+2': '七等奖',
  '0+2': '七等奖',
};
const TIER_ORDER = ['一等奖', '二等奖', '三等奖', '四等奖', '五等奖', '六等奖', '七等奖'];
const METHOD_LABELS = {
  math: '历史精算',
  cosmos: '宇宙通识常量',
  chaos: '混沌动力学',
  ai: 'AI 多维集成',
  markov: '马尔可夫链',
  random: '随机灵感（已下线）',
  frequency: '平滑频率（已下线）',
  coverage: '低重叠组合（已下线）',
  god: '形态回测（已下线）',
  strata: '分区抽样（已下线）',
  birthday: '生日 + 今日时间（已下线）',
  history: '历史热度（已下线）',
  omission: '遗漏回补（已下线）',
};

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
  return `${Math.round(n)} 元`;
}

/** UTC ISO → 北京时间 YYYY-MM-DD HH:mm */
function beijing(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  const p = (v) => String(v).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}

function ballsOf(game) {
  const groups = Array.isArray(game?.groups) ? game.groups : [];
  const front = groups.find((g) => g.key === 'front' || g.label === '前区');
  const back = groups.find((g) => g.key === 'back' || g.label === '后区');
  if (front?.balls?.length && back?.balls?.length) {
    return { front: front.balls.map(Number), back: back.balls.map(Number) };
  }
  const nums = String(game?.resultText || '')
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  return nums.length === 7 ? { front: nums.slice(0, 5), back: nums.slice(5) } : { front: [], back: [] };
}

function evaluatePredictions(issue, front, back, snapshotBatches) {
  // 云端无本地 predictions.json：优先用快照内联的 batches（build-static 已注入）。
  const store = snapshotBatches ? { batches: snapshotBatches } : readJson(PREDICTIONS);
  const batches = Array.isArray(store?.batches) ? store.batches : [];
  const batch = batches.find((b) => String(b.targetIssue) === String(issue));
  if (!batch || !Array.isArray(batch.results) || !batch.results.length) return null;

  const results = batch.results.map((pick) => {
    const frontHits = (pick.front || []).filter((n) => front.includes(Number(n))).length;
    const backHits = (pick.back || []).filter((n) => back.includes(Number(n))).length;
    const tier = DLT_TIERS[`${frontHits}+${backHits}`] || null;
    return { method: pick.method, frontHits, backHits, tier };
  });

  const wins = results.filter((r) => r.tier);
  const best = wins
    .map((r) => r.tier)
    .sort((a, b) => TIER_ORDER.indexOf(a) - TIER_ORDER.indexOf(b))[0] || null;
  const maxFront = Math.max(...results.map((r) => r.frontHits));

  return {
    total: results.length,
    winCount: wins.length,
    best,
    maxFront,
    lines: wins.map((r) => `${METHOD_LABELS[r.method] || r.method} 前${r.frontHits}+后${r.backHits} → ${r.tier}`),
    details: results.map((r) => ({
      label: METHOD_LABELS[r.method] || r.method || '—',
      frontHits: r.frontHits,
      backHits: r.backHits,
      tier: r.tier,
    })),
  };
}

/* ---------------- 邮件正文（喜庆风格模板） ---------------- */

const RED = '#c1272d';
const RED_LIGHT = '#e2453f';
const GOLD = '#c8963e';
const GOLD_LIGHT = '#f6e0b5';
const BLUE = '#1f6fb2';
const CREAM = '#fff9f0';
const INK = '#6b4a2b';
const FONT = `-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif`;

const pad2 = (n) => String(n).padStart(2, '0');

/** 号码球：前区红球、后区蓝球，球体感靠圆角 + 高光渐变 */
function ballHtml(nums, from, to) {
  const cells = nums
    .map(
      (n) =>
        `<td style="padding:0 4px"><div style="width:38px;height:38px;line-height:38px;text-align:center;` +
        `border-radius:19px;background:linear-gradient(160deg,${from},${to});color:#fff;font-size:16px;` +
        `font-weight:700;font-family:${FONT}">${pad2(n)}</div></td>`,
    )
    .join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto"><tr>${cells}</tr></table>`;
}

function plusSign() {
  return `<td style="padding:0 6px;color:${GOLD};font-size:20px;font-weight:700">+</td>`;
}

function ballRow(front, back) {
  const cells = front
    .map(
      (n) =>
        `<td style="padding:0 4px"><div style="width:38px;height:38px;line-height:38px;text-align:center;` +
        `border-radius:19px;background:linear-gradient(160deg,#e8564c,#a51f24);color:#fff;font-size:16px;` +
        `font-weight:700;font-family:${FONT}">${pad2(n)}</div></td>`,
    )
    .join('');
  const cellsBack = back
    .map(
      (n) =>
        `<td style="padding:0 4px"><div style="width:38px;height:38px;line-height:38px;text-align:center;` +
        `border-radius:19px;background:linear-gradient(160deg,#4a95d4,#155a93);color:#fff;font-size:16px;` +
        `font-weight:700;font-family:${FONT}">${pad2(n)}</div></td>`,
    )
    .join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto"><tr>${cells}${plusSign()}${cellsBack}</tr></table>`;
}

/** 邮件外壳：红金喜庆卡片 */
function shell({ headline, kicker, sub, content, footerNote }) {
  return `<div style="margin:0;padding:24px 12px;background:${CREAM}">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#fffdf9;border-radius:16px;overflow:hidden;border:1px solid ${GOLD_LIGHT};font-family:${FONT}">
    <tr>
      <td style="background:linear-gradient(135deg,${RED},${RED_LIGHT});padding:0">
        <div style="height:5px;background:linear-gradient(90deg,${GOLD},#f0cf8e,${GOLD})"></div>
        <div style="padding:22px 26px 24px;color:#fff;text-align:center">
          <div style="font-size:12px;letter-spacing:4px;color:#ffe6c7;opacity:.95">中国体育彩票 · 超级大乐透</div>
          <div style="font-size:26px;font-weight:800;margin-top:8px;letter-spacing:1px">${headline}</div>
          <div style="font-size:13px;color:#ffd9b8;margin-top:8px">${kicker}</div>
          <div style="font-size:12px;color:#ffe6c7;margin-top:6px;opacity:.9">${sub}</div>
        </div>
      </td>
    </tr>
    <tr><td style="padding:24px 26px 8px">${content}</td></tr>
    <tr>
      <td style="padding:14px 26px 22px;border-top:1px dashed ${GOLD_LIGHT}">
        <div style="font-size:12px;color:#a3856a;line-height:1.8;text-align:center">
          ${footerNote || ''}
        </div>
      </td>
    </tr>
  </table>
</div>`;
}

/** 按钮：金边红底 */
function button(label, href) {
  return `<a href="${href}" style="display:inline-block;padding:11px 26px;background:linear-gradient(135deg,${RED},${RED_LIGHT});color:#fff;text-decoration:none;border-radius:22px;font-size:14px;font-weight:700;border:1px solid #f0cf8e">${label}</a>`;
}

function buildMessage(snapshot) {
  integrity.drawKey(snapshot?.overview?.game);
  const game = snapshot?.overview?.game || {};
  const issue = String(game.issue || snapshot?.latestIssue || '');
  const { front, back } = ballsOf(game);
  const prizes = Array.isArray(game.prizeLevels) ? game.prizeLevels : [];
  const first = prizes.find((p) => p.name === '一等奖');
  const second = prizes.find((p) => p.name === '二等奖');
  const next = beijing(game?.next?.drawAt || snapshot?.nextDrawAt);
  const pred = evaluatePredictions(issue, front, back, snapshot?.prediction?.batches);

  /* ---- 纯文本版 ---- */
  const t = [];
  t.push(`★ 中国体育彩票 · 超级大乐透 ★`);
  t.push(`第 ${issue} 期 开奖喜报`);
  t.push(`开奖日期：${game.drawDate || '-'}`);
  t.push('');
  t.push(`【本期开奖号码】`);
  t.push(`${front.map(pad2).join(' ')}  +  ${back.map(pad2).join(' ')}`);
  t.push('');
  if (first) t.push(`一等奖：${first.winners} 注 · 单注 ${money(first.amount) || '-'}`);
  if (second) t.push(`二等奖：${second.winners} 注 · 单注 ${money(second.amount) || '-'}`);
  t.push(`奖池滚存：${money(game.pool) || '-'}　本期销量：${money(game.sales) || '-'}`);
  if (pred) {
    t.push('');
    if (pred.winCount > 0) {
      t.push(`★★★ 你中奖了！${pred.total} 组中 ${pred.winCount} 组中奖，最高 ${pred.best} ★★★`);
      pred.lines.forEach((line) => t.push(`　★ ${line}`));
    } else {
      t.push(`── 你的选号结果：${pred.total} 组均未中奖（前区最多命中 ${pred.maxFront} 个）──`);
      t.push('　下期继续，好运在路上');
    }
  }
  if (next) {
    t.push('');
    t.push(`下期开奖：${next}`);
  }
  if (pushStatusArg === 'failed') {
    t.push('');
    t.push('注意：本次快照推送 GitHub 失败（网络问题），线上页面可能仍是上一期。');
  }
  t.push('');
  t.push(`查看完整走势与预测：${SITE}`);
  t.push('理性购彩，量力而行，祝您好运连连！');

  /* ---- HTML 版 ---- */
  const prizeBlock =
    first || second
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:18px 0 6px">
          <tr>
            ${
              first
                ? `<td width="50%" style="padding:0 5px 0 0"><div style="background:#fffdf5;border:1px solid ${GOLD_LIGHT};border-radius:12px;padding:14px 12px;text-align:center">
                    <div style="font-size:12px;color:${GOLD};letter-spacing:1px">一等奖</div>
                    <div style="font-size:22px;font-weight:800;color:${RED};margin-top:4px">${money(first.amount) || '-'}</div>
                    <div style="font-size:12px;color:${INK};margin-top:4px">${first.winners} 注中出</div>
                  </div></td>`
                : ''
            }
            ${
              second
                ? `<td width="50%" style="padding:0 0 0 5px"><div style="background:#fffdf5;border:1px solid ${GOLD_LIGHT};border-radius:12px;padding:14px 12px;text-align:center">
                    <div style="font-size:12px;color:${GOLD};letter-spacing:1px">二等奖</div>
                    <div style="font-size:22px;font-weight:800;color:${RED};margin-top:4px">${money(second.amount) || '-'}</div>
                    <div style="font-size:12px;color:${INK};margin-top:4px">${second.winners} 注中出</div>
                  </div></td>`
                : ''
            }
          </tr>
        </table>`
      : '';

  const poolRow = `<div style="background:linear-gradient(135deg,#fff4e2,#ffe9cd);border-radius:10px;padding:12px 16px;margin-top:12px;text-align:center;font-size:13px;color:${INK}">
      奖池滚存 <strong style="color:${RED};font-size:15px">${money(game.pool) || '-'}</strong>
      　·　本期销量 <strong style="color:${RED};font-size:15px">${money(game.sales) || '-'}</strong>
    </div>`;

  const detailRows = pred
    ? pred.details
        .map((d) => {
          const hit = d.tier
            ? `<span style="color:${RED};font-weight:700">${d.tier}</span>`
            : `<span style="color:#98a2ab">未中</span>`;
          return `<tr>
            <td style="padding:6px 8px;border-bottom:1px solid #ebe3d6;font-size:12px;color:${INK}">${d.label}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #ebe3d6;font-size:12px;color:#8a755f;text-align:center">前${d.frontHits} + 后${d.backHits}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #ebe3d6;font-size:12px;text-align:right">${hit}</td>
          </tr>`;
        })
        .join('')
    : '';

  // 战绩横幅：中奖/未中奖都用醒目大色块，放到开奖号码正下方，第一眼就看到结果。
  const predBlock = pred
    ? pred.winCount > 0
      ? `<div style="margin:18px 0 6px;border-radius:14px;overflow:hidden;border:2px solid ${GOLD};box-shadow:0 4px 14px rgba(193,39,45,.18)">
          <div style="background:linear-gradient(135deg,${RED},${RED_LIGHT});padding:18px 14px;text-align:center;color:#fff">
            <div style="font-size:12px;letter-spacing:3px;color:#ffe6c7">你 的 选 号 · 中 奖 结 果</div>
            <div style="font-size:30px;font-weight:800;margin-top:8px">★ 恭喜中奖 ${pred.winCount} 组 ★</div>
            <div style="display:inline-block;margin-top:10px;padding:5px 18px;background:${GOLD};border-radius:14px;font-size:14px;font-weight:700">最高奖级 ${pred.best}</div>
          </div>
          <div style="background:#fffdf5;padding:8px 14px 10px">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${detailRows}</table>
          </div>
        </div>`
      : `<div style="margin:18px 0 6px;border-radius:14px;overflow:hidden;border:2px solid #9fb0bf">
          <div style="background:linear-gradient(135deg,#2f3f4f,#52687c);padding:18px 14px;text-align:center;color:#fff">
            <div style="font-size:12px;letter-spacing:3px;color:#cbd8e3">你 的 选 号 · 中 奖 结 果</div>
            <div style="font-size:25px;font-weight:800;margin-top:8px">本期 ${pred.total} 组均未中奖</div>
            <div style="font-size:13px;margin-top:8px;color:#cbd8e3">前区最多命中 ${pred.maxFront} 个 · 下期继续，好运在路上</div>
          </div>
          <div style="background:#f6f8fa;padding:8px 14px 10px">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${detailRows}</table>
          </div>
        </div>`
    : '';

  const nextBlock = next
    ? `<div style="margin-top:18px;text-align:center;background:linear-gradient(135deg,${RED},${RED_LIGHT});border-radius:14px;padding:16px 14px;color:#fff">
        <div style="font-size:12px;letter-spacing:2px;color:#ffe6c7">下 期 开 奖 时 间</div>
        <div style="font-size:19px;font-weight:800;margin-top:6px">${next}</div>
        <div style="margin-top:12px">${button('查看走势与预测', SITE)}</div>
      </div>`
    : `<div style="margin-top:18px;text-align:center">${button('查看走势与预测', SITE)}</div>`;

  const warnBlock =
    pushStatusArg === 'failed'
      ? `<div style="margin-top:14px;font-size:12px;color:#a0410d;background:#fff3e6;border-radius:8px;padding:10px 12px">注意：本次快照推送 GitHub 失败（网络问题），线上页面可能仍是上一期。</div>`
      : '';

  const html = shell({
    headline: `第 ${issue} 期 · 开奖喜报`,
    kicker: `${game.drawDate || ''} 开奖 · 幸运揭晓`,
    sub: '愿这一期的好运，落在您身上',
    content: `
      <div style="text-align:center;font-size:12px;color:${GOLD};letter-spacing:5px">本 期 开 奖 号 码</div>
      <div style="margin:14px 0 4px">${ballRow(front, back)}</div>
      <div style="text-align:center;font-size:11px;color:#b79c80;margin-top:10px">前区 5 个 · 后区 2 个</div>
      ${predBlock}
      ${prizeBlock}
      ${poolRow}
      ${nextBlock}
      ${warnBlock}
    `,
    footerNote: `开奖结果以中国体育彩票官方公告为准，本邮件仅作信息汇总。<br>理性购彩，量力而行，祝您好运连连！`,
  });

  const title = pred
    ? pred.winCount > 0
      ? `【中奖喜报】大乐透第 ${issue} 期 · 命中${pred.best}`
      : `【开奖结果】大乐透第 ${issue} 期 · 选号未中奖`
    : `【开奖结果】大乐透第 ${issue} 期开奖结果`;
  return { issue, title, text: t.join('\n'), html };
}

/** 下期预测生成后推送：把整批号码发到邮箱 */
function buildPredictionMessage(batch) {
  const issue = String(batch?.targetIssue || '');
  const methods = Array.isArray(batch?.methods) && batch.methods.length
    ? batch.methods.map((m) => METHOD_LABELS[m] || m).join(' / ')
    : '—';
  const created = beijing(batch?.createdAt);
  const next = beijing(batch?.targetDrawAt);
  const results = Array.isArray(batch?.results) ? batch.results : [];

  /* ---- 纯文本版 ---- */
  const t = [];
  t.push('★ 中国体育彩票 · 超级大乐透 ★');
  t.push(`第 ${issue} 期 幸运号码已备好`);
  t.push(`基于 ${batch?.baseIssue || '-'} 期开奖，生成于 ${created || '-'}`);
  if (next) t.push(`开奖时间：${next}`);
  t.push(`本期策略：${methods}`);
  t.push('');
  results.forEach((pick, i) => {
    const front = (pick.front || []).map(Number).map(pad2).join(' ');
    const back = (pick.back || []).map(Number).map(pad2).join(' ');
    const label = METHOD_LABELS[pick.method] || pick.method || '—';
    t.push(`${i + 1}. ${front}  +  ${back}　（${label}）`);
  });
  t.push('');
  t.push(`查看完整走势与预测：${SITE}`);
  t.push('开奖为独立随机事件，号码仅供娱乐参考。理性购彩，量力而行，祝您好运连连！');

  /* ---- HTML 版 ---- */
  const chips = Array.isArray(batch?.methods)
    ? batch.methods
        .map(
          (m) =>
            `<span style="display:inline-block;padding:3px 10px;margin:3px 4px 0 0;background:#fff4e2;border:1px solid ${GOLD_LIGHT};border-radius:10px;font-size:12px;color:${GOLD}">${METHOD_LABELS[m] || m}</span>`,
        )
        .join('')
    : '';

  const rows = results
    .map((pick, i) => {
      const front = (pick.front || []).map(Number);
      const back = (pick.back || []).map(Number);
      const label = METHOD_LABELS[pick.method] || pick.method || '—';
      return `<tr>
        <td style="padding:12px 0;border-bottom:1px dashed ${GOLD_LIGHT}">
          <div style="font-size:12px;color:${GOLD};margin-bottom:8px;letter-spacing:1px">第 ${i + 1} 注　<span style="color:#b79c80">${label}</span></div>
          ${ballRow(front, back)}
        </td>
      </tr>`;
    })
    .join('');

  const html = shell({
    headline: `第 ${issue} 期 · 幸运号码`,
    kicker: `基于第 ${batch?.baseIssue || '-'} 期开奖测算 · 生成于 ${created || '-'}`,
    sub: next ? `开奖时间 ${next}` : '祝您好运连连',
    content: `
      <div style="text-align:center;font-size:12px;color:${GOLD};letter-spacing:5px">本 期 推 荐 号 码</div>
      <div style="text-align:center;margin-top:10px">${chips}</div>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:8px">
        ${rows}
      </table>
      <div style="margin-top:18px;text-align:center;background:linear-gradient(135deg,${RED},${RED_LIGHT});border-radius:14px;padding:16px 14px;color:#fff">
        <div style="font-size:13px;letter-spacing:2px;color:#ffe6c7">好 运 已 备 好</div>
        <div style="margin-top:10px">${button('查看完整走势', SITE)}</div>
      </div>
    `,
    footerNote: `开奖为独立随机事件，号码仅供娱乐参考。<br>理性购彩，量力而行，祝您好运连连！`,
  });

  const title = `【下期号码】大乐透第 ${issue} 期推荐`;
  return { issue, title, text: t.join('\n'), html };
}

/* ---------------- 邮件通道 ---------------- */

function resolveEmailConfig() {
  const cfg = readJson(CONFIG_FILE)?.email || {};
  return {
    to: process.env.NOTIFY_EMAIL_TO || cfg.to || DEFAULT_EMAIL.to,
    host: process.env.SMTP_HOST || cfg.host || DEFAULT_EMAIL.host,
    port: Number(process.env.SMTP_PORT || cfg.port || DEFAULT_EMAIL.port),
    user: process.env.SMTP_USER || cfg.user || cfg.to || DEFAULT_EMAIL.to,
    pass: process.env.SMTP_PASS || cfg.pass || '',
    from: process.env.SMTP_FROM || cfg.from || cfg.user || DEFAULT_EMAIL.to,
  };
}

const b64 = (str) => Buffer.from(str, 'utf8').toString('base64');
const wrap76 = (str) => (str.match(/.{1,76}/g) || []).join('\r\n');
const b64Block = (str) => wrap76(b64(str));
const encodeHeader = (str) => `=?UTF-8?B?${b64(str)}?=`;

const escapeHtml = (str) =>
  String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 纯文本正文 → 简单 HTML（保留换行，号码行加粗等宽） */
function textToHtml(text) {
  const body = escapeHtml(text)
    .split('\n')
    .map((line) => {
      if (!line.trim()) return '<div style="height:10px"></div>';
      const strong = line.replace(/^([^：]{2,6})：/, '<strong>$1</strong>：');
      return `<div style="margin:2px 0">${strong}</div>`;
    })
    .join('');
  return (
    '<div style="font-family:-apple-system,BlinkMacSystemFont,\'PingFang SC\',\'Microsoft YaHei\',sans-serif;' +
    'font-size:15px;line-height:1.7;color:#1f2328;max-width:560px">' +
    body +
    '</div>'
  );
}

function buildMime(email, subject, text, html) {
  const boundary = `--dlt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return [
    `From: ${encodeHeader('大乐透数据中心')} <${email.from}>`,
    `To: <${email.to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64Block(text),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64Block(html),
    `--${boundary}--`,
  ].join('\r\n');
}

/** 极简 SMTP 客户端（隐式 TLS，够 163/QQ/企业邮箱用），零依赖 */
function smtpSend(email, subject, text, html) {
  const message = buildMime(email, subject, text, html);
  // 正文全部 base64，只有空行可能以点开头，这里统一做点填充，保险
  const data = message
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');

  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: email.host, port: email.port, servername: email.host });
    socket.setTimeout(30_000);

    // 每条命令发出后校验对应响应码；收到正确响应再发下一条。
    // 第一步是服务端主动的 220 问候，没有需要发送的命令。
    const steps = [
      { expect: 220, cmd: null },
      { expect: 250, cmd: 'EHLO lottery-notify' },
      { expect: 334, cmd: 'AUTH LOGIN' },
      { expect: 334, cmd: b64(email.user) },
      { expect: 235, cmd: b64(email.pass) },
      { expect: 250, cmd: `MAIL FROM:<${email.from}>` },
      { expect: 250, cmd: `RCPT TO:<${email.to}>` },
      { expect: 354, cmd: 'DATA' },
      { expect: 250, cmd: `${data}\r\n.` },
      { expect: 221, cmd: 'QUIT' },
    ];

    let buffer = '';
    let step = 0;
    let settled = false;

    const fail = (reason) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(reason));
    };

    const advance = () => {
      const next = steps[step];
      if (next?.cmd) socket.write(`${next.cmd}\r\n`);
    };

    socket.on('timeout', () => fail('SMTP 连接超时'));
    socket.on('error', (error) => fail(`SMTP 连接失败：${error.message}`));

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\r\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!/^\d{3} /.test(line)) continue; // 多行回复的中间行（250-xxx）跳过
        if (settled) return;
        const current = steps[step];
        if (!current) return;
        if (Number(line.slice(0, 3)) !== current.expect) {
          fail(`SMTP 第 ${step + 1} 步返回 ${line.trim()}`);
          return;
        }
        step += 1;
        if (step >= steps.length) {
          settled = true;
          socket.end();
          resolve(email.to);
          return;
        }
        advance();
      }
    });
  });
}

/** 邮件入队：写成 data/outbox/*.json，交给 agent 用 AgentMail 投递（投递方是 AgentMail，不需要收件箱授权码） */
function writeOutbox(subject, text, html, email) {
  fs.mkdirSync(OUTBOX_DIR, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const file = path.join(OUTBOX_DIR, name);
  fs.writeFileSync(
    file,
    JSON.stringify({ to: email.to, subject, text, html, createdAt: new Date().toISOString() }, null, 2),
  );
  return path.relative(ROOT, file);
}

async function main() {
  const state = readJson(STATE_FILE) || {};
  let message;
  let dedupeKey;
  let dedupeValue;

  if (PREDICTION_MODE) {
    if (argv.includes('--batch-id') && !batchIdArg) throw new Error('--batch-id 缺少参数值');
    const store = readJson(PREDICTIONS);
    const batches = Array.isArray(store?.batches) ? store.batches : [];
    const batch = batchIdArg
      ? batches.find((b) => String(b.id) === batchIdArg)
      : batches.find((b) => b.status === 'pending');
    if (!batch) throw new Error(batchIdArg ? `找不到预测批次 ${batchIdArg}` : '没有待开奖的预测批次');
    // 顺序约束：预测基于的那一期开奖结果必须先发出去，
    // 否则页面被访问时后端一生成预测就推送，用户会先收到下期号码、后收到上期开奖结果。
    const baseIssue = String(batch.baseIssue || '');
    const lastIssue = String(state.lastIssue || '');
    if (!FORCE && baseIssue && lastIssue !== baseIssue) {
      console.log(
        `开奖结果 ${baseIssue} 期还没通知过（当前已通知到 ${lastIssue || '无'}），先不发预测，等开奖结果发出后再补`,
      );
      return;
    }
    message = buildPredictionMessage(batch);
    dedupeKey = 'lastPredictionBatchId';
    dedupeValue = String(batch.id);
  } else {
    const snapshot = readJson(SNAPSHOT);
    if (!snapshot) throw new Error('没有 data/offline.json，先跑一次 scripts/build-static.mjs');
    message = buildMessage(snapshot);
    dedupeKey = 'lastIssue';
    dedupeValue = String(message.issue);
  }

  const { issue, title, text, html } = message;
  if (!issue) throw new Error('没有期号');

  if (!FORCE && String(state[dedupeKey]) === String(dedupeValue)) {
    console.log(`${PREDICTION_MODE ? '预测批次' : '期号'} ${dedupeValue} 已通知过，跳过推送`);
    return;
  }

  const email = resolveEmailConfig();

  if (DRY_RUN) {
    const channel = email.pass ? `SMTP（${email.host}:${email.port} → ${email.to}）` : `出件箱（${email.to}）`;
    console.log(`—— 预演，不发送（通道：${channel}）——`);
    console.log(`【标题】${title}`);
    console.log(text);
    return;
  }

  let channel;
  let note = '';
  if (email.pass) {
    await smtpSend(email, title, text, html);
    channel = 'smtp';
  } else {
    // 默认走队列：脚本只负责组稿与去重，实际投递由 agent 的 AgentMail 完成
    const file = writeOutbox(title, text, html, email);
    channel = 'outbox';
    note = `邮件已入队 ${file}，由 AgentMail 投递`;
  }

  console.log(
    channel === 'smtp'
      ? `已发送邮件（${email.to}）：${issue} 期${PREDICTION_MODE ? '预测' : '开奖结果'}`
      : `邮件待发送（${email.to}）：${note}`,
  );

  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  // 写前重新读取，避免与另一路通知并发时把对方的去重键覆盖回旧值
  const latestState = readJson(STATE_FILE) || state;
  const nowIso = new Date().toISOString();
  const nextState = {
    ...latestState,
    [dedupeKey]: dedupeValue,
    // 分别记开奖/预测各自的发送时间，排查顺序问题时能看清谁先到
    [`${dedupeKey}At`]: nowIso,
    notifiedAt: nowIso,
    channel,
  };
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(nextState, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

// 模块复用（云函数直接 import 模板函数，不走 CLI 投递）。
// 仅当作为主程序运行时才执行 main()。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`通知发送失败：${error.message}`);
    process.exit(1);
  });
}

export { buildMessage, buildPredictionMessage };
