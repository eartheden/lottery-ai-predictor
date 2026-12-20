// 仅由集成测试的隔离子进程加载，除回环地址外不发出网络请求。
const { readFileSync } = require('node:fs');
const source = JSON.parse(readFileSync(process.env.DLT_TEST_SOURCE));
const rows = source.draws.map(d => ({
  lotteryDrawNum: d.issue, lotteryDrawResult: d.resultText,
  lotteryDrawTime: d.drawDate, totalSaleAmount: d.sales, poolBalanceAfterdraw: d.pool,
}));
const NativeDate = Date;
const now = NativeDate.parse(source.nextDrawAt) - 3600000;
global.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
};
const fetchLocal = global.fetch;
global.fetch = async (url, init) => {
  const u = new URL(url);
  if (u.hostname === '127.0.0.1') return fetchLocal(url, init);
  if (u.hostname !== 'webapi.sporttery.cn') throw new Error('未模拟的网络请求');
  const size = Number(u.searchParams.get('pageSize'));
  const start = (Number(u.searchParams.get('pageNo')) - 1) * size;
  const list = rows.slice(start, start + size);
  if (size === 1 && source.overrideLatest) list[0] = { ...list[0], lotteryDrawResult: source.overrideLatest };
  const total = source.overrideTotal ?? rows.length;
  return Response.json({success:true, value:{list, total, pages:Math.ceil(total / size)}});
};
