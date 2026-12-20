import http from 'node:http';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  METHOD_KEYS,
  buildWinAnalysis,
  generatePredictionBatch,
  needsAutoBatch,
} from './scripts/predict-engine.mjs';
import drawStats from './scripts/draw-stats.cjs';
import integrity from './scripts/integrity.cjs';
import { buildMathPrediction } from './scripts/math-engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'overview-cache.json');
const PRED_FILE = path.join(DATA_DIR, 'predictions.json');
const OFFLINE_FILE = path.join(DATA_DIR, 'offline.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const UPSTREAM = 'https://webapi.sporttery.cn/gateway/lottery/getHistoryPageListV1.qry';
const SOURCE_NAME = '中国体彩网';
const REFRESH_MS = 30_000;
const { MAX_BATCHES } = integrity;
const MAX_PICKS = 20;

const { DLT_TIERS, TIER_ORDER, buildAnalysis } = drawStats;
// 策略白名单由预测引擎统一维护；生日预测已下线，历史批次仍按原样存档回显

const GAME = {
  no: '85',
  key: 'dlt',
  name: '超级大乐透',
  short: '大乐透',
  glyph: '大',
  type: '数字型',
  format: 'dlt',
  accent: '#ff5a4d',
  rule: '前区 5 个号码（01-35）+ 后区 2 个号码（01-12）',
  schedule: {
    days: [1, 3, 6],
    saleEnd: [21, 0],
    draw: [21, 25],
    label: '每周一、三、六 21:00 停售',
  },
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const memoryCache = new Map();
let overviewCache = null;
let diskCachePromise = null;
let offlineBundlePromise = null;

function getMemory(key) {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    memoryCache.delete(key);
    return null;
  }
  return hit.data;
}

function setMemory(key, data, ttlMs) {
  memoryCache.set(key, { data, expires: Date.now() + ttlMs });
  if (memoryCache.size > 120) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'object') return null;
  const n = Number(String(value).replace(/[,，%＋+]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function nextDraw(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const mo = shifted.getUTCMonth();
  const d = shifted.getUTCDate();

  for (let offset = 0; offset < 10; offset += 1) {
    const day = new Date(Date.UTC(y, mo, d + offset));
    const weekday = day.getUTCDay() || 7;
    if (!GAME.schedule.days.includes(weekday)) continue;
    const saleAt = Date.UTC(y, mo, d + offset, GAME.schedule.saleEnd[0] - 8, GAME.schedule.saleEnd[1], 0);
    const drawAt = Date.UTC(y, mo, d + offset, GAME.schedule.draw[0] - 8, GAME.schedule.draw[1], 0);
    if (drawAt > now.getTime()) {
      return {
        saleAt: new Date(saleAt).toISOString(),
        drawAt: new Date(drawAt).toISOString(),
        label: GAME.schedule.label,
      };
    }
  }
  return null;
}

function normalizeDraw(raw, { summary = false } = {}) {
  const tokens = String(raw?.lotteryDrawResult || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length !== 7) throw new Error('开奖号码必须有 7 个');
  integrity.assertBalls(tokens.slice(0, 5), 5, 35);
  integrity.assertBalls(tokens.slice(5), 2, 12);
  if (!/^\d{5,7}$/.test(String(raw?.lotteryDrawNum))) throw new Error('开奖期号异常');

  const prizeLevels = (raw?.prizeLevelList || [])
    .map((prize) => ({
      name: prize.prizeLevel || '—',
      winners: toNumber(prize.stakeCount),
      amount: toNumber(prize.stakeAmount),
      total: toNumber(prize.totalPrizeamount),
    }))
    .filter((prize) => prize.name !== '—');

  return {
    gameNo: GAME.no,
    gameKey: GAME.key,
    gameName: GAME.name,
    glyph: GAME.glyph,
    accent: GAME.accent,
    type: GAME.type,
    format: GAME.format,
    issue: String(raw?.lotteryDrawNum || ''),
    drawDate: raw?.lotteryDrawTime || '',
    saleEnd: raw?.lotterySaleEndtime || '',
    resultText: tokens.join(' '),
    groups: [
      { key: 'front', label: '前区', tone: 'red', balls: tokens.slice(0, 5) },
      { key: 'back', label: '后区', tone: 'blue', balls: tokens.slice(5, 7) },
    ],
    sales: toNumber(raw?.totalSaleAmount),
    pool: toNumber(raw?.poolBalanceAfterdraw) ?? toNumber(raw?.poolBalance) ?? 0,
    prizeLevels: summary ? [] : prizeLevels,
    rule: GAME.rule,
  };
}

async function fetchPage(page, pageSize) {
  const params = new URLSearchParams({
    gameNo: GAME.no,
    provinceId: '0',
    pageSize: String(pageSize),
    isVerify: '1',
    pageNo: String(page),
  });
  const url = `${UPSTREAM}?${params.toString()}`;
  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          Referer: 'https://www.lottery.gov.cn/',
          Accept: 'application/json, text/plain, */*',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`上游接口 HTTP ${response.status}`);
      const json = await response.json();
      if (json?.success === false) throw new Error(json?.errorMessage || '上游接口返回失败');
      if (!json?.value) throw new Error('上游接口返回空数据');
      return json.value;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(350 * (attempt + 1));
    }
  }
  throw lastError || new Error('上游接口请求失败');
}

