const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createMonitor,safeToActivate}=require('../piechart-updates.js');
function fixture(){
  const events=new Map(), sent=[], jobs=[];
  const target=()=>({addEventListener(type,fn){events.set(type,fn);},removeEventListener(type){events.delete(type);}});
  const waiting={postMessage(msg){sent.push(msg);}};
  const registration={...target(),waiting:null,installing:null,updates:0,async update(){this.updates++;}};
  const doc={...target(),hidden:false,readyState:'complete',baseURI:'https://example.test/PieChart/index.html',getElementById(){return null;},querySelector(){return null;}};
  const win={...target(),document:doc,navigator:{onLine:true,serviceWorker:{async register(url,options){assert.equal(String(url),'https://example.test/PieChart/piechart-sw.js');assert.equal(options.updateViaCache,'none');return registration;}}},location:{hash:'',reload(){assert.fail('reload');}},localStorage:{getItem(){return null;}},PieChartDB:{state:{},hasUnsyncedWrites(){return false;}}};
  const monitor=createMonitor({win,doc,clock:()=>1000000,schedule(fn,ms){jobs.push({fn,ms});return jobs.length;},unschedule(){}});
  return {win,doc,registration,waiting,monitor,events,sent,jobs};
}
test('startup delayed; checks while visible never activate or reload',async()=>{
  const f=fixture();f.monitor.start();assert.equal(f.jobs.length,1);assert.equal(f.jobs[0].ms,15000);
  f.events.get('visibilitychange')();assert.equal(f.jobs.length,1);
  f.registration.waiting=f.waiting;await f.jobs[0].fn();assert.equal(f.jobs[1].ms,300000);assert.equal(f.sent.length,0);
  await f.monitor.check();assert.equal(f.registration.updates,1);assert.equal(f.sent.length,0);
  f.doc.hidden=true;f.events.get('visibilitychange')();assert.equal(f.sent.length,1);
  f.monitor.stop();assert.equal(f.monitor.activateIfSafe(),false);
});
test('all existing operation guards prevent early activation',()=>{
  const checks=[
    f=>f.doc.hidden=false,
    f=>f.doc.readyState='loading',
    f=>f.win.navigator.onLine=false,
    f=>f.doc.getElementById=id=>id==='entry-backdrop'?{hidden:false}:null,
    f=>f.doc.getElementById=id=>id==='food-scanner'?{}:null,
    f=>f.doc.querySelector=()=>({}),
    f=>f.win.location.hash='#piechart-scan-missing=request',
    f=>f.win.localStorage.getItem=()=>JSON.stringify({created:999999}),
    f=>f.win.localStorage.getItem=()=>{throw Error('blocked');},
    f=>delete f.win.PieChartDB,
    f=>f.win.PieChartDB.hasUnsyncedWrites=()=>true,
    ...['pending','privatePending','activityLibraryPending','favoritesPending','weightsPending','watersPending','foodEntriesPending','activityDaysPending','stepDaysPending','targetsPending'].map(key=>f=>f.win.PieChartDB.state[key]=true)
  ];
  for(const change of checks){const f=fixture();f.doc.hidden=true;assert.equal(safeToActivate(f.win,f.doc,()=>1000000),true);change(f);assert.equal(safeToActivate(f.win,f.doc,()=>1000000),false);}
});
test('failed registration/check and offline checks do not interfere; retries work',async()=>{
  const f=fixture();f.monitor.start();const register=f.win.navigator.serviceWorker.register;let calls=0;
  f.win.navigator.serviceWorker.register=async(...args)=>{if(++calls===1)throw Error('network');return register(...args);};
  await f.monitor.check();assert.equal(calls,1);f.win.navigator.onLine=false;await f.monitor.check();assert.equal(calls,1);
  f.win.navigator.onLine=true;await f.monitor.check();assert.equal(calls,2);f.registration.update=async()=>{throw Error('network');};await f.monitor.check();assert.equal(f.sent.length,0);
});
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const release=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../app-version.json'),'utf8')).version;
const priorRelease='0.0.001';
function workerFixture(){
  const scope='https://example.test/PieChart/',root=path.resolve(__dirname,'..');
  const handlers=new Map(),store=new Map(),requests=[];
  let windows=[],skipCount=0,corrupt=null;
  const caches={async keys(){return [...store.keys()];},async delete(key){return store.delete(key);},async open(key){
    if(!store.has(key))store.set(key,new Map());const cache=store.get(key);
    return {async put(url,response){cache.set(typeof url==='string'?url:url.url,response.clone());},async match(url){return cache.get(typeof url==='string'?url:url.url)?.clone();}};
  }};
  const self={registration:{scope},clients:{async matchAll(){return windows;}},async skipWaiting(){skipCount++;},addEventListener(type,fn){handlers.set(type,fn);}};
  const fetch=async(input,options)=>{
    const url=typeof input==='string'?input:input.url;requests.push({url,options});
    const name=new URL(url).pathname.split('/').pop();
    let bytes=fs.readFileSync(path.join(root,name));if(name===corrupt)bytes=Buffer.concat([bytes,Buffer.from('changed')]);
    if(options?.integrity!=='sha256-'+crypto.createHash('sha256').update(bytes).digest('base64'))throw Error('integrity mismatch');
    return new Response(bytes);
  };
  vm.runInNewContext(fs.readFileSync(path.join(root,'piechart-sw.js'),'utf8'),{self,caches,fetch,URL,Response,Map});
  function fire(type,props={}){let promise;handlers.get(type)({...props,waitUntil(p){promise=p;},respondWith(p){promise=p;}});return promise;}
  return {scope,caches,store,requests,fire,set windows(value){windows=value;},set corrupt(value){corrupt=value;},get skipCount(){return skipCount;}};
}
test('worker stages every integrity-checked static asset and never intercepts private network requests',async()=>{
  const f=workerFixture();await f.fire('install');assert.equal(f.requests.length,Object.keys(JSON.parse(fs.readFileSync(path.resolve(__dirname,'../piechart-sw.js'),'utf8').match(/const ASSETS=(\{[\s\S]*?\});/)[1])).length);
  assert.ok(f.requests.every(r=>r.options.cache==='no-store'&&r.options.integrity.startsWith('sha256-')));
  assert.ok(f.requests.every(r=>!r.url.includes('app-version.json')));
  const nav=await f.fire('fetch',{request:{method:'GET',url:f.scope,mode:'navigate'}});assert.ok((await nav.text()).includes('v'+release));
  const before=f.requests.length;
  assert.equal(f.fire('fetch',{request:{method:'GET',url:'https://firestore.googleapis.com/private',mode:'cors'}}),undefined);
  assert.equal(f.fire('fetch',{request:{method:'GET',url:f.scope+'api/private',mode:'cors'}}),undefined);
  assert.equal(f.requests.length,before);
});
test('failed integrity check discards only candidate shell, retaining older cache',async()=>{
  const f=workerFixture();const key='piechart-shell:'+f.scope+':'+priorRelease;await f.caches.open(key);f.corrupt='piechart-shared.js';
  await assert.rejects(f.fire('install'),/integrity mismatch/);assert.deepEqual(await f.caches.keys(),[key]);
});
test('worker requires a single hidden app window; keeps old assets for suspended clients',async()=>{
  const f=workerFixture();await f.fire('install');const key='piechart-shell:'+f.scope+':'+priorRelease;const old=await f.caches.open(key);
  const oldUrl=f.scope+'fibre-groups.js?v='+priorRelease;await old.put(oldUrl,new Response('old release'));
  const message={data:{type:'PIECHART_ACTIVATE_WHEN_HIDDEN'},source:{id:'one'}};
  f.windows=[{id:'one',url:f.scope,visibilityState:'visible'}];await f.fire('message',message);assert.equal(f.skipCount,0);
  f.windows=[{id:'one',url:f.scope,visibilityState:'hidden'},{id:'two',url:f.scope+'index.html',visibilityState:'hidden'}];await f.fire('message',message);assert.equal(f.skipCount,0);
  f.windows=[{id:'one',url:f.scope,visibilityState:'hidden'}];await f.fire('message',message);assert.equal(f.skipCount,1);
  await f.fire('activate');assert.ok((await f.caches.keys()).includes(key));
  const response=await f.fire('fetch',{request:{method:'GET',url:oldUrl,mode:'cors'}});assert.equal(await response.text(),'old release');
  const unavailable=await f.fire('fetch',{request:{method:'GET',url:f.scope+'fibre-groups.js?v=0.0.000',mode:'cors'}});assert.equal(unavailable.status,503);
  f.windows=[];await f.fire('activate');assert.ok(!(await f.caches.keys()).includes(key));
});

