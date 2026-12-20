// 极短历史也要能运行完整发布流水线。只在隔离测试中补齐模型测试所需的旧期样本。
export function testHistory(draws, count) {
  const history = draws.slice(0, count);
  while (history.length < count) {
    let issue = Number(history.at(-1).issue) - 1;
    if (issue % 1000 === 0) issue -= 850;
    history.push({ ...draws[history.length % draws.length], issue: String(issue).padStart(5, '0') });
  }
  return history;
}

export function nextSource(source) {
  const next = structuredClone(source);
  const date = new Date(source.nextDrawAt);
  const newDraw = { ...next.draws[0], issue: source.prediction.nextIssue,
    drawDate: date.toISOString().slice(0, 10), resultText: '01 04 13 16 32 01 10' };
  next.draws.unshift(newDraw);
  next.draws.pop();
  do { date.setUTCDate(date.getUTCDate() + 1); } while (![1, 3, 6].includes(date.getUTCDay()));
  next.nextDrawAt = date.toISOString();
  return next;
}
