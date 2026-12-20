'use strict';

// 超级大乐透现行 7 个奖级（2026 年规则），与前端 DLT_TIERS 保持一致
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

function buildAnalysis(draws, limit, game) {
  const frontFreqMap = new Map();
  const backFreqMap = new Map();
  for (let n = 1; n <= 35; n += 1) frontFreqMap.set(n, 0);
  for (let n = 1; n <= 12; n += 1) backFreqMap.set(n, 0);

  const frontOmissionMap = new Map();
  const backOmissionMap = new Map();
  for (let n = 1; n <= 35; n += 1) frontOmissionMap.set(n, 0);
  for (let n = 1; n <= 12; n += 1) backOmissionMap.set(n, 0);

  const frontSeen = new Set();
  const backSeen = new Set();
  const sums = [];
  const oddMap = new Map();
  const bigMap = new Map();
  const zoneCounts = [0, 0, 0, 0, 0];

  for (const draw of draws) {
    const front = draw.groups[0].balls.map(Number);
    const back = draw.groups[1].balls.map(Number);
    const frontSet = new Set(front);
    const backSet = new Set(back);

    for (const n of front) frontFreqMap.set(n, (frontFreqMap.get(n) || 0) + 1);
    for (const n of back) backFreqMap.set(n, (backFreqMap.get(n) || 0) + 1);

    for (let n = 1; n <= 35; n += 1) {
      if (frontSeen.has(n)) continue;
      if (frontSet.has(n)) frontSeen.add(n);
      else frontOmissionMap.set(n, frontOmissionMap.get(n) + 1);
    }
    for (let n = 1; n <= 12; n += 1) {
      if (backSeen.has(n)) continue;
      if (backSet.has(n)) backSeen.add(n);
      else backOmissionMap.set(n, backOmissionMap.get(n) + 1);
    }

    const sum = front.reduce((total, n) => total + n, 0);
    const span = Math.max(...front) - Math.min(...front);
    sums.push({ issue: draw.issue, date: draw.drawDate, sum, span });

    const odd = front.filter((n) => n % 2 === 1).length;
    const big = front.filter((n) => n >= 18).length;
    oddMap.set(odd, (oddMap.get(odd) || 0) + 1);
    bigMap.set(big, (bigMap.get(big) || 0) + 1);

    for (const n of front) {
      if (n <= 7) zoneCounts[0] += 1;
      else if (n <= 14) zoneCounts[1] += 1;
      else if (n <= 21) zoneCounts[2] += 1;
      else if (n <= 28) zoneCounts[3] += 1;
      else zoneCounts[4] += 1;
    }
  }

  const frontFreq = [...frontFreqMap.entries()]
    .map(([value, count]) => ({ value, count, omission: frontOmissionMap.get(value) }))
    .sort((a, b) => a.value - b.value);
  const backFreq = [...backFreqMap.entries()]
    .map(([value, count]) => ({ value, count, omission: backOmissionMap.get(value) }))
    .sort((a, b) => a.value - b.value);

  const hotFront = [...frontFreq].sort((a, b) => b.count - a.count || a.value - b.value).slice(0, 5);
  const hotBack = [...backFreq].sort((a, b) => b.count - a.count || a.value - b.value).slice(0, 5);
  const coldFront = [...frontFreq]
    .sort((a, b) => a.count - b.count || b.omission - a.omission || a.value - b.value)
    .slice(0, 5);
  const coldBack = [...backFreq]
    .sort((a, b) => a.count - b.count || b.omission - a.omission || a.value - b.value)
    .slice(0, 5);

  const oddEven = Array.from({ length: 6 }, (_, odd) => ({
    label: `${odd}奇${5 - odd}偶`,
    odd,
    count: oddMap.get(odd) || 0,
  }));
  const bigSmall = Array.from({ length: 6 }, (_, big) => ({
    label: `${big}大${5 - big}小`,
    big,
    count: bigMap.get(big) || 0,
  }));
  const zones = [
    { label: '一区 01-07', count: zoneCounts[0] },
    { label: '二区 08-14', count: zoneCounts[1] },
    { label: '三区 15-21', count: zoneCounts[2] },
    { label: '四区 22-28', count: zoneCounts[3] },
    { label: '五区 29-35', count: zoneCounts[4] },
  ];

  const average = (values) =>
    values.length ? Math.round((values.reduce((total, n) => total + n, 0) / values.length) * 10) / 10 : 0;

  const chronological = [...sums].reverse();

  return {
    success: true,
    game,
    limit,
    draws,
    stats: {
      total: draws.length,
      frontFreq,
      backFreq,
      frontOmission: frontFreq.map(({ value, omission }) => ({ value, omission })),
      backOmission: backFreq.map(({ value, omission }) => ({ value, omission })),
      hotFront,
      hotBack,
      coldFront,
      coldBack,
      sums: chronological,
      spans: chronological.map(({ issue, date, span }) => ({ issue, date, span })),
      oddEven,
      bigSmall,
      zones,
      averageSum: average(sums.map((item) => item.sum)),
      averageSpan: average(sums.map((item) => item.span)),
      latestIssue: draws[0]?.issue || '',
    },
  };
}

module.exports = { DLT_TIERS, TIER_ORDER, buildAnalysis };
