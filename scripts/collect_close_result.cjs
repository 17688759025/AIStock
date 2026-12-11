#!/usr/bin/env node
// Capture selection inputs around 14:30, then freeze one daily result. If an
// Actions runner starts late, it may still recover the same day's inputs; all
// minute-series reads remain cut at the fixed 14:00–14:30 window.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRuntime } = require('./page-runtime.cjs');
const { makeRequest, mapLimit, writeOnce } = require('./collect_auction_result.cjs');
const { planCloseRun, waitForCloseCapture } = require('./close-run-plan.cjs');

const ROOT = path.join(__dirname, '..');
const FIELDS = 'f2,f3,f6,f8,f10,f11,f12,f14,f17,f18,f22,f62,f100,f124,f184';
const FILTER = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048';
const TYPES = '8201,8202,8193,4,64,8207,8209,8211,8213,8215';
const instant = (date, time) => Date.parse(`${date}T${time}+08:00`);
const day = (now = new Date()) => new Date(+now + 8 * 3600000).toISOString().slice(0, 10);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function updateCloseIndex(root = ROOT) {
  const dir = path.join(root, 'data', 'close');
  fs.mkdirSync(dir, { recursive: true });
  const dates = fs.readdirSync(dir).map(name => name.match(/^(\d{4}-\d{2}-\d{2})\.result\.json$/)?.[1]).filter(Boolean).sort().reverse();
  let updatedAt = null;
  for (const date of dates) {
    try { const value = JSON.parse(fs.readFileSync(path.join(dir, `${date}.result.json`), 'utf8')); if (value.generatedAt && (!updatedAt || value.generatedAt > updatedAt)) updatedAt = value.generatedAt; } catch {}
  }
  const output = path.join(dir, 'index.json'), content = JSON.stringify({ schemaVersion: 1, updatedAt, dates }, null, 2) + '\n';
  if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== content) fs.writeFileSync(output, content);
  return { output, dates };
}

function assertCloseCaptureTime(now, date) {
  if (!Number.isFinite(+now) || +now < instant(date, '14:30:00') || +now >= instant(date, '24:00:00')) {
    throw new Error('尾盘采集必须在当日 14:30 至午夜前完成');
  }
}

async function eastmoney(request, endpoint, params) {
  let error;
  for (const host of ['push2.eastmoney.com', '82.push2.eastmoney.com', '20.push2.eastmoney.com']) {
    try {
      const j = await request(`https://${host}/api/qt/${endpoint}?${new URLSearchParams(params)}`, 3500);
      if (!j?.data?.diff) throw new Error('Empty Eastmoney response');
      return Object.values(j.data.diff);
    } catch (e) { error = e; }
  }
  throw error;
}

async function collectEvents(request, { debug = false } = {}) {
  const events = new Map(), pageSize = 500;
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ type: TYPES, pageindex: String(page), pagesize: String(pageSize), ut: '7eea3edcaed734bea9cbfc24409ed989', dpt: 'wzchanges' });
    const j = await request('https://push2ex.eastmoney.com/getAllStockChanges?' + params, 4000);
    const rows = j?.data?.allstock, total = Number(j?.data?.tc);
    if (!Array.isArray(rows) || !Number.isFinite(total) || total < 0) throw new Error('Invalid stock-change response');
    if (rows.some(e => !/^\d{6}$/.test(String(e.c)) || !Number.isFinite(Number(e.tm)))) throw new Error('Invalid stock-change record');
    for (const e of rows) {
      if (Number(e.tm) >= 140000 && Number(e.tm) <= 143000) events.set([e.c,e.tm,e.t,e.i].join('|'), e);
    }
    const reachedStart = rows.some(e => Number(e.tm) < 140000);
    const exhausted = page * pageSize + rows.length >= total;
    if (debug || reachedStart || exhausted) return { events: [...events.values()], pages: page + 1, complete: !debug, total };
    if (rows.length < pageSize) throw new Error('Stock-change pagination is incomplete');
  }
  throw new Error('Stock-change limit reached before covering 14:00–14:30');
}

