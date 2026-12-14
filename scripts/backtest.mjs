import { readFile } from 'node:fs/promises';
import { generatePredictionBatch } from './predict-engine.mjs';

const { draws } = JSON.parse(await readFile(new URL('../data/offline.json', import.meta.url)));
const rounds = Number(process.argv[2] ?? 120);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > draws.length - 200) {
  throw new Error('请输入有效期数，至少预留 200 期训练数据');
}
const rows = new Map();
let front = 0, back = 0;
for (let i = rounds - 1; i >= 0; i--) {
  const target = draws[i];
  const history = draws.slice(i + 1, i + 601);
  const { results } = generatePredictionBatch({
    draws: history.slice(0, 100), godDraws: history,
    baseIssue: history[0].issue, targetIssue: target.issue,
  });
  front += new Set(results.flatMap(pick => pick.front)).size;
  back += new Set(results.flatMap(pick => pick.back)).size;
  const [f,b] = target.groups.map(group => group.balls.map(Number));
  for (const pick of results) {
    const row = rows.get(pick.method) ?? { frontHits: 0, backHits: 0, picks: 0 };
    row.frontHits += pick.front.filter(n => f.includes(n)).length;
    row.backHits += pick.back.filter(n => b.includes(n)).length;
    row.picks++;
    rows.set(pick.method, row);
  }
}
const totals = [...rows.values()].reduce((sum, row) => {
  for (const key of Object.keys(row)) sum[key] += row[key];
  return sum;
}, { frontHits: 0, backHits: 0, picks: 0 });
console.log('滚动回测', draws[rounds-1].issue, '至', draws[0].issue, '平均覆盖', front / rounds, back / rounds);
console.table({ ...Object.fromEntries(rows), total: totals });
