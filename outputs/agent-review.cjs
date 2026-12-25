'use strict';
// From project root: node outputs/agent-review.cjs. Offline diagnostic; no app store, network or writes.
process.env.SGOPS_LOOP_V2 = '1';
const s = require('../src/main/runtime/session');
const assert = require('node:assert/strict');
const msg = i => ({type:'message',role:'assistant',content:String(i)});
const brief = {type:'brief',content:'A'};
// Benchmark candidate ONLY for fixtures starting with brief, default window and message/replacement events.
function tail(events) {
  let head = [], r = [];
  for (const x of events) if (x.type === 'brief/replaced' || !head.length) head = s.projectOne(head,x);
  for (let i=events.length-1;i>0 && r.length<119;i--) {
    const x=events[i]; if (x.type==='message' && x.role) r.push(s.projectOne([],x)[0]);
  }
  return head.concat(r.reverse());
}
function bench(fn,e) {
  const a=[];
  for(let i=0;i<110;i++) {const start=performance.now(); const result=fn(e); const ms=performance.now()-start; assert.equal(result.length,Math.min(120,e.length-1)); if(i>=10)a.push(ms);}
  a.sort((a,b)=>a-b); return [a[49],a[94]].map(v=>+v.toFixed(5));
}
console.log(process.version,require('node:os').cpus()[0].model,'p50/p95 ms');
for(const n of [120,1000,3000]) {
  const events=Array.from({length:n},(_,i)=>i===0?brief:i===21?{type:'brief/replaced',content:'B'}:msg(i));
  assert.deepEqual(tail(events),s.deriveMessages(events));
  console.log(n,bench(s.deriveMessages,events),bench(tail,events));
}
let failures=0;
function check(name,ok,actual) {console.log(ok?'PASS':'FAIL',name,actual); if(!ok) failures++;}
const t={events:[brief,...Array.from({length:20},(_,i)=>msg(i)),{type:'brief/replaced',content:'B'},...Array.from({length:2978},(_,i)=>msg(i))]};
assert.equal(s.dialogOf(t)[0].content,'B'); s.append(t,msg('next'));
check('latest brief B after cap',s.dialogOf(t)[0].content==='B',s.dialogOf(t)[0]);
const history=s.dialogOf({events:[brief,{type:'message',role:'assistant',tool_calls:[{id:'x',type:'function',function:{name:'probe',arguments:'{}'}}]},{type:'message',role:'tool',tool_call_id:'x',content:'ok'},...Array.from({length:118},(_,i)=>msg(i))]});
check('no orphan tool',history[1].role!=='tool',history[1]);
async function reportTest(){
  const Module=require('node:module'), orig=Module._load;
  let input,reply='bad-json',reporter;
  const stubs={'../store':{},'../ai':{configForProfile:()=>({}),rolePrompt:()=>'',execModePrompt:()=>'',complete:async messages=>{input=messages[0].content;return {text:reply};}},'../auditLogger':{},'./shared':{agentCfg:()=>({execMode:'observe'})},'./ticketLedger':{},'./attention':{},'../alerts':{},'../runtime/session':s};
  try {Module._load=function(id,parent,...rest){if(parent?.filename.endsWith('reporter.js')){assert.ok(Object.hasOwn(stubs,id),id);return stubs[id];}return orig.call(this,id,parent,...rest);};reporter=require('../src/main/agent/reporter');} finally {Module._load=orig;}
  const ticket={events:[brief,{type:'message',role:'user',content:'人工回答：ANSWER42'},...Array.from({length:119},(_,i)=>msg(i))],trace:[]};
  const out=await reporter.finalize(ticket,{text:'无法完成，缺少证据'});
  assert.ok(input);check('invalid report not ready',out.status!=='ready',out);
  check('prior answer available to reporter',input.includes('ANSWER42'),input.includes('ANSWER42'));
  reply=JSON.stringify({status:'ready',summary:'完成'});
  const empty=await reporter.finalize(ticket,{text:'无证据'});
  check('no evidence not ready for execution ticket',empty.status!=='ready',empty);
  console.log('failed checks:',failures);process.exitCode=failures?1:0;
}
reportTest().catch(e=>{console.error(e);process.exitCode=2;});
