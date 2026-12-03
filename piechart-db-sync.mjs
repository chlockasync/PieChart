/* PieChart Firestore synchronization primitives, v0.1.109.
 * Pure data transformations only: no Firebase, DOM, network, or local storage.
 * The adapter remains responsible for access checks, document paths, writes,
 * snapshot subscriptions, and exposing the existing PieChartDB UI API.
 */
export function sameExceptSavedAt(previous,current){
  const before={...previous},after={...current};
  delete before.savedAt;delete after.savedAt;
  return JSON.stringify(before)===JSON.stringify(after);
}

// Validate and prepare the ENTIRE change set before executing any write.
// Previously, favourites could be written before a later invalid library
// record caused the actual library save to throw.
export function planLibraryChanges(previous,next,cleanRecord,errorLimit){
  const before=new Map((previous||[]).map(item=>[item.id,item]));
  const after=new Map((next||[]).map(item=>[item.id,item]));
  const changes=[];
  for(const [id,item] of after){
    const clean=cleanRecord(item);
    const old=before.has(id)?cleanRecord(before.get(id)):null;
    if(!old||!sameExceptSavedAt(old,clean))changes.push(['put',id,clean]);
  }
  for(const id of before.keys())if(!after.has(id))changes.push(['delete',id]);
  if(changes.length>400)throw new Error(errorLimit);
  const favoriteChanges=[];
  const remaining=new Map(before);
  for(const item of after.values()){
    const old=remaining.get(item.id);
    if(!!old?.favorite!==!!item.favorite)favoriteChanges.push([item.id,!!item.favorite]);
    remaining.delete(item.id);
  }
  for(const item of remaining.values())if(item.favorite)favoriteChanges.push([item.id,false]);
  return {changes,favoriteChanges};
}

// Doc-change projections are shared by all private diary listeners. Retain
// existing Map insertion order and row identity on metadata-only snapshots.
export function applyDocumentChanges(records,changes){
  const affected=new Set();
  for(const change of changes){
    const id=change.doc.id;
    const previous=records.get(id);
    if(previous?.date)affected.add(previous.date);
    if(change.type==='removed')records.delete(id);
    else{
      const record={...change.doc.data(),id};
      records.set(id,record);
      if(record.date)affected.add(record.date);
    }
  }
  return [...affected];
}

export function partitionDailyTotals(documents){
  const validDay=record=>/^\d{4}-\d{2}-\d{2}$/.test(record.date||'');
  return {
    stepDays:documents.filter(row=>validDay(row)&&Number.isInteger(row.steps)&&
      row.steps>=0&&row.steps<=100000&&row.source==='health_connect'&&
      typeof row.complete==='boolean'),
    noomDays:documents.filter(row=>validDay(row)&&row.noom&&
      typeof row.noom==='object'&&!Array.isArray(row.noom))
  };
}

export function privateWritesPending(state){
  return ['weights','waters','foodEntries','activityDays','stepDays','targets','favorites']
    .some(key=>state[key+'Pending']===true);
}

// Shared suggestions are independent of Food Item measure labels. Per-name
// overrides merge independently, so concurrent unrelated edits do not race.
export const DEFAULT_MEASURE_TYPES=Object.freeze(['Bag','Bar','Bottle','Bowl','Box','Can','Cup','Glass','Jar','Packet','Piece','Pot','Sachet','Serving','Slice','Tablespoon','Teaspoon','Tin','Tub']);
export function resolveMeasureTypes(overrides){
  const names=new Set(DEFAULT_MEASURE_TYPES);
  for(const [key,on] of Object.entries(overrides||{})){
    if(!key.startsWith('n_'))continue;
    let name;try{name=decodeURIComponent(key.slice(2))}catch{continue;}
    if(!name||typeof on!=='boolean')continue;
    if(on)names.add(name);else names.delete(name);
  }
  const order=Array.isArray(overrides?.order)?overrides.order:DEFAULT_MEASURE_TYPES;
  return [...new Set([...order.filter(n=>names.has(n)),...names])];
}
export function measureTypeChange(names,oldName,newName){
  if(oldName!==null&&!names.includes(oldName))throw new Error('This measure type has changed. Try again.');
  const name=newName===null?null:String(newName).trim();
  if(name!==null&&(!name||name.length>160))throw new Error('Enter a measure type name of up to 160 characters.');
  if(name===oldName)return {};
  if(name!==null&&names.some(n=>n!==oldName&&n.toLocaleLowerCase('en-NZ')===name.toLocaleLowerCase('en-NZ')))throw new Error('This measure type already exists.');
  const changes={};
  const key=n=>'n_'+encodeURIComponent(n).replace(/\./g,'%2E');
  if(oldName!==null)changes[key(oldName)]=false;
  if(name!==null)changes[key(name)]=true;
  return changes;
}

export function measureTypeOrder(names,order){
  if(!Array.isArray(order)||order.length!==names.length||new Set(order).size!==names.length||order.some(n=>!names.includes(n)))throw new Error('Measure types have changed. Try again.');
  return [...order];
}

// Maintain the UI-facing array projection from Firestore's per-document deltas.
// Replacing a single record must not materialise thousands of unchanged records.
// The index is private to one subscription/account; discard it when that stream ends.
export function applyRecordProjection(rows,index,changes,accept=()=>true){
  for(const change of changes){
    const id=change.doc.id;
    const position=index.get(id);
    const record=change.type==='removed'?null:{...change.doc.data(),id};
    if(record!==null&&accept(record)){
      if(position===undefined){index.set(id,rows.length);rows.push(record);}
      else rows[position]=record;
    }else if(position!==undefined){
      rows.splice(position,1);index.delete(id);
      for(let i=position;i<rows.length;i++)index.set(rows[i].id,i);
    }
  }
  return rows;
}
