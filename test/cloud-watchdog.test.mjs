import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateWatchdog } from '../scripts/cloud-watchdog.mjs';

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
