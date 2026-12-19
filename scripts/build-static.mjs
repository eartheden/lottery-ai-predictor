#!/usr/bin/env node
/**
 * 把「需要 Node 后端」的彩票站点，打包成可以放到 GitHub Pages 的纯静态站点。
 *
 * 思路：不在前端重写一套分析逻辑，而是直接把真实后端跑起来，
 * 把它吐出来的 /api/* 响应原样快照成 JSON，前端再用 offline.js 顶上这些接口。
 * 好处是分析口径永远跟后端一致，后端改了什么，重新跑一次快照就是最新的。
 *
 * 用法：node scripts/build-static.mjs
 * 产物：docs/（可直接作为 Pages 发布目录）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import integrity from './integrity.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const OUT_DIR = path.join(ROOT, 'docs');
// 仓库里的快照副本：本机抓一次提交上来，GitHub Actions 就用它发布
const SNAPSHOT_FILE = path.join(ROOT, 'data', 'offline.json');
let BASE = 'http://127.0.0.1:8911';

// 每次构建挑一个空闲端口，避免 8911 被别的进程占用时连到旧服务、抓到假快照
function pickFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const HISTORY_PAGES = 12; // 12 × 50 期 ≈ 近 4 年，足够历史页与期号查询
const PAGE_SIZE = 50; // 上游单页上限就是 50，传更大也只回 50
const ANALYSIS_LIMITS = [20, 30, 50, 100];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 有限并发映射：保持结果顺序，失败立即抛出（避免 12 页历史串行等待） */
async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let failure = null;
  async function worker() {
    while (nextIndex < items.length && !failure) {
      const current = nextIndex;
      nextIndex += 1;
      try {
        results[current] = await mapper(items[current], current);
      } catch (error) {
        failure = error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  if (failure) throw failure;
  return results;
}

async function waitForServer(timeoutMs = 30_000, isChildDead = () => false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isChildDead()) throw new Error('临时后端启动失败（进程已退出）');
    try {
      const response = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(3_000) });
      if (response.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(400);
  }
  throw new Error('后端 30 秒内没起来');
}

async function getJson(pathname) {
  const timeout = pathname.includes('/api/overview') ? 55_000 : 30_000;
  const response = await fetch(`${BASE}${pathname}`, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`${pathname} -> HTTP ${response.status}`);
  const data = await response.json();
  if (data?.stale) throw new Error('上游回退缓存，停止发布');
  if (data?.success === false) throw new Error(`${pathname} -> ${data?.error || '上游失败'}`);
  return data;
}

async function collect() {
  const timings = {};
  let mark = Date.now();
  const lap = (name) => { timings[name] = Date.now() - mark; mark = Date.now(); };
  console.log('· 拉取最新一期 /api/overview');
  const overview = await getJson('/api/overview?force=1');
  lap('overview');

  if (!overview?.game?.issue) throw new Error('overview 里没有期号，上游可能挂了');

  console.log('· 拉取历史开奖');
  // 先取第 1 页拿到总页数，其余页最多 4 路并发（上游接口支持独立分页请求）
  const firstData = await getJson(`/api/history?page=1&pageSize=${PAGE_SIZE}`);
  const firstList = Array.isArray(firstData.draws) ? firstData.draws : [];
  const totalDraws = Number(firstData.total);
  let pageCount = HISTORY_PAGES;
  if (Number.isFinite(totalDraws) && totalDraws > 0) {
    pageCount = Math.min(HISTORY_PAGES, Math.ceil(totalDraws / PAGE_SIZE));
  }
  if (firstList.length < PAGE_SIZE) pageCount = 1;
  const restPages = Array.from({ length: Math.max(0, pageCount - 1) }, (_, i) => i + 2);
  const rest = await mapLimit(restPages, 4, async (page) => {
    const data = await getJson(`/api/history?page=${page}&pageSize=${PAGE_SIZE}`);
    return { page, list: Array.isArray(data.draws) ? data.draws : [] };
  });
  const pageLists = [firstList, ...rest.map((item) => item.list)];
  const dropDup = (list) => {
    const seen = new Set();
    return list.filter((draw) => {
      const issue = String(draw?.issue || '');
      if (!issue || seen.has(issue)) return false;
      seen.add(issue);
      return true;
    });
  };
  // 并发拉取必须做完整性校验：任一页被上游静默截断/返回空页时宁可报错重试，
  // 也不能把残缺历史写进快照（会让统计与回测口径悄悄变化）。
  for (let index = 1; index < pageLists.length; index += 1) {
    const rawLength = pageLists[index].length;
    const isLastPage = index === pageCount - 1;
    if (!rawLength || (!isLastPage && rawLength !== PAGE_SIZE)) {
      throw new Error(`历史分页第 ${index + 1} 页不完整（返回 ${rawLength} 条），保留原快照`);
    }
  }
  const draws = dropDup(pageLists.flat());
  if (Number.isFinite(totalDraws) && totalDraws > 0) {
    const expectedDraws = Math.min(totalDraws, HISTORY_PAGES * PAGE_SIZE);
    if (draws.length !== expectedDraws) {
      throw new Error(`历史分页数量不完整：期望 ${expectedDraws} 期，实际 ${draws.length} 期`);
    }
  }
  console.log(`  ${pageCount} 页并发拉取完成，共 ${draws.length} 期`);
  if (String(draws[0]?.issue) !== String(overview.game.issue) ||
      draws.some((draw, i) => i && Number(draw.issue) >= Number(draws[i - 1].issue))) {
    throw new Error('历史分页与开奖期号不一致，保留原快照');
  }

  lap('history');
  console.log('· 拉取走势分析');
  const analysis = {};
  // 各 limit 使用不同 pageSize 缓存键，互不命中；2 路并发即可显著缩短墙钟时间
  const analysisEntries = await mapLimit(ANALYSIS_LIMITS, 2, async (limit) => {
    const data = await getJson(`/api/analysis?limit=${limit}`);
    if (String(data?.draws?.[0]?.issue) !== String(overview.game.issue)) {
      throw new Error('走势与开奖期号不一致');
    }
    return [limit, data];
  });
  for (const [limit, data] of analysisEntries) {
    analysis[limit] = data;
    console.log(`  limit=${limit} ok`);
  }
  lap('analysis');

  // 预测不再由用户在页面上手点生成：开奖结算后由后端自动出下一期，
  // 这里把自动生成结果和中奖分析一起快照进离线数据，Pages 上直接展示。
  console.log('· 拉取自动预测与中奖分析');
  const prediction = await getJson('/api/predictions');

  lap('prediction');
  console.log('阶段耗时(ms)', JSON.stringify(timings));
  return {
    generatedAt: new Date().toISOString(),
    latestIssue: String(overview.game.issue),
    nextDrawAt: overview.game?.next?.drawAt || null,
    overview,
    draws,
    analysis,
    prediction,
  };
}

