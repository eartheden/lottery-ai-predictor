import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { generatePredictionBatch, needsAutoBatch } from '../scripts/predict-engine.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const bundle = JSON.parse(read('data/offline.json'));
const { draws } = bundle;
const input = { draws: draws.slice(1, 101), godDraws: draws.slice(1),
  targetIssue: draws[0].issue, baseIssue: draws[1].issue };

test('五组可复现、合法且互不重复，覆盖组先选未使用的前区号', () => {
  const batch = generatePredictionBatch(input);
  const rows = batch.results;
  assert.equal(batch.seed, 'v3.1');
  assert.equal(needsAutoBatch([batch], input.targetIssue), false);
  assert.deepEqual(rows, generatePredictionBatch({ ...input, now: new Date(0) }).results);
  assert.equal(rows.length, 5);
  assert.equal(new Set(rows.map(r => r.front.join() + ':' + r.back.join())).size, 5);
  for (const { front, back } of rows) {
    for (const [balls, count, max] of [[front,5,35],[back,2,12]]) {
      assert.equal(balls.length, count);
      assert.equal(new Set(balls).size, count);
      assert.ok(balls.every(n => Number.isInteger(n) && n >= 1 && n <= max));
    }
  }
  const others = new Set(rows.filter(r => r.method !== 'coverage').flatMap(r => r.front));
  assert.ok(rows.find(r => r.method === 'coverage').front.every(n => !others.has(n)));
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
  local.nextDrawAt = '2099-01-01T00:00:00Z';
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
