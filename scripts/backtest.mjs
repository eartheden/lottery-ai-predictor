#!/usr/bin/env node
/**
 * 滚动回测（严格 walk-forward，只用目标期之前的数据）
 *
 * 用法：node scripts/backtest.mjs [回测期数，默认 120]
 *
 * 指标（相对均匀随机解析基线，而非只报原始命中数）：
 *   - 前区命中数 ~ Hypergeom(N=35, K=5, n=5)，均值 5/35 = 0.7143
 *   - 后区命中数 ~ Hypergeom(N=12, K=2, n=2)，均值 2/12 = 0.3333
 *   - lift = 实际命中 / 理论均值；z = (实际均值 - 理论均值) / sqrt(单注方差 / 注数)
 *   - p 值为双侧正态近似，并对「5 策略 × 前后区 = 10 次检验」做 Bonferroni 校正（α=0.005）
 *
 * 彩票开奖是独立随机事件：回测长期应落在基线附近，出现 |z| 很大只说明样本波动，不代表可预测。
 */
import { readFile } from 'node:fs/promises';
import { generatePredictionBatch } from './predict-engine.mjs';
import { DLT, hitSignificance, tierOf } from './metrics.mjs';

const { draws } = JSON.parse(await readFile(new URL('../data/offline.json', import.meta.url)));
const rounds = Number(process.argv[2] ?? 120);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > draws.length - 200) {
  throw new Error('请输入有效期数，至少预留 200 期训练数据');
}

const rows = new Map();
const startedAt = Date.now();
for (let i = rounds - 1; i >= 0; i -= 1) {
  const target = draws[i];
  const history = draws.slice(i + 1, i + 601);
  const { results } = generatePredictionBatch({
    draws: history.slice(0, 100),
    godDraws: history,
    baseIssue: history[0].issue,
    targetIssue: target.issue,
  });
  const [f, b] = target.groups.map((group) => group.balls.map(Number));
  for (const pick of results) {
    const row = rows.get(pick.method) ?? { picks: 0, frontHits: 0, backHits: 0, wins: 0 };
    const frontHits = pick.front.filter((n) => f.includes(n)).length;
    const backHits = pick.back.filter((n) => b.includes(n)).length;
    row.frontHits += frontHits;
    row.backHits += backHits;
    row.picks += 1;
    if (tierOf(frontHits, backHits)) row.wins += 1;
    rows.set(pick.method, row);
  }
}

const TESTS = 5 * 2; // 5 策略 × 前/后区
const ALPHA = 0.05 / TESTS;
const table = {};
let totals = { picks: 0, frontHits: 0, backHits: 0, wins: 0 };
for (const [method, row] of rows) {
  const front = hitSignificance(row.frontHits, row.picks, DLT.front);
  const back = hitSignificance(row.backHits, row.picks, DLT.back);
  table[method] = {
    注数: row.picks,
    前区均值: Number(front.observed.toFixed(3)),
    前区lift: Number(front.lift.toFixed(2)),
    前区z: Number(front.z.toFixed(2)),
    前区p: Number(front.pValue.toFixed(4)),
    后区均值: Number(back.observed.toFixed(3)),
    后区lift: Number(back.lift.toFixed(2)),
    后区z: Number(back.z.toFixed(2)),
    后区p: Number(back.pValue.toFixed(4)),
    中奖: row.wins,
    显著性: front.pValue < ALPHA || back.pValue < ALPHA ? '显著(校正后)' : '与随机无差异',
  };
  totals = {
    picks: totals.picks + row.picks,
    frontHits: totals.frontHits + row.frontHits,
    backHits: totals.backHits + row.backHits,
    wins: totals.wins + row.wins,
  };
}
const frontAll = hitSignificance(totals.frontHits, totals.picks, DLT.front);
const backAll = hitSignificance(totals.backHits, totals.picks, DLT.back);
table['全部策略'] = {
  注数: totals.picks,
  前区均值: Number(frontAll.observed.toFixed(3)),
  前区lift: Number(frontAll.lift.toFixed(2)),
  前区z: Number(frontAll.z.toFixed(2)),
  前区p: Number(frontAll.pValue.toFixed(4)),
  后区均值: Number(backAll.observed.toFixed(3)),
  后区lift: Number(backAll.lift.toFixed(2)),
  后区z: Number(backAll.z.toFixed(2)),
  后区p: Number(backAll.pValue.toFixed(4)),
  中奖: totals.wins,
  显著性: frontAll.pValue < ALPHA || backAll.pValue < ALPHA ? '显著(校正后)' : '与随机无差异',
};

console.table(table);
console.log(
  `\n区间：${draws[rounds - 1].issue} → ${draws[0].issue}（${rounds} 轮） · 随机基线前区 ${frontAll.mean.toFixed(3)} / 后区 ${backAll.mean.toFixed(3)}` +
    ` · Bonferroni α=${ALPHA}（10 次检验）· 耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
);
console.log('注：与随机基线无显著差异是彩票独立随机性的正常结果，不是回测失败。');
