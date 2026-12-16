#!/usr/bin/env node
/**
 * 第五组 · 数学模型集成引擎 v2（不依赖任何外部预测方案，模型自行设计）
 *
 * 五个候选模型：
 *   1. 时变泊松过程   —— 指数衰减加权的号码出现速率
 *   2. 贝叶斯收缩     —— Beta 先验 + 观测后验，小样本向均值拉回
 *   3. Holt 双指数平滑 —— 观测序列 level + trend 外推
 *   4. 二阶马尔可夫   —— 前两期号码集合到 next 期的共现转移
 *   5. 遗漏风险率     —— 指数分布间隔下的条件遗漏风险
 *
 * v2 改进（针对 v1 的三个问题）：
 *   1. 权重不再看「Top 命中率」（噪声极大），改用严格适当评分规则 log-loss：
 *      每个模型输出概率分布，滚动回测累计其对均匀随机基线（ln range）的对数似然增益，
 *      增益向 0 收缩后做指数加权融合（Bayesian/hedge 式模型平均）。
 *   2. 每个模型带温度参数 β（β=0 即退化为均匀随机），β 只用「之前各轮」的累计 log-loss
 *      在线选择（expanding window），没有真实边际的模型会被自动压回均匀分布，避免过度自信。
 *   3. 采样直接使用融合概率分布（全号码池）而不是「Top12 × 任意 2.5 次幂」，概率语义清晰。
 *
 * 彩票是独立随机事件，模型只能刻画历史统计特征，不代表未来可预测。仅供娱乐参考。
 */
import {
  DLT,
  logLossOfProbs,
  brierOfProbs,
  logRatioProbs,
  logRatioToProbs,
  weightedSampleWithoutReplacement,
} from './metrics.mjs';

const FRONT_RANGE = DLT.front.range;
const BACK_RANGE = DLT.back.range;
const MODEL_WINDOW = 150;
const BACKTEST_ROUNDS = 50;
const TRAIN_WINDOW = MODEL_WINDOW;
// 温度网格：β=0 时分布退化为均匀（不做任何预测），正数越大越相信模型排序
const BETAS = [0, 0.25, 0.5, 1, 2];
const WEIGHT_SCALE = 0.35;
const WEIGHT_PRIOR_ROUNDS = 100;

/* ------------------------------------------------------------------ 工具 */

