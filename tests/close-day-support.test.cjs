const test = require('node:test');
const assert = require('node:assert/strict');
const { createRuntime } = require('../scripts/page-runtime.cjs');
const { buildCloseResult } = require('../scripts/collect_close_result.cjs');
const DATE = '2026-09-07';
const plain = value => JSON.parse(JSON.stringify(value));
function setup() {
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [`${DATE}T14:50:00+08:00`])); } static now() { return +new Clock(); } }
  const r = createRuntime({ Date: Clock }); r.run("mode='close'"); return r;
}
function interpolate(knots) {
  return n => {
    const i = knots.findIndex(([end]) => end >= n);
    if (i === 0) return knots[0][1];
    const [a, p] = knots[i - 1], [b, q] = knots[i]; return p + (q - p) * (n - a) / (b - a);
  };
}
function series(price, volume = () => 100, last = 240) {
  return Array.from({ length: last + 1 }, (_, n) => {
    const wall = n <= 120 ? n + 570 : n + 660, close = price(n);
    return { date: DATE, time: `${String(Math.floor(wall / 60)).padStart(2, '0')}:${String(wall % 60).padStart(2, '0')}`, close, high: close, low: close, volume: volume(n) };
  });
}
const strongPrice = interpolate([[0,100],[60,106],[120,101],[210,105],[240,105]]);
const weakPrice = interpolate([[0,100],[60,106],[120,101],[210,100],[240,100]]);
function stock(r, rows, code = '600001') {
  r.context.series = rows;
  r.context.input = { code, name: '走势测试', sector: '测试', currentChange: 1, mainFlow: 1e8, flowRatio: 3, bigBuyCount: 2, bigBuyVolume: 1e5, turnover: 2, speed: .5, fiveMin: 1, sectorScore: 60, signals: [] };
  return r.run("applyCloseWindow(input,series,'close',100)");
}
function score(r, rows) { r.context.rows = rows; r.run('prepareCloseScores(rows)'); }

test('identical tail-window gains distinguish healthy full-day structure from an early spike and fade', () => {
  const r = setup();
  const healthy = stock(r, series(interpolate([[0,100],[60,103],[120,102],[180,104],[210,104.3],[240,104.3]])), '600002');
  const fading = stock(r, series(interpolate([[0,100],[15,112],[120,104],[180,104],[210,104.3],[240,104.3]])));
  score(r, [fading, healthy]);
  assert.equal(healthy.windowChange, fading.windowChange);
  assert.ok(healthy.closeDay.trendScore > fading.closeDay.trendScore);
  assert.ok(healthy.closeDay.support.score > fading.closeDay.support.score);
  assert.ok(healthy.adaptiveScore > fading.adaptiveScore + 8);
  r.context.rows = [fading, healthy]; assert.equal(r.run('rank(rows)[0].code'), healthy.code);
});

test('pullback recovery scores confirmed rebound above continued selling and penalizes fresh lows', () => {
  const r = setup(), strong = stock(r, series(strongPrice)), weak = stock(r, series(weakPrice));
  score(r, [strong, weak]);
  assert.equal(strong.closeDay.support.label, '回落后承接较强');
  assert.ok(strong.closeDay.support.recovery > .7);
  assert.equal(weak.closeDay.support.label, '承接观察不足');
  assert.ok(weak.closeDay.support.score < 35);
  assert.equal(weak.closeDay.support.penalty, 8);
  assert.ok(strong.closeDay.support.score > weak.closeDay.support.score + 30);
});

test('a recent pullback replaces an already recovered morning event; a last-minute bounce is not confirmation', () => {
  const r = setup(), price = interpolate([[0,100],[30,106],[60,101],[190,108],[209,104],[210,104.2],[240,104.2]]);
  const s = stock(r, series(price)), t = s.closeDay.support;
  assert.equal(t.peakTime, '14:10'); assert.equal(t.troughTime, '14:29');
  assert.equal(t.observedMinutes, 1); assert.equal(t.label, '承接观察不足');
  assert.ok(t.score <= 35);
});