async function getLatest(force = false) {
  const key = 'latest:dlt';
  if (force) memoryCache.delete(key);
  const cached = getMemory(key);
  if (cached) return cached;

  const value = await fetchPage(1, 1);
  const raw = (value.list && value.list[0]) || value.lastPoolDraw;
  if (!raw || !raw.lotteryDrawNum) throw new Error('暂无大乐透开奖数据');

  const draw = normalizeDraw(raw);
  const previous = getMemory('page:50:1')?.list?.[0]?.lotteryDrawNum;
  if (previous && String(previous) !== draw.issue) {
    for (const k of memoryCache.keys()) if (/^(page|analysis):/.test(k)) memoryCache.delete(k);
  }
  const disk = await readDiskCache();
  const offline = await readOfflineBundle();
  const priorIssue = Math.max(Number(disk?.game?.issue) || 0, Number(offline?.latestIssue) || 0);
  if (Number(draw.issue) < priorIssue) throw new Error('拒绝开奖期号回退');
  draw.next = nextDraw();
  setMemory(key, draw, REFRESH_MS);
  return draw;
}

async function readDiskCache() {
  if (!diskCachePromise) {
    diskCachePromise = fs
      .readFile(CACHE_FILE, 'utf8')
      .then((text) => JSON.parse(text))
      .catch(() => null);
  }
  return diskCachePromise;
}

async function buildOverview(force = false) {
  try {
    const game = await getLatest(force);
    const data = {
      success: true,
      source: SOURCE_NAME,
      updatedAt: new Date().toISOString(),
      refreshMs: REFRESH_MS,
      stale: false,
      game,
    };
    await fs.mkdir(DATA_DIR, { recursive: true }).catch(() => {});
    await fs.writeFile(CACHE_FILE, JSON.stringify(data), 'utf8').catch(() => {});
    diskCachePromise = Promise.resolve(data);
    return data;
  } catch (error) {
    if (process.env.REQUIRE_LIVE === '1') throw error;
    const disk = await readDiskCache();
    if (disk?.game?.issue) {
      return {
        success: true,
        source: SOURCE_NAME,
        updatedAt: disk.updatedAt || new Date().toISOString(),
        refreshMs: REFRESH_MS,
        stale: true,
        game: { ...disk.game, stale: true, next: nextDraw() },
        warning: error.message,
      };
    }
    throw error;
  }
}

async function getOverview(force = false) {
  if (force) {
    overviewCache = null;
    memoryCache.delete('latest:dlt');
  }
  if (!force && overviewCache && Date.now() - overviewCache.at < REFRESH_MS) {
    return { ...overviewCache.data, cached: true };
  }
  const data = await buildOverview(force);
  overviewCache = { at: Date.now(), data };
  return data;
}

// 上游单页上限 50 条；请求更多时必须分页聚合，否则统计口径会被静默截断
const UPSTREAM_PAGE_SIZE = 50;