test('stale release and reused release identifiers cannot overwrite a completed newer cache',async()=>{
  const f=workerFixture();const newer=release.split('.').map(Number);newer[2]++;
  const key='piechart-shell:'+f.scope+':'+newer.join('.');const cache=await f.caches.open(key);
  await cache.put(f.scope+'__piechart_release_complete__',new Response('{}'));
  await assert.rejects(f.fire('install'),/Older release refused/);assert.deepEqual(await f.caches.keys(),[key]);
  await f.caches.delete(key);await f.fire('install');const current=await f.caches.open('piechart-shell:'+f.scope+':'+release);
  await current.put(f.scope+'__piechart_release_complete__',new Response('{}'));
  await assert.rejects(f.fire('install'),/Release version reused/);
  assert.ok(await current.match(f.scope+'index.html'));
});
test('manual update activates verified waiting worker and reloads only on request',async()=>{
  const f=fixture();let reloads=0;
  f.win.location.reload=()=>reloads++;
  f.registration.waiting={state:'installed',postMessage(message){assert.equal(message.type,'PIECHART_ACTIVATE_NOW');this.state='activated';}};
  const messages=[];await f.monitor.updateNow(x=>messages.push(x));
  assert.equal(reloads,1);assert.equal(messages.at(-1),'Reloading…');
});
test('manual update blocks pending writes and open editors',async()=>{
  const f=fixture();f.win.PieChartDB.hasUnsyncedWrites=()=>true;
  const messages=[];await f.monitor.updateNow(x=>messages.push(x));
  assert.match(messages[0],/synchronise/);
  f.win.PieChartDB.hasUnsyncedWrites=()=>false;
  f.doc.getElementById=id=>id==='entry-backdrop'?{hidden:false}:null;
  await f.monitor.updateNow(x=>messages.push(x));assert.match(messages.at(-1),/open operations/);
});
test('manual check reports current release without reloading',async()=>{
  const f=fixture();f.doc.title='PieChart v'+release;
  f.win.fetch=async()=>new Response(JSON.stringify({version:release}));
  const messages=[];await f.monitor.updateNow(x=>messages.push(x));assert.equal(messages.at(-1),'Already up to date.');
});
test('explicit worker activation allows one visible app but never multiple windows',async()=>{
  const f=workerFixture();await f.fire('install');
  const message={data:{type:'PIECHART_ACTIVATE_NOW'},source:{id:'one'}};
  f.windows=[{id:'one',url:f.scope,visibilityState:'visible'},{id:'two',url:f.scope,visibilityState:'hidden'}];
  await f.fire('message',message);assert.equal(f.skipCount,0);
  f.windows=[{id:'one',url:f.scope,visibilityState:'visible'}];await f.fire('message',message);assert.equal(f.skipCount,1);
});
