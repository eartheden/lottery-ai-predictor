import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { nextSource } from './fixtures.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('本地先核对开奖再落盘，错误数据不改变存档，恢复后只结算一次', {timeout: 30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dlt-local-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  for (const file of ['server.mjs', 'scripts', 'data/offline.json', 'data/predictions.json']) {
    await cp(join(root,file), join(dir,file), {recursive:true});
  }
  const original = JSON.parse(await readFile(join(dir,'data/offline.json')));
  const archive = join(dir, 'data/predictions.json');
  const before = await readFile(archive, 'utf8');
  const next = nextSource(original);
  const source = join(dir, 'source.json');
  async function run(input, check) {
    await writeFile(source, JSON.stringify(input));
    const child = spawn(process.execPath, ['--require', join(root,'test/upstream.cjs'), 'server.mjs'], {
      cwd:dir, env:{ ...process.env, DLT_TEST_SOURCE:source, PORT:'0', HOST:'127.0.0.1', SKIP_NOTIFY:'1' },
    });
    try {
      const [line] = await once(child.stdout, 'data', {signal:AbortSignal.timeout(5000)});
      const base = line.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
      await check(() => fetch(base + '/api/predictions'));
    } finally {
      if (child.exitCode === null) {
        const exit = once(child, 'exit');
        child.kill();
        await exit;
      }
    }
  }
  for (const overrides of [{overrideLatest:'01 02 03 04 05 06 07'},
    {draws:next.draws.slice(0, 199), overrideTotal:600}]) {
    await run({ ...next, ...overrides }, async get => {
      const res = await get();
      assert.equal(res.status, 502);
      assert.match((await res.json()).error, /不一致|不完整/);
      assert.equal(await readFile(archive, 'utf8'), before);
    });
  }
  await run(next, async get => {
    const states = await Promise.all([get(),get()].map(async req => (await (await req).json())));
    const disk = JSON.parse(await readFile(archive));
    for (const state of states) {
      assert.equal(state.success, true, state.error);
      assert.deepEqual(state.batches, disk.batches);
    }
    assert.equal(disk.batches.filter(b => b.status === 'pending').length, 1);
    assert.equal(disk.batches[1].id, original.prediction.activeBatch.id);
    assert.equal(disk.batches[1].draw.resultText, next.draws[0].resultText);
  });
});