async function copyDir(from, to) {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(src, dest);
    else await fs.copyFile(src, dest);
  }
}

async function main() {
  // GitHub Actions 的出口 IP 在境外，体彩官网会直接 567 拒绝，所以那边不走实时抓取，
  // 直接用仓库里已经提交的快照。本机跑的时候默认实时抓，抓失败了再退回旧快照。
  const useSnapshotOnly = process.env.USE_SNAPSHOT === '1' || process.argv.includes('--snapshot');

  let bundle = null;

  if (useSnapshotOnly) {
    bundle = await readSnapshot();
    if (!bundle) throw new Error('没有可用的仓库快照，先在本机跑一次不带 --snapshot 的构建');
    console.log(`使用仓库快照：${bundle.latestIssue} 期 · ${bundle.generatedAt}`);
  } else {
    bundle = await collectLive();
    if (bundle) {
      integrity.assertSnapshot(bundle);
      integrity.assertProgress(await readSnapshot(), bundle);
      await fs.mkdir(path.dirname(SNAPSHOT_FILE), { recursive: true });
      const temp = SNAPSHOT_FILE + '.' + process.pid + '.tmp';
      await fs.writeFile(temp, JSON.stringify(bundle), 'utf8');
      await fs.rename(temp, SNAPSHOT_FILE);
    } else {
      if (process.env.REQUIRE_LIVE === '1') {
        throw new Error('实时抓取失败（REQUIRE_LIVE=1，禁止退回旧快照）');
      }
      console.warn('\n实时抓取失败，退回仓库快照继续构建');
      bundle = await readSnapshot();
      if (!bundle) throw new Error('实时抓取失败，且仓库里没有可用快照');
      console.log(`使用仓库快照：${bundle.latestIssue} 期 · ${bundle.generatedAt}`);
    }
  }

  integrity.assertSnapshot(bundle);
  console.log('· 生成 docs/');
  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await copyDir(PUBLIC_DIR, OUT_DIR);
  await fs.mkdir(path.join(OUT_DIR, 'data'), { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'data', 'offline.json'), JSON.stringify(bundle), 'utf8');
  // 只在网站发布时计算，云端抓取和邮件不等待滚动模拟。
  if (useSnapshotOnly || process.env.REQUIRE_LIVE !== '1') {
    const { simulate } = await import('./rolling.mjs');
    const report = simulate(bundle.draws);
    await fs.writeFile(path.join(OUT_DIR, 'simulation.json'), JSON.stringify(report));
  }
  await fs.writeFile(path.join(OUT_DIR, '.nojekyll'), '', 'utf8');

  const kb = (JSON.stringify(bundle).length / 1024).toFixed(0);
  console.log(
    `\n完成：${bundle.draws.length} 期开奖 / 分析 ${Object.keys(bundle.analysis).join(',')}` +
      `  数据 ${kb} KB  期号 ${bundle.latestIssue}`,
  );
  console.log(`输出目录：${OUT_DIR}`);
}

async function readSnapshot() {
  try {
    return JSON.parse(await fs.readFile(SNAPSHOT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** 拉起临时后端做实时快照；失败返回 null 交给上层降级 */
async function collectLive() {
  console.log('启动临时后端用于快照…');
  const port = await pickFreePort();
  BASE = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    // 快照构建只负责抓数据，不负责发通知：临时后端自动生成下期预测时不能抢先推送，
    // 否则会出现「预测先到、开奖结果后到」。通知统一由 refresh-and-push.sh 按顺序发。
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SKIP_NOTIFY: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  let childDead = false;
  child.once('exit', () => {
    childDead = true;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    await waitForServer(30_000, () => childDead);
    return await collect();
  } catch (error) {
    console.warn('实时快照失败:', error.message);
    const tail = stderr.trim().split('\n').slice(-3).join('\n');
    if (tail) console.warn(tail);
    return null;
  } finally {
    child.kill('SIGTERM');
  }
}

main().catch((error) => {
  console.error('\n构建失败:', error.message);
  process.exit(1);
});
