import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import integrity from '../scripts/integrity.cjs';
import { analyzeMath, buildMathPrediction, mathPickForIssue } from '../scripts/math-engine.mjs';
import { simulate, simulationReport } from '../scripts/rolling.mjs';

import { testHistory } from './fixtures.mjs';

const snapshot = JSON.parse(readFileSync(new URL('../data/offline.json', import.meta.url)));
const draws = testHistory(snapshot.draws, 600);

test('无效开奖、缺失预测、重复组合和未完成结算不得发布', () => {
  integrity.assertSnapshot(snapshot);
  for (const change of [
    b => { b.overview.game.groups[0].balls = []; },
    b => { b.draws[1].groups[1].balls = ['01', '01']; },
    b => { b.draws[0].groups[0].balls[0] = '36'; },
    b => { b.prediction.autoError = '失败'; },
    b => { b.prediction.activeBatch = null; },
    b => { b.draws = b.draws.slice(0, 1); },
    b => { b.analysis = {}; },
    b => { b.analysis[50].stats.frontFreq[0].count++; },
    b => { b.analysis[30].draws[4].issue = b.latestIssue; },
    b => { b.prediction.activeBatch.targetDrawAt = b.prediction.batches[0].targetDrawAt = b.generatedAt; },
    b => { b.prediction.batches.splice(1, 1); },
    b => { b.prediction.batches[1].results[0].tier = '伪造奖级'; },
    b => { b.prediction.batches[1].results[0].frontHits++; },
    b => { b.prediction.batches[2].results[0].prizeAmount = 999999; },
    b => { b.prediction.batches[1].winCount++; },
    b => { b.prediction.analysis = null; },
    b => { b.prediction.analysis.methods[0].wins++; },
    b => { b.prediction.batches[2].bestTier = '未知'; },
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

test('开奖发布与完整回测使用各自的最低历史期数', () => {
  for (const length of [200, 350, 439]) {
    const history = draws.slice(0, length);
    integrity.assertSnapshot({ ...snapshot, draws: history });
    const report = simulationReport(history);
    assert.equal(report.available, false);
    assert.equal(report.required, 440);
    assert.equal(report.availableDraws, length);
    assert.equal(report.last, snapshot.latestIssue);
    assert.equal(report.rounds, 0);
    assert.throws(() => simulate(history), /至少预留/);
  }
  assert.throws(() => integrity.assertHistory(draws.slice(0, 199), draws[0]));
  assert.throws(() => integrity.assertHistory(draws.slice(0, 350), draws[0], 600));
});

test('恢复时保留已发布批次，原始记录丢失或冲突则停止', () => {
  const { batches } = snapshot.prediction;
  assert.deepEqual(integrity.recoverBatches([], snapshot), batches);
  const changed = structuredClone(batches);
  changed[0].results.reverse();
  assert.throws(() => integrity.recoverBatches(changed, snapshot), /冲突/);
  assert.throws(() => integrity.recoverBatches(batches.slice(1), { ...snapshot, prediction: null }), /禁止重新生成/);
  const ahead = structuredClone(batches);
  ahead[0].status = 'settled';
  assert.equal(integrity.recoverBatches(ahead, snapshot)[0].status, 'settled');
});
