/* Background release staging; explicit Settings updates share the same verified installation. */
(function(root){
'use strict';
const CHECK_DELAY_MS=15000, CHECK_INTERVAL_MS=5*60*1000;
function safeToActivate(win,doc,clock=Date.now,manual=false){
  if((!manual&&!doc.hidden)||doc.readyState!=='complete'||win.navigator?.onLine===false)return false;
  const backdrop=doc.getElementById('entry-backdrop');
  if(backdrop&&!backdrop.hidden&&(!manual||!doc.getElementById("settings-update-now")))return false;
  if(doc.getElementById('food-scanner')||doc.querySelector('.fdm-save-dialog[open],.activity-save-popup[open],.activity-step-dialog[open],.screen.history-view'))return false;
  if(win.location.hash.startsWith('#piechart-scan-missing='))return false;
  try{
    const saved=JSON.parse(win.localStorage.getItem('piechartFoodScanHandoffV1')||'null');
    if(saved&&Number.isFinite(saved.created)&&clock()>=saved.created-60000&&clock()-saved.created<30*60*1000)return false;
  }catch{return false;}
  const db=win.PieChartDB;
  if(!db||db.localLoading||typeof db.hasUnsyncedWrites!=='function'||db.hasUnsyncedWrites())return false;
  const state=db.state;
  if(!state||['pending','privatePending','activityLibraryPending','favoritesPending','weightsPending','watersPending','foodEntriesPending','activityDaysPending','stepDaysPending','targetsPending'].some(key=>state[key]))return false;
  return true;
}
function createMonitor({win=root,doc=win.document,clock=Date.now,
    schedule=(fn,ms)=>win.setTimeout(fn,ms),unschedule=id=>win.clearTimeout(id)}={}){
  const sw=win.navigator?.serviceWorker;
  let registration=null,timer=null,started=false,stopped=false,checking=false,manualRunning=false;
  const watched=new Set();
  function activateIfSafe(){
    if(stopped||manualRunning||!registration?.waiting||!safeToActivate(win,doc,clock))return false;
    registration.waiting.postMessage({type:'PIECHART_ACTIVATE_WHEN_HIDDEN'});
    return true;
  }
  function onStateChange(event){
    const worker=event.target;
    if(worker&&['activated','redundant'].includes(worker.state)){worker.removeEventListener('statechange',onStateChange);watched.delete(worker);}
    activateIfSafe();
  }
  function watchInstalling(){
    const worker=registration?.installing;
    if(worker&&!watched.has(worker)){watched.add(worker);worker.addEventListener('statechange',onStateChange);}
    activateIfSafe();
  }
  async function check(){
    if(stopped||manualRunning||checking||!sw||win.navigator.onLine===false)return;
    checking=true;
    try{
      if(!registration){
        registration=await sw.register(new URL('piechart-sw.js',doc.baseURI),{updateViaCache:'none'});
        if(stopped)return;
        registration.addEventListener('updatefound',watchInstalling);
        watchInstalling();
      }else if(!registration.installing){await registration.update();}
      activateIfSafe();
    }catch{/* A failed release check must not disturb the running document. */}
    finally{checking=false;}
  }
  const pause=ms=>new Promise(resolve=>schedule(resolve,ms));
  async function updateNow(report=()=>{},stillHere=()=>true){
    if(manualRunning)return;
    if(!sw||win.navigator.onLine===false){report('Connect to the internet to update.');return;}
    const safe=()=>stillHere()&&safeToActivate(win,doc,clock,true);
    if(!safe()){report('Finish any open operations and wait for changes to synchronise first.');return;}
    manualRunning=true;
    try{
      report('Checking for updates…');
      const deadline=clock()+90000;
      while(checking&&clock()<deadline)await pause(200);
      if(checking)throw new Error('Update check timed out.');
      if(!registration){
        registration=await sw.register(new URL('piechart-sw.js',doc.baseURI),{updateViaCache:'none'});
        registration.addEventListener('updatefound',watchInstalling);
      }
      if(!registration.waiting&&!registration.installing)await registration.update();
      let installing=registration.installing;
      if(installing)report('Downloading and verifying update…');
      while(registration.installing&&clock()<deadline){
        if(!stillHere())return;
        installing=registration.installing;await pause(200);
      }
      if(registration.installing||installing?.state==='redundant')throw new Error('Update could not be verified. Try again later.');
      const worker=registration.waiting;
      if(worker){
        if(!safe()){report('Update ready. Finish current operations, then try again.');return;}
        report('Installing update…');
        worker.postMessage({type:'PIECHART_ACTIVATE_NOW'});
        const activationDeadline=clock()+15000;
        while(worker.state!=='activated'&&worker.state!=='redundant'&&clock()<activationDeadline){
          if(!stillHere())return;
          await pause(200);
        }
        if(worker.state!=='activated'){report('Update ready. Close other PieChart windows and try again.');return;}
      }else{
        // A previous hidden activation may already have installed a newer
        // shell while this document retained its original release.
        const response=await win.fetch(new URL('app-version.json',doc.baseURI),{cache:'no-store'});
        if(!response.ok)throw new Error('Could not check the published version.');
        const latest=(await response.json()).version;
        const current=doc.title.match(/v(\d+\.\d+\.\d+)$/)?.[1];
        if(latest===current){report('Already up to date.');return;}
        if(!registration.active||registration.active===sw.controller){report('Update not ready yet. Try again shortly.');return;}
      }
      if(safe()){report('Reloading…');win.location.reload();}
      else report('Update ready. Reopen PieChart when finished.');
    }catch(error){report(error.message||'Update failed. Try again later.');}
    finally{manualRunning=false;}
  }
  function next(delay){
    if(stopped)return;
    timer=schedule(async()=>{timer=null;await check();next(CHECK_INTERVAL_MS);},delay);
  }
  function start(){
    if(started||stopped||!sw)return;
    started=true;
    doc.addEventListener('visibilitychange',activateIfSafe);
    win.addEventListener('piechart-db-state',activateIfSafe);
    next(CHECK_DELAY_MS);
  }
  function stop(){
    stopped=true;
    if(timer!==null)unschedule(timer);
    doc.removeEventListener('visibilitychange',activateIfSafe);
    win.removeEventListener('piechart-db-state',activateIfSafe);
    registration?.removeEventListener('updatefound',watchInstalling);
    for(const worker of watched)worker.removeEventListener('statechange',onStateChange);
    watched.clear();
  }
  return Object.freeze({start,stop,check,activateIfSafe,updateNow});
}
const api=Object.freeze({createMonitor,safeToActivate});
if(typeof module==='object'&&module.exports)module.exports=api;
root.PieChartUpdates=api;
if(root.document&&root.location){
  const monitor=createMonitor();
  root.PieChartUpdateNow=monitor.updateNow;
  if(root.document.readyState==='complete')monitor.start();
  else root.addEventListener('load',()=>monitor.start(),{once:true});
}
})(typeof window==='object'?window:globalThis);
