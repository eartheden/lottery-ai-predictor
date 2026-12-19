#!/usr/bin/env node
/**
 * 统计评估基础库（纯计算，前后端 / 测试共用）
 *
 * 彩票开奖是独立均匀随机事件：
 *   前区 5/35 命中数 ~ 超几何分布 Hypergeom(N=35, K=5, n=5)，均值 25/35=0.7143
 *   后区 2/12 命中数 ~ 超几何分布 Hypergeom(N=12, K=2, n=2)，均值 4/12=0.3333
 * 任何策略的命中数都必须相对这两个解析基线做显著性检验，
 * 否则「最近几期命中偏高」全是样本噪声，不可当作规律。
 */

export const DLT = {
  front: { range: 35, drawn: 5, picked: 5 },
  back: { range: 12, drawn: 2, picked: 2 },
};

export const DLT_TIERS = {
  '5+2': '一等奖',
  '5+1': '二等奖',
  '5+0': '三等奖',
  '4+2': '三等奖',
  '4+1': '四等奖',
  '4+0': '五等奖',
  '3+2': '五等奖',
  '3+1': '六等奖',
  '2+2': '六等奖',
  '3+0': '七等奖',
  '2+1': '七等奖',
  '1+2': '七等奖',
  '0+2': '七等奖',
};

/** 超几何分布的一阶矩（均值）与二阶中心矩（方差） */
export function hypergeomMoments(N, K, n) {
  const mean = (n * K) / N;
  const variance = n * (K / N) * (1 - K / N) * ((N - n) / (N - 1));
  return { mean, variance };
}

/** 标准正态分布双尾 p 值（Abramowitz-Stegun 7.1.26 erf 近似，误差 < 1e-7） */
export function normalTwoSidedP(z) {
  if (!Number.isFinite(z)) return 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-x * x);
  return Math.min(1, Math.max(0, 1 - erf));
}

/**
 * 对一组号码选择的命中总数做相对随机基线的 z 检验。
 * @param {number} hits 总命中球数
 * @param {number} picks 选择的组（注）数
 * @param {{range:number, drawn:number, picked:number}} zone
 */
export function hitSignificance(hits, picks, zone) {
  if (!(picks > 0)) return { mean: zone.picked * zone.drawn / zone.range, z: 0, pValue: 1 };
  const { mean, variance } = hypergeomMoments(zone.range, zone.drawn, zone.picked);
  const observed = hits / picks;
  const standardError = Math.sqrt(variance / picks);
  const z = standardError > 0 ? (observed - mean) / standardError : 0;
  return {
    mean,
    observed,
    lift: mean > 0 ? observed / mean : 1,
    z,
    pValue: normalTwoSidedP(z),
  };
}

/** 概率分布（带前导 0 占位）的二元 log-loss / Brier，越大越差 */
export function logLossOfProbs(probs, actual, range) {
  if (!actual?.length) return 0;
  let total = 0;
  for (const n of actual) {
    const p = Math.max(1e-12, probs[n] || 0);
    total -= Math.log(p);
  }
  return total / actual.length;
}

export function brierOfProbs(probs, actual, range) {
  const hit = new Set(actual);
  let total = 0;
  for (let n = 1; n <= range; n += 1) {
    const y = hit.has(n) ? 1 : 0;
    const diff = (probs[n] || 0) - y;
    total += diff * diff;
  }
  return total / range;
}

export function uniformLogLoss(range) {
  return Math.log(range);
}

/** 归一化相对分数（几何平均 1）→ 带温度 beta 的 softmax 概率，索引 0 不使用 */
export function logRatioProbs(scores, range, beta = 1) {
  const logRatios = new Array(range + 1).fill(0);
  let sum = 0;
  for (let n = 1; n <= range; n += 1) sum += Math.max(1e-9, Number(scores[n]) || 0);
  const mean = sum / range || 1;
  for (let n = 1; n <= range; n += 1) {
    logRatios[n] = Math.log(Math.max(1e-9, Number(scores[n]) || 0) / mean);
  }
  return logRatioToProbs(logRatios, range, beta);
}

export function logRatioToProbs(logRatios, range, beta = 1) {
  if (!(beta > 0)) {
    const uniform = new Array(range + 1).fill(0);
    for (let n = 1; n <= range; n += 1) uniform[n] = 1 / range;
    return uniform;
  }
  let max = -Infinity;
  for (let n = 1; n <= range; n += 1) max = Math.max(max, beta * logRatios[n]);
  const probs = new Array(range + 1).fill(0);
  let total = 0;
  for (let n = 1; n <= range; n += 1) {
    const w = Math.exp(beta * logRatios[n] - max);
    probs[n] = w;
    total += w;
  }
  for (let n = 1; n <= range; n += 1) probs[n] /= total;
  return probs;
}

/** 按权重无放回抽 count 个，返回升序数组 */
export function weightedSampleWithoutReplacement(weights, range, count, random) {
  const pool = [];
  for (let n = 1; n <= range; n += 1) {
    pool.push({ value: n, weight: Math.max(1e-9, Number(weights[n]) || 0) });
  }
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

export function tierOf(frontHits, backHits) {
  return DLT_TIERS[`${frontHits}+${backHits}`] || null;
}
