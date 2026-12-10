const test = require('node:test');
const assert = require('node:assert/strict');
const { createRuntime } = require('../scripts/page-runtime.cjs');

function setup(time = '10:00') {
  const r = createRuntime();
  r.run(`mode='intraday';activeWindow=tradingWindow(new Date('2026-09-07T${time}:00+08:00'))`);
  return r;
}
function points(prices, start = 0) {
  return prices.map((close, i) => {
    const n = start + i, wall = n <= 120 ? n + 570 : n + 660;
    return { date: '2026-09-07', time: `${String(Math.floor(wall / 60)).padStart(2, '0')}:${String(wall % 60).padStart(2, '0')}`, close, high: close, low: close, volume: 100 };
  });
}
function stock(r, code, prices, start = 0) {
  r.context.series = points(prices, start);
  r.context.input = { code, name: '走势测试', sector: '测试', mainFlow: 1e8, speed: .5, fiveMin: 1, turnover: 2, sectorScore: 60, anomalyScore: 50, signals: [] };
  return r.run("applyWindow(input,series,'intraday',100)");
}
function score(r, rows, regime = 'neutral') {
  r.context.rows = rows;
  r.run(`prepareAdaptiveScores(rows,{key:'${regime}',move:0})`);
  return rows;
}
const rising = Array.from({ length: 31 }, (_, i) => 100 + 4 * i / 30);
const fading = Array.from({ length: 31 }, (_, i) => i <= 5 ? 100 + i * 2 : 110 - (i - 5) * 6 / 25);

test('same total gain ranks sustained strength above an early spike followed by decline in every regime', () => {
  for (const regime of ['strong', 'neutral', 'weak']) {
    const r = setup(), up = stock(r, '600002', rising), down = stock(r, '600001', fading);
    // Isolate the shape factor from the independent price-position factor.
    up.position = down.position = 80;
    score(r, [down, up], regime);
    assert.equal(down.windowChange, up.windowChange);
    assert.ok(up.adaptiveScore > down.adaptiveScore + 15);
    assert.ok(down.intradayTrend.halfSlope < 0);
    assert.ok(down.intradayTrend.penalty > up.intradayTrend.penalty);
    r.context.ranked = [down, up];
    assert.equal(r.run('rank(ranked)[0].code'), up.code);
  }
});

test('a last-minute bounce cannot hide a declining second half', () => {
  const r = setup(), prices = [...fading];
  prices[30] = prices[29] + .1;
  const s = stock(r, '600001', prices);
  score(r, [s]);
  assert.ok(s.windowChange > 0);
  assert.ok(s.trend.at(-1) > s.trend.at(-2));
  assert.equal(s.intradayTrend.weakening, true);
  assert.ok(s.intradayTrend.penalty >= 15);
  assert.ok(s.adaptiveScore <= 35, 'weakness must reduce scores even in a one-stock pool');
});

test('minute data captures a selloff hidden between the old five chart samples', () => {
  const r = setup(), prices = Array.from({ length: 31 }, (_, i) => 100 + i * .03);
  for (let i = 16; i <= 21; i++) prices[i] = 100.45 + (i - 15) * .6;
  prices[22] = 100.6;
  const s = stock(r, '600001', prices);
  score(r, [s]);
  assert.equal(s.trend.length, 31);
  assert.ok(s.intradayTrend.drawdown > 2);
  assert.ok(s.intradayTrend.penalty > 0);
});

test('flat prices and tiny fluctuations carry no trend penalty; material declines are penalized progressively', () => {
  const r = setup();
  for (const prices of [Array(31).fill(100), rising, Array.from({ length: 31 }, (_, i) => 100 + (i % 2) * .01)]) {
    const s = stock(r, '600001', prices);
    score(r, [s]);
    assert.equal(s.intradayTrend.penalty, 0);
    assert.ok(Number.isFinite(s.adaptiveScore));
  }
  const mild = stock(r, '600002', Array.from({ length: 31 }, (_, i) => i <= 15 ? 100 + i * .2 : 103 - (i - 15) * .02));
  const severe = stock(r, '600001', fading);
  score(r, [mild, severe]);
  assert.ok(mild.intradayTrend.penalty > 0);
  assert.ok(severe.intradayTrend.penalty > mild.intradayTrend.penalty);
  assert.ok(severe.intradayTrend.penalty <= 25);
});

