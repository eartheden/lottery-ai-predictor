#!/usr/bin/env node
/**
 * 中奖分析 + 自动预测引擎（纯计算，浏览器与 Node 都可复用）
 *
 * 输入：已结算的历史预测批次 + 近期开奖记录
 * 输出：各策略的中奖分析、动态权重、下一期自动生成的 7 组号码
 *
 * 设计要点：
 * 1. 每种策略固定 1 组，7 种策略正好 7 组；权重只用于展示与分析，不再决定配额；
 * 2. 中奖分析只统计已结算批次，按时间衰减，命中率先平滑再和整体基线比较；
 * 3. 随机源由「目标期号 + 策略列表」决定，同一期号重复构建不会换号。
 */
import { analyzeGod, godPickForIssue } from './god-engine.mjs';
import { analyzeMath, mathPickForIssue } from './math-engine.mjs';

export const METHODS = [
  { key: 'random', label: '随机对照', short: '随机', color: 'blue' },
  { key: 'frequency', label: '平滑频率', short: '频率', color: 'teal' },
  { key: 'strata', label: '分区抽样', short: '分区', color: 'violet' },
  { key: 'coverage', label: '低重叠组合', short: '覆盖', color: 'orange' },
  { key: 'markov', label: '马尔可夫链', short: '链式', color: 'green' },
  { key: 'god', label: '形态回测', short: '形态', color: 'gold' },
  { key: 'math', label: '数学模型集成', short: '模型', color: 'indigo' },
];

export const METHOD_KEYS = new Set(METHODS.map((item) => item.key));
export const PICK_COUNT = 7;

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

function pad2(value) {
  return String(value).padStart(2, '0');
}

function isPlausible(front) {
  const sum = front.reduce((total, n) => total + n, 0);
  const odd = front.filter((n) => n % 2 === 1).length;
  const big = front.filter((n) => n >= 18).length;
  return sum >= 45 && sum <= 145 && odd >= 1 && odd <= 4 && big >= 1 && big <= 4;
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

function frontBack(draws) {
  const draw = draws[0];
  if (!draw?.groups) return { front: [], back: [] };
  return {
    front: (draw.groups[0]?.balls || []).map(Number),
    back: (draw.groups[1]?.balls || []).map(Number),
  };
}

/** 相邻两期号码转移矩阵：上期开 n → 下期出现 m 的次数 */
function markovTransitions(draws) {
  const front = new Map();
  const back = new Map();
  for (let i = draws.length - 1; i > 0; i -= 1) {
    const prevFront = (draws[i].groups?.[0]?.balls || []).map(Number);
    const nextFront = (draws[i - 1].groups?.[0]?.balls || []).map(Number);
    for (const p of prevFront) {
      if (!front.has(p)) front.set(p, new Map());
      const row = front.get(p);
      for (const m of nextFront) row.set(m, (row.get(m) || 0) + 1);
    }
    const prevBack = (draws[i].groups?.[1]?.balls || []).map(Number);
    const nextBack = (draws[i - 1].groups?.[1]?.balls || []).map(Number);
    for (const p of prevBack) {
      if (!back.has(p)) back.set(p, new Map());
      const row = back.get(p);
      for (const m of nextBack) row.set(m, (row.get(m) || 0) + 1);
    }
  }
  return { front, back };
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
      score: Number(score.toFixed(4)),
      weight: 0,
    };
  });

  const raw = methods.map((item) => (item.picks ? Math.max(0.35, item.score) ** 1.2 : 0.7));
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
    note: totalPicks
      ? `基于最近 ${settled.length} 期已结算预测（共 ${totalPicks} 注）的命中表现，按时间衰减与平滑后动态赋权`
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
  const last = frontBack(draws);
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
    function sample(group, range, count) {
      // 以 50 期均匀分布作为先验，避免短窗口零频号码被排除。
      const pool = Array.from({ length: range }, (_, i) => ({ value: i + 1, hits: 50 * count / range }));
      for (const draw of draws) {
        for (const n of draw.groups[group].balls) pool[Number(n) - 1].hits++;
      }
      return weightedSample(pool, count, item => item.hits, random);
    }
    return { front: sample(0, 35, 5), back: sample(1, 12, 2),
      extra: `近 ${draws.length} 期频率与 50 期均匀先验加权` };
  }

  if (method === 'strata') {
    const sample = (width, count) => Array.from({ length: count }, (_, i) =>
      i * width + 1 + Math.floor(random() * width));
    return { front: sample(7, 5), back: sample(6, 2), extra: '前区每 7 个号、后区每 6 个号各抽一个' };
  }

  if (method === 'coverage') {
    function leastUsed(key, range, count) {
      const uses = Array(range + 1).fill(0);
      for (const row of context.results) for (const n of row[key]) uses[n]++;
      // 先洗牌打破同频并列，再优先选择其他六组中出现最少的号。
      const pool = Array.from({ length: range }, (_, i) => i + 1);
      for (let i = range - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      return pool.sort((a,b) => uses[a] - uses[b]).slice(0, count).sort((a,b) => a-b);
    }
    return { front: leastUsed('front', 35, 5), back: leastUsed('back', 12, 2),
      extra: '优先补充其余六组中未出现或使用较少的号码' };
  }

  const { front: transF, back: transB } = markovTransitions(draws);
  if (!last.front.length) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      front = sampleUniform(random, 1, 35, 5);
      back = sampleUniform(random, 1, 12, 2);
      if (isPlausible(front)) break;
    }
    return { front, back, extra: '缺少上期号码，退化为随机采样' };
  }
  const markovFront = [];
  const markovBack = [];
  for (let n = 1; n <= 35; n += 1) {
    let total = 0;
    for (const p of last.front) total += transF.get(p)?.get(n) || 0;
    markovFront.push({ value: n, score: total });
  }
  for (let n = 1; n <= 12; n += 1) {
    let total = 0;
    for (const p of last.back) total += transB.get(p)?.get(n) || 0;
    markovBack.push({ value: n, score: total });
  }
  for (let attempt = 0; attempt < 60; attempt += 1) {
    front = weightedSample(markovFront, 5, (item) => 1 + item.score * 1.6, random);
    back = weightedSample(markovBack, 2, (item) => 1 + item.score * 1.6, random);
    if (isPlausible(front) && back.length === 2) break;
  }
  return {
    front,
    back,
    extra: `相邻期转移矩阵，由上期前区 ${last.front.map(pad2).join(' ')} 出发采样`,
  };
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

  // 形态回测与数学模型各做一次长历史分析，7 组采样复用同一份结果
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
    const random = mulberry32(hashString(`v3|${targetIssue}|${key}`));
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
    seed: 'v3',
    analysisLimit: draws.length,
    results: usedMethods.map(key => results.find(row => row.method === key)),
    winCount: 0,
    bestTier: null,
    draw: null,
  };
}
