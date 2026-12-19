import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { generatePredictionBatch, needsAutoBatch, SEED_VERSION } from '../scripts/predict-engine.mjs';
import { DLT, hitSignificance, logRatioProbs, hypergeomMoments, normalTwoSidedP } from '../scripts/metrics.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const bundle = JSON.parse(read('data/offline.json'));
const { draws } = bundle;
const input = { draws: draws.slice(1, 101), godDraws: draws.slice(1),
  targetIssue: draws[0].issue, baseIssue: draws[1].issue };

test('五组可复现、合法且互不重复：1 组历史精算 + 4 组最早版本算法', () => {
  const batch = generatePredictionBatch(input);
  const rows = batch.results;
  assert.equal(batch.seed, SEED_VERSION);
  assert.equal(needsAutoBatch([batch], input.targetIssue), false);
  assert.deepEqual(rows, generatePredictionBatch({ ...input, now: new Date(0) }).results);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map(r => r.method), ['math', 'cosmos', 'chaos', 'ai', 'markov']);
  assert.equal(new Set(rows.map(r => r.front.join() + ':' + r.back.join())).size, 5);
  for (const { front, back } of rows) {
    for (const [balls, count, max] of [[front,5,35],[back,2,12]]) {
      assert.equal(balls.length, count);
      assert.equal(new Set(balls).size, count);
      assert.ok(balls.every(n => Number.isInteger(n) && n >= 1 && n <= max));
    }
    assert.ok(front.every((n, i) => i === 0 || n > front[i - 1]));
    assert.ok(back.every((n, i) => i === 0 || n > back[i - 1]));
  }
  const rowsAgain = generatePredictionBatch({ ...input, targetIssue: draws[0].issue, baseIssue: draws[1].issue, draws: draws.slice(1, 101), godDraws: draws.slice(1) }).results;
  assert.deepEqual(rows, rowsAgain);
});

test('拒绝未来数据、重复期号和非法号码', () => {
  assert.throws(() => generatePredictionBatch({ ...input, godDraws: draws }), /期号/);
  assert.throws(() => generatePredictionBatch({ ...input, draws: [draws[1], draws[1]] }), /降序/);
  const bad = structuredClone(draws[1]);
  bad.groups[0].balls.fill(1);
  assert.throws(() => generatePredictionBatch({ ...input, draws: [bad] }), /异常/);
});

test('静态站合并历史存档、刷新时保留较新的快照', async () => {
  const local = structuredClone(bundle);

  const context = { URL, Response, document: { baseURI: 'https://example.test/' },
    localStorage: { getItem: () => JSON.stringify({ batches: [bundle.prediction.batches[0]] }) },
    fetch: async url => String(url).includes('offline.json') ? Response.json(local) : new Response(null, {status:404}) };
  context.window = context;
  vm.runInNewContext(read('public/offline.js'), context);
  const get = async path => (await context.fetch('/api/' + path)).json();
  const data = await get('predictions');
  assert.equal(data.batches.length, bundle.prediction.batches.length);
  assert.equal(data.activeBatch.id, bundle.prediction.activeBatch.id);
  local.latestIssue = local.draws[0].issue = local.overview.game.issue = draws[1].issue;
  assert.equal((await get('overview?force=1')).game.issue, bundle.latestIssue);
});


test('统计基线：超几何均值/方差与 z 检验方向正确', () => {
  const front = hypergeomMoments(35, 5, 5);
  assert.ok(Math.abs(front.mean - 5 / 7 - 0.0007142857) < 1e-6 || Math.abs(front.mean - 5 * 5 / 35) < 1e-9);
  assert.ok(Math.abs(front.variance - 0.54) < 0.01);
  const back = hypergeomMoments(12, 2, 2);
  assert.ok(Math.abs(back.mean - 0.3333) < 1e-4);
  // 命中率恰好等于基线时 z≈0、p≈1
  const base = hitSignificance(0.7142857 * 30, 30, DLT.front);
  assert.ok(Math.abs(base.z) < 1e-3 && base.pValue > 0.99);
  // 明显高于基线时 z>2
  const high = hitSignificance(45, 30, DLT.front);
  assert.ok(high.z > 2 && high.pValue < 0.05);
  // 概率分布归一化且 β=0 退化为均匀
  const uniform = logRatioProbs([0, 9, 1, 1], 3, 0);
  assert.ok(Math.abs(uniform[1] - 1 / 3) < 1e-12 && Math.abs(uniform[2] - 1 / 3) < 1e-12);
  assert.ok(Math.abs(normalTwoSidedP(0) - 1) < 1e-6);
});

test('本地查询不存在的期号后，仍使用实时后端', async () => {
  const context = { URL, Response, document: { baseURI: 'http://localhost/' },
    fetch: async url => url.includes('draw?') ? Response.json({success:false}, {status:404}) : Response.json({live:true}) };
  context.window = context;
  vm.runInNewContext(read('public/offline.js'), context);
  assert.equal((await context.fetch('/api/draw?issue=99999')).status, 404);
  assert.equal((await (await context.fetch('/api/overview')).json()).live, true);
  assert.equal(context.__LOTTERY_STATIC__.enabled, false);
});
