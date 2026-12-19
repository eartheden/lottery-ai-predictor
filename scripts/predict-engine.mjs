#!/usr/bin/env node
/**
 * 中奖分析 + 自动预测引擎（纯计算，浏览器与 Node 都可复用）
 *
 * 输入：已结算的历史预测批次 + 近期开奖记录
 * 输出：各策略的中奖分析、动态权重、下一期自动生成的 5 组号码
 *
 * 设计要点（v3.6）：
 * 1. 每种策略固定 1 组，5 种策略正好 5 组：1 组历史精算 + 4 组最早版本经典算法；
 *    - 历史精算（math）：五种数学模型融合 + log-loss 温度校准（见 math-engine.mjs）；
 *    - 宇宙通识常量（cosmos）：11 个数学/物理常量小数位映射 + 斐波那契与素数加权；
 *    - 混沌动力学（chaos）：Logistic 映射轨迹落桶频率采样；
 *    - AI 多维集成（ai）：近 10 期热度、马尔可夫、邻号、混沌、宇宙常量加权；
 *    - 马尔可夫链（markov）：相邻两期号码转移矩阵，从上一期号码出发加权采样；
 *    - 中奖分析保留对超几何随机基线的 z 检验与多重比较显著性标记；
 * 2. 中奖分析只统计已结算批次，按时间衰减，命中率先平滑再和整体基线比较；
 * 3. 随机源由「目标期号 + 策略列表」决定，同一期号重复构建不会换号。
 */
import { analyzeMath, mathPickForIssue } from './math-engine.mjs';
import { DLT, hitSignificance } from './metrics.mjs';

export const SEED_VERSION = 'v3.6';
// 经典四组的算法及随机序列保持不变。
const CLASSIC_SEED = 'v3.5';

export const METHODS = [
  { key: 'math', label: '历史精算', short: '精算', color: 'indigo' },
  { key: 'cosmos', label: '宇宙通识常量', short: '宇宙', color: 'violet' },
  { key: 'chaos', label: '混沌动力学', short: '混沌', color: 'orange' },
  { key: 'ai', label: 'AI 多维集成', short: 'AI', color: 'teal' },
  { key: 'markov', label: '马尔可夫链', short: '链式', color: 'green' },
];

export const METHOD_KEYS = new Set(METHODS.map((item) => item.key));
export const PICK_COUNT = METHODS.length;

const METHOD_MAP = new Map(METHODS.map((item) => [item.key, item]));
const MIN_WEIGHT = 0.08;
const ANALYSIS_WINDOW = 30;
const DECAY_DAYS = 45;

export function methodLabel(key) {
  return METHOD_MAP.get(key)?.label || '号码';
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

function sampleUniform(random, min, max, count) {
  const pool = [];
  for (let n = min; n <= max; n += 1) pool.push(n);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count).sort((a, b) => a - b);
}

