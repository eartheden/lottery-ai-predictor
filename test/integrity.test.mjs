import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import integrity from '../scripts/integrity.cjs';
import { analyzeMath, buildMathPrediction, mathPickForIssue } from '../scripts/math-engine.mjs';
import { simulate } from '../scripts/rolling.mjs';

const snapshot = JSON.parse(readFileSync(new URL('../data/offline.json', import.meta.url)));
const { draws } = snapshot;

test('无效开奖、缺失预测、重复组合和未完成结算不得发布', () => {
  integrity.assertSnapshot(snapshot);
  for (const change of [
    b => { b.overview.game.groups[0].balls = []; },
    b => { b.draws[1].groups[1].balls = ['01', '01']; },
    b => { b.draws[0].groups[0].balls[0] = '36'; },
    b => { b.prediction.autoError = '失败'; },
    b => { b.prediction.activeBatch = null; },
    b => { b.prediction.activeBatch.targetIssue = '00000'; },
    b => { b.prediction.activeBatch.results.pop(); },
    b => { b.prediction.activeBatch.results[1] = b.prediction.activeBatch.results[0]; },
    b => { b.prediction.batches.push({status:'pending', targetIssue:b.latestIssue}); },
  ]) {
    const copy = structuredClone(snapshot);
    change(copy);
    assert.throws(() => integrity.assertSnapshot(copy));
  }
});

test('禁止回退、过期后仅改销量也不得放行，跨年正确换期', () => {
  const previous = { latestIssue:'26145', nextDrawAt:'2026-12-21T13:25:00Z' };
  assert.throws(() => integrity.assertProgress(previous, { latestIssue:'26144' }), /回退/);
  assert.throws(() => integrity.assertProgress(previous, { ...previous, sales:123 }, Date.parse('2026-12-21T14:00:00Z')), /开奖时间/);
  assert.equal(integrity.nextIssueFor('26150','2027-01-02T13:25:00Z'), '27001');
});

test('模型详情与精算组采样一致，滚动模拟只统计目标期', () => {
  const history = draws.slice(1,201);
  const targetIssue = draws[0].issue;
  const report = buildMathPrediction(history, { targetIssue });
  const pick = mathPickForIssue(analyzeMath(history), targetIssue);
  assert.deepEqual(report.numbers[0].front, pick.front);
  assert.deepEqual(report.numbers[0].back, pick.back);
  const result = simulate(draws, 1);
  assert.equal(result.strategies.length, 5);
  assert.equal(result.alpha, 0.005);
  assert.ok(result.strategies.every(r => r.picks === 1));
  assert.equal(result.strategies[0].frontHits, pick.front.filter(n => draws[0].groups[0].balls.map(Number).includes(n)).length);
});