async function getHistoryPage(page, pageSize) {
  const key = `page:${pageSize}:${page}`;
  const cached = getMemory(key);
  if (cached) return cached;

  let value;
  if (pageSize <= UPSTREAM_PAGE_SIZE) {
    value = await fetchPage(page, pageSize);
  } else {
    // 逻辑页覆盖全局下标 [start, end)，按 50 条一页向上游取数后再按全局下标切片。
    // 不能用 Math.floor(list.length / 50) 推下一页：上游最后一页不足 50 条时会错位。
    const start = (page - 1) * pageSize;
    const offset = start % UPSTREAM_PAGE_SIZE;
    const firstUpstreamPage = Math.floor(start / UPSTREAM_PAGE_SIZE) + 1;
    let first = null;
    let total = 0;
    const collected = [];
    for (let upstreamPage = firstUpstreamPage; collected.length < offset + pageSize; upstreamPage += 1) {
      const chunkPage = await getHistoryPage(upstreamPage, UPSTREAM_PAGE_SIZE);
      if (!first) first = chunkPage;
      if (!total) total = toNumber(chunkPage.total) || 0;
      const chunk = chunkPage.list || [];
      if (!chunk.length) break;
      collected.push(...chunk);
      if (total && upstreamPage * UPSTREAM_PAGE_SIZE >= total) break;
    }
    value = {
      ...(first || {}),
      list: collected.slice(offset, offset + pageSize),
      pages: Math.ceil(total / pageSize) || first?.pages,
    };
  }
  setMemory(key, value, 60_000);
  return value;
}

async function readOfflineBundle() {
  if (!offlineBundlePromise) {
    offlineBundlePromise = fs.readFile(OFFLINE_FILE, 'utf8')
      .then((text) => JSON.parse(text))
      .catch(() => null);
  }
  return offlineBundlePromise;
}

async function getHistory(page, pageSize) {
  try {
    const value = await getHistoryPage(page, pageSize);
    return {
      success: true,
      gameNo: GAME.no,
      page,
      pageSize,
      total: toNumber(value.total) || 0,
      pages: toNumber(value.pages) || 0,
      draws: (value.list || []).map((raw) => normalizeDraw(raw, { summary: true })),
    };
  } catch (error) {
    if (process.env.REQUIRE_LIVE === '1') throw error;
    const bundle = await readOfflineBundle();
    const draws = Array.isArray(bundle?.draws) ? bundle.draws : [];
    if (!draws.length) throw error;
    const start = (page - 1) * pageSize;
    return {
      success: true, stale: true, warning: error.message, gameNo: GAME.no,
      page, pageSize, total: draws.length,
      pages: Math.ceil(draws.length / pageSize),
      draws: draws.slice(start, start + pageSize),
    };
  }
}

async function findIssue(issue) {
  const key = `issue:${issue}`;
  const cached = getMemory(key);
  if (cached) return cached;

  const firstPage = await getHistoryPage(1, 100);
  const total = toNumber(firstPage.total) || 0;
  const pages = toNumber(firstPage.pages) || Math.max(1, Math.ceil(total / 100));
  const target = Number(issue);
  if (!Number.isFinite(target)) return null;

  let lo = 1;
  let hi = pages;
  let found = null;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const page = mid === 1 ? firstPage : await getHistoryPage(mid, 100);
    const list = page.list || [];
    if (list.length === 0) break;

    const first = Number(list[0].lotteryDrawNum);
    const last = Number(list[list.length - 1].lotteryDrawNum);

    if (target > first) {
      hi = mid - 1;
    } else if (target < last) {
      lo = mid + 1;
    } else {
      found = list.find((item) => String(item.lotteryDrawNum) === String(issue)) || null;
      break;
    }
  }

  if (found) setMemory(key, found, 300_000);
  return found;
}