test('opening windows shorten the trend lookback and lunch uses trading minutes', () => {
  for (const duration of [1, 5]) {
    const r = setup(duration === 1 ? '09:31' : '09:35');
    const s = stock(r, '600001', Array.from({ length: duration + 1 }, (_, i) => 100 + i * .1));
    score(r, [s]);
    assert.equal(s.intradayTrend.recentMinutes, duration);
    assert.equal(s.intradayTrend.penalty, 0);
    assert.ok(Number.isFinite(s.intradayTrend.value));
  }
  const morning = setup(), afternoon = setup('13:05');
  const a = stock(morning, '600001', fading), b = stock(afternoon, '600001', fading, 95);
  score(morning, [a]); score(afternoon, [b]);
  for (const key of ['value', 'halfSlope', 'recentChange', 'shortChange', 'drawdown', 'penalty']) {
    assert.ok(Math.abs(a.intradayTrend[key] - b.intradayTrend[key]) < 1e-9, key);
  }
});

test('tolerated missing quotes use minute coordinates and remain close to the complete trend', () => {
  const r = setup(), complete = stock(r, '600001', fading);
  r.context.series = points(fading).filter((_, i) => ![7, 14, 19, 24].includes(i));
  const sparse = r.run("applyWindow({...input},series,'intraday',100)");
  score(r, [complete, sparse]);
  assert.equal(sparse.intradayTrend.recentMinutes, 10);
  assert.equal(sparse.intradayTrend.weakening, true);
  assert.ok(Math.abs(sparse.intradayTrend.value - complete.intradayTrend.value) < .15);
  assert.equal(sparse.intradayTrend.penalty, complete.intradayTrend.penalty);
});

test('the lunch boundary retains the morning peak when 13:00 has the same trading coordinate', () => {
  const r = setup('13:05');
  const series = points(Array(31).fill(101), 95);
  series.find(p => p.time === '11:30').close = 105;
  series.push({ date: '2026-09-07', time: '13:00', close: 101, high: 101, low: 101, volume: 100 });
  r.context.series = series;
  const s = r.run("applyWindow({signals:[]},series,'intraday',100)");
  assert.ok(Math.abs(s.intradayTrend.drawdown - (1 - 101 / 105) * 100) < 1e-9);
  assert.ok(s.intradayTrend.penalty > 10);
  assert.equal(s.intradayTrend.recentMinutes, 10);
});

test('Eastmoney and Tencent feed the same minute-based trend model', async () => {
  const r = setup(), series = points(fading);
  r.context.em = { data: { preClose: 100, trends: series.map(p => `${p.date} ${p.time},${p.close},${p.close},${p.close},${p.close},100`) } };
  r.context.tx = { data: { sh600001: { qt: { sh600001: { 4: 100, 30: '20260907100000' } }, data: { date: '20260907', data: series.map((p, i) => `${p.time.replace(':', '')} ${p.close} ${(i + 1) * 100}`) } } } };
  r.run("tradeDateKey=()=> '2026-09-07';fetchJson=async()=>em;fetch=async()=>({ok:true,json:async()=>tx})");
  const eastmoney = await r.run("loadWindow({code:'600001',signals:[]},'intraday')");
  r.run("fetchJson=async()=>{throw Error('unavailable')}");
  const tencent = await r.run("loadWindow({code:'600001',signals:[]},'intraday')");
  assert.equal(eastmoney.minuteProvider, 'Eastmoney');
  assert.equal(tencent.minuteProvider, 'Tencent');
  assert.deepEqual(JSON.parse(JSON.stringify(tencent.intradayTrend)), JSON.parse(JSON.stringify(eastmoney.intradayTrend)));
  assert.equal(eastmoney.intradayTrend.weakening, true);
});

test('recommendation explains the decline and does not label it as an upward trend', () => {
  const r = setup(), s = stock(r, '600001', fading);
  score(r, [s]);
  r.context.rows = [s]; r.run('stocks=rank(rows);renderRec()');
  const html = r.elements.get('recList').innerHTML;
  assert.match(html, /后半段走弱/);
  assert.match(html, /近10分钟/);
  assert.match(html, /高点回撤/);
  assert.match(html, /趋势扣分/);
  assert.doesNotMatch(html, /趋势向上/);
});
