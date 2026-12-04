/* Device-local account records and durable outbound mutations. No Firebase
 * dependency. The UI reads effective documents (acknowledged records plus
 * pending mutations). Remote transport never decides whether local UI works.
 * All durable keys include the account UID, including shared library mirrors. */
const DB_NAME='PieChartLocalRecords';
const JOURNAL_PREFIX='piechartWriteAhead:';
const DELETE=Object.freeze({__piechartDeleteField:true});
const clone=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const canonical=value=>JSON.stringify(value,(_key,v)=>plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const equal=(a,b)=>a===b||canonical(a)===canonical(b);
const isDelete=v=>plain(v)&&Object.keys(v).length===1&&v.__piechartDeleteField===true;
function merge(old,patch){
  const out={...(plain(old)?old:{})};
  for(const [key,value] of Object.entries(patch||{})){
    if(isDelete(value))delete out[key];
    else if(plain(value)&&Object.keys(value).length)out[key]=merge(out[key],value);
    else out[key]=clone(value);
  }
  return out;
}
export function applyMutation(old,op){
  if(op.type==='delete')return undefined;
  if(op.type==='update'){
    if(old===undefined)return undefined;
    const out={...old};
    for(const [key,value] of Object.entries(op.data)){
      if(isDelete(value))delete out[key];else out[key]=clone(value);
    }
    return out;
  }
  return op.merge?merge(old,op.data):clone(op.data);
}
const request=req=>new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
const done=tx=>{const result=new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(tx.error||Error('Local storage transaction failed.'));});result.catch(()=>{});return result;};
export async function openLocalDatabase(indexedDB){
  const req=indexedDB.open(DB_NAME,1);
  req.onupgradeneeded=()=>{
    const db=req.result;
    for(const name of ['records','scopes']){
      const store=db.createObjectStore(name,{keyPath:['uid','path']});store.createIndex('uid','uid');
    }
    const writes=db.createObjectStore('writes',{keyPath:'id',autoIncrement:true});writes.createIndex('uid','uid');writes.createIndex('nonce','nonce',{unique:true});
  };
  const db=await request(req);
  return {
    async load(uid){
      const tx=db.transaction(['records','scopes','writes'],'readonly'),finish=done(tx);
      const [records,scopes,writes]=await Promise.all(['records','scopes','writes'].map(name=>request(tx.objectStore(name).index('uid').getAll(uid))));
      await finish;return {records,scopes,writes};
    },
    // A save enters the durable outbox before it is eligible for transport.
    // No document can be acknowledged locally without its durable mutation.
    async enqueue(uid,ops,nonce){
      const tx=db.transaction('writes','readwrite',{durability:'strict'}),finish=done(tx);
      // The nonce makes recovery of an interrupted local save idempotent.
      const store=tx.objectStore('writes');
      const existing=nonce?await request(store.index('nonce').get(nonce)):null;
      const id=existing?.id??await request(store.add({uid,ops,...(nonce?{nonce}:{})}));
      await finish;return id;
    },
    async persist(uid,changes,scopes=[],ack=null){
      const tx=db.transaction(['records','scopes','writes'],'readwrite',{durability:ack===null?'default':'strict'}),finish=done(tx);
      const records=tx.objectStore('records');
      for(const [path,data] of changes){if(data===undefined)records.delete([uid,path]);else records.put({uid,path,data});}
      for(const [path,complete] of scopes)tx.objectStore('scopes').put({uid,path,complete});
      if(ack!==null)tx.objectStore('writes').delete(ack);
      await finish;
    },
    async readChanges(uid,paths,scopePaths,writeIds){
      const tx=db.transaction(['records','scopes','writes'],'readonly'),finish=done(tx);
      const [records,scopes,writes]=await Promise.all([
        Promise.all(paths.map(async path=>[path,(await request(tx.objectStore('records').get([uid,path])))?.data])),
        Promise.all(scopePaths.map(async path=>[path,(await request(tx.objectStore('scopes').get([uid,path])))?.complete===true])),
        Promise.all(writeIds.map(async id=>[id,await request(tx.objectStore('writes').get(id))]))
      ]);
      await finish;return {records,scopes,writes};
    }
  };
}
const parent=path=>path.slice(0,path.lastIndexOf('/'));
const idOf=path=>path.slice(path.lastIndexOf('/')+1);
const doc=(path,data)=>({id:idOf(path),exists:()=>data!==undefined,data:()=>data});
const matches=(ref,path)=>ref.collection?parent(path)===ref.path:path===ref.path;
const refOf=(collection,path)=>({collection,path:path.join('/')});
const retryable=error=>!['permission-denied','unauthenticated','invalid-argument','failed-precondition','not-found'].includes(error?.code);
export class AccountReplica{
  static async open({storage,uid,onError,onStatus,channel=null,locks=null,journal=null,newNonce=()=>crypto.randomUUID()}){
    // The existing synchronous form APIs must not claim a save before it is
    // durable. A tiny write-ahead entry covers only the interval until the
    // IndexedDB outbox transaction commits, even if the document closes.
    // It is never a second record cache and is removed before transport.
    if(journal){
      const prefix=JOURNAL_PREFIX+uid+':',keys=[];
      for(let i=0;i<journal.length;i++){const key=journal.key(i);if(key?.startsWith(prefix))keys.push(key);}
      for(const key of keys){
        const raw=journal.getItem(key);if(raw===null)continue;
        const saved=JSON.parse(raw);
        if(saved.uid!==uid||!Array.isArray(saved.ops)||typeof saved.nonce!=='string')throw Error('Invalid interrupted local save.');
        await storage.enqueue(uid,saved.ops,saved.nonce);journal.removeItem(key);
      }
    }
    const saved=await storage.load(uid);
    return new AccountReplica({storage,uid,saved,onError,onStatus,channel,locks,journal,newNonce});
  }
  constructor({storage,uid,saved,onError=()=>{},onStatus=()=>{},channel=null,locks=null,journal=null,newNonce=()=>crypto.randomUUID()}){
    this.storage=storage;this.uid=uid;this.onError=onError;this.onStatus=onStatus;this.locks=locks;this.journal=journal;this.newNonce=newNonce;
    this.base=new Map(saved.records.map(r=>[r.path,r.data]));
    this.complete=new Map(saved.scopes.map(r=>[r.path,r.complete]));
    this.writes=new Map(saved.writes.map(w=>[w.id,w]));this.provisional=new Set();
    this.records=new Map(this.base);this.collections=new Map();this.pendingByPath=new Map();
    this.watchers=new Set();this.remote=null;this.writeAllowed=false;this.closed=false;this.draining=false;this.retryTimer=null;
    this.remoteMetadata=new Map();this.remoteVersions=new Map();this.waiters=new Map();
    this.storageFailed=false;this.failedWrites=new Set();
    for(const [path,data] of this.records)this.index(path,data);
    for(const write of this.writes.values())this.addPending(write);
    for(const path of this.pendingByPath.keys())this.recompute(path);
    this.channel=channel;if(channel)channel.onmessage=e=>this.receive(e.data);
    this.api={
      doc:(_db,...path)=>refOf(false,path),collection:(_db,...path)=>refOf(true,path),
      deleteField:()=>DELETE,
      onSnapshot:(ref,_options,callback,error)=>this.watch(ref,callback,error),
      setDoc:(ref,data,options)=>this.queue([{type:'set',path:ref.path,data,merge:options?.merge===true}]),
      updateDoc:(ref,data)=>this.queue([{type:'update',path:ref.path,data}]),
      deleteDoc:ref=>this.queue([{type:'delete',path:ref.path}]),
      writeBatch:()=>{const ops=[];return {
        set:(ref,data,options)=>ops.push({type:'set',path:ref.path,data,merge:options?.merge===true}),
        delete:ref=>ops.push({type:'delete',path:ref.path}),commit:()=>this.queue(ops)
      };}
    };
  }
  get pending(){return this.writes.size+this.provisional.size;}
  index(path,data){
    const p=parent(path);let entries=this.collections.get(p);
    if(!entries){entries=new Map();this.collections.set(p,entries);}
    if(data===undefined)entries.delete(path);else entries.set(path,data);
  }
  addPending(write){for(const op of write.ops){if(!this.pendingByPath.has(op.path))this.pendingByPath.set(op.path,new Set());this.pendingByPath.get(op.path).add(write);}}
  removePending(write){for(const op of write.ops){const list=this.pendingByPath.get(op.path);list?.delete(write);if(!list?.size)this.pendingByPath.delete(op.path);}}
  recompute(path){
    const previous=this.records.get(path);let next=this.base.get(path);
    for(const write of [...(this.pendingByPath.get(path)||[])].sort((a,b)=>(a.id??Infinity)-(b.id??Infinity)))
      for(const op of write.ops)if(op.path===path)next=applyMutation(next,op);
    if(equal(previous,next))return null;
    if(next===undefined)this.records.delete(path);else this.records.set(path,next);
    this.index(path,next);
    return {path,type:next===undefined?'removed':previous===undefined?'added':'modified',doc:doc(path,next===undefined?previous:next)};
  }
  snapshot(w,changes){
    const {ref}=w,metadata={fromCache:this.remoteMetadata.get(ref.path)?.fromCache!==false,
      hasPendingWrites:this.remoteMetadata.get(ref.path)?.hasPendingWrites===true||[...this.pendingByPath.keys()].some(path=>matches(ref,path)),
      localReady:this.complete.get(ref.path)===true};
    if(!ref.collection)return {...doc(ref.path,this.records.get(ref.path)),metadata};
    const entries=this.collections.get(ref.path)||new Map();
    return {size:entries.size,metadata,get docs(){return [...entries].map(([path,data])=>doc(path,data));},docChanges:()=>changes};
  }
  watch(ref,callback,error){
    const w={ref,callback,error,stop:null,seen:false};this.watchers.add(w);
    const entries=ref.collection?this.collections.get(ref.path)||new Map():new Map();
    callback(this.snapshot(w,[...entries].map(([path,data])=>({type:'added',doc:doc(path,data)}))));
    this.attach(w);
    return ()=>{this.watchers.delete(w);w.stop?.();if(w.retryTimer)clearTimeout(w.retryTimer);};
  }
  notify(paths,scopePaths=[]){
    if(this.closed)return;
    const changes=[...new Set(paths)].map(path=>this.recompute(path)).filter(Boolean);
    for(const w of this.watchers){
      const relevant=changes.filter(c=>matches(w.ref,c.path));
      if(relevant.length||paths.some(path=>matches(w.ref,path))||scopePaths.includes(w.ref.path))w.callback(this.snapshot(w,relevant));
    }
    this.onStatus();
  }
  publish(paths=[],scopes=[],writes=[]){this.channel?.postMessage({uid:this.uid,paths,scopes,writes});}
  async receive(message){
    if(this.closed||message?.uid!==this.uid)return;
    try{
      const {records,scopes,writes}=await this.storage.readChanges(this.uid,message.paths,message.scopes,message.writes);
      if(this.closed)return;
      const paths=records.map(([p])=>p);
      for(const [path,data] of records){if(data===undefined)this.base.delete(path);else this.base.set(path,data);}
      for(const [path,complete] of scopes)if(complete)this.complete.set(path,true);
      for(const [id,write] of writes){
        const before=this.writes.get(id);
        if(before&&!write){this.removePending(before);this.writes.delete(id);paths.push(...before.ops.map(o=>o.path));this.waiters.get(id)?.resolve();this.waiters.delete(id);}
        else if(write?.uid===this.uid&&!before){this.writes.set(id,write);this.addPending(write);paths.push(...write.ops.map(o=>o.path));}
      }
      this.notify(paths,scopes.map(([p])=>p));this.drain();
    }catch(error){if(!this.closed)this.report(error);}
  }
  report(error){if(!this.closed)this.onError(error);}
  connect({sdk,db,writeAllowed}){
    if(this.closed)return;
    const changed=this.remote?.sdk!==sdk||this.remote?.db!==db;
    if(changed)this.disconnect();
    if(changed)this.remote={sdk,db};this.writeAllowed=!!writeAllowed;
    for(const w of this.watchers)if(!w.stop)this.attach(w);
    this.drain();
  }
  disconnect(){
    this.remote=null;this.writeAllowed=false;
    for(const w of this.watchers){w.stop?.();w.stop=null;w.seen=false;w.serverSeen=false;if(w.retryTimer)clearTimeout(w.retryTimer);w.retryTimer=null;}
    this.remoteMetadata.clear();
    if(this.retryTimer!==null)clearTimeout(this.retryTimer);this.retryTimer=null;
  }
  close(){this.closed=true;this.disconnect();this.channel?.close();this.watchers.clear();}
  attach(w){
    if(!this.remote||w.stop||this.closed)return;
    const {sdk,db}=this.remote;const ref=sdk[w.ref.collection?'collection':'doc'](db,...w.ref.path.split('/'));
    const remote=this.remote;
    w.seen=false;w.serverSeen=false;
    // A remote stream failure is handled by the existing subscription retry
    // layer. Local records remain retained even while that stream retries.
    w.stop=sdk.onSnapshot(ref,{includeMetadataChanges:true},snapshot=>{
      if(!this.closed&&this.remote===remote&&this.watchers.has(w))this.ingest(w,snapshot);
    },error=>{
      if(this.closed||this.remote!==remote||!this.watchers.has(w))return;
      w.stop?.();w.stop=null;
      if(['permission-denied','unauthenticated'].includes(error?.code)&&w.ref.path!=='sharedSettings/measureTypes'){w.error?.(error);return;}
      this.report(error);
      w.retryTimer=setTimeout(()=>{w.retryTimer=null;this.attach(w);},Math.min(60000,1000*2**Math.min(w.failures||0,6)));
      w.failures=(w.failures||0)+1;
    });
  }
  ingest(w,snapshot){
    const {ref}=w,meta=snapshot.metadata,fromCache=!!meta.fromCache;
    if(!fromCache)w.failures=0;
    this.remoteMetadata.set(ref.path,{fromCache,hasPendingWrites:!!meta.hasPendingWrites});
    const complete=this.complete.get(ref.path)===true;
    // A cached replay can be partial or older than the local replica. Only a
    // server snapshot establishes deletions or replaces a complete local view.
    // Existing queued Firestore writes from an older release are still visible
    // in its pending snapshots and are never discarded.
    if(fromCache&&complete){this.notify([], [ref.path]);return;}
    const changes=new Map();
    if(ref.collection){
      if(!w.seen||!fromCache&&!w.serverSeen){
        const incoming=new Map(snapshot.docs.map(d=>[ref.path+'/'+d.id,d]));
        if(!fromCache)for(const path of this.base.keys())if(parent(path)===ref.path&&!incoming.has(path))changes.set(path,undefined);
        for(const [path,d] of incoming)changes.set(path,d.data());
      }else for(const change of snapshot.docChanges({includeMetadataChanges:false})){
        const path=ref.path+'/'+change.doc.id;
        if(change.type!=='removed'||!fromCache)changes.set(path,change.type==='removed'?undefined:change.doc.data());
      }
    }else if(snapshot.exists()||!fromCache)changes.set(ref.path,snapshot.exists()?snapshot.data():undefined);
    w.seen=true;if(!fromCache)w.serverSeen=true;
    const changed=[];
    for(const [path,data] of changes){
      if(equal(this.base.get(path),data))continue;
      this.remoteVersions.set(path,(this.remoteVersions.get(path)||0)+1);
      if(data===undefined)this.base.delete(path);else this.base.set(path,clone(data));
      changed.push([path,clone(data)]);
    }
    const ready=!fromCache||!ref.collection&&snapshot.exists();
    const scopeChanges=ready&&!complete?[[ref.path,true]]:[];
    if(ready)this.complete.set(ref.path,true);
    if(changed.length||scopeChanges.length)this.storage.persist(this.uid,changed,scopeChanges).then(()=>this.publish(changed.map(([p])=>p),scopeChanges.map(([p])=>p))).catch(error=>{this.storageFailed=true;this.report(error);});
    this.notify(changed.map(([p])=>p),[ref.path]);
  }
  queue(ops){
    if(this.closed||this.storageFailed)throw Error('Device-local storage is unavailable. No change was saved.');
    if(!ops.length)return Promise.resolve();
    const write={uid:this.uid,ops:clone(ops),nonce:this.newNonce()};
    for(const op of write.ops){
      if(op.path.startsWith('users/')&&!op.path.startsWith('users/'+this.uid+'/'))throw Error('Cannot write to another account.');
      if(op.type==='update'&&!this.records.has(op.path))throw Error('Record no longer exists.');
    }
    const paths=write.ops.map(o=>o.path);
    const journalKey=JOURNAL_PREFIX+this.uid+':'+write.nonce;
    // A storage quota/error is a synchronous save failure; don't change the
    // diary or acknowledge a successful operation in that case.
    if(this.journal){try{this.journal.setItem(journalKey,JSON.stringify(write));}
      catch(error){throw Error('Could not save on this device: '+error.message);}}
    let resolve,reject;const acknowledged=new Promise((res,rej)=>{resolve=res;reject=rej;});
    this.provisional.add(write);this.addPending(write);
    write.commitLocal=()=>{
      if(write.committing)return;write.committing=true;
      this.storage.enqueue(this.uid,write.ops,write.nonce).then(id=>{
        // Clear the write-ahead record BEFORE allowing any remote dispatch.
        this.journal?.removeItem(journalKey);
        this.provisional.delete(write);write.id=id;this.writes.set(id,write);this.waiters.set(id,{resolve,reject});
        this.publish([],[],[id]);this.onStatus();this.drain();
      }).catch(error=>{
        write.committing=false;
        if(!this.journal){this.provisional.delete(write);this.removePending(write);this.notify(paths);reject(Error('Could not save on this device: '+error.message));}
        else{this.report(Error('Change retained on this device but local queue storage failed. Retry synchronisation: '+error.message));}
      });
    };
    // The durable write-ahead record exists before notifying the UI. A failed
    // IndexedDB commit keeps the journal and provisional mutation for recovery.
    write.commitLocal();this.notify(paths);
    return acknowledged;
  }
  async drain(){
    if(this.closed||this.draining||!this.remote||!this.writeAllowed||!this.writes.size||this.provisional.size||this.storageFailed)return;
    this.draining=true;
    const run=async()=>{
      while(!this.closed&&this.remote&&this.writeAllowed&&this.writes.size&&!this.provisional.size){
        const write=[...this.writes.values()].sort((a,b)=>a.id-b.id)[0];
        if(this.failedWrites.has(write.id))break;
        // Another tab may already have acknowledged the same durable batch.
        if(this.locks){const latest=await this.storage.readChanges(this.uid,[],[],[write.id]);if(!latest.writes[0][1]){await this.receive({uid:this.uid,paths:write.ops.map(o=>o.path),scopes:[],writes:[write.id]});continue;}}
        const remote=this.remote,{sdk,db}=remote;
        const versions=new Map(write.ops.map(o=>[o.path,this.remoteVersions.get(o.path)||0]));
        const convert=value=>isDelete(value)?sdk.deleteField():Array.isArray(value)?value.map(convert):plain(value)?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,convert(v)])):value;
        try{
          const batch=sdk.writeBatch(db);
          for(const op of write.ops){const ref=sdk.doc(db,...op.path.split('/'));
            if(op.type==='delete')batch.delete(ref);
            else if(op.type==='update')batch.update(ref,convert(op.data));
            else if(op.merge)batch.set(ref,convert(op.data),{merge:true});else batch.set(ref,convert(op.data));}
          await batch.commit();
          const changes=new Map();
          // If a server event arrived during the commit, its value supersedes
          // the local prediction. Otherwise fold the acknowledged operation
          // into the durable base so a crash cannot lose the saved record.
          for(const op of write.ops)if((this.remoteVersions.get(op.path)||0)===versions.get(op.path)){
            const old=changes.has(op.path)?changes.get(op.path):this.base.get(op.path);
            changes.set(op.path,applyMutation(old,op));
          }
          await this.storage.persist(this.uid,[...changes],[],write.id);
          for(const [path,data] of changes){if(data===undefined)this.base.delete(path);else this.base.set(path,data);}
          this.removePending(write);this.writes.delete(write.id);
          this.waiters.get(write.id)?.resolve();this.waiters.delete(write.id);
          const paths=write.ops.map(o=>o.path);this.publish(paths,[],[write.id]);this.notify(paths);
        }catch(error){
          // Do not silently discard a rejected batch or mark it synced. Keep
          // it durable and expose the failure; reconnect can retry it.
          if(!retryable(error)){this.failedWrites.add(write.id);this.waiters.get(write.id)?.reject(error);this.waiters.delete(write.id);}
          this.report(error);
          if(retryable(error)&&!this.closed&&this.retryTimer===null)this.retryTimer=setTimeout(()=>{this.retryTimer=null;this.drain();},5000);
          break;
        }
      }
    };
    try{if(this.locks)await this.locks.request(DB_NAME+':'+this.uid,run);else await run();}
    catch(error){this.report(error);}finally{this.draining=false;this.onStatus();}
  }
  retry(){this.failedWrites.clear();for(const write of this.provisional)write.commitLocal?.();this.drain();}
}
