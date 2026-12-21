/**
 * 外部看门狗（GitHub Actions 定时执行）：
 * 云端主函数已经自带多窗口重试，但若整条链路（触发器/云函数平台）都没执行，
 * 需要独立于腾讯云定时器的检查来兜底。同时核对仓库和 Pages 的发布结果。
 */
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import integrity from './integrity.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function beijingDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * 纯评估函数（便于单元测试）：
 * 1) lastSuccessAt 必须在 maxAge 小时内（绝不回退 lastRunAt，否则失败记录会被误判成功）；
 * 2) 若已超过 nextDrawAt + grace 分钟，快照不能还是旧期号（否则说明漏抓）。
 */
export function evaluateWatchdog({ lastRun, snapshot, archive, now = new Date(), maxAgeHours = 12, graceMinutes = 60 }) {
  const lastSuccessAt = lastRun?.lastSuccessAt || '';
  const lastSuccessMs = Date.parse(lastSuccessAt);
  const successAgeMs = Number.isFinite(lastSuccessMs) ? now.getTime() - lastSuccessMs : NaN;
  const freshOk =
    Number.isFinite(successAgeMs) &&
    successAgeMs >= -5 * 60 * 1000 &&
    successAgeMs <= maxAgeHours * 3600 * 1000;
  const nextDrawMs = Date.parse(snapshot?.nextDrawAt || '');
  const overdue = Number.isFinite(nextDrawMs) && now.getTime() > nextDrawMs + graceMinutes * 60 * 1000;
  const reasons = [];
  if (!lastRun) reasons.push('缺少 cloud-last-run.json');
  if (!freshOk) reasons.push(`lastSuccessAt 不在 ${maxAgeHours} 小时有效期内（${lastSuccessAt || '无'}）`);
  if (overdue) reasons.push(`已过 nextDrawAt 1 小时但快照仍停留在 ${snapshot?.latestIssue || '未知'} 期`);
  // 当日已成功推送后的备份窗口偶发失败（afterSuccess）不影响本期交付：
  // lastSuccessAt 新鲜 + issue 与快照一致 + 快照未过期 已足以保证交付完成。
  const benignAfterSuccess = lastRun?.status === 'error' && lastRun?.afterSuccess === true;
  if (lastRun?.status !== 'ok' && !benignAfterSuccess) {
    reasons.push('最近刷新未成功：' + (lastRun?.status || '未知'));
  }
  if (!Number.isFinite(nextDrawMs)) reasons.push('快照缺少有效的下期开奖时间');
  if (!snapshot?.latestIssue || String(lastRun?.issue) !== String(snapshot.latestIssue)) reasons.push('心跳和快照期号不一致');
  try {
    integrity.assertSnapshot(snapshot);
    if (archive !== undefined) integrity.assertArchive(snapshot, archive);
    if (lastRun?.draws != null && lastRun.draws !== snapshot.draws.length) reasons.push('心跳历史数量与快照不一致');
  } catch (error) {
    reasons.push('快照校验失败：' + error.message);
  }
  const ok = reasons.length === 0;
  return {
    ok,
    freshOk,
    overdue,
    lastSuccessAt,
    lastSuccessDay: beijingDay(lastSuccessAt),
    successAgeMinutes: Number.isFinite(successAgeMs) ? Math.round(successAgeMs / 60000) : null,
    reasons,
  };
}