function freshQuote(row, date, debug = false, allowLate = false) {
  const stamp = Number(row.f124) * 1000;
  const validTime = debug ? Number.isFinite(stamp) && day(new Date(stamp)) === date
    : allowLate ? stamp >= instant(date, '14:30:00') && stamp < instant(date, '24:00:00')
    : stamp >= instant(date, '14:30:00') && stamp < instant(date, '14:31:00');
  return validTime && typeof row.f3 === 'number' && Number(row.f2) > 0 && Number(row.f18) > 0;
}

async function collectCloseInputs(runtime, request, date, debug = false, allowLate = false) {
  const specs = [['f62',1,'主力流入Top200'],['f62',2,'主力流入Top200'],['f22',1,'涨速Top100']];
  const jobs = specs.map(async ([fid,pn,label]) => {
    const rows = await eastmoney(request, 'clist/get', { pz:'100',pn:String(pn),po:'1',np:'1',fltt:'2',invt:'2',fid,fs:FILTER,fields:FIELDS });
    return { rows, label };
  });
  const results = await Promise.allSettled([...jobs, collectEvents(request, { debug })]);
  const rankingResults = results.slice(0,3).filter(r => r.status === 'fulfilled').map(r => r.value);
  const eventResult = results[3].status === 'fulfilled' ? results[3].value : null;
  // A truncated anomaly list would silently change grab scores. Treat it as
  // missing, record that in the snapshot, and never substitute a later list.
  const events = eventResult?.events || [];
  Object.assign(runtime.context, { frozenRankings: rankingResults, capturedEvents: events });
  const seeds = runtime.run(`mergeCandidates([
   ...frozenRankings.map(x=>normalize(x.rows).map(s=>({...s,signals:[x.label]}))),
   aggregateBullishEvents(capturedEvents,'close')
  ])`);
  if (seeds.length < 50) throw new Error('Insufficient 14:30 candidate sources');
  const batches = Array.from({ length: Math.ceil(seeds.length / 100) }, (_, i) => seeds.slice(i*100,(i+1)*100));
  const quoteRows = (await mapLimit(batches, 4, list => eastmoney(request, 'ulist.np/get', {
    fltt:'2',fields:FIELDS,secids:list.map(s=>(s.code.startsWith('6')?'1.':'0.')+s.code).join(','),
  }))).flat();
  const fresh = quoteRows.filter(q => freshQuote(q, date, debug, allowLate));
  if (new Set(fresh.map(q=>String(q.f12))).size < seeds.length*.9) throw new Error('14:30 candidate quotes are incomplete or stale');
  runtime.context.closeQuoteRows = fresh;runtime.context.closeSeeds = seeds;
  const rows = runtime.run(`(()=>{const quotes=new Map(normalize(closeQuoteRows).map(s=>[s.code,s])),raw=new Map(closeQuoteRows.map(s=>[String(s.f12),s]));return closeSeeds.filter(s=>quotes.has(s.code)).map(s=>({...s,...quotes.get(s.code),
   anomalyScore:s.anomalyScore,bigBuyCount:s.bigBuyCount||0,bigBuyVolume:s.bigBuyVolume||0,
   snapshotPrice:Number(raw.get(s.code).f2),snapshotChange:Number(raw.get(s.code).f3),
   quoteTime:Number(raw.get(s.code).f124)*1000,
   flowDataReady:Number.isFinite(raw.get(s.code).f62)&&Number.isFinite(raw.get(s.code).f184),
   signals:[...s.signals,...(${!eventResult}?['14:30异动接口缺失']:[])]
  }))})()`);
  return { rows, source: `Eastmoney · ${allowLate ? '尾盘延迟补采' : '14:30资金与异动'}`, events, coverage: {
    rankingPages:rankingResults.length, expectedRankingPages:3, eventComplete:!!eventResult?.complete,
    eventPages:eventResult?.pages||0, capturedEvents:events.length, capturedQuotes:rows.length,
  }};
}

