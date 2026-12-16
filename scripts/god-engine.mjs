#!/usr/bin/env node
/**
 * 神之预测 — 从历史开奖里挖掘「形态规律」，先回测筛掉噪声，再按有效规律反推号码。
 *
 * 借鉴 GitHub 上 lottery_easy 的两个做法：
 * 1. Machine.py：不直接猜号码，先预测和值 / 奇偶 / 大小 / 012 路 / 区间 / AC 值等形态，再用形态约束反推号码；
 * 2. Gua.py：训练 / 验证分离 + 统计检验，避免把历史偶然当规律。
 *
 * 本模块用「滚动众数 + 留出回测」做筛选：只用 t 期之前的数据定形态，去预测第 t 期；
 * 命中率还须通过单尾二项检验 + Bonferroni 校正（9 个维度）才认作有效。
 * 只比 lift 不做检验会在噪声里挑出「规律」——review 实测 260 期口径下挑出的 2 条，
 * 校正后 p 值为 0.41 / 1.00，且其中 1 条在最近 60 期命中率为 0。所以检验是必须的。
 *
 * 彩票开奖是独立随机事件，回测有效不等于未来可预测。所有输出仅供娱乐参考。
 */
import { logLossOfProbs, logRatioProbs, weightedSampleWithoutReplacement } from './metrics.mjs';

const FRONT_RANGE = 35;
const BACK_RANGE = 12;
const PRIME_SET = new Set([2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31]);
const HISTORY_SIZE = 600;
const BACKTEST_SIZE = 240;
const TRAIN_WINDOW = 100;
const MIN_BASELINE = 0.08;
const MIN_LIFT = 1.05;
const MAX_CONSTRAINTS = 4;
const POTENTIAL_BETAS = [0, 0.25, 0.5, 1];
const POTENTIAL_ROUNDS = 40;
const POTENTIAL_WINDOW = 200;
// 显著性阈值。9 个形态维度同时检验，必须做 Bonferroni 校正，
// 否则在噪声里挑最高 lift 必然能挑出「有效规律」（ review 实测确认过）。
const ALPHA = 0.05;
const TEST_COUNT = 9;

/* ------------------------------------------------------------------ 工具 */

