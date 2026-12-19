import { generatePredictionBatch, SEED_VERSION } from './predict-engine.mjs';
import { tierOf, DLT, hitSignificance } from './metrics.mjs';
import integrity from './integrity.cjs';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

// 每轮固定 150 期训练 + 50 期校准。始终排除目标期及之后的开奖。
export function simulate(draws, rounds = 240) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > draws.length - 200) {
    throw new Error('请输入有效期数，至少预留 200 期训练数据');
  }

  const rows = new Map();

  for (let i = rounds - 1; i >= 0; i -= 1) {
    const target = draws[i];
    integrity.drawKey(target);
    const history = draws.slice(i + 1, i + 201);
    const { results } = generatePredictionBatch({
      draws: history.slice(0, 100),
      godDraws: history,
      baseIssue: history[0].issue,
      targetIssue: target.issue,
    });
    const [f, b] = target.groups.map((group) => group.balls.map(Number));
    for (const pick of results) {
      const row = rows.get(pick.method) ?? { picks: 0, frontHits: 0, backHits: 0, wins: 0 };
      const frontHits = pick.front.filter((n) => f.includes(n)).length;
      const backHits = pick.back.filter((n) => b.includes(n)).length;
      row.frontHits += frontHits;
      row.backHits += backHits;
      row.picks += 1;
      if (tierOf(frontHits, backHits)) row.wins += 1;
      rows.set(pick.method, row);
    }
  }

  const strategies = Array.from(rows, ([method, row]) => ({
    method, ...row,
    front: hitSignificance(row.frontHits, row.picks, DLT.front),
    back: hitSignificance(row.backHits, row.picks, DLT.back),
  }));
  return { version: SEED_VERSION, rounds, first: draws[rounds-1].issue, last: draws[0].issue,
    alpha: 0.05 / (strategies.length * 2), strategies };
}

if (!isMainThread && workerData?.rolling) parentPort.postMessage(simulate(workerData.rolling));