function ballsOf(draw, groupIndex) {
  return (draw?.groups?.[groupIndex]?.balls || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
}

// 并列（如均匀分布）时用号码哈希打散，避免总是显示 01 02 03 04 05 造成「模型推荐」的错觉
function tieKey(value) {
  return ((Math.imul(value, 2654435761) >>> 0) / 4294967296);
}

function topByProbs(probs, count) {
  return probs
    .map((prob, value) => ({ prob, value }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.prob - a.prob || tieKey(a.value) - tieKey(b.value))
    .slice(0, count)
    .map((item) => item.value);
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

/* ------------------------------------------------- 概率化与滚动回测（在线校准） */

/** 把某模型某轮的原始分数转为相对均值的对数比，供不同温度复用 */
function toLogRatios(scores, range) {
  let sum = 0;
  for (let n = 1; n <= range; n += 1) sum += Math.max(1e-9, Number(scores[n]) || 0);
  const mean = sum / range || 1;
  const logRatios = new Array(range + 1).fill(0);
  for (let n = 1; n <= range; n += 1) {
    logRatios[n] = Math.log(Math.max(1e-9, Number(scores[n]) || 0) / mean);
  }
  return logRatios;
}

/**
 * 严格 walk-forward：第 i 轮只用 i 之前的数据训练模型，
 * 温度 β 也只用第 i 轮之前的累计 log-loss 选（首个平局回退到 β=0 均匀），
 * 再在当期开奖上记分。这样「事后挑温度/挑模型」的过拟合被排除。
 */
function walkForwardModel(fn, draws, range, groupIndex) {
  const picks = groupIndex === 0 ? 5 : 2;
  const baselineRate = picks / range;
  const uniformLoss = Math.log(range);
  const rounds = Math.min(BACKTEST_ROUNDS, Math.max(0, draws.length - 35));
  const betaLosses = BETAS.map(() => 0);
  let chosenLoss = 0;
  let uniformTotal = 0;
  let brierSum = 0;
  let hits = 0;
  let total = 0;
  let done = 0;

  for (let i = 0; i < rounds; i += 1) {
    const train = draws.slice(i + 1, i + 1 + TRAIN_WINDOW);
    if (train.length < 30) break;
    const actual = ballsOf(draws[i], groupIndex);
    const logRatios = toLogRatios(fn(train, range, groupIndex), range);

    // 只用此前累计 log-loss 选温度；并列时偏向更小 β（更保守）
    let bestIndex = 0;
    let bestLoss = Infinity;
    for (let b = 0; b < BETAS.length; b += 1) {
      if (betaLosses[b] < bestLoss - 1e-12) {
        bestLoss = betaLosses[b];
        bestIndex = b;
      }
    }

    const chosenProbs = logRatioToProbs(logRatios, range, BETAS[bestIndex]);
    chosenLoss += logLossOfProbs(chosenProbs, actual, range);
    uniformTotal += uniformLoss;
    brierSum += brierOfProbs(chosenProbs, actual, range);

    // 为下一轮更新所有候选温度的累计损失
    for (let b = 0; b < BETAS.length; b += 1) {
      const probs = logRatioToProbs(logRatios, range, BETAS[b]);
      betaLosses[b] += logLossOfProbs(probs, actual, range);
    }

    const top = topByProbs(chosenProbs, picks);
    for (const n of top) if (actual.includes(n)) hits += 1;
    total += picks;
    done += 1;
  }

  // 最终给下一期用的温度：只有累计损失明显低于均匀（β=0）才升高温度，否则保守回到均匀
  let finalBetaIndex = 0;
  const margin = done * 0.003;
  for (let b = 1; b < BETAS.length; b += 1) {
    if (betaLosses[b] < betaLosses[0] - margin && betaLosses[b] < betaLosses[finalBetaIndex] - 1e-12) {
      finalBetaIndex = b;
    }
  }
  const finalBeta = BETAS[finalBetaIndex];
  const totalGain = uniformTotal - chosenLoss; // 正 = 优于均匀随机
  const roundsDone = done;

  return {
    rounds: roundsDone,
    hits,
    total,
    rate: total ? hits / total : baselineRate,
    lift: total ? (hits / total) / baselineRate : 1,
    logLoss: roundsDone ? chosenLoss / roundsDone : uniformLoss,
    uniformLogLoss: uniformLoss,
    brier: roundsDone ? brierSum / roundsDone : 0,
    skill: roundsDone ? totalGain / roundsDone : 0,
    finalBeta,
    betaLosses: betaLosses.map((value) => (roundsDone ? value / roundsDone : uniformLoss)),
    // 证据总量决定权重，向先验轮数收缩（(rounds + 100) 与 log-loss 增益同单位）
    weightEvidence: totalGain,
  };
}

/** 各模型概率分布按权重线性融合；权重由 log-loss 证据决定，无证据时等权 */
function fuseProbabilities(modelProbs, weights, range) {
  const fused = new Array(range + 1).fill(0);
  for (let m = 0; m < modelProbs.length; m += 1) {
    const w = weights[m];
    if (!(w > 0)) continue;
    for (let n = 1; n <= range; n += 1) {
      fused[n] += modelProbs[m][n] * w;
    }
  }
  let total = 0;
  for (let n = 1; n <= range; n += 1) total += fused[n];
  for (let n = 1; n <= range; n += 1) fused[n] = total ? fused[n] / total : 1 / range;
  return fused;
}

/* ------------------------------------------------------------------ 主入口 */

/** 从历史开奖分析五个模型；draws[0] 必须是最新一期 */
export function analyzeMath(draws) {
  const usable = (Array.isArray(draws) ? draws : []).filter((draw) => ballsOf(draw, 0).length === 5);
  if (usable.length < 40) throw new Error('历史开奖不足 40 期，无法做数学模型分析');

  const groups = [];
  const summaries = [[], []];

  for (const groupIndex of [0, 1]) {
    const range = groupIndex === 0 ? FRONT_RANGE : BACK_RANGE;
    const picks = groupIndex === 0 ? 5 : 2;
    const baseline = picks / range;
    const train = usable.slice(0, TRAIN_WINDOW);

    const tests = MODELS.map((model) => walkForwardModel(model.fn, usable, range, groupIndex));
    const logs = tests.map((test) => Math.max(-WEIGHT_SCALE * (test.rounds + WEIGHT_PRIOR_ROUNDS),
      Math.min(WEIGHT_SCALE * (test.rounds + WEIGHT_PRIOR_ROUNDS), test.weightEvidence || 0)));
    // 指数权重：log-loss 总增益越大权重越高，无增益 ≈ 等权；并做下限避免某模型被完全清零
    const rawWeights = logs.map((gain) => Math.exp(gain / ((tests[0]?.rounds || 0) + WEIGHT_PRIOR_ROUNDS)));
    const weightSum = rawWeights.reduce((sum, value) => sum + value, 0) || 1;
    const weights = rawWeights.map((value) => value / weightSum);

    // 下一期的概率分布：用全量历史重算每个模型的分数，套上各自选定的温度
    const probs = MODELS.map((model, index) => {
      const scores = model.fn(train, range, groupIndex);
      return logRatioProbs(scores, range, tests[index].finalBeta);
    });
    const fused = fuseProbabilities(probs, weights, range);

    const summary = MODELS.map((model, index) => ({
      key: model.key,
      label: model.label,
      note: model.note,
      rate: tests[index].rate,
      lift: tests[index].lift,
      logLoss: tests[index].logLoss,
      uniformLogLoss: tests[index].uniformLogLoss,
      brier: tests[index].brier,
      skill: tests[index].skill,
      beta: tests[index].finalBeta,
      weight: weights[index],
      picks: topByProbs(probs[index], picks),
      hits: tests[index].hits,
      total: tests[index].total,
    }));
    summaries[groupIndex] = summary;
    groups.push({ range, picks, baseline, scores: probs, tests, lifts: tests.map((t) => t.lift), weights, fused });
  }

  return {
    sampleSize: usable.length,
    backtestRounds: groups[0].tests[0]?.rounds || 0,
    uniformFrontLogLoss: Math.log(FRONT_RANGE),
    uniformBackLogLoss: Math.log(BACK_RANGE),
    models: MODELS.map((model, index) => ({
      key: model.key,
      label: model.label,
      note: model.note,
      frontRate: summaries[0][index].rate,
      backRate: summaries[1][index].rate,
      frontLift: summaries[0][index].lift,
      backLift: summaries[1][index].lift,
      frontWeight: summaries[0][index].weight,
      backWeight: summaries[1][index].weight,
      frontBeta: summaries[0][index].beta,
      backBeta: summaries[1][index].beta,
      frontLogLoss: summaries[0][index].logLoss,
      backLogLoss: summaries[1][index].logLoss,
      frontBrier: summaries[0][index].brier,
      backBrier: summaries[1][index].brier,
      frontSkill: summaries[0][index].skill,
      backSkill: summaries[1][index].skill,
      frontPicks: summaries[0][index].picks,
      backPicks: summaries[1][index].picks,
      frontHits: summaries[0][index].hits,
      frontTotal: summaries[0][index].total,
    })),
    front: groups[0],
    back: groups[1],
  };
}

/** 按融合概率分布无放回抽一组号码 */
export function pickMathNumber(analysis, random) {
  const front = weightedSampleWithoutReplacement(analysis.front.fused, analysis.front.range, 5, random);
  const back = weightedSampleWithoutReplacement(analysis.back.fused, analysis.back.range, 2, random);
  const leaderIndex = analysis.models
    .map((model, index) => ({ index, weight: model.frontWeight }))
    .sort((a, b) => b.weight - a.weight)[0]?.index ?? 0;
  const leader = analysis.models[leaderIndex];
  return {
    front,
    back,
    leader: leader ? leader.label : null,
    topFront: topByProbs(analysis.front.fused, 5),
    topBack: topByProbs(analysis.back.fused, 2),
  };
}

/** 对外可序列化版本 */
export function toPublicMathPrediction(analysis, group, options = {}) {
  const round = (value, digits = 4) => Number(Number(value || 0).toFixed(digits));
  return {
    targetIssue: options.targetIssue ? String(options.targetIssue) : null,
    targetDrawAt: options.targetDrawAt || null,
    sampleSize: analysis.sampleSize,
    backtestRounds: analysis.backtestRounds,
    baselineFrontLogLoss: round(analysis.uniformFrontLogLoss),
    baselineBackLogLoss: round(analysis.uniformBackLogLoss),
    models: analysis.models.map((model) => ({
      key: model.key,
      label: model.label,
      note: model.note,
      frontRate: round(model.frontRate),
      backRate: round(model.backRate),
      baselineFront: analysis.front.baseline,
      baselineBack: analysis.back.baseline,
      frontLift: round(model.frontLift, 3),
      backLift: round(model.backLift, 3),
      frontWeight: round(model.frontWeight),
      backWeight: round(model.backWeight),
      frontBeta: model.frontBeta,
      backBeta: model.backBeta,
      frontLogLoss: round(model.frontLogLoss),
      backLogLoss: round(model.backLogLoss),
      frontBrier: round(model.frontBrier),
      backBrier: round(model.backBrier),
      frontSkill: round(model.frontSkill),
      backSkill: round(model.backSkill),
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
    note: '五个数学模型各自输出概率分布，滚动回测用 log-loss 评估并在线选择温度（β=0 退化为均匀随机）与融合权重；模型只刻画历史统计特征，不代表未来可预测。仅供娱乐参考。',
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
  '五个数学模型（时变泊松、贝叶斯收缩、Holt 双指数平滑、二阶马尔可夫、遗漏风险率）各自输出概率分布，' +
  '用滚动 log-loss 与该模型自身温度的在线校准做加权融合后采样出一组号码。';

/* ------------------------------------------------------------------ 复用工具 */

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