async function getAnalysis(limit, force = false) {
  const key = `analysis:${limit}`;
  if (force) {
    memoryCache.delete(key);
    memoryCache.delete(`page:${limit}:1`);
    if (limit > 50) {
      memoryCache.delete('page:50:1');
      memoryCache.delete('page:50:2');
    }
  }
  const cached = getMemory(key);
  if (cached) return cached;
  let result;
  try {
    const value = await getHistoryPage(1, limit);
    result = buildAnalysis((value.list || []).map(raw => normalizeDraw(raw, { summary: true })), limit, GAME);
  } catch (error) {
    if (process.env.REQUIRE_LIVE === '1') throw error;
    const bundle = await readOfflineBundle();
    const analyses = bundle?.analysis || {};
    const keys = Object.keys(analyses).map(Number).filter(Number.isFinite).sort((a,b)=>a-b);
    const picked = keys.filter((k)=>k<=limit).at(-1) ?? keys[0];
    if (!picked || !analyses[picked]) throw error;
    result = { ...analyses[picked], stale: true, warning: error.message };
  }
  // 与 history 的 60s 缓存同寿命，避免 30~60s 窗口内两套统计口径不一致
  setMemory(key, result, 60_000);
  return result;
}

/* ============================================================
   下期预测批次：生成即落盘，开奖后自动结算中奖信息
   ============================================================ */

let predStore = null;
let predictionQueue = Promise.resolve();

// 校验、结算、建批和原子替换属于一次操作，并发请求排队读取已提交状态。
function withPredictionLock(task) {
  const result = predictionQueue.then(task);
  predictionQueue = result.catch(() => {});
  return result;
}

async function loadPredictions() {
  if (predStore) return predStore;
  try {
    const text = await fs.readFile(PRED_FILE, 'utf8');
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.batches)) throw new Error('预测存档格式异常');
    predStore = { batches: parsed.batches };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    predStore = { batches: [] };
  }
  return predStore;
}

async function savePredictions(store) {
  const payload = JSON.stringify({ updatedAt: new Date().toISOString(), batches: store.batches }, null, 2);
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temp = PRED_FILE + '.' + process.pid + '.tmp';
  await fs.writeFile(temp, payload, 'utf8');
  await fs.rename(temp, PRED_FILE);
  predStore = store;
}

// 由最新一期期号推导下一期期号（跨年时回到 YY001）
const computeNextIssue = integrity.nextIssueFor;

function normalizeBallList(raw, length, min, max) {
  if (!Array.isArray(raw) || raw.length !== length) return null;
  const values = raw.map((item) => Number(item));
  if (!values.every((n) => Number.isInteger(n) && n >= min && n <= max)) return null;
  if (new Set(values).size !== length) return null;
  return values.sort((a, b) => a - b);
}

function settleBatch(batch, draw) {
  integrity.drawKey(draw);
  const actualFront = draw.groups[0].balls.map(Number);
  const actualBack = draw.groups[1].balls.map(Number);
  const prizeByName = new Map((draw.prizeLevels || []).map((prize) => [prize.name, prize]));

  let winCount = 0;
  let bestTier = null;

  batch.results = batch.results.map((pick) => {
    const frontHits = pick.front.filter((n) => actualFront.includes(n)).length;
    const backHits = pick.back.filter((n) => actualBack.includes(n)).length;
    const tier = DLT_TIERS[`${frontHits}+${backHits}`] || null;
    const prize = tier ? prizeByName.get(tier) : null;
    if (tier) {
      winCount += 1;
      if (!bestTier || TIER_ORDER.indexOf(tier) < TIER_ORDER.indexOf(bestTier)) bestTier = tier;
    }
    return {
      ...pick,
      frontHits,
      backHits,
      tier,
      prizeAmount: prize?.amount ?? null,
      frontHitFlags: pick.front.map((n) => actualFront.includes(n)),
      backHitFlags: pick.back.map((n) => actualBack.includes(n)),
    };
  });

  batch.status = 'settled';
  batch.settledAt = new Date().toISOString();
  batch.winCount = winCount;
  batch.bestTier = bestTier;
  batch.draw = {
    issue: draw.issue,
    drawDate: draw.drawDate,
    resultText: draw.resultText,
    groups: draw.groups,
    prizeLevels: draw.prizeLevels || [],
  };
  return true;
}