function hashString(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed) {
  let value = seed >>> 0;
  return function random() {
    value += 0x6d2b79f5;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

const LOG_FACT = [0];
for (let i = 1; i <= HISTORY_SIZE; i += 1) LOG_FACT[i] = LOG_FACT[i - 1] + Math.log(i);

/** 单尾二项检验：命中 k 次是否显著高于随机概率 p */
export function binomialTail(k, n, p) {
  if (!(n > 0) || !(p > 0) || !(p < 1) || k < 0) return 1;
  let sum = 0;
  for (let i = k; i <= n; i += 1) {
    sum += Math.exp(LOG_FACT[n] - LOG_FACT[i] - LOG_FACT[n - i] + i * Math.log(p) + (n - i) * Math.log(1 - p));
  }
  return Math.min(1, sum);
}

function ballsOf(draw, groupIndex) {
  return (draw?.groups?.[groupIndex]?.balls || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
}

function band(value, width) {
  const low = Math.floor(value / width) * width;
  return `${low}-${low + width - 1}`;
}

/** 从一组前区号码提取全部形态特征 */
export function shapeOf(front, back = []) {
  const sorted = [...front].sort((a, b) => a - b);
  const sum = sorted.reduce((total, n) => total + n, 0);
  const odd = sorted.filter((n) => n % 2 === 1).length;
  const big = sorted.filter((n) => n >= 18).length;
  const route = [0, 0, 0];
  const zones = [0, 0, 0, 0, 0];
  for (const n of sorted) {
    route[n % 3] += 1;
    zones[Math.min(4, Math.floor((n - 1) / 7))] += 1;
  }
  let twin = 0;
  for (let i = 1; i < sorted.length; i += 1) if (sorted[i] - sorted[i - 1] === 1) twin += 1;
  const diffs = new Set();
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) diffs.add(sorted[j] - sorted[i]);
  }
  return {
    sum,
    odd,
    big,
    route: route.slice().sort((a, b) => b - a).join('-'),
    zones: zones.join('-'),
    twin,
    span: sorted.length ? sorted[sorted.length - 1] - sorted[0] : 0,
    prime: sorted.filter((n) => PRIME_SET.has(n)).length,
    ac: Math.max(0, diffs.size - (sorted.length - 1)),
    backSum: back.reduce((total, n) => total + n, 0),
    backOdd: back.filter((n) => n % 2 === 1).length,
  };
}

/** 待挖掘的形态维度：fn 输入 shapeOf 的结果，输出一个离散类别 */
const PATTERN_DEFS = [
  { key: 'sum', label: '和值区间', fn: (s) => band(s.sum, 10) },
  { key: 'odd', label: '奇偶比', fn: (s) => `${s.odd}:${5 - s.odd}` },
  { key: 'big', label: '大小比', fn: (s) => `${s.big}:${5 - s.big}` },
  { key: 'route', label: '012 路', fn: (s) => s.route },
  { key: 'zones', label: '五区比', fn: (s) => s.zones },
  { key: 'twin', label: '连号对数', fn: (s) => String(s.twin) },
  { key: 'span', label: '跨度区间', fn: (s) => band(s.span, 10) },
  { key: 'prime', label: '质数个数', fn: (s) => String(s.prime) },
  { key: 'ac', label: 'AC 值', fn: (s) => String(s.ac) },
];

function modeOf(values) {
  const counts = new Map();
  values.forEach((value, index) => {
    const item = counts.get(value) || { value, count: 0, last: 0 };
    item.count += 1;
    item.last = index;
    counts.set(value, item);
  });
  let best = null;
  for (const item of counts.values()) {
    if (!best || item.count > best.count || (item.count === best.count && item.last > best.last)) best = item;
  }
  return best;
}

/**
 * 留出回测：按时间从老到新，每次只用之前的 TRAIN_WINDOW 期定众数，预测当期。
 * baseline 只取回测开始之前的数据，避免把验证段混进随机基线；
 * 命中率还要过二项检验 + Bonferroni 校正才算有效，否则 9 个维度里挑最高 lift 必然挑出噪声。
 */
function backtestPattern(rows, fn) {
  const values = rows.map((row) => fn(row.shape));
  const trainWindow = Math.min(TRAIN_WINDOW, Math.max(30, Math.floor(rows.length * 0.6)));
  const start = Math.max(trainWindow, rows.length - BACKTEST_SIZE);
  const reference = values.slice(0, start);
  const global = modeOf(reference);
  const baseline = global && reference.length ? global.count / reference.length : 0;
  let hits = 0;
  let total = 0;
  for (let i = start; i < rows.length; i += 1) {
    const train = values.slice(Math.max(0, i - trainWindow), i);
    const mode = modeOf(train);
    if (!mode) continue;
    if (mode.value === values[i]) hits += 1;
    total += 1;
  }
  const rate = total ? hits / total : 0;
  const pValue = binomialTail(hits, total, baseline);
  const correctedAlpha = ALPHA / TEST_COUNT;
  const significant = pValue < correctedAlpha;
  return {
    hits,
    total,
    rate: Number(rate.toFixed(4)),
    baseline: Number(baseline.toFixed(4)),
    lift: baseline ? Number((rate / baseline).toFixed(3)) : 0,
    pValue: Number(pValue.toExponential(3)),
    correctedAlpha: Number(correctedAlpha.toFixed(5)),
    significant,
    valid: total >= 20 && baseline >= MIN_BASELINE && rate > baseline * MIN_LIFT && significant,
  };
}

/* ------------------------------------------------------------ 号码势能表 */

function scoresFor(draws, range, isFront) {
  const groupIndex = isFront ? 0 : 1;
  const freq = new Array(range + 1).fill(0);
  const recentCount = Math.min(80, draws.length);
  for (let i = 0; i < recentCount; i += 1) {
    const decay = 1 - i / (recentCount * 2);
    for (const n of ballsOf(draws[i], groupIndex)) if (n <= range) freq[n] += decay;
  }

  const omission = new Array(range + 1).fill(draws.length);
  for (let i = 0; i < draws.length; i += 1) {
    for (const n of ballsOf(draws[i], groupIndex)) {
      if (n <= range && omission[n] === draws.length) omission[n] = i;
    }
  }

  const transitions = new Map();
  const stride = range + 1;
  for (let i = 0; i < draws.length - 1; i += 1) {
    const prev = ballsOf(draws[i + 1], groupIndex);
    const next = ballsOf(draws[i], groupIndex);
    for (const p of prev) {
      for (const n of next) {
        if (p > range || n > range) continue;
        const key = p * stride + n;
        transitions.set(key, (transitions.get(key) || 0) + 1);
      }
    }
  }

  const last = draws.length ? ballsOf(draws[0], groupIndex) : [];
  const maxFreq = Math.max(...freq) || 1;
  const maxTrans = Math.max(...transitions.values()) || 1;
  const expectedOmission = isFront ? FRONT_RANGE / 5 : BACK_RANGE / 2;

  return Array.from({ length: range }, (_, index) => {
    const n = index + 1;
    const heat = freq[n] / maxFreq;
    const recovery = Math.min(omission[n] / expectedOmission / 2, 1.4);
    let transition = 0;
    for (const p of last) transition += transitions.get(p * stride + n) || 0;
    transition = transition / (last.length || 1) / maxTrans;
    let neighbor = 0;
    for (const p of last) {
      const gap = Math.abs(n - p);
      if (gap === 1) neighbor += 1;
      else if (gap === 2) neighbor += 0.4;
    }
    neighbor = Math.min(neighbor / 2, 1);
    return {
      value: n,
      score: 0.34 * heat + 0.3 * recovery + 0.22 * transition + 0.14 * neighbor,
    };
  });
}

function weightedPick(scores, count, random) {
  const pool = scores.map((item) => ({
    value: item.value,
    weight: Math.max(0.0001, item.score) * (0.6 + random() * 0.8),
  }));
  const picked = [];
  while (picked.length < count && pool.length) {
    const total = pool.reduce((sum, item) => sum + item.weight, 0);
    let threshold = random() * total;
    let index = 0;
    for (; index < pool.length; index += 1) {
      threshold -= pool[index].weight;
      if (threshold <= 0) break;
    }
    index = Math.min(index, pool.length - 1);
    picked.push(pool[index].value);
    pool.splice(index, 1);
  }
  return picked.sort((a, b) => a - b);
}

/* ------------------------------------------------ 号码势能采样（在线校准）

   势能分 = 热度 / 遗漏 / 转移 / 邻号的固定线性加权，这些权重本身没有经过验证。
   这里把它当作一个概率模型做严格 walk-forward log-loss 回测：
   p ∝ exp(β · ln(势能/均值))，β 只用之前各轮信息在线选择，β=0 即退化为均匀随机采样。
   若势能在历史上没有 log-loss 优势，就不会被放大成过度自信的号码偏好。 */

function probsFromScoreList(scores, range, beta) {
  const raw = new Array(range + 1).fill(0);
  for (const item of scores) {
    if (item.value >= 1 && item.value <= range) raw[item.value] = item.score;
  }
  return logRatioProbs(raw, range, beta);
}

function argminIndex(losses) {
  let best = 0;
  for (let i = 1; i < losses.length; i += 1) {
    if (losses[i] < losses[best] - 1e-12) best = i;
  }
  return best;
}

function topByProb(probs, count) {
  return probs
    .map((prob, value) => ({ prob, value }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.prob - a.prob || a.value - b.value)
    .slice(0, count)
    .map((item) => item.value);
}

function backtestPotential(usable) {
  const rounds = Math.min(POTENTIAL_ROUNDS, Math.max(0, usable.length - 40));
  const betaLoss = {
    front: POTENTIAL_BETAS.map(() => 0),
    back: POTENTIAL_BETAS.map(() => 0),
  };
  let frontLoss = 0;
  let backLoss = 0;
  let uniformFront = 0;
  let uniformBack = 0;
  let frontHits = 0;
  let total = 0;
  let done = 0;
  for (let i = 0; i < rounds; i += 1) {
    const train = usable.slice(i + 1, i + 1 + POTENTIAL_WINDOW);
    if (train.length < 40) break;
    const actualF = ballsOf(usable[i], 0);
    const actualB = ballsOf(usable[i], 1);
    const fs = scoresFor(train, FRONT_RANGE, true);
    const bs = scoresFor(train, BACK_RANGE, false);
    const frontBeta = POTENTIAL_BETAS[argminIndex(betaLoss.front)];
    const backBeta = POTENTIAL_BETAS[argminIndex(betaLoss.back)];
    const fp = probsFromScoreList(fs, FRONT_RANGE, frontBeta);
    const bp = probsFromScoreList(bs, BACK_RANGE, backBeta);
    frontLoss += logLossOfProbs(fp, actualF, FRONT_RANGE);
    backLoss += logLossOfProbs(bp, actualB, BACK_RANGE);
    uniformFront += Math.log(FRONT_RANGE);
    uniformBack += Math.log(BACK_RANGE);
    for (let b = 0; b < POTENTIAL_BETAS.length; b += 1) {
      betaLoss.front[b] += logLossOfProbs(probsFromScoreList(fs, FRONT_RANGE, POTENTIAL_BETAS[b]), actualF, FRONT_RANGE);
      betaLoss.back[b] += logLossOfProbs(probsFromScoreList(bs, BACK_RANGE, POTENTIAL_BETAS[b]), actualB, BACK_RANGE);
    }
    const topF = topByProb(fp, 5);
    for (const n of topF) if (actualF.includes(n)) frontHits += 1;
    total += 5;
    done += 1;
  }
  // 与数学模型一致：只有累计 log-loss 明显优于均匀（β=0）才使用非零温度，否则保守回到均匀
  const margin = done * 0.003;
  const pickFinal = (losses) => {
    let idx = 0;
    for (let b = 1; b < POTENTIAL_BETAS.length; b += 1) {
      if (losses[b] < losses[0] - margin && losses[b] < losses[idx] - 1e-12) idx = b;
    }
    return idx;
  };
  const finalFrontIdx = pickFinal(betaLoss.front);
  const finalBackIdx = pickFinal(betaLoss.back);
  const fixedFrontLoss = done ? betaLoss.front[finalFrontIdx] / done : Math.log(FRONT_RANGE);
  const fixedBackLoss = done ? betaLoss.back[finalBackIdx] / done : Math.log(BACK_RANGE);
  return {
    rounds: done,
    frontLogLoss: fixedFrontLoss,
    backLogLoss: fixedBackLoss,
    uniformFrontLogLoss: Math.log(FRONT_RANGE),
    uniformBackLogLoss: Math.log(BACK_RANGE),
    frontSkill: done ? Math.log(FRONT_RANGE) - fixedFrontLoss : 0,
    backSkill: done ? Math.log(BACK_RANGE) - fixedBackLoss : 0,
    frontBeta: POTENTIAL_BETAS[finalFrontIdx],
    backBeta: POTENTIAL_BETAS[finalBackIdx],
    frontHits,
    total,
  };
}

/* ------------------------------------------------------------ 规律分析 */

/**
 * 从历史开奖里挖掘规律。draws[0] 必须是最新一期。
 * 返回的对象内部含 fn（函数），用于后续采样；对外展示请用 toPublicGodPrediction。
 */
export function analyzeGod(draws, options = {}) {
  const usable = (Array.isArray(draws) ? draws : [])
    .filter((draw) => ballsOf(draw, 0).length === 5)
    .slice(0, HISTORY_SIZE);
  if (usable.length < 40) throw new Error('历史开奖不足 40 期，无法挖掘规律');

  // 回测按时间从老到新，避免用未来数据定形态
  const rows = usable
    .slice()
    .reverse()
    .map((draw) => ({
      shape: shapeOf(ballsOf(draw, 0), ballsOf(draw, 1)),
      front: ballsOf(draw, 0),
      back: ballsOf(draw, 1),
    }));

  const patterns = PATTERN_DEFS.map((def) => {
    const test = backtestPattern(rows, def.fn);
    // 与回测最后一步完全同窗口：最近 TRAIN_WINDOW 期、不含待预测当期，
    // 避免「回测验证 100 期窗口、实盘却用 30 期众数」的方法不一致。
    const recent = modeOf(rows.slice(-TRAIN_WINDOW - 1, -1).map((row) => def.fn(row.shape)));
    return {
      key: def.key,
      label: def.label,
      fn: def.fn,
      // 当前形态始终展示；是否用来约束号码由 effective（严格检验后）决定
      dominant: recent?.value || null,
      recent: recent?.value || null,
      current: def.fn(rows[rows.length - 1].shape),
      test,
    };
  });

  // 只用回测显著有效的规律做硬约束；lift 越高优先级越高，最多 4 条，避免约束过紧采不出号码
  const effective = patterns
    .filter((item) => item.test.valid && item.dominant)
    .sort((a, b) => b.test.lift - a.test.lift)
    .slice(0, MAX_CONSTRAINTS);

  const frontScores = scoresFor(usable, FRONT_RANGE, true);
  const backScores = scoresFor(usable, BACK_RANGE, false);
  const potential = backtestPotential(usable);

  return {
    sampleSize: rows.length,
    backtestSize: patterns[0]?.test.total || 0,
    patterns,
    effective,
    frontScores,
    backScores,
    frontProbs: probsFromScoreList(frontScores, FRONT_RANGE, potential.frontBeta),
    backProbs: probsFromScoreList(backScores, BACK_RANGE, potential.backBeta),
    potential,
    generatedAt: options.now instanceof Date ? options.now.toISOString() : new Date().toISOString(),
  };
}

/** 按有效规律 + 号码势能抽一组号码 */
export function pickGodNumber(analysis, random, salt = 0) {
  let best = null;
  let fewestViolations = Infinity;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const front = analysis.frontProbs
      ? weightedSampleWithoutReplacement(analysis.frontProbs, FRONT_RANGE, 5, random)
      : weightedPick(analysis.frontScores, 5, random);
    const back = analysis.backProbs
      ? weightedSampleWithoutReplacement(analysis.backProbs, BACK_RANGE, 2, random)
      : weightedPick(analysis.backScores, 2, random);
    const shape = shapeOf(front, back);
    const satisfied = analysis.effective.filter((item) => item.fn(shape) === item.dominant);
    const violations = analysis.effective.length - satisfied.length;
    const candidate = { front, back, shape, satisfied };
    if (violations === 0) return candidate;
    if (violations < fewestViolations) {
      fewestViolations = violations;
      best = candidate;
    }
  }
  return best || { front: [], back: [], shape: shapeOf([]), satisfied: [] };
}

function summaryOf(item, shape) {
  return {
    label: item.label,
    value: item.dominant,
    hit: item.fn(shape) === item.dominant,
    rate: item.test.rate,
    baseline: item.test.baseline,
    lift: item.test.lift,
  };
}

/** 对外可序列化版本：函数不会混进快照 */
export function toPublicGodPrediction(analysis, groups, options = {}) {
  return {
    targetIssue: options.targetIssue ? String(options.targetIssue) : null,
    targetDrawAt: options.targetDrawAt || null,
    generatedAt: analysis.generatedAt,
    sampleSize: analysis.sampleSize,
    backtestSize: analysis.backtestSize,
    patterns: analysis.patterns.map((item) => ({
      key: item.key,
      label: item.label,
      dominant: item.dominant,
      recent: item.recent,
      current: item.current,
      hits: item.test.hits,
      total: item.test.total,
      rate: item.test.rate,
      baseline: item.test.baseline,
      lift: item.test.lift,
      pValue: item.test.pValue,
      correctedAlpha: item.test.correctedAlpha,
      significant: item.test.significant,
      valid: item.test.valid,
    })),
    effective: analysis.effective.map((item) => ({
      label: item.label,
      value: item.dominant,
      rate: item.test.rate,
      baseline: item.test.baseline,
      lift: item.test.lift,
    })),
    potential: analysis.potential
      ? {
          rounds: analysis.potential.rounds,
          frontLogLoss: Number(analysis.potential.frontLogLoss.toFixed(4)),
          backLogLoss: Number(analysis.potential.backLogLoss.toFixed(4)),
          uniformFrontLogLoss: Number(analysis.potential.uniformFrontLogLoss.toFixed(4)),
          uniformBackLogLoss: Number(analysis.potential.uniformBackLogLoss.toFixed(4)),
          frontSkill: Number(analysis.potential.frontSkill.toFixed(4)),
          backSkill: Number(analysis.potential.backSkill.toFixed(4)),
          frontBeta: analysis.potential.frontBeta,
          backBeta: analysis.potential.backBeta,
          frontHits: analysis.potential.frontHits,
          total: analysis.potential.total,
        }
      : null,
    numbers: groups.map((group, index) => ({
      index: index + 1,
      front: group.front,
      back: group.back,
      features: {
        sum: group.shape.sum,
        span: group.shape.span,
        odd: group.shape.odd,
        big: group.shape.big,
        route: group.shape.route,
        zones: group.shape.zones,
        twin: group.shape.twin,
        ac: group.shape.ac,
        structure: `${group.shape.odd}奇${5 - group.shape.odd}偶 · ${group.shape.big}大${5 - group.shape.big}小`,
      },
      rules: group.satisfied.map((item) => summaryOf(item, group.shape)),
    })),
    note: '形态规律须通过留出回测、二项检验与 Bonferroni 校正；势能采样也按 walk-forward log-loss 在线校准温度（β=0 退化为均匀随机）。当前样本下若无规律通过，说明历史形态不足以支持外推。彩票是独立随机事件，仅供娱乐参考。',
  };
}

/** 一步到位：给页面 / 快照用的神之预测报告 */
export function buildGodPrediction(draws, options = {}) {
  const analysis = analyzeGod(draws, options);
  const random = mulberry32(hashString(`${options.targetIssue || 'god'}|${options.seed || 'dlt'}`));
  const count = Math.max(1, Math.min(5, Number(options.count) || 5));
  const groups = [];
  const seen = new Set();
  for (let i = 0; groups.length < count && i < 400; i += 1) {
    const group = pickGodNumber(analysis, random, i);
    const key = `${group.front.join(',')}-${group.back.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(group);
  }
  return toPublicGodPrediction(analysis, groups, options);
}

/** 供 predict-engine 复用：稳定种子下的单组采样 */
export function godPickForIssue(analysis, targetIssue, index) {
  const random = mulberry32(hashString(`${targetIssue}|god|${index}`));
  return pickGodNumber(analysis, random, index);
}

export const GOD_DESCRIPTION =
  '从近 600 期历史挖掘和值、奇偶、大小、012 路、五区、连号、跨度、质数、AC 值 9 类形态；' +
  '每次只用当期之前的数据定形态做留出回测，命中率还要通过二项检验与 Bonferroni 校正才会参与反推号码；' +
  '势能权重再经 walk-forward log-loss 在线温度校准，没有边际时退化为均匀随机。';

export { pad2 };
