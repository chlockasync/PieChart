"""Actual application and local adapter in Chromium. Storage and remote SDK
are simulated because opaque test documents cannot open IndexedDB. Tests UI
entry before remote authentication, durable queue replay and unchanged redraw.
"""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json,re
ROOT=Path(__file__).resolve().parents[1]
html=(ROOT/'index.html').read_text()
for name in ['activity-math.js','calorie-budget.js','piechart-shared.js','piechart-entry-flows.js','piechart-fdm-flows.js','piechart-chart-data.js']:
    html=re.sub(r'<script src="'+re.escape(name)+r'\?[^"]+"></script>',lambda _: '<script>'+(ROOT/name).read_text()+'</script>',html)
html=re.sub(r'<script[^>]+src="piechart-updates\.js[^"]*"[^>]*></script>','',html)
local=(ROOT/'piechart-local-store.mjs').read_text().replace('export ','')
sync=(ROOT/'piechart-db-sync.mjs').read_text().replace('export ','')
names='planLibraryChanges,applyDocumentChanges,applyRecordProjection,partitionDailyTotals,privateWritesPending,DEFAULT_MEASURE_TYPES,resolveMeasureTypes,measureTypeChange,measureTypeOrder'
adapter=re.sub(r'^import .*;\s*$', '', (ROOT/'piechart-db.js').read_text(),flags=re.M)
adapter=adapter.replace('localDatabase=await openLocalDatabase(indexedDB);','localDatabase=await window.__openTestStore();').replace("import(base+'firebase-app.js'),import(base+'firebase-auth.js'),import(base+'firebase-firestore.js')",'window.__remoteGate')
adapter=adapter.replace('const [core,authLib,storeLib]=await Promise.all([\n        window.__remoteGate]);','const [core,authLib,storeLib]=await window.__remoteGate;')
assert 'await window.__remoteGate;' in adapter
module='<script>(()=>{const {AccountReplica,openLocalDatabase}=(()=>{'+local+';return {AccountReplica,openLocalDatabase};})();const {'+names+'}=(()=>{'+sync+';return {'+names+'};})();const firebaseConfig={apiKey:"test",authDomain:"test",projectId:"test",appId:"test"};'+adapter+'})();</script>'
html=re.sub(r'<script type="module" src="piechart-db.js[^\"]+"></script>',lambda _:module,html)
UID='local-test-user'; DAY='2026-11-27'; prefix='users/'+UID+'/'
food={'id':'food-abcdef123456','type':'Food Item','name':'Brown Rice','approved':True,'baseUnit':'g','values':{'calories':115.4,'energyKj':482.83,'protein':2.3,'fats':0.9,'carbs':24,'fibre':1.8}}
water={'id':'water-abcdef123456','type':'Food Item','name':'Water','approved':True,'baseUnit':'mL','waterRemainderPercent':100,'values':{k:0 for k in food['values']}}
paths=['approvedFoods','approvedActivities','sharedSettings/measureTypes',prefix+'settings/favorites',prefix+'settings/targets']+[prefix+x for x in ['weightEntries','waterEntries','foodEntries','exerciseEntries','dailyTotals']]
records={'approvedFoods/'+food['id']:food,'approvedFoods/'+water['id']:water,prefix+'settings/favorites':{'foods':{food['id']:True,water['id']:True}},prefix+'settings/targets':{'weight':68,'water':2,'steps':8000,'details':{'dateOfBirth':'1981-03-15','heightCm':175,'sex':'male'}},prefix+'weightEntries/initial':{'id':'initial','date':DAY,'kg':68}}
storage={'piechartLocalAccountV1':json.dumps({'uid':UID,'displayName':'Local user'})}
disk={'records':records,'scopes':{p:True for p in paths},'writes':{},'seq':0}
fixture=r'''const data=STORAGE, disk=DISK,uid=__TEST_UID__;window.__storage=data;window.__disk=disk;
Object.defineProperty(window,'localStorage',{value:{getItem:k=>data[k]??null,setItem:(k,v)=>data[k]=String(v),removeItem:k=>delete data[k],key:i=>Object.keys(data)[i],get length(){return Object.keys(data).length}}});
Object.defineProperty(window,'BroadcastChannel',{value:undefined});Object.defineProperty(navigator,'locks',{value:null});Object.defineProperty(window,'crypto',{value:{randomUUID:()=>`record-${++disk.seq}-abcdef123456`}});
const D=Date,t=new D('2026-11-27T10:10:00+13:00');function Clock(...a){return new D(...(a.length?a:[t.getTime()]));}Clock.now=()=>t.getTime();Clock.parse=D.parse;Clock.UTC=D.UTC;Clock.prototype=D.prototype;window.Date=Clock;
const clone=v=>v===undefined?undefined:structuredClone(v);
window.__openTestStore=async()=>({async load(u){if(u!==uid)return {records:[],scopes:[],writes:[]};return {records:Object.entries(disk.records).map(([path,data])=>({path,data:clone(data)})),scopes:Object.entries(disk.scopes).map(([path,complete])=>({path,complete})),writes:Object.values(disk.writes).map(clone)};},async enqueue(u,ops,nonce){const prior=Object.values(disk.writes).find(w=>w.nonce===nonce);if(prior)return prior.id;const id=++disk.seq;disk.writes[id]={id,uid:u,ops:clone(ops),nonce};return id;},async persist(u,changes,scopes,ack){for(const [p,v] of changes){if(v===undefined)delete disk.records[p];else disk.records[p]=clone(v);}for(const [p,c] of scopes)disk.scopes[p]=c;if(ack!=null)delete disk.writes[ack];},async readChanges(u,paths,scopes,ids){return {records:paths.map(p=>[p,clone(disk.records[p])]),scopes:scopes.map(p=>[p,disk.scopes[p]]),writes:ids.map(i=>[i,clone(disk.writes[i])])};}});
const user={uid,displayName:'Local user'},auth={currentUser:user},callbacks=new Map();window.__batches=[];let connect;window.__remoteGate=new Promise(r=>connect=r);
const store={CACHE_SIZE_UNLIMITED:-1,persistentLocalCache:()=>({}),persistentMultipleTabManager:()=>({}),initializeFirestore:()=>({}),doc:(_,...p)=>p.join('/'),collection:(_,...p)=>p.join('/'),deleteField:()=>({__delete:true}),onSnapshot(path,opts,cb){callbacks.set(path,cb);return ()=>callbacks.delete(path);},writeBatch(){const ops=[];return {set:(...a)=>ops.push(['set',...a]),update:(...a)=>ops.push(['update',...a]),delete:(...a)=>ops.push(['delete',...a]),commit:async()=>window.__batches.push(ops)};}};
window.__connect=()=>connect([{initializeApp:()=>({})},{getAuth:()=>auth,onAuthStateChanged:(_,cb)=>cb(user),signOut:async()=>{auth.currentUser=null;}},store]);
window.__authorize=()=>callbacks.get('members/'+uid)({exists:()=>true,data:()=>({active:true}),metadata:{fromCache:false,hasPendingWrites:false}});
window.__hasMembership=()=>callbacks.has('members/'+uid);
window.__reconcile=()=>{for(const [path,cb] of callbacks){if(path.startsWith('members/'))continue;const meta={fromCache:false,hasPendingWrites:false};if(path.includes('/settings/')||path==='sharedSettings/measureTypes'){cb({metadata:meta,exists:()=>Object.hasOwn(disk.records,path),data:()=>clone(disk.records[path])});}else{const docs=Object.entries(disk.records).filter(([p])=>p.slice(0,p.lastIndexOf('/'))===path).map(([p,v])=>({id:p.split('/').pop(),data:()=>clone(v)}));cb({metadata:meta,docs,docChanges:()=>docs.map(doc=>({type:'added',doc}))});}}};
'''
def start(browser):
    page=browser.new_page(viewport={'width':390,'height':850},timezone_id='Pacific/Auckland');errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
    page.set_default_timeout(5000)
    js=fixture.replace('STORAGE',json.dumps(storage)).replace('DISK',json.dumps(disk)).replace('__TEST_UID__',json.dumps(UID))
    page.set_content(html.replace('<head>','<head><script>'+js+'</script>',1),wait_until='domcontentloaded')
    page.wait_for_function('window.PieChartDB?.state.localHistoryReady===true',timeout=5000)
    page.wait_for_timeout(100)
    return page,errors
