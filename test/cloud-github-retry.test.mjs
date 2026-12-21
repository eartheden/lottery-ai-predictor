import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

const require = createRequire(import.meta.url);
process.env.GITHUB_TOKEN = 'test-token';
const { githubApi } = require('../cloudfunctions/dlt-refresh/index.js').__test;

function bodyFails() {
  const stream = new Readable({
    read() {
      this.destroy(new Error('The operation was aborted due to timeout'));
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
}

test('响应体读取超时/中断必须抛出并重试，不能当成 200 空文件', async t => {
  let calls = 0;
  t.mock.method(global, 'fetch', async () => {
    calls += 1;
    if (calls <= 2) return bodyFails();
    return Response.json({ content: Buffer.from('{"ok":true}').toString('base64'), sha: 'abc' });
  });
  const res = await githubApi('data/offline.json', { maxAttempts: 4, timeoutMs: 1000 });
  assert.equal(calls, 3);
  assert.equal(res.status, 200);
  assert.equal(res.data.sha, 'abc');
});

test('200 但 JSON 被截断时同样重试', async t => {
  let calls = 0;
  t.mock.method(global, 'fetch', async () => {
    calls += 1;
    if (calls === 1) return new Response('{"content":"abc', { status: 200 });
    return Response.json({ content: 'abc', sha: 'ok' });
  });
  const res = await githubApi('data/offline.json', { maxAttempts: 3, timeoutMs: 1000 });
  assert.equal(calls, 2);
  assert.equal(res.data.sha, 'ok');
});