test('volume supports the score only when rebound volume exceeds the decline; missing volume is disclosed', () => {
  const r = setup();
  const high = stock(r, series(strongPrice, n => n > 120 ? 200 : 100));
  const low = stock(r, series(strongPrice, n => n > 120 ? 30 : 100));
  const missing = stock(r, series(strongPrice, () => 0));
  score(r, [high, low, missing]);
  assert.equal(high.closeDay.support.volumeReady, true);
  assert.ok(high.closeDay.support.score > low.closeDay.support.score + 10);
  assert.equal(missing.closeDay.support.volumeRatio, null);
  assert.equal(missing.closeDay.aboveMean, null);
  assert.ok(missing.closeMissingFactors.length > 0);
  assert.match(r.run('renderCloseAnalysis(rows[2])'), /量能不足/);
});

test('flat prices and no pullback are neutral, not fabricated strong support', () => {
  const r = setup(), flat = stock(r, series(() => 100)), rising = stock(r, series(n => 100 + n * .01));
  assert.equal(flat.closeDay.trendScore, 50);
  for (const s of [flat, rising]) {
    assert.equal(s.closeDay.support.event, false); assert.equal(s.closeDay.support.score, 50);
    assert.equal(s.closeDay.support.label, '无明显冲高回落');
  }
});

test('all analysis stops at 14:30 and rejects other days, lunch quotes and duplicate minute inflation', () => {
  const r = setup(), original = series(strongPrice), baseline = stock(r, original);
  const altered = original.map(p => p.time > '14:30' ? { ...p, close: 999, high: 999, low: 1, volume: 1e12 } : p);
  altered.push({ ...original[0], time: '12:00', close: 999, volume: 1e12 }, ...original.map(p => ({ ...p, date: '2026-09-04', close: 999 })), ...original);
  altered.reverse();
  const s = stock(r, altered);
  assert.deepEqual(plain(s.closeDay), plain(baseline.closeDay));
  assert.equal(s.trend.at(-1), 105); assert.equal(s.closeDay.trend.at(-1), 105);
  assert.ok(Math.abs(s.windowEndChange - 5) < 1e-9);
  assert.throws(() => stock(r, original.map(p => ({ ...p, date: '2026-09-04' }))), /无数据/);
});

test('incomplete morning data gets no day/support points but a valid tail window remains usable', () => {
  const r = setup(), s = stock(r, series(strongPrice).filter(p => p.time >= '14:00'));
  score(r, [s]);
  assert.equal(s.closeDay.available, false);
  assert.equal(s.closeFactorScores.dayTrend, null); assert.equal(s.closeFactorScores.support, null);
  assert.ok(Number.isFinite(s.adaptiveScore));
  assert.match(r.run('renderCloseAnalysis(rows[0])'), /分时覆盖不足/);
  assert.match(r.run('closeTrendChart(rows[0])'), /仅尾盘分时/);
});

test('Eastmoney and Tencent feed equivalent day/support analysis including the opening-price boundary', async () => {
  const r = setup(), source = series(strongPrice, () => 100, 210).slice(1);
  r.context.em = { data: { preClose: 100, trends: source.map(p => `${p.date} ${p.time},100,${p.close},${p.high},${p.low},100`) } };
  r.context.tx = { data: { sh600001: { data: { date: DATE.replaceAll('-', ''), data: source.map((p, i) => `${p.time.replace(':', '')} ${p.close} ${(i + 1) * 100}`) } } } };
  r.run('fetchJson=async()=>em;fetch=async()=>({ok:true,json:async()=>tx})');
  const a = await r.run("loadEastmoneyWindow({code:'600001',openPrice:100,previousClose:100},'close')");
  const b = await r.run("loadTencentWindow({code:'600001',openPrice:100,previousClose:100},'close')");
  assert.equal(a.closeDay.available, true); assert.deepEqual(plain(a.closeDay), plain(b.closeDay));
});

