const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { planCloseRun, resolveCloseDate, waitForCloseCapture, prepareCloseRun } = require('../scripts/close-run-plan.cjs');
const at = time => Date.parse(`2026-12-10T${time}+08:00`);

test('a scheduled run delivered after Shanghai midnight retains its original trade date and skips', () => {
  const date = resolveCloseDate({ eventName: 'schedule', runCreatedAt: '2026-12-09T21:01:32Z', now: at('05:01:32') });
  assert.equal(date, '2026-12-09');
  assert.equal(planCloseRun({ date, now: at('05:01:32') }).collect, false);
  for (const event of ['schedule', 'workflow_run']) {
    const source = { workflow_run: { name: 'Close snapshot collector', event, created_at: '2026-12-09T21:01:32Z' } };
    assert.equal(resolveCloseDate({ eventName: 'workflow_run', event: source, now: at('08:01:56') }), '2026-12-09');
  }
  assert.throws(() => resolveCloseDate({ eventName: 'schedule', now: at('05:01:32') }), /无法确认/);
});

test('only bounded same-day waiting is allowed; recovery never sleeps before capture', async () => {
  for (const time of ['02:11:19', '05:01:32', '08:01:56']) assert.equal(planCloseRun({ now: at(time) }).collect, false);
  const early = planCloseRun({ now: at('09:17:00') });
  assert.equal(early.collect, true); assert.equal(early.waitMs, 313 * 60000 + 3000);
  let waits = 0;
  const skipped = await waitForCloseCapture('2026-12-10', { recovery: true, now: () => at('13:59:00'), sleep: async () => { waits++; } });
  assert.equal(skipped.collect, false); assert.equal(waits, 0);
  assert.equal(planCloseRun({ now: at('23:50:00'), recovery: true }).collect, true);
});

test('waits until 14:30:03 using short sleeps and rejects a midnight jump', async () => {
  let clock = at('14:29:00'), waits = [];
  await waitForCloseCapture('2026-12-10', { now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } });
  assert.equal(clock, at('14:30:03')); assert.deepEqual(waits, [30000, 30000, 3000]);
  clock = at('14:29:00');
  await assert.rejects(() => waitForCloseCapture('2026-12-10', { now: () => clock, sleep: async () => { clock = at('23:59:59') + 2000; } }), /跨日/);
});

test('manual runs can specify a trade date but future, expired and weekend tasks skip', () => {
  assert.equal(resolveCloseDate({ eventName: 'workflow_dispatch', event: { inputs: { trade_date: '2026-12-09' } }, now: at('14:35:00') }), '2026-12-09');
  for (const date of ['2026-12-09', '2026-12-11']) assert.equal(planCloseRun({ date, now: at('14:35:00') }).collect, false);
  assert.equal(planCloseRun({ now: Date.parse('2026-12-12T14:35:00+08:00') }).collect, false);
  assert.throws(() => planCloseRun({ date: '2026-02-30' }), /Invalid/);
});

