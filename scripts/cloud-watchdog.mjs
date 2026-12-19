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

if (process.env.FORCE_CHECK !== '1' && beijingHour < 22) {
  console.log(`[看门狗] 北京时间 ${today} ${beijingHour} 点，尚未到当天开奖窗口，跳过检查`);
  process.exit(0);
}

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

const lastSuccessAt = lastRun?.lastSuccessAt || lastRun?.lastRunAt || '';
const successDay = beijingDay(lastSuccessAt);
const ok = !!lastRun && successDay === today;

console.log(
  JSON.stringify(
    {
      today,
      lastRunAt: lastRun?.lastRunAt || null,
      lastSuccessAt: lastSuccessAt || null,
      lastSuccessDay: successDay || null,
      status: lastRun?.status || null,
      latestIssue: snapshot?.latestIssue || null,
      nextDrawAt: snapshot?.nextDrawAt || null,
    },
    null,
    2,
  ),
);

if (!ok) {
  console.error(
    `[看门狗] ${today} 未检测到云端成功刷新记录（lastSuccessAt=${lastSuccessAt || '无'}），可能漏发开奖/预测邮件。`,
  );
  if (lastRun?.status === 'error' && lastRun?.error) {
    console.error(`[看门狗] 最近错误：${lastRun.error}`);
  }
  process.exit(1);
}
console.log(`[看门狗] ${today} 云端刷新成功记录正常`);