async function buildCloseResult(runtime, inputs, meta) {
  Object.assign(runtime.context, { closeInputs: inputs, closeMeta: meta, closeMapLimit: mapLimit });
  return runtime.run(`(async()=>{
   mode='close';mainOnly=false;activeWindow=null;dataProvider=closeInputs.source;
   const base=closeInputs.rows.filter(s=>s.currentChange>-9.5&&!isNearLimit(s));
   const shortlist=list=>[...list].sort((a,b)=>closePreScore(b)-closePreScore(a)||a.code.localeCompare(b.code)).slice(0,120);
   const union=stableStocks([...shortlist(base),...shortlist(base.filter(isMainBoard))]);
   const done=await closeMapLimit(union,8,async s=>{try{return await loadWindow(structuredClone(s),'close')}catch(e){return null}});
   // The fixed close window is the source of truth for delayed runs too.
   // Never expose a late current quote as the historical 14:30 price/change.
   const ready=done.filter(Boolean).map(s=>{
    const previous=Number(s.previousClose),change=Number(s.windowEndChange);
    if(Number.isFinite(previous)&&previous>0&&Number.isFinite(change))return {...s,snapshotPrice:previous*(1+change/100),snapshotChange:change,quoteTime:Date.parse(closeMeta.tradeDate+'T14:30:00+08:00'),snapshotBasis:'14:00–14:30分钟线'};
    return s;
   }),byCode=new Map(ready.map(s=>[s.code,s]));
   if(union.length&&!ready.length)throw Error('14:00–14:30 minute data unavailable; cannot freeze an empty result as a successful scan');
   const universes={};
   for(const scope of ['main','all']){
    mainOnly=scope==='main';const market=structuredClone(closeInputs.rows.filter(s=>!mainOnly||isMainBoard(s)));enrichMarket(market);
    const sectorByCode=new Map(market.map(s=>[s.code,s.sectorScore]));
    const selected=shortlist(base.filter(s=>!mainOnly||isMainBoard(s))),valid=selected.filter(s=>byCode.has(s.code)).map(s=>({...structuredClone(byCode.get(s.code)),sectorScore:sectorByCode.get(s.code)}));
    const candidates=valid.filter(s=>!isNearLimit(s)&&s.windowChange>-.8&&((s.mainFlow||0)>0||(s.bigBuyCount||0)>0));
    prepareCloseScores(candidates);const picks=rank(candidates).map(s=>({...s,frozenClose:true}));
    universes[scope]={scannedCount:market.length,shortlistedCount:selected.length,minuteReady:valid.length,dayAnalysisReady:valid.filter(s=>s.closeDay?.available).length,candidateCount:candidates.length,candidates:structuredClone(candidates),picks};
   }
   return{schemaVersion:1,modelVersion:CLOSE_MODEL_VERSION,modelWeights:structuredClone(CLOSE_WEIGHTS),analysisWindow:'09:30–14:30',tradeDate:closeMeta.tradeDate,selectionTime:'14:30',windowStart:'14:00',windowEnd:'14:30',status:'final',debug:false,timezone:'Asia/Shanghai',...closeMeta,recoveredLate:closeMeta.captureMode==='late-recovery',snapshotBasis:'14:00–14:30分钟线',source:closeInputs.source,sourceCoverage:closeInputs.coverage,events:closeInputs.events,universes};
  })()`);
}

