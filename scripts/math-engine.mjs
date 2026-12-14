#!/usr/bin/env node
/**
 * 第五组 · 数学模型集成引擎（不依赖任何外部预测方案，模型自行设计）
 *
 * 思路：从历史开奖里对「每个号码下一期出现的倾向」做五种不同数学建模，
 * 每种模型都用滚动回测（只用当期之前的数据）评估其上期命中能力，
 * 回测表现决定融合权重，最后按融合分数无放回采样出一组号码。
 *
 * 模型：
 *   1. 时变泊松过程   —— 指数衰减加权的号码出现速率，捕捉当前热度
 *   2. 贝叶斯收缩     —— Beta 先验 + 观测后验，把小样本号码向均值拉回
 *   3. Holt 双指数平滑 —— 对号码出现指示序列做 level + trend 预测
 *   4. 二阶马尔可夫   —— 前两期号码集合到 next 期的共现转移频率
 *   5. 遗漏风险率     —— 假设间隔服从指数分布，遗漏越久条件风险越高
 *
 * 彩票是独立随机事件，模型只能刻画历史统计特征，不代表未来可预测。仅供娱乐参考。
 */

const FRONT_RANGE = 35;
const BACK_RANGE = 12;
const MODEL_WINDOW = 150;
const BACKTEST_ROUNDS = 50;
const TRAIN_WINDOW = MODEL_WINDOW;
const MIN_WEIGHT = 0.5;
const MAX_WEIGHT = 2;

/* ------------------------------------------------------------------ 工具 */

