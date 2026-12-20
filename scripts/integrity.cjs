'use strict';

const { isDeepStrictEqual: equal } = require('node:util');
const { buildAnalysis, DLT_TIERS, TIER_ORDER } = require('./draw-stats.cjs');

const ANALYSIS_LIMITS = [20, 30, 50, 100];
const MIN_HISTORY = 200;
const MAX_HISTORY = 600;
const MAX_BATCHES = 60;
const SIMULATION_ROUNDS = 240;
const SIMULATION_REQUIRED = MIN_HISTORY + SIMULATION_ROUNDS;

function assertIssue(issue) {
  if (!/^\d{5,7}$/.test(String(issue))) throw new Error('期号格式异常');
}

function assertBalls(values, size, max) {
  if (!Array.isArray(values) || values.length !== size ||
      values.some(n => !/^\d{1,2}$/.test(String(n)) || Number(n) < 1 || Number(n) > max) ||
      new Set(values.map(Number)).size !== size) throw new Error('号码缺失、重复或越界');
}

function drawKey(draw) {
  assertIssue(draw?.issue);
  const front = draw.groups?.[0]?.balls;
  const back = draw.groups?.[1]?.balls;
  assertBalls(front, 5, 35);
  assertBalls(back, 2, 12);
  const key = [...front, ...back].map(Number).join(',');
  if (draw.resultText != null && String(draw.resultText).trim().split(/\s+/).map(Number).join(',') !== key) {
    throw new Error('开奖文本与号码不一致');
  }
  return key;
}

function nextIssueFor(latestIssue, nextDrawAt) {
  assertIssue(latestIssue);
  const time = Date.parse(nextDrawAt);
  if (!Number.isFinite(time)) throw new Error('下期开奖时间无效');
  const year = new Date(time + 8 * 3600000).getUTCFullYear() % 100;
  const currentYear = Math.floor(Number(latestIssue) / 1000);
  if (year === currentYear) return String(Number(latestIssue) + 1);
  if (year === (currentYear + 1) % 100) return String(year).padStart(2, '0') + '001';
  throw new Error('下期开奖年份和期号不一致');
}

function assertProgress(previous, next, now = Date.now()) {
  assertIssue(next.latestIssue);
  if (!previous) return;
  assertIssue(previous.latestIssue);
  const change = Number(next.latestIssue) - Number(previous.latestIssue);
  if (change < 0) throw new Error('拒绝期号回退：' + previous.latestIssue + ' → ' + next.latestIssue);
  if (change === 0 && now > Date.parse(previous.nextDrawAt) + 600000) {
    throw new Error('已过开奖时间，上游仍停留在 ' + previous.latestIssue + ' 期');
  }
}

function assertHistory(draws, latest, total = draws?.length) {
  if (!Array.isArray(draws) || !Number.isInteger(total) || total < MIN_HISTORY ||
      draws.length !== Math.min(total, MAX_HISTORY)) {
    throw new Error('历史数据不完整，至少需要 ' + MIN_HISTORY + ' 期，且须与分页总数一致');
  }
  if (String(draws[0]?.issue) !== String(latest?.issue) || drawKey(draws[0]) !== drawKey(latest)) {
    throw new Error('历史与最新开奖不一致');
  }
  for (const [i, draw] of draws.entries()) {
    drawKey(draw);
    if (!i) continue;
    const newer = Number(draws[i - 1].issue);
    const diff = newer - Number(draw.issue);
    if (diff <= 0 || (diff !== 1 && newer % 1000 !== 1)) throw new Error('历史期号顺序异常或存在缺口');
  }
}

function assertPicks(batch, count) {
  if (!Array.isArray(batch?.results) || !batch.results.length ||
      (count && batch.results.length !== count)) throw new Error('预测组数不正确');
  const unique = new Set();
  for (const pick of batch.results) {
    assertBalls(pick.front, 5, 35);
    assertBalls(pick.back, 2, 12);
    unique.add([pick.front, pick.back].map(a => a.map(Number).sort((x,y)=>x-y).join(',')).join('|'));
  }
  if (count && unique.size !== count) throw new Error('预测组合重复');
}

function assertSettlement(batch, draw, game) {
  assertPicks(batch);
  const issue = String(batch.targetIssue);
  if (batch.status !== 'settled' || !draw || String(batch.draw?.issue) !== issue ||
      drawKey(batch.draw) !== drawKey(draw)) throw new Error(issue + ' 期结算与开奖不一致');
  const [front, back] = draw.groups.map(group => new Set(group.balls.map(Number)));
  const prizes = new Map((batch.draw.prizeLevels || []).map(p => [p.name, p.amount]));
  if (String(game?.issue) === issue) {
    for (const prize of game.prizeLevels || []) prizes.set(prize.name, prize.amount);
  }
  const tiers = [];
  for (const pick of batch.results) {
    const f = pick.front.map(n => front.has(Number(n)));
    const b = pick.back.map(n => back.has(Number(n)));
    const fh = f.filter(Boolean).length;
    const bh = b.filter(Boolean).length;
    const tier = DLT_TIERS[fh + '+' + bh] || null;
    if (tier) tiers.push(tier);
    if (fh !== pick.frontHits || bh !== pick.backHits || tier !== pick.tier ||
        !equal(f, pick.frontHitFlags) || !equal(b, pick.backHitFlags) ||
        pick.prizeAmount !== (prizes.get(tier) ?? null)) {
      throw new Error(issue + ' 期命中、奖级或奖金不正确');
    }
  }
  const best = TIER_ORDER.find(name => tiers.includes(name)) || null;
  if (batch.winCount !== tiers.length || batch.bestTier !== best) throw new Error(issue + ' 期中奖汇总错误');
}

