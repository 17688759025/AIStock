const fs = require('node:fs');

const MAX_WAIT_MS = 345 * 60000;
const shanghaiDate = now => new Date(+now + 8 * 3600000).toISOString().slice(0, 10);
const captureAt = date => Date.parse(`${date}T14:30:03+08:00`);

function planCloseRun({ now = Date.now(), date = shanghaiDate(now), recovery = false } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) throw Error('Invalid close trade date');
  const skip = reason => ({ collect: false, date, waitMs: 0, reason });
  if (date !== shanghaiDate(now)) return skip('采集日期已过期或尚未到达，不转成另一天的任务');
  if ([0, 6].includes(new Date(`${date}T12:00:00+08:00`).getUTCDay())) return skip('周末不采集');
  const waitMs = Math.max(0, captureAt(date) - now);
  if (recovery && waitMs) return skip('尚未到14:30，补救任务直接退出，不等待');
  if (waitMs > MAX_WAIT_MS) return skip('距离14:30超过345分钟，不进入长时间等待');
  return { collect: true, date, waitMs, reason: waitMs ? '等待当日14:30:03' : '采集当日14:00–14:30窗口' };
}

function resolveCloseDate({ eventName, event = {}, runCreatedAt, now = Date.now() }) {
  const source = eventName === 'workflow_run' ? event.workflow_run : null;
  // Premarket can start on the prior UTC date (20:35/22:35). Its Shanghai
  // creation date, rather than the UTC date used by close cron, is the target.
  if (source?.name === 'Premarket candidate collector') {
    const created = Date.parse(source.created_at);
    if (!Number.isFinite(created)) throw Error('无法确认盘前任务日期');
    return shanghaiDate(created);
  }
  if (eventName === 'schedule' || source?.name === 'Close snapshot collector' || source?.event === 'schedule') {
    const created = Date.parse(source?.created_at || runCreatedAt);
    if (!Number.isFinite(created)) throw Error('无法确认定时任务创建日期，拒绝按当前日期补采');
    // All close schedules run between 01:17 and 15:50 UTC. Their intended
    // Shanghai trade date is the UTC calendar date, even if delivery is late
    // enough to cross Shanghai midnight. Never retarget such a run to today.
    return new Date(created).toISOString().slice(0, 10);
  }
  return event.inputs?.trade_date || shanghaiDate(now);
}

async function waitForCloseCapture(date, { recovery = false, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const plan = planCloseRun({ date, now: now(), recovery });
  if (!plan.collect) return plan;
  while (now() < captureAt(date)) {
    if (shanghaiDate(now()) !== date) throw Error('等待期间已跨日，停止尾盘采集');
    await sleep(Math.min(30000, captureAt(date) - now()));
  }
  if (shanghaiDate(now()) !== date) throw Error('等待期间已跨日，停止尾盘采集');
  return { ...plan, waitMs: 0 };
}

async function prepareCloseRun({ env = process.env, recovery = false, now = Date.now(), request = fetch } = {}) {
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  let runCreatedAt;
  if (env.GITHUB_EVENT_NAME === 'schedule') {
    if (!env.GITHUB_REPOSITORY || !env.GITHUB_RUN_ID || !env.GH_TOKEN) throw Error('Missing close run context');
    const response = await request(`${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GH_TOKEN}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error(`无法确认定时任务日期：GitHub HTTP ${response.status}`);
    runCreatedAt = (await response.json()).created_at;
  }
  const debug = event.inputs?.debug === true || event.inputs?.debug === 'true';
  const date = debug ? shanghaiDate(now) : resolveCloseDate({ eventName: env.GITHUB_EVENT_NAME, event, runCreatedAt, now });
  const plan = debug ? { collect: true, date, waitMs: 0, reason: '调试采集，不发布正式文件' } : planCloseRun({ date, now, recovery });
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `collect=${plan.collect}\ndate=${plan.date}\n`);
  if (env.GITHUB_ENV) fs.appendFileSync(env.GITHUB_ENV, `CLOSE_TARGET_DATE=${plan.date}\n`);
  console.log(JSON.stringify(plan));
  return plan;
}

module.exports = { MAX_WAIT_MS, planCloseRun, resolveCloseDate, waitForCloseCapture, prepareCloseRun };
if (require.main === module) prepareCloseRun({ recovery: process.argv.includes('--recovery') }).catch(e => { console.error(e.message); process.exitCode = 1; });