with sync_playwright() as p:
    browser=p.chromium.launch(headless=True,executable_path='/usr/bin/chromium',args=['--no-sandbox','--disable-dev-shm-usage'])
    page,errors=start(browser)
    assert page.evaluate('PieChartDB.state.mode')=='connected'
    page.locator('.metric[data-key="calories"]').dblclick()
    page.locator('#diary-favourites-results .food-result').filter(has_text='Brown Rice').click()
    page.locator('#food-record-serving').click()
    page.locator('#food-record-form button[type=submit]').click()
    assert 'Brown Rice' in page.locator('#diary-records').inner_text()
    assert page.evaluate('PieChartDB.state.foodEntries.length')==1
    page.locator('#entry-close').click()
    page.locator('.metric[data-key="weight"]').dblclick()
    assert page.locator('#weight-form').is_visible()
    page.locator('#entry-close').click()
    page.evaluate("""()=>{const d=PieChartDB;d.recordWeight('2026-11-27',67.9);d.recordWater('2026-11-27',350,d.state.foods.find(f=>f.name==='Water'));d.saveActivity({date:'2026-11-27',name:'Yoga',type:'Yoga',minutes:20,mets:2,intensity:'light',stepsIncluded:0});d.saveDefaultGraphDays(45);d.saveFavorite('foods','food-abcdef123456',false);}""")
    page.wait_for_function('Object.keys(__disk.writes).length===6')
    assert page.evaluate('PieChartDB.state.foodEntries.length')==2
    assert page.evaluate('PieChartDB.state.weights.length')==2
    assert page.evaluate('PieChartDB.state.activityDays.length')==1
    assert page.evaluate('PieChartDB.state.defaultGraphDays')==45
    assert not errors,errors
    page.wait_for_timeout(200)
    storage=page.evaluate('__storage');disk=page.evaluate('__disk');page.close()
    page,errors=start(browser)
    assert page.evaluate('PieChartDB.state.foodEntries.length')==2
    assert page.evaluate('PieChartDB.state.activityDays.length')==1
    assert page.evaluate('PieChartDB.state.weights.length')==2
    assert page.evaluate('PieChartDB.hasUnsyncedWrites()')
    page.evaluate("""()=>{window.beforeBands=[...document.querySelectorAll('#chart [data-series]')];window.beforeSvg=document.querySelector('#chart').outerHTML;const orig=PieChartCalorieBudget.calculate;window.budgetCalls=0;PieChartCalorieBudget.calculate=(...a)=>{budgetCalls++;return orig(...a);};__connect();}""")
    page.wait_for_function('__hasMembership()');page.evaluate('__authorize()')
    page.wait_for_function('!PieChartDB.hasUnsyncedWrites()',timeout=5000)
    assert page.evaluate('__batches.length')==6
    page.evaluate('__reconcile()');page.wait_for_timeout(150)
    assert page.evaluate('PieChartDB.state.foodEntries.length')==2
    assert page.evaluate('budgetCalls')==0
    assert page.evaluate("beforeBands.every((b,i)=>b===document.querySelectorAll('#chart [data-series]')[i])")
    assert page.evaluate("beforeSvg===document.querySelector('#chart').outerHTML")
    assert not errors,errors
    page.evaluate('PieChartDB.signOut()')
    assert page.evaluate('PieChartDB.state.uid')==''
    assert page.evaluate("localStorage.getItem('piechartLocalAccountV1')") is None
    print('PASS actual local adapter: offline Food UI, Weight form, Water/Weight/Activity writes, configuration/favourites, reopened queue, unchanged sync without recalculation or SVG replacement, sign-out')
    browser.close()