export async function verifyPages(base, snapshot) {
  async function read(path) {
    const url = new URL(path, base);
    url.searchParams.set('check', String(Date.now()));
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(path + ' HTTP ' + response.status);
    return path ? response.json() : response.text();
  }
  const [html, published, report] = await Promise.all(['', 'data/offline.json', 'simulation.json'].map(read));
  if (!html.includes('id="simulationRange"')) throw new Error('Pages 首页内容异常');
  if (!isDeepStrictEqual(published, snapshot)) throw new Error('Pages 线上快照与仓库不一致');
  if (String(report.last) !== String(snapshot.latestIssue)) throw new Error('回测期号滞后');
  const n = snapshot.draws.length;
  if (n < integrity.SIMULATION_REQUIRED) {
    if (report.available !== false || report.reason !== 'insufficient_history' ||
        report.availableDraws !== n || report.required !== integrity.SIMULATION_REQUIRED ||
        report.rounds !== 0 || report.strategies?.length !== 0) throw new Error('回测缺少正确的数据不足提示');
  } else if (report.available !== true || report.rounds !== integrity.SIMULATION_ROUNDS ||
      report.first !== snapshot.draws[report.rounds - 1].issue || report.strategies?.length !== 5 ||
      report.strategies.some(row => row.picks !== report.rounds)) {
    throw new Error('回测结果尚未正常发布');
  }
}

function setCheckedOutput(value) {
  if (!process.env.GITHUB_OUTPUT) return;
  try {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `checked=${value}\n`);
  } catch {
    /* 本地运行无输出文件，忽略 */
  }
}

async function main() {
  const now = new Date();
  const beijingHour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }).format(now),
  );
  const today = beijingDay(now);

  // 定时触发（含 Actions 延迟到次日凌晨）必须始终检查；只有白天手动测试才跳过
  const isScheduled = process.env.GITHUB_EVENT_NAME === 'schedule';
  if (!isScheduled && process.env.FORCE_CHECK !== '1' && beijingHour < 22) {
    console.log(`[看门狗] 北京时间 ${today} ${beijingHour} 点，尚未到开奖窗口，手动触发跳过检查`);
    setCheckedOutput('false');
    process.exit(0);
  }
  setCheckedOutput('true');

  let lastRun = null;
  let snapshot = null;
  try {
    lastRun = JSON.parse(fs.readFileSync('data/cloud-last-run.json', 'utf8'));
  } catch (error) {
    console.error(`[看门狗] 无法读取 data/cloud-last-run.json：${error.message}`);
  }
  try {
    snapshot = JSON.parse(fs.readFileSync('data/offline.json', 'utf8'));
  } catch (error) {
    console.error(`[看门狗] 无法读取 data/offline.json：${error.message}`);
  }

  let archive = null;
  try {
    archive = JSON.parse(fs.readFileSync('data/predictions.json', 'utf8'));
  } catch (error) {
    console.error('[看门狗] 无法读取预测存档', error.message);
  }
  const result = evaluateWatchdog({ lastRun, snapshot, archive, now });
  if (result.ok && process.env.PAGES_URL) {
    // 给发布和 CDN 更新留出时间，单次网络抖动不触发告警。
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await verifyPages(process.env.PAGES_URL, snapshot);
        console.log('[看门狗] 线上首页、快照和回测检查通过');
        break;
      } catch (error) {
        if (attempt === 3) {
          result.ok = false;
          result.reasons.push('线上发布检查失败：' + error.message);
        } else {
          console.warn('[看门狗] 等待 Pages 更新', error.message);
          await delay(30000);
        }
      }
    }
  }
  console.log(
    JSON.stringify(
      {
        today,
        lastRunAt: lastRun?.lastRunAt || null,
        lastSuccessAt: result.lastSuccessAt || null,
        lastSuccessDay: result.lastSuccessDay || null,
        successAgeMinutes: result.successAgeMinutes,
        freshOk: result.freshOk,
        overdue: result.overdue,
        status: lastRun?.status || null,
        latestIssue: snapshot?.latestIssue || null,
        nextDrawAt: snapshot?.nextDrawAt || null,
      },
      null,
      2,
    ),
  );

  if (!result.ok) {
    console.error(`[看门狗] 云端刷新检查失败：${result.reasons.join('；')}`);
    if (lastRun?.status === 'error' && lastRun?.error) {
      console.error(`[看门狗] 最近错误：${lastRun.error}`);
    }
    process.exit(1);
  }
  console.log(`[看门狗] 云端刷新心跳和快照均正常（${snapshot?.latestIssue || '—'} 期）`);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) await main();
