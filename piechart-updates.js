/* Background release staging. Never reload or navigate a running document. */
(function(root){
'use strict';
const CHECK_DELAY_MS=15000, CHECK_INTERVAL_MS=5*60*1000;
function safeToActivate(win,doc,clock=Date.now){
  if(!doc.hidden||doc.readyState!=='complete'||win.navigator?.onLine===false)return false;
  const backdrop=doc.getElementById('entry-backdrop');
  if(backdrop&&!backdrop.hidden)return false;
  if(doc.getElementById('food-scanner')||doc.querySelector('.fdm-save-dialog[open],.activity-save-popup[open],.activity-step-dialog[open],.screen.history-view'))return false;
  if(win.location.hash.startsWith('#piechart-scan-missing='))return false;
  try{
    const saved=JSON.parse(win.localStorage.getItem('piechartFoodScanHandoffV1')||'null');
    if(saved&&Number.isFinite(saved.created)&&clock()>=saved.created-60000&&clock()-saved.created<30*60*1000)return false;
  }catch{return false;}
  const db=win.PieChartDB;
  if(!db||typeof db.hasUnsyncedWrites!=='function'||db.hasUnsyncedWrites())return false;
  const state=db.state;
  if(!state||['pending','privatePending','activityLibraryPending','favoritesPending','weightsPending','watersPending','foodEntriesPending','activityDaysPending','stepDaysPending','targetsPending'].some(key=>state[key]))return false;
  return true;
}
function createMonitor({win=root,doc=win.document,clock=Date.now,
    schedule=(fn,ms)=>win.setTimeout(fn,ms),unschedule=id=>win.clearTimeout(id)}={}){
  const sw=win.navigator?.serviceWorker;
  let registration=null,timer=null,started=false,stopped=false,checking=false;
  const watched=new Set();
  function activateIfSafe(){
    if(stopped||!registration?.waiting||!safeToActivate(win,doc,clock))return false;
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
    if(stopped||checking||!sw||win.navigator.onLine===false)return;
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
  return Object.freeze({start,stop,check,activateIfSafe});
}
const api=Object.freeze({createMonitor,safeToActivate});
if(typeof module==='object'&&module.exports)module.exports=api;
root.PieChartUpdates=api;
if(root.document&&root.location){
  const monitor=createMonitor();
  if(root.document.readyState==='complete')monitor.start();
  else root.addEventListener('load',()=>monitor.start(),{once:true});
}
})(typeof window==='object'?window:globalThis);
