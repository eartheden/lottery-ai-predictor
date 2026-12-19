#!/usr/bin/env node
/**
 * 中奖分析 + 自动预测引擎（纯计算，浏览器与 Node 都可复用）
 *
 * 输入：已结算的历史预测批次 + 近期开奖记录
 * 输出：各策略的中奖分析、动态权重、下一期自动生成的 5 组号码
 *
 * 设计要点（v3.4）：
 * 1. 每种策略固定 1 组，5 种策略正好 5 组；权重只用于展示与分析，不再决定配额；
 *    - 历史精算组：五模型概率融合 + log-loss 温度校准（见 math-engine.mjs）；
 *    - 频率组：贝叶斯收缩 + 半衰期 10/25/50 多窗口 EWMA 共识；
 *    - 形态回测组：9 类形态留出回测 + 显著性检验 + log-loss 校准势能采样；
 *    - 低重叠组合：优先补充其余四组中出现最少的号码；
 *    - 随机对照组：全范围均匀抽样；
 *    - 中奖分析保留对超几何随机基线的 z 检验与 Bonferroni 显著性标记；
 * 2. 中奖分析只统计已结算批次，按时间衰减，命中率先平滑再和整体基线比较；
 * 3. 随机源由「目标期号 + 策略列表」决定，同一期号重复构建不会换号。
 */
import { analyzeGod, godPickForIssue } from './god-engine.mjs';
import { analyzeMath, mathPickForIssue } from './math-engine.mjs';
import { DLT, hitSignificance } from './metrics.mjs';

export const SEED_VERSION = 'v3.4';

