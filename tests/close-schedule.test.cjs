const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=name=>fs.readFileSync(path.join(__dirname,'../.github/workflows',name),'utf8');
test('close capture has ten independent starts and enough time for bounded early wait',()=>{
 const s=read('close-snapshot.yml');
 for(const cron of ['17 1,2,3 * * 1-5','27,57 4 * * 1-5','27,57 5 * * 1-5','20,25,30 6 * * 1-5'])assert.ok(s.includes(cron));
 const {MAX_WAIT_MS}=require('../scripts/close-run-plan.cjs');
 const budget=Number(s.match(/timeout-minutes: (\d+)/)[1])*60000;
 assert.ok(budget>MAX_WAIT_MS+10*60000);
 assert.ok(s.includes('group: close-snapshot-${{ github.run_id }}'));
 assert.ok(s.includes('cancel-in-progress: false'));
 assert.ok(s.includes('git restore --source=origin/main --worktree -- "$target"'));
 assert.ok(s.includes("always() && steps.plan.outputs.collect == 'true'"));
 assert.ok(s.includes("workflows: ['Premarket candidate collector']"));
 assert.ok(s.includes("github.event.workflow_run.conclusion == 'success'"));
});
test('close rescue runs after collection and keeps retrying through local midnight',()=>{
 const s=read('close-score-rescue.yml');
 for(const text of ['35,45,55 6 * * 1-5','15 7 * * 1-5','*/30 7-15 * * 1-5','50 15 * * 1-5',"workflows: ['Close snapshot collector']",'types: [completed]','--score-only','node scripts/collect_close_result.cjs'])assert.ok(s.includes(text));
 assert.ok(s.includes("github.event.workflow_run.head_branch == 'main'"));
 assert.ok(s.includes('node scripts/close-run-plan.cjs --recovery'));
 assert.ok(s.includes('--score-only --no-wait'));
 assert.ok(s.includes('node scripts/collect_close_result.cjs --no-wait'));
 assert.ok(s.includes("github.event.workflow_run.event == 'workflow_run'"));
});
test('both workflows gate collection and publishing and use the frozen trade date',()=>{
 for(const name of ['close-snapshot.yml','close-score-rescue.yml']){
  const s=read(name);
  assert.ok(s.includes('actions: read'));
  assert.ok(s.includes('GH_TOKEN: ${{ github.token }}'));
  assert.ok(s.includes('id: plan'));
  assert.ok(s.includes("steps.plan.outputs.collect == 'true'"));
  assert.ok(s.includes('CLOSE_TARGET_DATE'));
  assert.ok(!s.includes('$(date +%F)'));
  assert.ok(!s.includes('$(TZ=Asia/Shanghai date +%F)'));
 }
});
