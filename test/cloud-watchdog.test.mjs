import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateWatchdog } from '../scripts/cloud-watchdog.mjs';

const now = new Date('2026-12-20T15:20:00Z'); // 北京时间 23:20
const futureDraw = { nextDrawAt: '2026-12-21T13:25:00.000Z' };
const freshSuccess = { lastRunAt: '2026-12-20T14:35:00Z', lastSuccessAt: '2026-12-20T14:35:00Z', status: 'ok' };

test('看门狗：心跳新鲜且快照未过期时通过', () => {
  const r = evaluateWatchdog({ lastRun: freshSuccess, snapshot: futureDraw, now });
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