function assertSnapshot(bundle) {
  const issue = String(bundle?.latestIssue);
  const game = bundle?.overview?.game;
  assertIssue(issue);
  if (String(game?.issue) !== issue || bundle.overview?.stale) throw new Error('快照开奖数据不一致');
  assertHistory(bundle.draws, game);
  for (const limit of ANALYSIS_LIMITS) {
    const part = bundle.analysis?.[limit];
    const draws = bundle.draws.slice(0, limit);
    if (!part?.success || part.stale || part.limit !== limit || !equal(part.draws, draws) ||
        !equal(part.stats, buildAnalysis(draws, limit).stats)) {
      throw new Error(limit + ' 期走势与开奖历史不一致');
    }
  }
  const expected = nextIssueFor(issue, bundle.nextDrawAt);
  const p = bundle.prediction;
  const batch = p?.activeBatch;
  if (!p?.success || p.autoError || String(p.latestIssue) !== issue ||
      String(p.nextIssue) !== expected || !batch?.id || batch.status !== 'pending' ||
      String(batch.baseIssue) !== issue || String(batch.targetIssue) !== expected ||
      [p.nextDrawAt, batch.targetDrawAt, game.next?.drawAt].some(value => value !== bundle.nextDrawAt) ||
      !Array.isArray(p.batches) || !equal(p.batches[0], batch)) {
    throw new Error('下期预测缺失或不匹配：' + (p?.autoError || expected));
  }
  assertPicks(batch, 5);
  if (p.batches.length > MAX_BATCHES) throw new Error('预测批次数超过上限');
  if (String(p.batches[1]?.targetIssue) !== issue) throw new Error('缺少本期结算记录');
  const ids = new Set([batch.id]);
  for (const [index, b] of p.batches.slice(1).entries()) {
    if (!b.id || ids.has(b.id) || String(b.targetIssue) !== String(bundle.draws[index]?.issue)) {
      throw new Error('预测存档期号不连续或批次重复');
    }
    ids.add(b.id);
    assertSettlement(b, bundle.draws[index], game);
  }
  const stats = p.analysis;
  if (!stats || !Number.isInteger(stats.window) || stats.window < 1 || stats.methods?.length !== 5 ||
      stats.settledBatches !== Math.min(p.batches.length - 1, stats.window)) throw new Error('中奖分析缺失或批次数错误');
  const picks = p.batches.slice(1).sort((a, b) => Date.parse(b.settledAt) - Date.parse(a.settledAt))
    .slice(0, stats.window).flatMap(b => b.results);
  let total = 0;
  for (const row of stats.methods) {
    const selections = picks.filter(r => r.method === row.key);
    if (row.picks !== selections.length || row.wins !== selections.filter(r => r.tier).length ||
        row.frontHits !== selections.reduce((n,r) => n + r.frontHits, 0) ||
        row.backHits !== selections.reduce((n,r) => n + r.backHits, 0)) throw new Error('策略命中统计错误');
    total += selections.length;
  }
  if (stats.totalPicks !== total || new Set(stats.methods.map(r => r.key)).size !== 5) {
    throw new Error('策略统计汇总错误');
  }
}

// 已发布的号码只能原样恢复。存档可能先于快照完成结算，绝不能将其退回待开奖状态。
function recoverBatches(batches, previous) {
  if (!Array.isArray(batches)) throw new Error('预测存档格式异常');
  if (!previous) return batches;
  const byIssue = new Map(batches.map(b => [String(b.targetIssue), b]));
  if (byIssue.size !== batches.length) throw new Error('预测存档存在重复期号');
  const p = previous.prediction;
  const saved = Array.isArray(p?.batches) ? [...p.batches] : [];
  if (p?.activeBatch) saved.push(p.activeBatch);
  const numbers = b => b.results.map(r => [r.front, r.back, r.method]);
  for (const backup of saved) {
    const target = String(backup?.targetIssue);
    const current = byIssue.get(target);
    if (!backup?.id || !Array.isArray(backup.results) || !backup.results.length) continue;
    if (current && (current.id !== backup.id || !equal(numbers(current), numbers(backup)))) {
      throw new Error(target + ' 期存档与已发布号码冲突，停止覆盖');
    }
    if (!current || (current.status === 'pending' && backup.status === 'settled')) {
      if (backup.status === 'pending') {
        assertPicks(backup, 5);
        if (String(backup.baseIssue) !== String(previous.latestIssue) || backup.targetDrawAt !== previous.nextDrawAt ||
            target !== nextIssueFor(previous.latestIssue, previous.nextDrawAt)) throw new Error('待恢复预测期号或时间异常');
      } else {
        assertSettlement(backup, previous.draws?.find(d => String(d.issue) === target), previous.overview?.game);
      }
      byIssue.set(target, backup);
    }
  }
  const expected = nextIssueFor(previous.latestIssue, previous.nextDrawAt);
  const prior = byIssue.get(expected);
  if (!prior || String(prior.baseIssue) !== String(previous.latestIssue)) {
    throw new Error(expected + ' 期原始预测缺失，禁止重新生成');
  }
  assertPicks(prior, 5);
  return [...byIssue.values()].sort((a,b) => Number(b.targetIssue) - Number(a.targetIssue)).slice(0, MAX_BATCHES);
}

function assertArchive(bundle, archive) {
  if (!Array.isArray(archive?.batches) || !equal(archive.batches, bundle?.prediction?.batches)) {
    throw new Error('预测存档与快照不一致');
  }
}

module.exports = { ANALYSIS_LIMITS, MIN_HISTORY, MAX_HISTORY, MAX_BATCHES, SIMULATION_ROUNDS, SIMULATION_REQUIRED,
  assertBalls, assertPicks, drawKey, nextIssueFor, assertProgress, assertHistory, assertSnapshot, assertArchive, recoverBatches };