function ballsOf(draw, groupIndex) {
  return (draw?.groups?.[groupIndex]?.balls || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
}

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

/** 取分数最高的 count 个号码（分数归一化前的原始向量） */
function topIndices(scores, count) {
  return scores
    .map((score, index) => ({ score, index }))
    .filter((item) => item.index > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, count)
    .map((item) => item.index);
}

/* -------------------------------------------------------------- 五个模型 */

/** 1. 时变泊松：越近的开奖对速率 λ 贡献越大 */
function poissonScores(draws, range, groupIndex) {
  const window = Math.min(draws.length, MODEL_WINDOW);
  const picks = groupIndex === 0 ? 5 : 2;
  const rate = picks / range;
  const scores = new Array(range + 1).fill(0);
  let weightSum = 0;
  for (let i = 0; i < window; i += 1) {
    const w = 0.97 ** i;
    weightSum += w;
    for (const n of ballsOf(draws[i], groupIndex)) if (n <= range) scores[n] += w;
  }
  return scores.map((s, n) => (n > 0 && weightSum ? s / (weightSum * rate) : 0));
}

/** 2. 贝叶斯收缩：Beta(α, β) 先验的 posterior mean，小样本向基线收缩 */
function bayesScores(draws, range, groupIndex) {
  const window = Math.min(draws.length, MODEL_WINDOW);
  const picks = groupIndex === 0 ? 5 : 2;
  const p0 = picks / range;
  const alpha = 2;
  const beta = alpha * (1 - p0) / p0;
  const counts = new Array(range + 1).fill(0);
  for (let i = 0; i < window; i += 1) {
    for (const n of ballsOf(draws[i], groupIndex)) if (n <= range) counts[n] += 1;
  }
  return counts.map((c, n) => (n > 0 ? (alpha + c) / (alpha + beta + window) / p0 : 0));
}

/** 3. Holt 双指数平滑：level + trend 外推下一期出现倾向 */
function holtScores(draws, range, groupIndex) {
  const window = Math.min(draws.length, 100);
  if (!window) return new Array(range + 1).fill(0);
  const chronological = draws.slice(0, window).reverse();
  const alpha = 0.3;
  const betaTrend = 0.08;
  const scores = new Array(range + 1).fill(0);
  for (let n = 1; n <= range; n += 1) {
    let level = chronological[0] && ballsOf(chronological[0], groupIndex).includes(n) ? 1 : 0;
    let trend = 0;
    for (let i = 1; i < chronological.length; i += 1) {
      const observed = ballsOf(chronological[i], groupIndex).includes(n) ? 1 : 0;
      const previous = level;
      level = alpha * observed + (1 - alpha) * (level + trend);
      trend = betaTrend * (level - previous) + (1 - betaTrend) * trend;
    }
    scores[n] = Math.max(0, level + trend);
  }
  return scores;
}

/** 4. 二阶马尔可夫：前两期号码集合 → 下一期号码的共现转移频率 */
function markov2Scores(draws, range, groupIndex) {
  const stride = range + 1;
  const transitions = new Map();
  const window = Math.min(draws.length, 200);
  for (let i = window - 1; i >= 2; i -= 1) {
    const previous = new Set([
      ...ballsOf(draws[i], groupIndex),
      ...ballsOf(draws[i - 1], groupIndex),
    ]);
    const next = ballsOf(draws[i - 2], groupIndex);
    for (const p of previous) {
      for (const n of next) {
        if (p > range || n > range) continue;
        const key = p * stride + n;
        transitions.set(key, (transitions.get(key) || 0) + 1);
      }
    }
  }
  const latest = new Set([
    ...ballsOf(draws[0], groupIndex),
    ...ballsOf(draws[1] || draws[0], groupIndex),
  ]);
  const scores = new Array(range + 1).fill(0);
  for (let n = 1; n <= range; n += 1) {
    for (const p of latest) scores[n] += transitions.get(p * stride + n) || 0;
  }
  const maximum = Math.max(...scores) || 1;
  return scores.map((score) => score / maximum);
}

/** 5. 遗漏风险率：间隔服从指数分布时，遗漏越久条件风险越高（饱和处理） */
function hazardScores(draws, range, groupIndex) {
  const picks = groupIndex === 0 ? 5 : 2;
  const expected = range / picks;
  const omission = new Array(range + 1).fill(draws.length);
  for (let i = 0; i < draws.length; i += 1) {
    for (const n of ballsOf(draws[i], groupIndex)) {
      if (n <= range && omission[n] === draws.length) omission[n] = i;
    }
  }
  return omission.map((gap, n) => (n > 0 ? 1 - Math.exp(-gap / expected) : 0));
}

const MODELS = [
  { key: 'poisson', label: '时变泊松过程', fn: poissonScores, note: '指数衰减加权的号码出现速率' },
  { key: 'bayes', label: '贝叶斯收缩', fn: bayesScores, note: 'Beta 先验后验均值，小样本向均值收缩' },
  { key: 'holt', label: 'Holt 双指数平滑', fn: holtScores, note: '号码出现序列的 level + trend 外推' },
  { key: 'markov2', label: '二阶马尔可夫', fn: markov2Scores, note: '前两期号码集合到下一期的共现转移' },
  { key: 'hazard', label: '遗漏风险率', fn: hazardScores, note: '指数分布间隔下的条件遗漏风险' },
];

/* ------------------------------------------------------- 回测与权重融合 */

/** 滚动回测：用第 i 期之前的数据预测第 i 期，返回命中率 */
function backtestModel(fn, draws, range, groupIndex) {
  const picks = groupIndex === 0 ? 5 : 2;
  const rounds = Math.min(BACKTEST_ROUNDS, Math.max(0, draws.length - 35));
  if (rounds <= 0) return { rate: picks / range, hits: 0, total: 0 };
  let hits = 0;
  let total = 0;
  for (let i = 0; i < rounds; i += 1) {
    const train = draws.slice(i + 1, i + 1 + TRAIN_WINDOW);
    if (train.length < 30) break;
    const top = topIndices(fn(train, range, groupIndex), picks);
    const actual = ballsOf(draws[i], groupIndex);
    for (const n of top) if (actual.includes(n)) hits += 1;
    total += picks;
  }
  return { rate: total ? hits / total : picks / range, hits, total };
}

/** 各模型分数归一化到「均值 1」后按权重相加，得到融合分数 */
function fuseScores(models, weights, range) {
  const fused = new Array(range + 1).fill(0);
  for (let m = 0; m < models.length; m += 1) {
    const scores = models[m];
    const sum = scores.reduce((total, value) => total + value, 0) || 1;
    const scale = (range * weights[m]) / sum;
    for (let n = 1; n <= range; n += 1) fused[n] += scores[n] * scale;
  }
  return fused;
}

function weightedPick(scores, count, random, poolSize) {
  const ranked = scores
    .map((score, value) => ({ value, score }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.score - a.score || a.value - b.value);
  const pool = (poolSize ? ranked.slice(0, poolSize) : ranked).map((item) => ({
    value: item.value,
    // 2.5 次幂放大融合分数差异（原始分数区分度很小），让模型真正看好的号码占优；
    // 扰动只保留少量随机性，保证同一期号可复现、不同期号有变化。
    weight: Math.max(0.0001, item.score) ** 2.5 * (0.95 + random() * 0.1),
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

/* ------------------------------------------------------------------ 主入口 */

/** 从历史开奖分析五个模型；draws[0] 必须是最新一期 */
export function analyzeMath(draws) {
  const usable = (Array.isArray(draws) ? draws : []).filter((draw) => ballsOf(draw, 0).length === 5);
  if (usable.length < 40) throw new Error('历史开奖不足 40 期，无法做数学模型分析');

  const groups = [];
  for (const groupIndex of [0, 1]) {
    const range = groupIndex === 0 ? FRONT_RANGE : BACK_RANGE;
    const picks = groupIndex === 0 ? 5 : 2;
    const scores = MODELS.map((model) => model.fn(usable.slice(0, TRAIN_WINDOW), range, groupIndex));
    const tests = MODELS.map((model) => backtestModel(model.fn, usable, range, groupIndex));
    const baseline = picks / range;
    const lifts = tests.map((test) => test.rate / baseline);
    // 将短期回测的偏差向等权收缩，50 轮观测与 50 轮随机基准各占一半。
    const rawWeights = lifts.map((lift, i) => {
      const rounds = tests[i].total / picks;
      return Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, 1 + (lift - 1) * rounds / (rounds + 50)));
    });
    const sum = rawWeights.reduce((total, value) => total + value, 0) || 1;
    const weights = rawWeights.map((value) => value / sum);
    groups.push({
      range,
      picks,
      baseline,
      scores,
      tests,
      lifts,
      weights,
      fused: fuseScores(scores, weights, range),
    });
  }

  return {
    sampleSize: usable.length,
    backtestRounds: Math.min(BACKTEST_ROUNDS, Math.max(0, usable.length - 35)),
    models: MODELS.map((model, index) => ({
      key: model.key,
      label: model.label,
      note: model.note,
      frontRate: groups[0].tests[index].rate,
      backRate: groups[1].tests[index].rate,
      frontLift: groups[0].lifts[index],
      backLift: groups[1].lifts[index],
      frontWeight: groups[0].weights[index],
      backWeight: groups[1].weights[index],
      frontPicks: topIndices(groups[0].scores[index], 5),
      backPicks: topIndices(groups[1].scores[index], 2),
      frontHits: groups[0].tests[index].hits,
      frontTotal: groups[0].tests[index].total,
    })),
    front: groups[0],
    back: groups[1],
  };
}

/** 按融合分数抽一组号码 */
export function pickMathNumber(analysis, random) {
  // 前区从融合 Top12、后区从 Top6 里抽，兼顾「模型推测」与组内随机性
  const front = weightedPick(analysis.front.fused, 5, random, 12);
  const back = weightedPick(analysis.back.fused, 2, random, 6);
  const leaderIndex = analysis.models
    .map((model, index) => ({ index, weight: model.frontWeight }))
    .sort((a, b) => b.weight - a.weight)[0]?.index ?? 0;
  const leader = analysis.models[leaderIndex];
  return {
    front,
    back,
    leader: leader ? leader.label : null,
    topFront: topIndices(analysis.front.fused, 5),
    topBack: topIndices(analysis.back.fused, 2),
  };
}

/** 对外可序列化版本 */
export function toPublicMathPrediction(analysis, group, options = {}) {
  return {
    targetIssue: options.targetIssue ? String(options.targetIssue) : null,
    targetDrawAt: options.targetDrawAt || null,
    sampleSize: analysis.sampleSize,
    backtestRounds: analysis.backtestRounds,
    models: analysis.models.map((model) => ({
      key: model.key,
      label: model.label,
      note: model.note,
      frontRate: Number(model.frontRate.toFixed(4)),
      backRate: Number(model.backRate.toFixed(4)),
      baselineFront: Number(analysis.front.baseline.toFixed(4)),
      baselineBack: Number(analysis.back.baseline.toFixed(4)),
      frontLift: Number(model.frontLift.toFixed(3)),
      backLift: Number(model.backLift.toFixed(3)),
      frontWeight: Number(model.frontWeight.toFixed(4)),
      backWeight: Number(model.backWeight.toFixed(4)),
      frontPicks: model.frontPicks,
      backPicks: model.backPicks,
      frontHits: model.frontHits,
      frontTotal: model.frontTotal,
    })),
    numbers: group
      ? [
          {
            front: group.front,
            back: group.back,
            leader: group.leader,
            topFront: group.topFront,
            topBack: group.topBack,
          },
        ]
      : [],
    note: '五个数学模型各自用滚动回测评估，回测表现决定融合权重；模型只刻画历史统计特征，不代表未来可预测。仅供娱乐参考。',
  };
}

/** 一步到位：页面 / 快照用的模型集成报告 */
export function buildMathPrediction(draws, options = {}) {
  const analysis = analyzeMath(draws);
  const random = mulberry32(hashString(`${options.targetIssue || 'math'}|models`));
  const group = pickMathNumber(analysis, random);
  return toPublicMathPrediction(analysis, group, options);
}

/** 供 predict-engine 复用：稳定种子下的单组采样 */
export function mathPickForIssue(analysis, targetIssue) {
  const random = mulberry32(hashString(`${targetIssue}|math`));
  return pickMathNumber(analysis, random);
}

export const MATH_DESCRIPTION =
  '五个数学模型（时变泊松、贝叶斯收缩、Holt 双指数平滑、二阶马尔可夫、遗漏风险率）各自从历史开奖打分，' +
  '经滚动回测确定融合权重后采样出一组号码。';
