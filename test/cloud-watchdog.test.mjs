import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateWatchdog, verifyPages } from '../scripts/cloud-watchdog.mjs';

const now = new Date('2026-12-20T15:20:00Z'); // 北京时间 23:20
const futureDraw = JSON.parse(readFileSync(new URL('../data/offline.json', import.meta.url)));
const clock = new Date(Date.parse(futureDraw.nextDrawAt) - 3600000);
const freshSuccess = { issue: futureDraw.latestIssue, lastRunAt: '2026-12-20T14:35:00Z', lastSuccessAt: '2026-12-20T14:35:00Z', status: 'ok' };

test('看门狗：心跳新鲜且快照未过期时通过', () => {
  const r = evaluateWatchdog({ lastRun: { ...freshSuccess, lastSuccessAt: clock.toISOString() }, snapshot: futureDraw, now: clock });
  assert.equal(r.ok, true);
  assert.equal(r.freshOk, true);
  assert.equal(r.overdue, false);
});

test('看门狗：失败记录 lastSuccessAt=null 时不得回退 lastRunAt 误判成功', () => {
  const failed = { lastRunAt: '2026-12-20T15:15:00Z', lastSuccessAt: null, status: 'error', error: 'boom' };
  const r = evaluateWatchdog({ lastRun: failed, snapshot: futureDraw, now });
  assert.equal(r.ok, false);
  assert.equal(r.freshOk, false);
});

test('看门狗：心跳新鲜但已过下期开奖 1 小时仍停留旧快照要告警', () => {
  const staleSnapshot = { latestIssue: '26142', nextDrawAt: '2026-12-20T13:25:00.000Z' };
  const r = evaluateWatchdog({ lastRun: freshSuccess, snapshot: staleSnapshot, now });
  assert.equal(r.ok, false);
  assert.equal(r.overdue, true);
});

test('看门狗：成功心跳超过 12 小时视为失效', () => {
  const old = { lastRunAt: '2026-12-19T20:00:00Z', lastSuccessAt: '2026-12-19T20:00:00Z', status: 'ok' };
  const r = evaluateWatchdog({ lastRun: old, snapshot: futureDraw, now });
  assert.equal(r.ok, false);
  assert.equal(r.freshOk, false);
});

test('即使刚有成功心跳也拒绝空快照、期号错位、失败状态和预测缺失', () => {
  const lastRun = { ...freshSuccess, lastSuccessAt: clock.toISOString() };
  for (const snapshot of [null, {}, { ...futureDraw, latestIssue: '99999' },
    { ...futureDraw, nextDrawAt: null }, { ...futureDraw, prediction: null }]) {
    assert.equal(evaluateWatchdog({ lastRun, snapshot, now: clock }).ok, false);
  }
  for (const override of [{ status: 'email_failed' }, { status: 'error' }, { issue: '99999' }]) {
    assert.equal(evaluateWatchdog({ lastRun: { ...lastRun, ...override }, snapshot: futureDraw, now: clock }).ok, false);
  }
});

test('看门狗：当日已成功后的备份窗口失败（afterSuccess）不误报，普通失败仍告警', () => {
  const lastRun = { ...freshSuccess, lastSuccessAt: clock.toISOString() };
  const benign = { ...lastRun, status: 'error', afterSuccess: true, error: 'backup window slow' };
  assert.equal(evaluateWatchdog({ lastRun: benign, snapshot: futureDraw, now: clock }).ok, true);
  const bad = { ...lastRun, status: 'error', afterSuccess: false };
  assert.equal(evaluateWatchdog({ lastRun: bad, snapshot: futureDraw, now: clock }).ok, false);
});

test('即使心跳正常，丢失存档、损坏走势或缺少当期结算也要告警', () => {
  const lastRun = { ...freshSuccess, lastSuccessAt: clock.toISOString() };
  const archive = { batches: futureDraw.prediction.batches };
  const check = (snapshot, file = archive) => evaluateWatchdog({ lastRun, snapshot, archive: file, now: clock }).ok;
  assert.equal(check(futureDraw), true);
  assert.equal(check(futureDraw, null), false);
  assert.equal(check(futureDraw, { batches: archive.batches.slice(1) }), false);
  assert.equal(check({ ...futureDraw, analysis: null }), false);
  const broken = structuredClone(futureDraw);
  broken.prediction.batches.splice(1, 1);
  assert.equal(check(broken, { batches: broken.prediction.batches }), false);
});

test('Pages 必须已发布同一份开奖数据和对应回测，允许短历史明确降级', async t => {
  const snapshot = { ...futureDraw, draws: futureDraw.draws.slice(0, 350) };
  const published = structuredClone(snapshot);
  const report = { available:false, rounds:0, last:snapshot.latestIssue, strategies:[],
    reason:'insufficient_history', availableDraws:snapshot.draws.length, required:440 };
  t.mock.method(global, 'fetch', async url => url.pathname.endsWith('offline.json') ? Response.json(published)
    : url.pathname.endsWith('simulation.json') ? Response.json(report) : new Response('<span id="simulationRange">'));
  const check = () => verifyPages('https://example.invalid/', snapshot);
  await check();
  report.last = '00000';
  await assert.rejects(check, /回测期号/);
  published.prediction = null;
  await assert.rejects(check, /线上快照/);
});