test('workflow preparation reads run metadata, freezes the date and gates later steps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistock-close-plan-'));
  try {
    const env = { GITHUB_EVENT_NAME: 'schedule', GITHUB_REPOSITORY: '17688759025/AIStock', GITHUB_RUN_ID: '123', GH_TOKEN: 'test-placeholder', GITHUB_OUTPUT: path.join(dir, 'output'), GITHUB_ENV: path.join(dir, 'env') };
    const requests = [];
    const request = async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ created_at: '2026-12-09T21:01:32Z' }) }; };
    const plan = await prepareCloseRun({ env, now: at('05:01:32'), request });
    assert.equal(plan.collect, false);
    assert.equal(requests[0].url, 'https://api.github.com/repos/17688759025/AIStock/actions/runs/123');
    assert.match(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), /collect=false\ndate=2026-12-09/);
    assert.equal(fs.readFileSync(env.GITHUB_ENV, 'utf8'), 'CLOSE_TARGET_DATE=2026-12-09\n');
    await assert.rejects(() => prepareCloseRun({ env, request: async () => ({ ok: false, status: 403 }) }), /HTTP 403/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a queued same-day run still captures, while a cross-day parent and debug run use their own rules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistock-close-events-'));
  try {
    const eventFile = path.join(dir, 'event.json');
    fs.writeFileSync(eventFile, JSON.stringify({ workflow_run: { event: 'schedule', created_at: '2026-12-09T21:01:32Z' } }));
    const parent = await prepareCloseRun({ env: { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: eventFile }, recovery: true, now: at('08:01:56'), request: () => { throw Error('Must use parent metadata'); } });
    assert.equal(parent.collect, false); assert.equal(parent.date, '2026-12-09');
    const queuedDate = resolveCloseDate({ eventName: 'schedule', runCreatedAt: '2026-12-10T01:17:00Z', now: at('14:45:00') });
    assert.equal(planCloseRun({ date: queuedDate, now: at('14:45:00'), recovery: true }).collect, true);
    fs.writeFileSync(eventFile, JSON.stringify({ inputs: { debug: 'true' } }));
    const debug = await prepareCloseRun({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: eventFile }, now: at('08:00:00') });
    assert.equal(debug.collect, true); assert.equal(debug.waitMs, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('premarket completion wakes close capture before 14:30, including prior-UTC-day schedules', () => {
  for (const [created, time] of [['2026-12-09T20:35:00Z', '08:50:00'], ['2026-12-10T04:59:00Z', '13:00:09']]) {
    const event = { workflow_run: { name: 'Premarket candidate collector', event: 'schedule', created_at: created } };
    const date = resolveCloseDate({ eventName: 'workflow_run', event, now: at(time) });
    assert.equal(date, '2026-12-10');
    const plan = planCloseRun({ date, now: at(time) });
    assert.equal(plan.collect, true); assert.ok(plan.waitMs > 0);
  }
  const old = { workflow_run: { name: 'Premarket candidate collector', event: 'schedule', created_at: '2026-12-09T04:59:00Z' } };
  const date = resolveCloseDate({ eventName: 'workflow_run', event: old, now: at('08:00:00') });
  assert.equal(planCloseRun({ date, now: at('08:00:00') }).collect, false);
});

test('collector CLI immediately exits for an expired date without touching tracked data', () => {
  const result = spawnSync(process.execPath, ['scripts/collect_close_result.cjs', '--capture-only'], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, CLOSE_TARGET_DATE: '2000-01-03' }, encoding: 'utf8', timeout: 2000,
  });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /采集日期已过期/);
});

test('collector CLI retries as late recovery when an on-time request crosses 14:31', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistock-close-retry-'));
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    for (const file of ['collect_close_result.cjs','collect_auction_result.cjs','close-run-plan.cjs','page-runtime.cjs']) fs.copyFileSync(path.join(__dirname, '..', 'scripts', file), path.join(dir, 'scripts', file));
    fs.copyFileSync(path.join(__dirname, '..', 'bid-compass.html'), path.join(dir, 'bid-compass.html'));
    const preload = path.join(dir, 'clock.cjs');
    fs.writeFileSync(preload, `
      const RealDate=Date;let clock=RealDate.parse('2026-12-10T14:30:59+08:00');
      global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[clock]))}static now(){return clock}};
      global.fetch=async url=>{
        if(url.includes('getAllStockChanges'))return{ok:true,json:async()=>({data:{tc:0,allstock:[]}})};
        if(url.includes('ulist.np/get'))clock=RealDate.parse('2026-12-10T14:31:02+08:00');
        const rows=Array.from({length:50},(_,i)=>({f12:String(600000+i),f14:'模拟'+i,f2:10,f18:10,f17:10,f3:1,f6:1e8,f10:1,f8:1,f62:1e7,f184:3,f22:1,f124:clock/1000}));
        return{ok:true,json:async()=>({data:{diff:rows}})};
      };
    `);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/collect_close_result.cjs', '--capture-only'], { cwd: dir, env: { ...process.env, CLOSE_TARGET_DATE: '2026-12-10' }, encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /attempt 1 failed.*stale/);
    const capture = JSON.parse(fs.readFileSync(path.join(dir, 'data/close/2026-12-10.capture.json'), 'utf8'));
    assert.equal(capture.captureMode, 'late-recovery'); assert.equal(capture.tradeDate, '2026-12-10');
    assert.equal(capture.inputs.rows.length, 50);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