export const METHODS = [
  { key: 'random', label: '随机对照', short: '随机', color: 'blue' },
  { key: 'frequency', label: '平滑频率', short: '频率', color: 'teal' },
  { key: 'coverage', label: '低重叠组合', short: '覆盖', color: 'orange' },
  { key: 'god', label: '形态回测', short: '形态', color: 'gold' },
  { key: 'math', label: '历史精算', short: '精算', color: 'indigo' },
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
    // 5 个策略同时检验 → Bonferroni 校正阈值 0.05/5
    const significant =
      item.picks >= 20 &&
      (frontSig.pValue < 0.05 / METHODS.length || backSig.pValue < 0.05 / METHODS.length);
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

function candidateFor(method, context, random) {
  const { draws, issueBase, index, god, math, targetIssue } = context;
  let front = [];
  let back = [];
  let extra = '';
  let rules = null;

  if (method === 'god') {
    if (!god) {
      front = sampleUniform(random, 1, 35, 5);
      back = sampleUniform(random, 1, 12, 2);
      return { front, back, extra: '历史样本不足，形态回测退化为随机采样', rules: [] };
    }
    const group = godPickForIssue(god, targetIssue || String(issueBase + 1), index);
    rules = group.satisfied.map((item) => ({
      label: item.label,
      value: item.dominant,
      rate: item.test.rate,
      baseline: item.test.baseline,
      lift: item.test.lift,
    }));
    const labels = rules.map((item) => `${item.label}=${item.value}`).join(' / ');
    return {
      front: group.front,
      back: group.back,
      extra: rules.length
        ? `通过检验的 ${rules.length} 条形态规律约束（${labels}）`
        : '暂无通过统计检验的形态规律，按热度/遗漏/转移/邻号势能采样',
      rules,
    };
  }

  if (method === 'math') {
    if (!math) {
      front = sampleUniform(random, 1, 35, 5);
      back = sampleUniform(random, 1, 12, 2);
      return { front, back, extra: '历史样本不足，数学模型退化为随机采样' };
    }
    const group = mathPickForIssue(math, targetIssue || String(issueBase + 1));
    return {
      front: group.front,
      back: group.back,
      extra: `五模型融合推测 · 主导 ${group.leader || '—'}`,
    };
  }

  if (method === 'random') {
    // 对照组不得做和值、奇偶或跨度筛选。
    return { front: sampleUniform(random, 1, 35, 5), back: sampleUniform(random, 1, 12, 2),
      extra: '全范围随机抽取，不限制号码形态' };
  }

  if (method === 'frequency') {
    // v3.2：三个半衰期窗口（10 / 25 / 50 期）的指数加权频率取共识，
    // 每个窗口再向均匀先验做贝叶斯收缩（伪观测 10 期），避免短窗口把零频号直接归零。
    const HORIZONS = [10, 25, 50];
    const PRIOR_STRENGTH = 10;
    function pool(group, range, count) {
      const priorRate = count / range;
      const merged = new Array(range + 1).fill(0);
      for (const halfLife of HORIZONS) {
        const lambda = Math.pow(0.5, 1 / halfLife);
        const weighted = new Array(range + 1).fill(0);
        let weightSum = 0;
        let weight = 1;
        for (const draw of draws) {
          for (const n of draw.groups[group].balls) {
            const value = Number(n);
            if (value >= 1 && value <= range) weighted[value] += weight;
          }
          weightSum += weight;
          weight *= lambda;
        }
        for (let n = 1; n <= range; n += 1) {
          const posterior = (weighted[n] + priorRate * PRIOR_STRENGTH) / (weightSum + PRIOR_STRENGTH);
          merged[n] += posterior / priorRate;
        }
      }
      return Array.from({ length: range }, (_, i) => ({ value: i + 1, hits: merged[i + 1] / HORIZONS.length }));
    }
    return {
      front: weightedSample(pool(0, 35, 5), 5, item => item.hits, random),
      back: weightedSample(pool(1, 12, 2), 2, item => item.hits, random),
      extra: `近 ${draws.length} 期频率 · 半衰期 10/25/50 期 EWMA 共识 + 贝叶斯均匀收缩`,
    };
  }

  if (method === 'coverage') {
    function leastUsed(key, range, count) {
      const uses = Array(range + 1).fill(0);
      for (const row of context.results) for (const n of row[key]) uses[n]++;
      // 先洗牌打破同频并列，再优先选择其他四组中出现最少的号。
      const pool = Array.from({ length: range }, (_, i) => i + 1);
      for (let i = range - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      return pool.sort((a,b) => uses[a] - uses[b]).slice(0, count).sort((a,b) => a-b);
    }
    return { front: leastUsed('front', 35, 5), back: leastUsed('back', 12, 2),
      extra: '优先补充其余四组中未出现或使用较少的号码' };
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
  const allocation = METHODS.map((item) => ({ key: item.key, count: 1 }));

  // 形态回测与数学模型各做一次长历史分析，5 组采样复用同一份结果
  let god = null;
  if (history.length >= 40 && allocation.some((slot) => slot.key === 'god')) {
    try {
      // 规律挖掘独立用长历史；其他策略仍按原有 100 期窗口
      god = analyzeGod(history, { now });
    } catch (error) {
      console.warn('[god] 规律挖掘失败，退化为随机采样:', error.message);
    }
  }
  let math = null;
  if (history.length >= 40 && allocation.some((slot) => slot.key === 'math')) {
    try {
      math = analyzeMath(history);
    } catch (error) {
      console.warn('[math] 模型分析失败，退化为随机采样:', error.message);
    }
  }

  const results = [];
  const seen = new Set();
  const order = allocation.filter(slot => slot.key !== 'coverage').concat({ key: 'coverage' });
  for (const { key } of order) {
    const random = mulberry32(hashString(`${SEED_VERSION}|${targetIssue}|${key}`));
    let candidate;
    for (let index = 0; index < 100; index++) {
      const item = index < 80
        ? candidateFor(key, { draws, issueBase, index, god, math, targetIssue, results }, random)
        : candidateFor('random', {}, random);
      const signature = item.front.join(',') + '-' + item.back.join(',');
      if (seen.has(signature)) continue;
      seen.add(signature);
      candidate = item;
      if (index >= 80) candidate.extra = '组合重复，改用随机抽样';
      break;
    }
    if (!candidate) throw new Error('生成唯一号码失败');
    results.push({
      front: candidate.front, back: candidate.back, method: key, reason: candidate.extra,
      features: computeFeatures(candidate.front, candidate.back),
      ...(candidate.rules ? { rules: candidate.rules } : {}),
    });
  }

  const usedMethods = allocation.map((item) => item.key);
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
    results: usedMethods.map(key => results.find(row => row.method === key)),
    winCount: 0,
    bestTier: null,
    draw: null,
  };
}