async function main() {
  const debug=process.argv.includes('--debug'),captureOnly=process.argv.includes('--capture-only'),scoreOnly=process.argv.includes('--score-only'),recovery=process.argv.includes('--no-wait'),date=process.env.CLOSE_TARGET_DATE||day();
  if(captureOnly&&scoreOnly||debug&&(captureOnly||scoreOnly))throw Error('Conflicting close collector modes');
  if(!debug){const plan=planCloseRun({date,recovery});if(!plan.collect){console.log('Skip close collection:',JSON.stringify(plan));return;}}
  const output=debug?'/tmp/close-result-debug.json':path.join(ROOT,'data','close',`${date}.result.json`);
  const captureFile=path.join(ROOT,'data','close',`${date}.capture.json`);
  if(!debug&&fs.existsSync(output)){updateCloseIndex();console.log('Already frozen:',output);return;}
  let inputs, captureStartedAt, captureCompletedAt, captureMode;
  if(!debug&&fs.existsSync(captureFile)){
    const saved=JSON.parse(fs.readFileSync(captureFile,'utf8'));
    if(saved.kind!=='close-capture'||saved.tradeDate!==date||!saved.inputs)throw Error('Saved close capture is invalid');
    inputs=saved.inputs;captureStartedAt=saved.captureStartedAt;captureCompletedAt=saved.captureCompletedAt;captureMode=saved.captureMode||'on-time';
    console.log('Resume from saved close capture:',captureFile);
  } else if(scoreOnly) {
    throw Error('No saved close capture; scoring cannot fetch replacement 14:30 quotes');
  } else {
   if(!debug){
    const plan=await waitForCloseCapture(date,{recovery});
    if(!plan.collect){console.log('Skip close collection:',JSON.stringify(plan));return;}
    assertCloseCaptureTime(new Date(),date);
   }
   captureMode='on-time';
   const captureRequest=makeRequest(debug?Date.now()+60000:Math.min(Date.now()+120000,instant(date,'24:00:00')));
   const runtime=createRuntime({collectorDate:date});runtime.run('tradeDateKey=()=>collectorDate');
   captureStartedAt=new Date().toISOString();let error;
   // Retry the complete input batch; late runs are allowed to recover the same
   // trading date and their minute-series scoring is still fixed at 14:00–14:30.
   for(let attempt=1;attempt<=3&&!inputs;attempt++){
    if(!debug)assertCloseCaptureTime(new Date(),date);
    const late=!debug&&Date.now()>=instant(date,'14:31:00');
    if(late)captureMode='late-recovery';
    try{inputs=await collectCloseInputs(runtime,captureRequest,date,debug,late)}catch(e){error=e;console.error('Close capture attempt '+attempt+' failed:',e.message);if(attempt<3)await sleep(250)}
   }
   if(!inputs)throw error||new Error('14:30 close inputs unavailable');
   captureCompletedAt=new Date().toISOString();
   if(!debug){assertCloseCaptureTime(new Date(captureStartedAt),date);assertCloseCaptureTime(new Date(captureCompletedAt),date);if(Date.parse(captureCompletedAt)>=instant(date,'14:31:00'))captureMode='late-recovery';}
   if(captureOnly){
    const capture={schemaVersion:1,kind:'close-capture',tradeDate:date,debug:false,captureMode,captureStartedAt,captureCompletedAt,inputs};
    capture.checksum=crypto.createHash('sha256').update(JSON.stringify(capture)).digest('hex');
    writeOnce(captureFile,capture);console.log(JSON.stringify({captureFile,coverage:inputs.coverage}));return;
   }
  }
  if(!debug&&!fs.existsSync(captureFile)){
    const capture={schemaVersion:1,kind:'close-capture',tradeDate:date,debug:false,captureMode:captureMode||'on-time',captureStartedAt,captureCompletedAt,inputs};
    capture.checksum=crypto.createHash('sha256').update(JSON.stringify(capture)).digest('hex');writeOnce(captureFile,capture);
  }
  if(captureOnly)return;
  if(!debug)assertCloseCaptureTime(new Date(),date);
  const historyRequest=makeRequest(debug?Date.now()+240000:Math.min(Date.now()+240000,instant(date,'24:00:00')));
  const runtime=createRuntime({collectorDate:date});runtime.run('tradeDateKey=()=>collectorDate');
  runtime.context.closeRequest=historyRequest;
  runtime.context.fetch=async url=>({ok:true,json:async()=>historyRequest(url,5000)});
  runtime.run('requestNode=(url,timeout)=>closeRequest(url,timeout)');
  const result=await buildCloseResult(runtime,inputs,{tradeDate:date,captureMode:captureMode||'on-time',captureStartedAt,captureCompletedAt});
  result.generatedAt=new Date().toISOString();result.debug=debug;result.snapshotId=crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex');
  if(!debug){
    // Result publication may happen any time before local midnight. The
    // minute window is already fixed at 14:00–14:30, so no later quote is used.
    assertCloseCaptureTime(new Date(),date);
    runtime.context.builtClose=result;runtime.run('validateFrozenClose(builtClose)');writeOnce(output,result);updateCloseIndex();
  }else fs.writeFileSync(output,JSON.stringify(result));
  console.log(JSON.stringify({output,snapshotId:result.snapshotId,coverage:inputs.coverage,counts:Object.fromEntries(Object.entries(result.universes).map(([k,v])=>[k,{candidates:v.scannedCount,minuteReady:v.minuteReady,picks:v.picks.length}]))}));
}

module.exports={assertCloseCaptureTime,collectEvents,freshQuote,collectCloseInputs,buildCloseResult,updateCloseIndex};
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1});
