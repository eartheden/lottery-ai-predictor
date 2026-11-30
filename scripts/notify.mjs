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
 *   1) SMTP —— data/wecom-config.json 的 email.pass（163 授权码）或环境变量 SMTP_PASS
 *   2) 出件箱 —— 没配 SMTP 时把邮件写成 data/outbox/*.json，由 agent 用 AgentMail 发出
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
  ai: 'AI 多维集成',
  cosmos: '宇宙通识常量',
  chaos: '混沌动力学',
  markov: '马尔可夫链',
  birthday: '生日 + 今日时间',
  random: '随机灵感',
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

function evaluatePredictions(issue, front, back) {
  const store = readJson(PREDICTIONS);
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
    lines: wins.map((r) => `${r.tier}（${r.method} 前${r.frontHits}+后${r.backHits}）`),
  };
}

function buildMessage(snapshot) {
  const game = snapshot?.overview?.game || {};
  const issue = String(game.issue || snapshot?.latestIssue || '');
  const { front, back } = ballsOf(game);
  const pad = (n) => String(n).padStart(2, '0');
  const prizes = Array.isArray(game.prizeLevels) ? game.prizeLevels : [];
  const first = prizes.find((p) => p.name === '一等奖');
  const second = prizes.find((p) => p.name === '二等奖');
  const next = beijing(game?.next?.drawAt || snapshot?.nextDrawAt);

  const lines = [];
  lines.push(`开奖日期：${game.drawDate || '-'}`);
  lines.push(`开奖号码：${front.map(pad).join(' ')}   +   ${back.map(pad).join(' ')}`);
  lines.push('');
  if (first) lines.push(`一等奖：${first.winners} 注 · 单注 ${money(first.amount) || '-'}`);
  if (second) lines.push(`二等奖：${second.winners} 注 · 单注 ${money(second.amount) || '-'}`);
  lines.push(`奖池：${money(game.pool) || '-'}　本期销量：${money(game.sales) || '-'}`);

  const pred = evaluatePredictions(issue, front, back);
  if (pred) {
    lines.push('');
    if (pred.winCount > 0) {
      lines.push(`本期预测：${pred.total} 组中 ${pred.winCount} 组中奖，最高 ${pred.best}`);
      lines.push(`　${pred.lines.join('；')}`);
    } else {
      lines.push(`本期预测：${pred.total} 组均未中奖（前区最多命中 ${pred.maxFront} 个）`);
    }
  }

  if (next) {
    lines.push('');
    lines.push(`下期开奖：${next}`);
  }
  if (pushStatusArg === 'failed') {
    lines.push('');
    lines.push('注意：本次快照推送 GitHub 失败（网络问题），线上页面可能仍是上一期。');
  }
  lines.push('');
  lines.push(`查看完整走势与预测：${SITE}`);

  const title = `大乐透 ${issue} 期开奖结果`;
  return { issue, title, text: lines.join('\n') };
}

/** 下期预测生成后推送：把整批号码发到邮箱 */
function buildPredictionMessage(batch) {
  const issue = String(batch?.targetIssue || '');
  const pad = (n) => String(n).padStart(2, '0');
  const methods = Array.isArray(batch?.methods) && batch.methods.length
    ? batch.methods.map((m) => METHOD_LABELS[m] || m).join(' / ')
    : '—';
  const created = beijing(batch?.createdAt);
  const next = beijing(batch?.targetDrawAt);

  const lines = [];
  lines.push(`目标期号：${issue}`);
  lines.push(`基于期号：${batch?.baseIssue || '-'}`);
  lines.push(`生成时间：${created || '-'}`);
  if (next) lines.push(`开奖时间：${next}`);
  lines.push(`生成策略：${methods}`);
  lines.push('');
  const results = Array.isArray(batch?.results) ? batch.results : [];
  results.forEach((pick, i) => {
    const front = (pick.front || []).map(Number).map(pad).join(' ');
    const back = (pick.back || []).map(Number).map(pad).join(' ');
    const label = METHOD_LABELS[pick.method] || pick.method || '—';
    lines.push(`${i + 1}. ${front}  +  ${back}　（${label}）`);
  });
  lines.push('');
  lines.push('开奖为独立随机事件，号码仅供娱乐参考。');
  lines.push('');
  lines.push(`查看完整走势与预测：${SITE}`);

  const title = `大乐透 ${issue} 期下期预测`;
  return { issue, title, text: lines.join('\n') };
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

function buildMime(email, subject, text) {
  const boundary = `--dlt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const html = textToHtml(text);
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
function smtpSend(email, subject, text) {
  const message = buildMime(email, subject, text);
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

/** 兜底：没配 SMTP 授权码时，把邮件落成文件，交给 agent 用 AgentMail 发 */
function writeOutbox(subject, text, email) {
  fs.mkdirSync(OUTBOX_DIR, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const file = path.join(OUTBOX_DIR, name);
  fs.writeFileSync(
    file,
    JSON.stringify({ to: email.to, subject, text, createdAt: new Date().toISOString() }, null, 2),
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

  const { issue, title, text } = message;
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
    await smtpSend(email, title, text);
    channel = 'smtp';
  } else {
    // 没配授权码不静默丢通知：落成文件，明确告诉调用方「还差最后一步」
    const file = writeOutbox(title, text, email);
    channel = 'outbox';
    note = `未配置 SMTP 授权码，邮件已写入 ${file}，需由 AgentMail 发出`;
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

main().catch((error) => {
  console.error(`通知发送失败：${error.message}`);
  process.exit(1);
});