async function settlePendingBatches(store, latest, history) {
  let changed = false;
  for (const batch of store.batches) {
    if (batch.status !== 'pending' || Number(batch.targetIssue) > Number(latest.issue)) continue;
    const prior = history.find(d => String(d.issue) === String(batch.targetIssue));
    const raw = String(batch.targetIssue) === String(latest.issue) ? null : await findIssue(batch.targetIssue);
    const draw = raw ? normalizeDraw(raw) : latest;
    if (!prior || String(draw.issue) !== String(batch.targetIssue) || integrity.drawKey(draw) !== integrity.drawKey(prior)) {
      throw new Error('待结算期号与历史开奖不一致');
    }
    integrity.assertPicks(batch, batch.auto ? 5 : undefined);
    settleBatch(batch, draw);
    changed = true;
  }
  return changed;
}

async function getPredictionState(manual = null) {
  const original = await loadPredictions();
  let latest = null;
  let godDraws = [];
  let history;
  try {
    latest = await getLatest();
    history = await getHistory(1, integrity.MAX_HISTORY);
  } catch (error) {
    if (process.env.REQUIRE_LIVE === '1' || manual) throw error;
    latest = null;
  }
  if (history?.stale) {
    if (manual) throw new Error('历史数据已过期，暂不可写入');
    latest = null;
  }
  const nextIssue = latest ? computeNextIssue(latest.issue, latest.next?.drawAt) : null;
  const store = structuredClone(original);
  let changed = false;
  if (latest) {
    godDraws = history.draws;
    integrity.assertHistory(godDraws, latest, history.total);
    const previous = await readOfflineBundle();
    integrity.assertProgress(previous, { latestIssue: latest.issue });
    const recovered = integrity.recoverBatches(store.batches, previous);
    changed = JSON.stringify(recovered) !== JSON.stringify(store.batches);
    store.batches = recovered;
    if (store.batches.some(b => Number(b.baseIssue) > Number(latest.issue) ||
        (b.status === 'settled' && Number(b.targetIssue) > Number(latest.issue)))) {
      throw new Error('开奖期号落后于预测存档');
    }
    if (await settlePendingBatches(store, latest, godDraws)) changed = true;
  }
  const analysis = buildWinAnalysis(store.batches);
  let mathPrediction = null;
  try {
    if (godDraws.length >= 40) {
      mathPrediction = buildMathPrediction(godDraws, {
        targetIssue: nextIssue,
        targetDrawAt: latest?.next?.drawAt || null,
      });
    }
  } catch (error) {
    console.error('[math] 模型分析失败:', error.message);
  }

  // 开奖结算后下一期没有待开奖批次时，自动生成一批：
  // 生成依据是已结算批次的中奖分析，而不是用户手动勾选策略。
  let autoError = null;
  let created;
  if (manual) {
    if (String(manual.baseIssue) !== String(latest.issue) || String(manual.targetIssue) !== nextIssue ||
        !needsAutoBatch(store.batches, nextIssue)) {
      throw Object.assign(new Error('期号无效或已存档，禁止覆盖原始预测'), { statusCode: 409 });
    }
    created = createPredictionBatch(store, { ...manual, auto: false, targetDrawAt: latest.next.drawAt });
  } else if (latest && nextIssue && needsAutoBatch(store.batches, nextIssue)) {
    try {
      const generated = generatePredictionBatch({
        draws: godDraws.slice(0, 100), analysis, baseIssue: latest.issue, targetIssue: nextIssue,
        targetDrawAt: latest.next.drawAt, godDraws,
      });
      created = createPredictionBatch(store, { ...generated, auto: true });
    } catch (error) {
      autoError = error.message;
      console.error('[predictions] 自动生成失败:', error.message);
    }
  }
  if (created || changed) await savePredictions(store);
  if (created) notifyPredictionBatch(created);

  const active = store.batches.find(
    (batch) => batch.status === 'pending' && String(batch.targetIssue) === String(nextIssue),
  );

  const archivedMath = active?.results.find(pick => pick.method === 'math');
  if (mathPrediction && archivedMath) {
    mathPrediction.numbers = [{ ...mathPrediction.numbers[0], front: archivedMath.front, back: archivedMath.back }];
  }
  return {
    success: true,
    asOf: new Date().toISOString(),
    latestIssue: latest?.issue || null,
    nextIssue,
    nextDrawAt: latest?.next?.drawAt || null,
    ...(manual ? { created } : {}),
    activeBatch: active || null,
    batches: store.batches,
    analysis,
    mathPrediction,
    autoError,
  };
}