test('collector and browser recovery freeze the same v2 factor inputs and ranking', async () => {
  const r = setup(), input = stock(r, series(strongPrice));
  r.context.market = [{ ...plain(input), code: '600001' }, { ...plain(input), code: '600002' }];
  r.run("loadWindow=async s=>applyCloseWindow(s,series,'close',100);loadSignalCandidates=async()=>structuredClone(market)");
  const result = await buildCloseResult(r, { source: 'fixture', rows: r.context.market, events: [], coverage: {} }, { tradeDate: DATE, captureStartedAt: `${DATE}T14:30:03+08:00`, captureCompletedAt: `${DATE}T14:30:20+08:00` });
  const recovered = await r.run("buildRecoveredClose('2026-09-07','main')");
  assert.equal(result.modelVersion, r.run('CLOSE_MODEL_VERSION'));
  assert.equal(result.universes.main.dayAnalysisReady, 2);
  assert.deepEqual(result.universes.main.picks.map(s => s.code), recovered.picks.map(s => s.code));
  for (let i = 0; i < recovered.picks.length; i++) {
    assert.deepEqual(plain(result.universes.main.picks[i].closeFactorScores), plain(recovered.picks[i].closeFactorScores));
    assert.equal(result.universes.main.picks[i].score, recovered.picks[i].score);
  }
  r.context.frozen = { ...plain(result), snapshotId: 'v2-frozen' };
  r.run('mainOnly=true;applyFrozenClose(frozen)');
  const original = plain(r.run('stocks.map(({currentChange,...s})=>s)'));
  r.run("applyCloseLiveChanges([{code:'600001',change:8,time:Date.now()}])");
  assert.equal(r.run("stocks.find(s=>s.code==='600001').currentChange"), 8);
  assert.deepEqual(plain(r.run('stocks.map(({currentChange,...s})=>s)')), original);
});

test('a partial Eastmoney day tries Tencent history and retains its valid tail window if fallback fails', async () => {
  const r = setup(), source = series(strongPrice, () => 100, 210);
  r.context.em = { data: { preClose: 100, trends: source.filter(p => p.time >= '14:00').map(p => `${p.date} ${p.time},${p.close},${p.close},${p.high},${p.low},100`) } };
  r.context.tx = { data: { sh600001: { data: { date: DATE.replaceAll('-', ''), data: source.slice(1).map((p, i) => `${p.time.replace(':', '')} ${p.close} ${(i + 1) * 100}`) } } } };
  r.run('fetchJson=async()=>em;fetch=async()=>({ok:true,json:async()=>tx})');
  const complete = await r.run("loadWindow({code:'600001',openPrice:100,previousClose:100},'close')");
  assert.equal(complete.minuteProvider, 'Tencent'); assert.equal(complete.closeDay.available, true);
  assert.ok(Math.abs(complete.closeDay.openChange - 5) < 1e-9);
  r.run("fetch=async()=>{throw Error('unavailable')}");
  const partial = await r.run("loadWindow({code:'600001',openPrice:100,previousClose:100},'close')");
  assert.equal(partial.minuteProvider, 'Eastmoney'); assert.equal(partial.closeDay.available, false);
  assert.ok(Number.isFinite(partial.windowChange));
});

test('legacy frozen snapshots and caches keep their original ranking and factor labels', async () => {
  const r = setup(), pick = { code:'600001',name:'旧版',score:82,windowChange:1,windowEndChange:2,mainFlow:1e8,frozenClose:true,trend:[100,101] };
  r.context.snapshot = { schemaVersion:1,modelVersion:r.run('CLOSE_LEGACY_MODEL_VERSION'),tradeDate:DATE,status:'final',selectionTime:'14:30',snapshotId:'legacy',captureStartedAt:`${DATE}T14:30:03+08:00`,captureCompletedAt:`${DATE}T14:30:20+08:00`,universes:{main:{scannedCount:100,picks:[pick]},all:{scannedCount:100,picks:[pick]}} };
  r.run('localStorage.setItem(closeCacheKey(CLOSE_LEGACY_MODEL_VERSION),JSON.stringify(snapshot));fetch=async()=>{throw Error("offline")}');
  const loaded = await r.run('loadFrozenClose()'); r.context.loaded = loaded; r.run('applyFrozenClose(loaded)');
  assert.equal(r.run('stocks[0].score'), 82); assert.deepEqual(plain(loaded), plain(r.context.snapshot));
  assert.doesNotMatch(r.elements.get('factors').innerHTML, /回落承接/);
  assert.match(r.run('renderCloseAnalysis(stocks[0])'), /旧版冻结/);
});

test('selecting the fourth or fifth recommendation exposes its own full-day and support analysis', () => {
  const r = setup(), s = stock(r, series(strongPrice)); score(r, [s]);
  r.context.list = Array.from({ length:5 }, (_,i) => ({ ...plain(s), code:String(600001+i), name:'推荐'+(i+1), score:90-i }));
  r.run("stocks=list;selectedCode='600005';renderRec()");
  const html = r.elements.get('recList').innerHTML;
  assert.match(html, /推荐5/); assert.match(html, /No\.5/); assert.match(html, /全天（开盘至14:30）/); assert.match(html, /回落后承接较强/);
});
