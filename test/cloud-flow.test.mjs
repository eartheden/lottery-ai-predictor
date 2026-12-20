import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nextSource, testHistory } from './fixtures.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);

test('云端构建、通知失败补发、同期开奖修复、回退保护和试跑隔离', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dlt-flow-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const fn = join(root, 'cloudfunctions/dlt-refresh');
  for (const file of ['index.js','agentmail.js','package.json']) await cp(join(fn,file), join(dir,file));
  for (const file of ['server.mjs','package.json','public','scripts']) await cp(join(root,file), join(dir,'app',file), { recursive:true });
  const source = JSON.parse(await readFile(join(root,'data/offline.json')));
  source.draws = testHistory(source.draws, 600);
  const archive = structuredClone(source.prediction.batches);
  const latest = source.latestIssue;
  const active = source.prediction.activeBatch;
  const data = { 'data/predictions.json': {batches:archive} };
  const outbox = [];
  const original = { ...process.env };
  t.after(() => { process.env = original; });
  process.env.GITHUB_TOKEN = 'fake';
  process.env.SKIP_EMAIL = '0';
  process.env.DLT_TEST_SOURCE = join(dir, 'source.json');
  process.env.NODE_OPTIONS = '--require="' + join(root,'test/upstream.cjs') + '"';
  await writeFile(process.env.DLT_TEST_SOURCE, JSON.stringify(source));
  const clock = Date.parse(source.nextDrawAt) - 3600000;
  t.mock.method(Date, 'now', () => clock);
  const timer = global.setTimeout;
  t.mock.method(global, 'setTimeout', (cb, ms, ...args) => timer(cb, ms === 20000 ? 0 : ms, ...args));
  let writes = 0;
  const ids = {};
  let race = false;
  let reads = 0;
  let release;
  const bothRead = new Promise(resolve => { release = resolve; });
  const notify = 'data/cloud-notify-state.json';
  t.mock.method(global, 'fetch', async (url, init) => {
    const file = new URL(url).pathname.split('/contents/')[1];
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (body.sha !== (data[file] ? ids[file] || 'test' : undefined)) return Response.json({}, {status:409});
      ids[file] = 'sha-' + writes;
      data[file] = JSON.parse(Buffer.from(body.content, 'base64'));
      writes++;
      return Response.json({commit:{sha:'test'},content:{sha:ids[file]}});
    }
    if (race && file === notify && ++reads <= 2) {
      if (reads === 2) release();
      await bothRead;
    }
    if (!data[file]) return new Response(null, {status:404});
    return Response.json({content:Buffer.from(JSON.stringify(data[file])).toString('base64'),sha:ids[file]||'test'});
  });
  const mail = require(join(dir, 'agentmail.js'));
  let authCalls = 0;
  mail.getAccessToken = async () => { authCalls++; return {}; };
  mail.sendSafe = async (_, __, m) => {
    outbox.push(m.subject);
    return {sent:outbox.length !== 2};
  };
  const { main } = require(join(dir, 'index.js'));
  const run = await main();
  assert.equal(run.code, -1, JSON.stringify(run));
  assert.equal(data['data/cloud-last-run.json'].status, 'email_failed');
  assert.equal(data['data/cloud-notify-state.json'].lastResultIssue, latest);
  assert.equal(outbox.length, 2);
  assert.equal((await main()).code, 0);
  assert.equal(data['data/cloud-notify-state.json'].lastPredictionBatchId, active.id);
  assert.deepEqual(outbox.slice(1), [outbox[1],outbox[1]]);
  assert.equal(data['data/cloud-last-run.json'].status, 'ok');
  assert.ok(data['data/cloud-snapshot-meta.json'].snapshotHash);
  data['data/offline.json'].prediction = null;
  assert.equal((await main()).pushed, true);
  assert.equal(data['data/offline.json'].prediction.activeBatch.id, active.id);
  assert.equal(outbox.length, 3);
  data['data/offline.json'].analysis = null;
  assert.equal((await main()).pushed, true);
  assert.ok(data['data/offline.json'].analysis[100]);
  const before = writes;
  assert.equal((await main({dryRun:true, sendEmailNow:true})).code, 0);
  const next = nextSource(source);
  source.draws.shift();
  await writeFile(process.env.DLT_TEST_SOURCE, JSON.stringify(source));
  assert.match((await main({dryRun:true})).message, /回退|未结算|不一致|落后/);
  source.draws[0].resultText = '';
  await writeFile(process.env.DLT_TEST_SOURCE, JSON.stringify(source));
  assert.equal((await main({dryRun:true})).code, -1);
  assert.equal(writes, before);
  assert.equal(outbox.length, 3);

  // 上期预测从存档消失时，使用已发布批次结算，不允许开奖后重新选号。
  data['data/predictions.json'].batches.shift();
  next.draws = next.draws.slice(0, 350);
  await writeFile(process.env.DLT_TEST_SOURCE, JSON.stringify(next));
  const recovered = await main();
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.pushed, true);
  const published = data['data/offline.json'];
  assert.equal(published.draws.length, 350);
  const settled = published.prediction.batches[1];
  assert.equal(settled.status, 'settled');
  assert.equal(settled.id, active.id);
  assert.equal(settled.createdAt, active.createdAt);
  assert.deepEqual(settled.results.map(r => [r.front, r.back]), active.results.map(r => [r.front, r.back]));
  assert.deepEqual(data['data/predictions.json'].batches, published.prediction.batches);

  // 用云端生成的同一快照真实运行 Pages 入口，不能让 350 期样本阻断开奖发布。
  await mkdir(join(dir,'app/data'), {recursive:true});
  await writeFile(join(dir,'app/data/offline.json'), JSON.stringify(published));
  await promisify(execFile)(process.execPath, ['scripts/build-static.mjs', '--snapshot'], { cwd: join(dir,'app') });
  const report = JSON.parse(await readFile(join(dir,'app/docs/simulation.json')));
  assert.equal(report.available, false);
  assert.equal(report.availableDraws, 350);
  assert.equal(report.last, active.targetIssue);

  const sent = outbox.length;
  delete data['data/predictions.json'];
  assert.equal((await main()).code, 0);
  assert.deepEqual(data['data/predictions.json'].batches, published.prediction.batches);
  assert.equal(outbox.length, sent);

  // 两个实例同时拿到同一份过期锁，只有取得新锁的一方可以登录邮箱。
  const authBefore = authCalls;
  data[notify] = { lease: { id:'expired', until:new Date(clock - 1).toISOString() } };
  race = true;
  const both = await Promise.all([main(), main()]);
  assert.equal(both.filter(r => r.notificationBusy).length, 1, JSON.stringify(both));
  assert.ok(both.every(r => r.code === 0));
  assert.equal(authCalls - authBefore, 1);
  assert.equal(outbox.length - sent, 2);
  assert.equal(new Set(outbox.slice(sent)).size, 2);
  assert.equal(data[notify].lease, undefined);
  assert.equal(data[notify].lastPredictionBatchId, published.prediction.activeBatch.id);

  data[notify].lease = { id:'busy', until:new Date(clock + 360000).toISOString() };
  const busyWrites = writes;
  assert.ok((await main({sendEmailNow:true})).notificationBusy);
  assert.equal(writes, busyWrites);
  assert.equal(outbox.length, sent + 2);
});