function createPredictionBatch(store, body) {

  const baseIssue = String(body?.baseIssue ?? '').trim();
  const targetIssue = String(body?.targetIssue ?? '').trim();
  if (!/^\d{5,7}$/.test(baseIssue) || !/^\d{5,7}$/.test(targetIssue)) {
    const error = new Error('期号格式不正确');
    error.statusCode = 400;
    throw error;
  }

  const incoming = Array.isArray(body?.results) ? body.results.slice(0, MAX_PICKS) : [];
  if (!incoming.length) {
    const error = new Error('缺少号码数据');
    error.statusCode = 400;
    throw error;
  }

  const results = [];
  for (const item of incoming) {
    const front = normalizeBallList(item?.front, 5, 1, 35);
    const back = normalizeBallList(item?.back, 2, 1, 12);
    if (!front || !back) {
      const error = new Error('号码格式不正确');
      error.statusCode = 400;
      throw error;
    }
    results.push({
      front,
      back,
      method: METHOD_KEYS.has(item?.method) ? item.method : 'random',
      reason: String(item?.reason ?? '').slice(0, 240),
      features: item?.features && typeof item.features === 'object' ? item.features : null,
    });
  }

  let batchId = body.auto === true ? targetIssue + '-auto-' + body.seed : targetIssue + '-' + Date.now();
  while (store.batches.some((item) => item.id === batchId)) {
    batchId = `${targetIssue}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  }

  const batch = {
    id: batchId,
    baseIssue,
    targetIssue,
    targetDrawAt: body?.targetDrawAt ? String(body.targetDrawAt) : null,
    createdAt: new Date().toISOString(),
    status: 'pending',
    auto: body?.auto === true,
    methods: Array.isArray(body?.methods)
      ? body.methods.filter((key) => METHOD_KEYS.has(key))
      : [],
    seed: String(body?.seed ?? '').slice(0, 40),
    analysisLimit: Number(body?.analysisLimit) || null,
    results,
    winCount: 0,
    bestTier: null,
    draw: null,
  };

  store.batches.unshift(batch);
  if (store.batches.length > MAX_BATCHES) store.batches.length = MAX_BATCHES;

  return batch;
}

// 预测批次存档成功后，把这一批号码推到微信（复用开奖通知的 Server酱等通道）。
// 异步执行、不阻塞页面响应；失败只记日志，不影响号码已存档这个结果。
function notifyPredictionBatch(batch) {
  if (process.env.SKIP_NOTIFY === '1') return;
  try {
    const child = spawn(
      process.execPath,
      [
        path.join(__dirname, 'scripts', 'notify.mjs'),
        '--prediction',
        '--batch-id',
        String(batch.id),
      ],
      { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => {
      const firstLine = (out || err).trim().split('\n')[0] || '(无输出)';
      console.log(
        `[notify] 预测 ${batch.targetIssue} 期推送${code === 0 ? '成功' : `失败（exit ${code}）`}：${firstLine}`,
      );
    });
    child.on('error', (error) => console.error('[notify] 启动失败:', error.message));
  } catch (error) {
    console.error('[notify] 触发失败:', error.message);
  }
}

async function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (message, statusCode) => {
      if (failed) return;
      failed = true;
      const error = new Error(message);
      error.statusCode = statusCode;
      reject(error);
    };

    req.on('data', (chunk) => {
      if (failed) return; // 继续读完请求体，但不销毁 socket，保证错误 JSON 能正常返回
      size += chunk.length;
      if (size > limit) return fail('请求体过大', 413);
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        fail('请求体不是合法 JSON', 400);
      }
    });
    req.on('error', (error) => fail(error.message, 400));
  });
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function text(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function serveStatic(req, res, pathname) {
  let pathPart = pathname === '/' ? '/index.html' : pathname;
  try {
    pathPart = decodeURIComponent(pathPart);
  } catch {
    return text(res, 400, 'Bad request');
  }
  const filePath = path.resolve(PUBLIC_DIR, `.${pathPart}`);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    return text(res, 403, 'Forbidden');
  }
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error('not file');
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control':
        ext === '.html' || ext === '.css' || ext === '.js'
          ? 'no-store, must-revalidate'
          : 'public, max-age=3600',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    text(res, 404, '页面不存在');
  }
}

// 本地版只在查看预测页时启动一次后台计算，不阻塞开奖和健康检查。
let simulationJob;
async function getSimulation() {
  const { draws } = await getHistory(1, 600);
  const key = draws.map(d => d.issue + ':' + d.resultText).join('|');
  if (simulationJob?.key === key) return simulationJob.promise;
  const promise = new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./scripts/rolling.mjs', import.meta.url), { workerData: { rolling: draws } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error('回测任务中止')); });
  });
  simulationJob = { key, promise };
  try { return await promise; }
  catch (error) {
    if (simulationJob?.promise === promise) simulationJob = null;
    throw error;
  }
}

async function route(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (pathname === '/api/predictions') {
    if (req.method === 'POST') {
      const remote = req.socket.remoteAddress || '';
      const isLocal = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
      if (!isLocal) return json(res, 403, { success: false, error: '预测写入仅允许本机访问' });
      const body = await readJsonBody(req);
      return json(res, 200, await withPredictionLock(() => getPredictionState(body)));
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      return json(res, 200, await withPredictionLock(() => getPredictionState()));
    }
    return json(res, 405, { success: false, error: '仅支持 GET / POST 请求' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(res, 405, { success: false, error: '仅支持 GET 请求' });
  }

  if (pathname === '/simulation.json') return json(res, 200, await getSimulation());

  if (pathname === '/api/health') {
    return json(res, 200, {
      ok: true,
      uptime: Math.round(process.uptime()),
      game: GAME.name,
      source: SOURCE_NAME,
      time: new Date().toISOString(),
    });
  }

  if (pathname === '/api/overview') {
    const force = url.searchParams.get('force') === '1';
    return json(res, 200, await getOverview(force));
  }

  if (pathname === '/api/history') {
    const page = clampInt(url.searchParams.get('page'), 1, 9999, 1);
    const pageSize = clampInt(url.searchParams.get('pageSize'), 1, 50, 10);
    if (url.searchParams.get('force') === '1') memoryCache.delete(`page:${pageSize}:${page}`);
    return json(res, 200, await getHistory(page, pageSize));
  }

  if (pathname === '/api/draw') {
    const issue = (url.searchParams.get('issue') || 'latest').trim();
    let raw;

    if (issue === 'latest') {
      const value = await fetchPage(1, 1);
      raw = (value.list && value.list[0]) || value.lastPoolDraw;
    } else {
      if (!/^\d{5,7}$/.test(issue)) {
        return json(res, 400, { success: false, error: '期号格式不正确' });
      }
      raw = await findIssue(issue);
    }

    if (!raw || !raw.lotteryDrawNum) {
      return json(res, 404, { success: false, error: `未找到第 ${issue} 期开奖数据` });
    }

    const draw = normalizeDraw(raw);
    draw.next = nextDraw();
    return json(res, 200, { success: true, draw });
  }

  if (pathname === '/api/analysis') {
    const limit = clampInt(url.searchParams.get('limit'), 20, 100, 50);
    return json(res, 200, await getAnalysis(limit, url.searchParams.get('force') === '1'));
  }

  if (pathname.startsWith('/api/')) {
    return json(res, 404, { success: false, error: '接口不存在' });
  }

  return serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  route(req, res).catch((error) => {
    const status = error.statusCode || 502;
    console.error(`[${new Date().toISOString()}] ${req.method} ${req.url} -> ${status}`, error.message);
    if (!res.headersSent) {
      json(res, status, {
        success: false,
        error: error.message || '服务器开小差了，请稍后重试',
      });
    } else {
      res.end();
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`大乐透数据中心已启动: http://${HOST}:${server.address().port}`);
  console.log(`数据源: ${SOURCE_NAME} (${UPSTREAM})`);
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
