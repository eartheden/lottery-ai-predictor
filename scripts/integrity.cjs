'use strict';

function assertIssue(issue) {
  if (!/^\d{5,7}$/.test(String(issue))) throw new Error('期号格式异常');
}

function assertBalls(values, size, max) {
  if (!Array.isArray(values) || values.length !== size ||
      values.some(n => !/^\d{1,2}$/.test(String(n)) || Number(n) < 1 || Number(n) > max) ||
      new Set(values.map(Number)).size !== size) throw new Error('号码缺失、重复或越界');
}

function drawKey(draw) {
  assertIssue(draw?.issue);
  const front = draw.groups?.[0]?.balls;
  const back = draw.groups?.[1]?.balls;
  assertBalls(front, 5, 35);
  assertBalls(back, 2, 12);
  const key = [...front, ...back].map(Number).join(',');
  if (draw.resultText != null && String(draw.resultText).trim().split(/\s+/).map(Number).join(',') !== key) {
    throw new Error('开奖文本与号码不一致');
  }
  return key;
}

function nextIssueFor(latestIssue, nextDrawAt) {
  assertIssue(latestIssue);
  const time = Date.parse(nextDrawAt);
  if (!Number.isFinite(time)) throw new Error('下期开奖时间无效');
  const year = new Date(time + 8 * 3600000).getUTCFullYear() % 100;
  const currentYear = Math.floor(Number(latestIssue) / 1000);
  if (year === currentYear) return String(Number(latestIssue) + 1);
  if (year === (currentYear + 1) % 100) return String(year).padStart(2, '0') + '001';
  throw new Error('下期开奖年份和期号不一致');
}

function assertProgress(previous, next, now = Date.now()) {
  assertIssue(next.latestIssue);
  if (!previous) return;
  assertIssue(previous.latestIssue);
  const change = Number(next.latestIssue) - Number(previous.latestIssue);
  if (change < 0) throw new Error('拒绝期号回退：' + previous.latestIssue + ' → ' + next.latestIssue);
  if (change === 0 && now > Date.parse(previous.nextDrawAt) + 600000) {
    throw new Error('已过开奖时间，上游仍停留在 ' + previous.latestIssue + ' 期');
  }
}

function assertSnapshot(bundle) {
  const issue = String(bundle?.latestIssue);
  const first = bundle?.draws?.[0];
  const game = bundle?.overview?.game;
  assertIssue(issue);
  if (!Array.isArray(bundle.draws) || String(first?.issue) !== issue || String(game?.issue) !== issue ||
      drawKey(first) !== drawKey(game)) throw new Error('快照开奖数据不一致');
  for (const [i, draw] of bundle.draws.entries()) {
    drawKey(draw);
    if (i && Number(draw.issue) >= Number(bundle.draws[i - 1].issue)) throw new Error('历史期号顺序异常');
  }
  const expected = nextIssueFor(issue, bundle.nextDrawAt);
  const p = bundle.prediction;
  const batch = p?.activeBatch;
  if (!p?.success || p.autoError || String(p.latestIssue) !== issue ||
      String(p.nextIssue) !== expected || !batch?.id || batch.status !== 'pending' ||
      String(batch.baseIssue) !== issue || String(batch.targetIssue) !== expected ||
      !Array.isArray(batch.results) || batch.results.length !== 5 ||
      !Array.isArray(p.batches) || !p.batches.some(b => b.id === batch.id &&
        b.status === 'pending' && JSON.stringify(b.results) === JSON.stringify(batch.results))) {
    throw new Error('下期预测缺失或不匹配：' + (p?.autoError || expected));
  }
  const unique = new Set();
  for (const pick of batch.results) {
    assertBalls(pick.front, 5, 35);
    assertBalls(pick.back, 2, 12);
    unique.add([pick.front,pick.back].map(a => a.map(Number).sort((x,y)=>x-y).join(',')).join('|'));
  }
  if (unique.size !== 5) throw new Error('下期预测组合重复');
  for (const b of p.batches) {
    if (b.status === 'pending' && Number(b.targetIssue) <= Number(issue)) throw new Error('存在未结算的往期预测');
    if (String(b.targetIssue) === issue && (b.status !== 'settled' || drawKey(b.draw) !== drawKey(game))) {
      throw new Error('本期结算与开奖不一致');
    }
  }
}

module.exports = { assertBalls, drawKey, nextIssueFor, assertProgress, assertSnapshot };
