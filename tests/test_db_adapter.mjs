/* Actual piechart-db.js adapter integration tests, with simulated Firestore API.
 * No Firebase SDK or live project needed. Node VM injects dependencies only in
 * test context, leaving deployed module exports and global API unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import * as sync from '../piechart-db-sync.mjs';

const src=readFileSync(new URL('../piechart-db.js',import.meta.url),'utf8').replace(/^import .*;\s*$/gm,'');
const nextTick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve,reject;const promise=new Promise((res,rej)=>{resolve=res;reject=rej});return {promise,resolve,reject};};
function fixture(){
  const notifications=[];
  const retryTimers=new Map();let nextTimerId=0;
  const window={dispatchEvent:event=>notifications.push({name:event.type,detail:event.detail}),addEventListener:()=>{}};
  const sandbox={window,navigator:{onLine:true},CustomEvent:class{constructor(type,data){this.type=type;this.detail=data.detail}},
    crypto:{randomUUID:()=> 'generated-12345678'},console,Promise,Date,Number,Object,Map,Set,String,JSON,Error,RegExp,
    setTimeout:(callback,delay)=>{const id=++nextTimerId;retryTimers.set(id,{callback,delay});return id;},
    clearTimeout:id=>retryTimers.delete(id),firebaseConfig:{},...sync};
  vm.createContext(sandbox);
  vm.runInContext(src+`
window.__adapterTest={
  inject(store){sdkStore=store;db='MOCK';authEpoch=1;state.mode='connected';state.uid='account-one';state.favoritesLoaded=true;},
  switchAccount(uid){authEpoch++;stopSubscriptions();clearAccount();state.mode='connected';state.uid=uid;state.favoritesLoaded=true;},
  watchPersonal,watchFoods,watchFavorites,stopAccountSubscriptions,handleAuthUser,
  clearAccount,getEpoch:()=>authEpoch,
  auth:{signOutMock(){auth={};sdkAuth={signOut:async()=>true};}}
};`,sandbox);
  const events={batches:[],single:[],subscriptions:new Map(),deferredCommits:[],failCommits:false,deferSingle:false};
  const store={
    doc:(_db,...path)=>path.join('/'),collection:(_db,...path)=>path.join('/'),
    deleteField:()=>({__delete:true}),
    writeBatch(){const operations=[];return {
      set:(path,data,options)=>operations.push({op:'set',path,data,options}),
      delete:path=>operations.push({op:'delete',path}),
      commit(){events.batches.push(operations);if(events.failCommits)return Promise.reject(Object.assign(Error('Permission denied'),{code:'permission-denied'}));return Promise.resolve();}
    }},
    setDoc(path,data,options){const entry={op:'set',path,data,options};events.single.push(entry);
      if(events.deferSingle){entry.deferred=deferred();return entry.deferred.promise;}
      return Promise.resolve();},
    deleteDoc(path){events.single.push({op:'delete',path});return Promise.resolve()},
    updateDoc(path,data){events.single.push({op:'update',path,data});return Promise.resolve()},
    onSnapshot(path,_options,onChange,onError){const slot={path,onChange,onError,stopped:false};events.subscriptions.set(path,slot);return ()=>{slot.stopped=true;};}
  };
  window.__adapterTest.inject(store);
  const emit=(path,snapshot)=>{const sub=events.subscriptions.get(path);assert.ok(sub,`Missing subscription: ${path}`);sub.onChange(snapshot);};
  const standardMeta={fromCache:false,hasPendingWrites:false};
  const collection=(docs,changes=docs.map(doc=>({type:'added',doc})),metadata=standardMeta)=>({
    docs,metadata,docChanges:()=>changes
  });
  const document=(id,value)=>({id,data:()=>value});
  const retry=()=>{const first=retryTimers.entries().next().value;assert.ok(first,"Expected a scheduled retry");const [id,{callback,delay}]=first;retryTimers.delete(id);callback();return delay;};
  return {retry,retryTimers,api:window.PieChartDB,testHooks:window.__adapterTest,events,notifications,emit,collection,document,standardMeta};
}

const food=(name='Banana',favorite=false)=>({id:'food-abc12345',name,type:'Food Item',approved:true,baseUnit:'g',favorite,
  values:{calories:80,protein:1,carbs:17,fats:0.1,fibre:2}});
const activity=(favorite=false)=>({id:'activity-abc12345',name:'Walk',type:'Walking',minutes:30,distanceKm:null,steps:null,intensity:'moderate',favorite});

test('invalid shared library item cannot make even a private favourite write',()=>{
  const f=fixture();
  const existing=food('Banana',false),bad=food('',true);
  assert.throws(()=>f.api.saveFoodChanges([existing],[bad]),/Invalid/);
  assert.equal(f.events.batches.length,0);
  assert.equal(f.events.single.length,0);
});
test('shared Activity and private favourite are queued atomically under unchanged paths and formats',async()=>{
  const f=fixture();
  assert.equal(f.api.saveActivityLibraryChanges([], [activity(true)]),true);
  assert.equal(f.events.batches.length,1);
  const ops=f.events.batches[0];
  assert.equal(ops.length,2);
  assert.equal(ops[0].path,'approvedActivities/activity-abc12345');
  assert.equal(ops[0].data.favorite,false,'shared compatibility field remains fixed false');
  assert.equal(ops[1].path,'users/account-one/settings/favorites');
  assert.equal(ops[1].options.merge,true);
  assert.equal(ops[1].data.activities['activity-abc12345'],true);
  assert.equal(f.api.state.activityLibrary[0].favorite,true);
  await nextTick();
  assert.equal(f.api.state.error,'');
});
test('Food favourite-only save uses owner-private write and never overwrites shared Food definition',async()=>{
  const f=fixture();
  assert.equal(f.api.saveFoodChanges([food('Banana',false)],[food('Banana',true)]),true);
  assert.equal(f.events.batches.length,1);
  assert.equal(f.events.batches[0].length,1);
  assert.equal(f.events.batches[0][0].path,'users/account-one/settings/favorites');
  assert.equal(f.events.batches[0][0].data.foods['food-abc12345'],true);
  await nextTick();
});
test('server rejects entire library/favourites batch and reports an error',async()=>{
  const f=fixture();f.events.failCommits=true;let message='';
  f.api.saveActivityLibraryChanges([], [activity(true)],{onError:text=>message=text});
  await nextTick();
  assert.match(f.api.state.error,/Access denied/);
  assert.match(message,/Access denied/);
});
test('queued write cannot silently sign out before its server acknowledgement',async()=>{
  const f=fixture();f.events.deferSingle=true;
  f.api.saveFavorite('foods','food-abc12345',true);
  await assert.rejects(f.api.signOut(),/waiting to sync/);
  f.events.single[0].deferred.resolve();await nextTick();
  // The test fixture has no Firebase Auth instance; with no pending writes,
  // signOut now completes instead of blocking.
  await f.api.signOut();
});
test('old account write rejection never changes the new account state or calls old UI callback',async()=>{
  const f=fixture();f.events.deferSingle=true;let shown='';
  f.api.saveFavorite('foods','food-abc12345',true,{onWriteError:m=>shown=m});
  f.api.state.foodsFromCache=true;
  f.testHooks.switchAccount('account-two');
  assert.equal(f.api.state.foodsFromCache,false,'a new account cannot inherit old cache status');
  f.events.single[0].deferred.reject(Object.assign(Error('Permission denied'),{code:'permission-denied'}));
  await nextTick();
  assert.equal(f.api.state.error,'');
  assert.equal(shown,'');
  assert.equal(f.api.state.uid,'account-two');
  assert.deepEqual(Object.keys(f.api.state.favorites.foods),[]);
});
test('private changes update only affected chart dates; metadata-only snapshots do not invalidate graph',()=>{
  const f=fixture();f.testHooks.watchPersonal('account-one',1);
  const doc=f.document('entry-1',{date:'2026-11-25',kg:70});
  f.emit('users/account-one/weightEntries',f.collection([doc]));
  const state=f.api.state;
  assert.equal(state.weights[0].kg,70);
  assert.equal(state.graphChange.kind,'weightEntries');
  assert.equal(state.graphChange.dates[0],'2026-11-25');
  const rev=state.graphRevision;
  const first=state.weights;
  f.emit('users/account-one/weightEntries',f.collection([doc],[],{fromCache:true,hasPendingWrites:false}));
  assert.equal(state.graphRevision,rev);
  assert.equal(state.weights,first);
});
test('dailyTotals keep Noom and Health Connect in separate projections',()=>{
  const f=fixture();f.testHooks.watchPersonal('account-one',1);
  const doc=f.document('2026-11-26',{date:'2026-11-26',source:'health_connect',steps:5542,complete:true,noom:{calories:1789}});
  f.emit('users/account-one/dailyTotals',f.collection([doc]));
  assert.equal(f.api.state.stepDays[0].steps,5542);
  assert.equal(f.api.state.noomDays[0].noom.calories,1789);
});
test('favourites pending metadata blocks sign out and clears when server confirms',async()=>{
  const f=fixture();f.testHooks.watchFavorites('account-one',1);
  const path='users/account-one/settings/favorites';
  const snap=pending=>({exists:()=>true,data:()=>({foods:{'food-abc12345':true}}),metadata:{fromCache:false,hasPendingWrites:pending}});
  f.emit(path,snap(true));
  assert.equal(f.api.state.privatePending,true);
  await assert.rejects(f.api.signOut(),/waiting to sync/);
  f.emit(path,snap(false));
  assert.equal(f.api.state.privatePending,false);
  await f.api.signOut();
});
test('revoked membership stops all private subscriptions, including Health Connect dailyTotals',()=>{
  const f=fixture();f.testHooks.watchPersonal('account-one',1);
  f.testHooks.stopAccountSubscriptions();
  for(const sub of f.events.subscriptions.values())assert.equal(sub.stopped,true,sub.path);
  const oldSteps=f.events.subscriptions.get('users/account-one/dailyTotals');
  oldSteps.onChange(f.collection([f.document('2026-11-27',{
    date:'2026-11-27',steps:1234,complete:false,source:'health_connect'
  })]));
  assert.equal(f.api.state.stepDays.length,0,'late callback after revocation must be discarded');
});

test('shared measure suggestions merge only changed names and do not touch food or private records',async()=>{
  const f=fixture();f.testHooks.watchFoods('account-one',1);
  const path='sharedSettings/measureTypes';
  const snap=(overrides,fromCache=false,pending=false)=>({exists:()=>overrides!==null,data:()=>({overrides}),metadata:{fromCache,hasPendingWrites:pending}});
  f.emit(path,snap(null,true));
  assert.equal(f.api.state.measureTypesLoaded,false);
  assert.throws(()=>f.api.changeMeasureType(null,'Mug'),/not available/);
  f.emit(path,snap(null));
  assert.equal(f.api.state.measureTypesLoaded,true);
  assert.ok(f.api.state.measureTypes.includes('Bottle'));
  const revision=f.api.state.graphRevision;
  f.api.changeMeasureType('Bottle','Drink Bottle');
  assert.equal(f.events.single.length,1);
  const write=f.events.single[0];
  assert.equal(write.path,path);
  assert.equal(write.options.merge,true);
  assert.equal(write.data.overrides.n_Bottle,false);
  assert.equal(write.data.overrides['n_Drink%20Bottle'],true);
  f.emit(path,snap(write.data.overrides,false,true));
  assert.ok(f.api.state.measureTypes.includes('Drink Bottle'));
  assert.ok(!f.api.state.measureTypes.includes('Bottle'));
  assert.equal(f.api.state.graphRevision,revision);
  assert.equal(f.api.hasUnsyncedWrites(),true);
  await assert.rejects(f.api.signOut(),/waiting to sync/);
  f.emit(path,snap(write.data.overrides));await nextTick();
  assert.equal(f.api.hasUnsyncedWrites(),false);
  assert.throws(()=>f.api.changeMeasureType(null,'cup'),/already exists/);
  f.api.changeMeasureType('Drink Bottle',null);
  assert.equal(f.events.single[1].data.overrides['n_Drink%20Bottle'],false);
  const old=f.events.subscriptions.get(path);f.testHooks.switchAccount('account-two');
  old.onChange(snap({'n_Stale':true}));
  assert.ok(!f.api.state.measureTypes.includes('Stale'));
});

 test('measure ordering and threshold writes use only existing shared and owner-private paths',()=>{
 const f=fixture();f.testHooks.watchFoods('account-one',1);
 f.emit('sharedSettings/measureTypes',{exists:()=>false,data:()=>({}),metadata:f.standardMeta});
 const names=[...f.api.state.measureTypes];const order=[names.at(-1),...names.slice(0,-1)];
 f.api.reorderMeasureTypes(order);assert.equal(f.events.single[0].path,'sharedSettings/measureTypes');
 assert.deepEqual([...f.events.single[0].data.overrides.order],order);
 f.emit('users/account-one/settings/targets',{exists:()=>true,data:()=>({waterFavouriteThreshold:125}),metadata:f.standardMeta});
 assert.equal(f.api.state.waterFavouriteThreshold,125);f.api.saveWaterFavouriteThreshold(250);
 assert.equal(f.events.single[1].path,'users/account-one/settings/targets');assert.equal(f.events.single[1].data.waterFavouriteThreshold,250);
 f.testHooks.switchAccount('account-two');assert.equal(f.api.state.waterFavouriteThreshold,100);
 });

// Exercise actual authentication and membership handlers, not fixture-only
// account switching. Snapshot delivery and time remain deterministic.
function sessionFixture(){
  const f=fixture(),user={uid:'account-one',email:'one@example.test',displayName:'One'};
  f.testHooks.handleAuthUser(null);f.testHooks.handleAuthUser(user);
  const membership=(active,fromCache=false)=>({exists:()=>active!==null,data:()=>({active}),metadata:{fromCache,hasPendingWrites:false}});
  f.emit('members/account-one',membership(true));
  const item=f.document('food-abc12345',food());
  f.emit('approvedFoods',f.collection([item]));
  const weight=f.document('weight-1',{date:'2026-11-25',kg:70});
  f.emit('users/account-one/weightEntries',f.collection([weight]));
  return {...f,user,membership,item,weight};
}
const unavailable=()=>Object.assign(Error('Offline'),{code:'unavailable'});
const denied=()=>Object.assign(Error('Denied'),{code:'permission-denied'});
const step=(f,id,date,steps)=>f.document(id,{date,steps,complete:false,source:'health_connect'});

test('same authenticated account and inconclusive cached membership retain live data and listeners',()=>{
  const f=sessionFixture(),state=f.api.state;
  const graph=state.graphRevision,library=state.libraryRevision,records=state.weights,foods=state.foods;
  const listeners=[...f.events.subscriptions.values()];
  const notifications=f.notifications.length;
  f.testHooks.handleAuthUser({...f.user});
  assert.equal(f.notifications.length,notifications,'unchanged identity must not broadcast');
  f.emit('members/account-one',f.membership(null,true));
  f.emit('members/account-one',f.membership(false,true));
  f.emit('members/account-one',f.membership(true));
  assert.equal(state.mode,'connected');assert.equal(state.weights,records);assert.equal(state.foods,foods);
  assert.equal(state.graphRevision,graph);assert.equal(state.libraryRevision,library);
  for(const slot of listeners){assert.equal(slot.stopped,false);assert.equal(f.events.subscriptions.get(slot.path),slot);}
});

test('terminal steps listener failure retries independently, reconciles changes and deletes only authoritative omissions',()=>{
  const f=sessionFixture(),state=f.api.state,path='users/account-one/dailyTotals';
  const a=step(f,'a','2026-11-25',100),b=step(f,'b','2026-11-26',200);
  f.emit(path,f.collection([a,b]));
  const old=f.events.subscriptions.get(path),weights=f.events.subscriptions.get('users/account-one/weightEntries');
  const oldGraph=state.graphRevision,oldRows=state.stepDays;
  old.onError(unavailable());
  assert.equal(state.mode,'connected');assert.equal(state.stepDays,oldRows);assert.equal(state.graphRevision,oldGraph);
  assert.match(state.connectionError,/unreachable/);assert.equal(f.retryTimers.size,1);
  assert.equal(f.retry(),1000);assert.equal(old.stopped,true);assert.equal(weights.stopped,false);
  old.onChange(f.collection([]));assert.equal(state.stepDays,oldRows,'obsolete listener cannot change data');
  f.emit(path,f.collection([a],undefined,{fromCache:true,hasPendingWrites:false}));
  assert.equal(state.stepDays.length,2,'incomplete cache is not deletion');assert.equal(state.graphRevision,oldGraph);
  const modified=step(f,'a','2026-11-25',350),added=step(f,'c','2026-11-27',500);
  // Server changes are relative to this new listener, so b is NOT included
  // as a removed docChange. The retained map still needs that deletion.
  f.emit(path,f.collection([modified,added],[{type:'modified',doc:modified},{type:'added',doc:added}]));
  assert.deepEqual([...state.stepDays.map(row=>row.id)],['a','c']);
  assert.equal(state.stepDays[0].steps,350);assert.equal(state.connectionError,'');
  assert.deepEqual([...state.graphChange.dates].sort(),['2026-11-25','2026-11-26','2026-11-27']);
  const rev=state.graphRevision,rows=state.stepDays;
  f.events.subscriptions.get(path).onError(unavailable());f.retry();
  f.emit(path,f.collection([modified,added]));
  assert.equal(state.stepDays,rows);assert.equal(state.graphRevision,rev,'unchanged server replay does not redraw');
});

test('library failure preserves loaded definitions and unrelated listeners through retry',()=>{
  const f=sessionFixture(),state=f.api.state,original=state.foods,rev=state.libraryRevision;
  const weights=f.events.subscriptions.get('users/account-one/weightEntries');
  f.events.subscriptions.get('approvedFoods').onError(unavailable());
  assert.equal(state.mode,'connected');assert.equal(state.foods,original);assert.equal(weights.stopped,false);
  f.retry();f.emit('approvedFoods',f.collection([],[],{fromCache:true,hasPendingWrites:false}));
  assert.equal(state.foods,original);assert.equal(state.libraryRevision,rev);
  f.emit('approvedFoods',f.collection([f.item]));
  assert.equal(state.libraryRevision,rev);assert.equal(state.connectionError,'');
  f.events.subscriptions.get('approvedFoods').onError(unavailable());f.retry();
  f.emit('approvedFoods',f.collection([],[]));
  assert.equal(state.foods.length,0);assert.ok(state.libraryRevision>rev);
});

test('retry backoff is bounded, cancels on account switch, and rejects late callbacks',()=>{
  const f=sessionFixture(),path='users/account-one/weightEntries';
  const slot=f.events.subscriptions.get(path);
  const delays=[];
  for(let i=0;i<8;i++){f.events.subscriptions.get(path).onError(unavailable());delays.push(f.retry());}
  assert.deepEqual(delays,[1000,2000,4000,8000,16000,32000,60000,60000]);
  f.events.subscriptions.get(path).onError(unavailable());
  f.testHooks.handleAuthUser({uid:'account-two'});
  assert.equal(f.retryTimers.size,0);assert.equal(f.api.state.connectionError,'');
  assert.equal(f.api.state.uid,'account-two');assert.equal(f.api.state.weights.length,0);
  slot.onChange(f.collection([f.weight]));slot.onError(denied());
  assert.equal(f.api.state.weights.length,0);assert.equal(f.api.state.mode,'checking-membership');
  f.emit('members/account-two',f.membership(true));
  f.emit('approvedFoods',f.collection([]));
  f.testHooks.handleAuthUser(null);
  assert.equal(f.api.state.uid,'');assert.equal(f.api.state.mode,'signed-out');
  assert.equal(f.retryTimers.size,0);
});

test('confirmed revocation invalidates same-UID data; cached active membership cannot restore access',()=>{
  const f=sessionFixture(),state=f.api.state,old=f.events.subscriptions.get('users/account-one/weightEntries');
  const revision=state.graphRevision;
  f.emit('members/account-one',f.membership(false));
  assert.equal(state.mode,'not-authorized');assert.equal(state.uid,'account-one');
  assert.equal(state.weights.length,0);assert.equal(state.foods.length,0);
  assert.ok(state.graphRevision>revision);assert.equal(old.stopped,true);
  old.onChange(f.collection([f.weight]));assert.equal(state.weights.length,0);
  f.emit('members/account-one',f.membership(true,true));assert.equal(state.mode,'not-authorized');
  assert.equal(f.events.subscriptions.get('users/account-one/weightEntries'),old);
  f.emit('members/account-one',f.membership(true));
  assert.notEqual(f.events.subscriptions.get('users/account-one/weightEntries'),old);
  f.emit('approvedFoods',f.collection([f.item]));assert.equal(state.mode,'connected');
});

test('required-path access denial fails closed and rechecks membership, optional measure denial does not',()=>{
  const f=sessionFixture(),state=f.api.state;
  f.events.subscriptions.get('sharedSettings/measureTypes').onError(denied());
  assert.equal(state.mode,'connected');assert.equal(state.weights[0].kg,70);
  assert.match(state.measureTypesError,/Access denied/);
  const oldMember=f.events.subscriptions.get('members/account-one');
  f.events.subscriptions.get('users/account-one/dailyTotals').onError(denied());
  assert.equal(state.mode,'not-authorized');assert.equal(state.weights.length,0);assert.equal(oldMember.stopped,true);
  assert.equal(f.retryTimers.size,1,'obsolete measure retry must be cancelled');f.retry();
  f.emit('members/account-one',f.membership(true,true));assert.equal(state.mode,'not-authorized');
  f.emit('members/account-one',f.membership(true));
  f.emit('approvedFoods',f.collection([f.item]));assert.equal(state.mode,'connected');
});

test('queued writes survive transient listener errors and stale write callbacks cannot affect revoked sessions',async()=>{
  const f=sessionFixture(),state=f.api.state;
  f.emit('users/account-one/settings/favorites',{exists:()=>true,data:()=>({foods:{}}),metadata:f.standardMeta});
  f.events.deferSingle=true;let message='';f.api.saveFavorite('foods','food-abc12345',true,{onWriteError:m=>message=m});
  f.events.subscriptions.get('users/account-one/settings/favorites').onError(unavailable());
  f.testHooks.handleAuthUser({...f.user});
  assert.equal(state.favorites.foods['food-abc12345'],true);assert.equal(f.api.hasUnsyncedWrites(),true);
  await assert.rejects(f.api.signOut(),/waiting to sync/);
  f.emit('members/account-one',f.membership(false));
  assert.equal(f.api.hasUnsyncedWrites(),true,'pending write remains guarded after access loss');
  f.events.single[0].deferred.reject(denied());await nextTick();
  assert.equal(message,'');assert.equal(state.error,'');assert.equal(f.api.hasUnsyncedWrites(),false);
});

test('default graph days are account-private, validated, and saved to existing settings',async()=>{
  const f=fixture();
  f.api.state.targetsLoaded=true;
  assert.equal(f.api.state.defaultGraphDays,100);
  assert.throws(()=>f.api.saveDefaultGraphDays(0),/between 7 and 3650/);
  assert.throws(()=>f.api.saveDefaultGraphDays(17.5),/between 7 and 3650/);
  assert.equal(f.events.single.length,0);
  assert.equal(f.api.saveDefaultGraphDays(180),true);
  assert.equal(f.events.single[0].data.defaultGraphDays,180);
  assert.equal(f.events.single[0].path,'users/account-one/settings/targets');
  assert.equal(f.events.single[0].options.merge,true);
  f.testHooks.switchAccount('account-two');
  assert.equal(f.api.state.defaultGraphDays,100);
  await nextTick();
});