function weightedSample(items, count, weightFn, random) {
  const pool = items.map((item) => ({
    value: item.value,
    weight: Math.max(0.0001, weightFn(item) * (0.65 + random() * 0.7)),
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

function computeFeatures(front, back) {
  const sum = front.reduce((total, n) => total + n, 0);
  const odd = front.filter((n) => n % 2 === 1).length;
  const big = front.filter((n) => n >= 18).length;
  const zones = [0, 0, 0, 0, 0];
  for (const n of front) {
    if (n <= 7) zones[0] += 1;
    else if (n <= 14) zones[1] += 1;
    else if (n <= 21) zones[2] += 1;
    else if (n <= 28) zones[3] += 1;
    else zones[4] += 1;
  }
  return {
    sum,
    span: Math.max(...front) - Math.min(...front),
    odd,
    big,
    zones,
    structure: `${odd}奇${5 - odd}偶 · ${big}大${5 - big}小`,
    backSum: back.reduce((total, n) => total + n, 0),
  };
}

/* ============================================================
   中奖分析：已结算批次 → 各策略命中表现 → 动态权重
   ============================================================ */

function smoothRate(hits, count, baseline, strength = 4) {
  return (hits + baseline * strength) / (count + strength);
}

export function buildWinAnalysis(batches, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const window = Number(options.window) || ANALYSIS_WINDOW;
  const settled = (Array.isArray(batches) ? batches : [])
    .filter((batch) => batch?.status === 'settled' && Array.isArray(batch.results))
    .sort(
      (a, b) =>
        Date.parse(b.settledAt || b.createdAt || 0) - Date.parse(a.settledAt || a.createdAt || 0),
    )
    .slice(0, window);

  const aggregate = new Map(
    METHODS.map((method) => [
      method.key,
      { key: method.key, picks: 0, frontHits: 0, backHits: 0, wins: 0, decayedPicks: 0, decayedFront: 0, decayedBack: 0, decayedWins: 0 },
    ]),
  );
  let totalPicks = 0;
  let totalFront = 0;
  let totalBack = 0;
  let totalWins = 0;

  for (const batch of settled) {
    const stamp = Date.parse(batch.settledAt || batch.createdAt || 0);
    const ageDays = Number.isFinite(stamp) ? Math.max(0, (now.getTime() - stamp) / 86400000) : 0;
    const decay = Math.max(0.15, Math.exp(-ageDays / DECAY_DAYS));
    for (const pick of batch.results) {
      if (!pick || !METHOD_KEYS.has(pick.method)) continue; // 历史 birthday 批次不参与新权重
      const item = aggregate.get(pick.method);
      const frontHits = Number(pick.frontHits) || 0;
      const backHits = Number(pick.backHits) || 0;
      const win = pick.tier ? 1 : 0;
      item.picks += 1;
      item.frontHits += frontHits;
      item.backHits += backHits;
      item.wins += win;
      item.decayedPicks += decay;
      item.decayedFront += frontHits * decay;
      item.decayedBack += backHits * decay;
      item.decayedWins += win * decay;
      totalPicks += 1;
      totalFront += frontHits;
      totalBack += backHits;
      totalWins += win;
    }
  }

  const baseline = {
    frontRate: totalPicks ? totalFront / (totalPicks * 5) : 5 / 35,
    backRate: totalPicks ? totalBack / (totalPicks * 2) : 2 / 12,
    winRate: totalPicks ? totalWins / totalPicks : 0.16,
  };
  const safeBase = {
    frontRate: Math.max(0.04, baseline.frontRate),
    backRate: Math.max(0.04, baseline.backRate),
    winRate: Math.max(0.01, baseline.winRate),
  };

  const methods = METHODS.map((meta) => {
    const item = aggregate.get(meta.key);
    const frontRate = item.picks ? item.frontHits / (item.picks * 5) : 0;
    const backRate = item.picks ? item.backHits / (item.picks * 2) : 0;
    const winRate = item.picks ? item.wins / item.picks : 0;
    const frontSig = hitSignificance(item.frontHits, item.picks, DLT.front);
    const backSig = hitSignificance(item.backHits, item.picks, DLT.back);
    // 5 个策略 × 2 个区域
    const significant =
      item.picks >= 20 &&
      (frontSig.pValue < 0.05 / (2 * METHODS.length) || backSig.pValue < 0.05 / (2 * METHODS.length));
    const frontSmooth = smoothRate(item.decayedFront, item.decayedPicks * 5, safeBase.frontRate);
    const backSmooth = smoothRate(item.decayedBack, item.decayedPicks * 2, safeBase.backRate);
    const winSmooth = smoothRate(item.decayedWins, item.decayedPicks, safeBase.winRate);
    const score = Math.min(
      2.5,
      Math.max(
        0.3,
        0.5 * (frontSmooth / safeBase.frontRate) +
          0.3 * (backSmooth / safeBase.backRate) +
          0.2 * (winSmooth / safeBase.winRate),
      ),
    );
    return {
      key: meta.key,
      label: meta.label,
      short: meta.short,
      color: meta.color,
      picks: item.picks,
      frontHits: item.frontHits,
      backHits: item.backHits,
      wins: item.wins,
      frontRate: Number(frontRate.toFixed(4)),
      backRate: Number(backRate.toFixed(4)),
      winRate: Number(winRate.toFixed(4)),
      frontLift: Number(frontSig.lift.toFixed(3)),
      backLift: Number(backSig.lift.toFixed(3)),
      frontZ: Number(frontSig.z.toFixed(2)),
      backZ: Number(backSig.z.toFixed(2)),
      frontP: Number(frontSig.pValue.toFixed(4)),
      backP: Number(backSig.pValue.toFixed(4)),
      sufficient: item.picks >= 20,
      significant,
      score: Number(score.toFixed(4)),
      weight: 0,
    };
  });

  // 权重只做展示：小样本时向等权收缩（picks/(picks+30)），避免几期就大幅摆动
  const raw = methods.map((item, index) => {
    if (!item.picks) return 0.7;
    const shrink = item.picks / (item.picks + 30);
    return Math.max(0.35, item.score) ** (1.2 * shrink + 0.3 * (1 - shrink));
  });
  const rawSum = raw.reduce((sum, value) => sum + value, 0) || 1;
  const withFloor = raw.map((value) => Math.max(MIN_WEIGHT, value / rawSum));
  const floorSum = withFloor.reduce((sum, value) => sum + value, 0);
  methods.forEach((item, index) => {
    item.weight = Number((withFloor[index] / floorSum).toFixed(4));
  });

  return {
    generatedAt: now.toISOString(),
    window,
    settledBatches: settled.length,
    totalPicks,
    baseline: {
      frontRate: Number(baseline.frontRate.toFixed(4)),
      backRate: Number(baseline.backRate.toFixed(4)),
      winRate: Number(baseline.winRate.toFixed(4)),
    },
    methods,
    weights: Object.fromEntries(methods.map((item) => [item.key, item.weight])),
    significantCount: methods.filter((item) => item.significant).length,
    note: totalPicks
      ? methods.some((item) => item.significant)
        ? `基于最近 ${settled.length} 期已结算预测（共 ${totalPicks} 注）；有策略命中显著偏离随机基线（Bonferroni 校正，仍不代表未来可预测）`
        : `基于最近 ${settled.length} 期已结算预测（共 ${totalPicks} 注）；样本下各策略命中与随机基线无显著差异`
      : '暂无已结算预测，先按均等权重生成',
  };
}

/** 下一期是否已有待开奖批次；有则不重复生成 */
export function needsAutoBatch(batches, nextIssue) {
  return !(Array.isArray(batches) ? batches : []).some(
    (batch) => batch?.status === 'pending' && String(batch.targetIssue) === String(nextIssue),
  );
}

/**
 * 按权重分配组数（最大余数法）。自动批次已改为「每策略固定 1 组」，
 * 此函数仅保留给外部按权重分配的场景，不再参与 generatePredictionBatch。
 */
export function allocateByWeight(weights, count = PICK_COUNT) {
  const entries = METHODS.map((meta) => ({
    key: meta.key,
    exact: (Number(weights?.[meta.key]) || 0) * count,
  }));
  const allocation = entries.map((item) => ({ key: item.key, count: Math.floor(item.exact), rest: item.exact - Math.floor(item.exact) }));
  let left = count - allocation.reduce((sum, item) => sum + item.count, 0);
  const ranked = [...allocation].sort((a, b) => b.rest - a.rest || METHODS.findIndex((m) => m.key === a.key) - METHODS.findIndex((m) => m.key === b.key));
  for (let i = 0; left > 0; i += 1, left -= 1) {
    const target = ranked[i % ranked.length];
    const slot = allocation.find((item) => item.key === target.key);
    if (slot) slot.count += 1;
  }
  return allocation.filter((item) => item.count > 0);
}

/* ============================================================
   趣味方法：宇宙通识常量 / 混沌动力学 / AI 多维集成
   均基于目标期号 + 历史数据用固定随机种子生成，同期可复现
   ============================================================ */

// 宇宙通识常量库：圆周率、自然常数、黄金分割、√2、精细结构常数、
// 光速、普朗克常数、阿伏伽德罗常数、万有引力常数、玻尔兹曼常数、元电荷
const UNIVERSAL_CONSTANTS = [
  { name: 'π', digits: '31415926535897932384626433832795028841971693993751058209749445923078164062862089986280348253421170679821480865132823066470938446095505822317253594081284811174502841027019385211055596446229489549303819644288109756659334461284756482337867831652712019091456485669234603345' },
  { name: 'e', digits: '27182818284590452353602874713526624977572470936999595749669676277240766303535475945713821785251664274274663919320030599218174135966290435729003342952605956307381323286279434907632338298807531952510190115738341879307021540891499348841675092447614606680822' },
  { name: 'φ', digits: '16180339887498948482045868343656381177203091798057628621354486227052604628189024497072072041893911374847540880753868917521266338622235369317931800607667263544333890865959395829056383226613199282902678806752087668925017116962070322104321626954862629631361' },
  { name: '√2', digits: '14142135623730950488016887242096980785696718753769480731766797387994835492414813996884313426642979858232728143692231652528892314850830767879082305568142479454107856328463227345719974496247548182435825964300946204775475891489319501379864211264877795714969' },
  { name: 'α⁻¹', digits: '137035999084' },
  { name: 'c', digits: '299792458' },
  { name: 'h', digits: '662607015' },
  { name: 'Nₐ', digits: '602214076' },
  { name: 'G', digits: '667430' },
  { name: 'k_B', digits: '1380649' },
  { name: 'qₑ', digits: '1602176634' },
];
const FIB_SET = new Set([1, 2, 3, 5, 8, 13, 21, 34]);
const PRIME_SET = new Set([2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31]);

function isPlausible(front) {
  const sum = front.reduce((total, n) => total + n, 0);
  const odd = front.filter((n) => n % 2 === 1).length;
  const big = front.filter((n) => n >= 18).length;
  return sum >= 45 && sum <= 145 && odd >= 1 && odd <= 4 && big >= 1 && big <= 4;
}

function constantScoreFor(range, offsetBase, salt) {
  const scores = [];
  for (let n = 1; n <= range; n += 1) {
    let total = 0;
    for (let c = 0; c < UNIVERSAL_CONSTANTS.length; c += 1) {
      const stream = UNIVERSAL_CONSTANTS[c].digits;
      const pos = (offsetBase + n * 7 + c * 13 + salt * 29) % stream.length;
      total += Number(stream[pos]) / 9;
    }
    scores.push({ value: n, score: total / UNIVERSAL_CONSTANTS.length });
  }
  return scores;
}

function chaosScoreFor(range, x0, r) {
  let x = x0;
  if (!Number.isFinite(x) || x <= 0 || x >= 1) x = 0.6180339887;
  const buckets = new Map();
  for (let i = 0; i < 720; i += 1) {
    x = r * x * (1 - x);
    if (x <= 0 || x >= 1 || !Number.isFinite(x)) {
      x = (x * 7919 + 0.123456) % 1;
      if (x <= 0) x = 0.4142135623;
    }
    const v = Math.min(range, 1 + Math.floor(x * range));
    buckets.set(v, (buckets.get(v) || 0) + 1);
  }
  const maxCount = Math.max(...buckets.values());
  const scores = [];
  for (let n = 1; n <= range; n += 1) {
    scores.push({ value: n, score: (buckets.get(n) || 0) / maxCount });
  }
  return scores;
}

function normalizeScoreList(scores) {
  const max = Math.max(...scores.map((item) => item.score)) || 1;
  return scores.map((item) => ({ value: item.value, score: item.score / max }));
}

function ballsOf(draw, groupIndex) {
  return (draw?.groups?.[groupIndex]?.balls || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
}

function latestDrawNumbers(draws) {
  const draw = draws?.[0];
  if (!draw) return { front: [], back: [] };
  return { front: ballsOf(draw, 0), back: ballsOf(draw, 1) };
}

// 相邻两期转移：上一期开 n → 下一期出现 m 的次数
function markovTransitions(draws) {
  const front = new Map();
  const back = new Map();
  for (let i = draws.length - 1; i > 0; i -= 1) {
    const prevF = ballsOf(draws[i], 0);
    const nextF = ballsOf(draws[i - 1], 0);
    for (const p of prevF) {
      for (const m of nextF) {
        if (!front.has(p)) front.set(p, new Map());
        const row = front.get(p);
        row.set(m, (row.get(m) || 0) + 1);
      }
    }
    const prevB = ballsOf(draws[i], 1);
    const nextB = ballsOf(draws[i - 1], 1);
    for (const p of prevB) {
      for (const m of nextB) {
        if (!back.has(p)) back.set(p, new Map());
        const row = back.get(p);
        row.set(m, (row.get(m) || 0) + 1);
      }
    }
  }
  return { front, back };
}

function buildAiDimensions(draws, issueBase, salt) {
  const last = latestDrawNumbers(draws);
  const x0 = ((last.front.reduce((total, n) => total + n, 0) + issueBase * 7) % 1000) / 1000 + 0.05;

  const recent = new Map();
  for (const draw of draws.slice(0, 10)) {
    for (const n of ballsOf(draw, 0)) recent.set(n, (recent.get(n) || 0) + 1);
  }

  const { front: transF, back: transB } = markovTransitions(draws);
  const markovScore = [];
  for (let n = 1; n <= 35; n += 1) {
    let total = 0;
    for (const p of last.front) total += transF.get(p)?.get(n) || 0;
    markovScore.push({ value: n, score: total });
  }

  const neighborScore = [];
  for (let n = 1; n <= 35; n += 1) {
    let total = 0;
    for (const p of last.front) {
      const gap = Math.abs(n - p);
      if (gap === 1) total += 1;
      else if (gap === 2) total += 0.45;
    }
    neighborScore.push({ value: n, score: total });
  }

  const dimsFront = {
    '近10期热度': normalizeScoreList(
      Array.from({ length: 35 }, (_, i) => ({ value: i + 1, score: recent.get(i + 1) || 0 })),
    ),
    '马尔可夫转移': normalizeScoreList(markovScore),
    '邻号引力': normalizeScoreList(neighborScore),
    '混沌轨迹': normalizeScoreList(chaosScoreFor(35, x0, 3.987)),
    '宇宙常量': normalizeScoreList(constantScoreFor(35, issueBase * 11, salt)),
  };

  const backMarkov = [];
  for (let n = 1; n <= 12; n += 1) {
    let total = 0;
    for (const p of last.back) total += transB.get(p)?.get(n) || 0;
    backMarkov.push({ value: n, score: total });
  }
  const dimsBack = {
    '马尔可夫转移': normalizeScoreList(backMarkov),
    '混沌轨迹': normalizeScoreList(chaosScoreFor(12, x0 * 1.618, 3.923)),
    '宇宙常量': normalizeScoreList(constantScoreFor(12, issueBase * 17, salt)),
  };
  return { dimsFront, dimsBack };
}

function combineDims(dims, weights, random) {
  const firstKey = Object.keys(dims)[0];
  const values = firstKey ? dims[firstKey] : [];
  return values.map(({ value }) => {
    let total = 0;
    for (const [name, weight] of Object.entries(weights)) {
      const hit = dims[name]?.find((item) => item.value === value);
      total += weight * (hit ? hit.score : 0);
    }
    return { value, score: total * (0.72 + random() * 0.56) };
  });
}

function pickCosmos(targetIssue, random) {
  const issueBase = Number(targetIssue) || 0;
  const salt = (hashString(`${CLASSIC_SEED}|${targetIssue}|cosmos`) % 7919) + 1;
  const offsetBase = (issueBase * 11 + salt * 7) % 200;
  let front = [];
  let back = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const cosmicFront = constantScoreFor(35, offsetBase + attempt * 3, salt).map((item) => {
      let score = item.score;
      if (FIB_SET.has(item.value)) score *= 1.618; // 黄金分割眷顾斐波那契数
      if (PRIME_SET.has(item.value)) score *= 1.375; // 精细结构常数眷顾素数
      return { value: item.value, score };
    });
    const cosmicBack = constantScoreFor(12, offsetBase + attempt * 3 + 5, salt);
    front = weightedSample(cosmicFront, 5, (item) => 0.4 + item.score * 4.5, random);
    back = weightedSample(cosmicBack, 2, (item) => 0.4 + item.score * 4.5, random);
    if (isPlausible(front) && back.length === 2) break;
  }
  return {
    front,
    back,
    extra: '圆周率/自然常数/黄金分割等 11 个常量小数位映射，斐波那契与素数加权',
  };
}

function pickChaos(draws, targetIssue, random) {
  const last = latestDrawNumbers(draws);
  const issueBase = Number(targetIssue) || 0;
  const x0 = (((last.front.reduce((total, n) => total + n, 37) + issueBase * 13) % 997) + 7) / 1007;
  let front = [];
  let back = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const chaosFront = chaosScoreFor(35, x0 + attempt * 0.013, 3.9 + (attempt % 10) * 0.01);
    const chaosBack = chaosScoreFor(12, x0 * 1.414 + attempt * 0.017, 3.85);
    front = weightedSample(chaosFront, 5, (item) => 0.3 + item.score * 5, random);
    back = weightedSample(chaosBack, 2, (item) => 0.3 + item.score * 5, random);
    if (isPlausible(front) && back.length === 2) break;
  }
  return {
    front,
    back,
    extra: 'Logistic 映射 x→rx(1−x) 轨迹落桶频率采样',
  };
}

function pickAi(draws, targetIssue, random) {
  const issueBase = Number(targetIssue) || 0;
  const salt = (hashString(`${CLASSIC_SEED}|${targetIssue}|ai`) % 9973) + 1;
  const { dimsFront, dimsBack } = buildAiDimensions(draws, issueBase, salt);
  const weightsFront = {
    '近10期热度': 0.24,
    '马尔可夫转移': 0.24,
    '邻号引力': 0.12,
    '混沌轨迹': 0.18,
    '宇宙常量': 0.22,
  };
  const weightsBack = { '马尔可夫转移': 0.38, '混沌轨迹': 0.28, '宇宙常量': 0.34 };
  let front = [];
  let back = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const combinedFront = combineDims(dimsFront, weightsFront, random);
    const combinedBack = combineDims(dimsBack, weightsBack, random);
    front = weightedSample(combinedFront, 5, (item) => 1 + item.score * 6, random);
    back = weightedSample(combinedBack, 2, (item) => 1 + item.score * 6, random);
    if (isPlausible(front) && back.length === 2) break;
  }
  return {
    front,
    back,
    extra: '近10期热度 + 马尔可夫转移 + 邻号引力 + 混沌轨迹 + 宇宙常量加权融合',
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 马尔可夫链（最早版本算法）：相邻两期号码转移矩阵，从上期号码出发加权采样 */
function pickMarkov(draws, targetIssue, random) {
  const last = latestDrawNumbers(draws);
  if (!last.front.length) {
    return {
      front: sampleUniform(random, 1, 35, 5),
      back: sampleUniform(random, 1, 12, 2),
      extra: '历史样本不足，马尔可夫链退化为随机采样',
    };
  }
  const { front: transF, back: transB } = markovTransitions(draws);
  const markovFront = [];
  for (let n = 1; n <= 35; n += 1) {
    let total = 0;
    for (const p of last.front) total += transF.get(p)?.get(n) || 0;
    markovFront.push({ value: n, score: total });
  }
  const markovBack = [];
  for (let n = 1; n <= 12; n += 1) {
    let total = 0;
    for (const p of last.back) total += transB.get(p)?.get(n) || 0;
    markovBack.push({ value: n, score: total });
  }
  let front = [];
  let back = [];
  for (let attempt = 0; attempt < 60; attempt += 1) {
    front = weightedSample(markovFront, 5, (item) => 1 + item.score * 1.6, random);
    back = weightedSample(markovBack, 2, (item) => 1 + item.score * 1.6, random);
    if (isPlausible(front) && back.length === 2) break;
  }
  const strong = [...markovFront]
    .sort((a, b) => b.score - a.score || a.value - b.value)
    .slice(0, 3)
    .filter((item) => item.score > 0)
    .map((item) => pad2(item.value))
    .join('、');
  return {
    front,
    back,
    extra: `近 ${draws.length} 期相邻两期转移矩阵 · 上期前区 ${last.front.map(pad2).join(' ')} 出发${strong ? ` · 强转移 ${strong}` : ''}`,
  };
}

function candidateFor(method, context, random) {
  const { draws, issueBase, targetIssue, math } = context;
  const issue = targetIssue || String(issueBase + 1);

  if (method === 'math') {
    if (!math) {
      return {
        front: sampleUniform(random, 1, 35, 5),
        back: sampleUniform(random, 1, 12, 2),
        extra: '历史样本不足，历史精算退化为均匀随机采样',
      };
    }
    const group = mathPickForIssue(math, issue);
    return {
      front: group.front,
      back: group.back,
      extra: `五模型融合精算 · 主导 ${group.leader || '—'}`,
    };
  }

  if (method === 'cosmos') return pickCosmos(issue, random);
  if (method === 'chaos') return pickChaos(draws, issue, random);
  if (method === 'ai') return pickAi(draws, issue, random);
  if (method === 'markov') return pickMarkov(draws, issue, random);

  if (method === 'random') {
    return {
      front: sampleUniform(random, 1, 35, 5),
      back: sampleUniform(random, 1, 12, 2),
      extra: '全范围均匀随机抽取，不限制号码形态',
    };
  }

  throw new Error('未知策略');
}

/**
 * 生成下一期自动预测批次。
 * 同一期号 + 同一份历史会得到完全相同的号码，避免重复刷新时"换号"。
 */
export function generatePredictionBatch({ draws, analysis, baseIssue, targetIssue, targetDrawAt, godDraws, now = new Date() }) {
  if (!Array.isArray(draws) || !draws.length) throw new Error('缺少开奖历史，无法生成预测');
  if (!/^\d{5,7}$/.test(String(baseIssue)) || !/^\d{5,7}$/.test(String(targetIssue))) {
    throw new Error('期号格式不正确');
  }

  const history = godDraws?.length ? godDraws : draws;
  for (const list of new Set([draws, history])) {
    if (String(list[0].issue) !== String(baseIssue) || Number(baseIssue) >= Number(targetIssue)) {
      throw new Error('历史数据与预测期号不匹配');
    }
    for (const [i, draw] of list.entries()) {
      if (!/^\d{5,7}$/.test(draw.issue) || (i && Number(draw.issue) >= Number(list[i - 1].issue))) {
        throw new Error('历史期号必须严格降序');
      }
      for (const [group, count, max] of [[0,5,35],[1,2,12]]) {
        const balls = draw.groups?.[group]?.balls?.map(Number) || [];
        if (balls.length !== count || new Set(balls).size !== count ||
            balls.some(n => !Number.isInteger(n) || n < 1 || n > max)) throw new Error('历史号码异常');
      }
    }
  }
  draws = draws.slice(0, 100);
  const issueBase = Number(targetIssue);

  // 历史精算组用长历史做五模型融合与滚动回测；其余四组为趣味方法
  let math = null;
  if (history.length >= 40) {
    try {
      math = analyzeMath(history);
    } catch (error) {
      console.warn('[math] 模型分析失败，退化为均匀随机采样:', error.message);
    }
  }

  const results = [];
  const seen = new Set();
  for (const { key } of METHODS) {
    const random = mulberry32(hashString(`${CLASSIC_SEED}|${targetIssue}|${key}`));
    let candidate;
    for (let index = 0; index < 100; index += 1) {
      const item = index < 90
        ? candidateFor(key, { draws, issueBase, index, math, targetIssue }, random)
        : candidateFor('random', {}, random);
      const signature = item.front.join(',') + '-' + item.back.join(',');
      if (seen.has(signature)) continue;
      seen.add(signature);
      candidate = item;
      if (index >= 90) candidate.extra = '组合重复，改用随机抽样';
      break;
    }
    if (!candidate) throw new Error('生成唯一号码失败');
    results.push({
      front: candidate.front,
      back: candidate.back,
      method: key,
      reason: candidate.extra,
      features: computeFeatures(candidate.front, candidate.back),
    });
  }

  const usedMethods = METHODS.map((item) => item.key);
  return {
    id: `${targetIssue}-auto-${now.getTime()}`,
    baseIssue: String(baseIssue),
    targetIssue: String(targetIssue),
    targetDrawAt: targetDrawAt ? String(targetDrawAt) : null,
    createdAt: now.toISOString(),
    status: 'pending',
    auto: true,
    methods: usedMethods,
    seed: SEED_VERSION,
    analysisLimit: draws.length,
    results,
    winCount: 0,
    bestTier: null,
    draw: null,
  };
}
