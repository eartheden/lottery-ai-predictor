/**
 * 外部看门狗（GitHub Actions 定时执行）：
 * 云端主函数已经自带多窗口重试，但若整条链路（触发器/云函数平台）都没执行，
 * 需要独立于腾讯云定时器的检查来兜底。这里只读取仓库内最新的心跳文件。
 */
import fs from 'node:fs';

function beijingDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

const now = new Date();
const beijingHour = Number(
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }).format(now),
);
const today = beijingDay(now);

function setCheckedOutput(value) {
  if (!process.env.GITHUB_OUTPUT) return;
  try {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `checked=${value}\n`);
  } catch {
    /* 本地运行无输出文件，忽略 */
  }
}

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

// 绝不能回退用 lastRunAt：失败记录 lastRunAt 是今天、lastSuccessAt 是 null/旧日期，
// 若回退会把“今天失败了”误判成“今天成功过”。
const lastSuccessAt = lastRun?.lastSuccessAt || '';
const lastSuccessMs = Date.parse(lastSuccessAt);
const successAgeMs = Number.isFinite(lastSuccessMs) ? now.getTime() - lastSuccessMs : NaN;
const freshOk = Number.isFinite(successAgeMs) && successAgeMs >= -5 * 60 * 1000 && successAgeMs <= 12 * 3600 * 1000;
// 已经过了下期开奖时间 1 小时，快照却还是旧期号（nextDrawAt 仍指向过去的开奖），说明漏抓
const nextDrawMs = Date.parse(snapshot?.nextDrawAt || '');
const overdue = Number.isFinite(nextDrawMs) && now.getTime() > nextDrawMs + 60 * 60 * 1000;
const ok = !!lastRun && freshOk && !overdue;

console.log(
  JSON.stringify(
    {
      today,
      lastRunAt: lastRun?.lastRunAt || null,
      lastSuccessAt: lastSuccessAt || null,
      successAgeMinutes: Number.isFinite(successAgeMs) ? Math.round(successAgeMs / 60000) : null,
      freshOk,
      overdue,
      status: lastRun?.status || null,
      latestIssue: snapshot?.latestIssue || null,
      nextDrawAt: snapshot?.nextDrawAt || null,
    },
    null,
    2,
  ),
);

if (!ok) {
  const reasons = [];
  if (!lastRun) reasons.push('缺少 cloud-last-run.json');
  if (!freshOk) reasons.push(`lastSuccessAt 不在 12 小时有效期内（${lastSuccessAt || '无'}）`);
  if (overdue) reasons.push(`已过 nextDrawAt 1 小时但快照仍停留在 ${snapshot?.latestIssue || '未知'} 期`);
  console.error(`[看门狗] 云端刷新检查失败：${reasons.join('；')}`);
  if (lastRun?.status === 'error' && lastRun?.error) {
    console.error(`[看门狗] 最近错误：${lastRun.error}`);
  }
  process.exit(1);
}
console.log(`[看门狗] 云端刷新心跳和快照均正常（${snapshot?.latestIssue || '—'} 期）`);
