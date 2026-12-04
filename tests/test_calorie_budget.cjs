const test=require('node:test');
const assert=require('node:assert/strict');
const math=require('../activity-math.js');
const {calculate,calibrationTimeline,eer}=require('../calorie-budget.js');
const {createTimelineModel}=require('../piechart-chart-data.js');
const date=i=>new Date(Date.UTC(2026,9,1+i)).toISOString().slice(0,10);
const base={date:date(50),dateOfBirth:'1980-01-01',heightCm:175,sex:'male',weightKg:80,goalWeightKg:80,allowStepProjection:true};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);
test('forecast uses last 14 completed recorded days, not elapsed time or last 21 calendar days',()=>{
 const stepDays=Array.from({length:16},(_,i)=>({date:date(i*2),steps:i<2?1000:6000,complete:true}));
 stepDays.push({date:date(49),steps:99000,complete:false},{date:base.date,steps:1000,complete:false});
 const a=calculate({...base,stepDays,dayProgress:0}),b=calculate({...base,stepDays,dayProgress:1});
 assert.deepEqual(a,b);assert.equal(a.stepsEstimated,6000);
 stepDays.at(-1).steps=9000;assert.equal(calculate({...base,stepDays}).stepsEstimated,9000);
 stepDays.at(-1).steps=1000;stepDays.at(-1).complete=true;assert.equal(calculate({...base,stepDays}).stepsEstimated,1000);
 assert.equal(calculate({...base,allowStepProjection:false,stepDays}).stepsEstimated,1000);
});
test('missing or sparse steps retain uncertainty without inventing step readings',()=>{
 const a=calculate(base);assert.equal(a.stepsEstimated,null);assert(a.maintenanceHigh>a.maintenanceLow);
 const b=calculate({...base,stepDays:[{date:base.date,steps:9000,complete:false}]});
 assert.equal(b.stepsEstimated,9000);assert(b.maintenanceLow>a.maintenanceLow);assert(b.maintenanceHigh>=b.maintenanceLow);
});
test('calibration is applied before weight-goal adjustment and existing safeguards',()=>{
 const stepDays=[{date:base.date,steps:3000,complete:true}];
 const a=calculate({...base,stepDays}),b=calculate({...base,stepDays,calibration:-200});
 assert.equal(b.maintenance,a.maintenance-200);assert.equal(b.calibrationApplied,true);
 const loss=calculate({...base,stepDays,calibration:-200,goalWeightKg:75});
 const m=eer({age:46,heightCm:175,weightKg:80,sex:'male'})-200;
 assert.equal(loss.low,Math.floor(m*.85/25)*25);assert.equal(loss.high,Math.ceil(m*.9/25)*25);
 assert.equal(calculate({...base,stepDays,calibration:-2000}).reason,'lowEnergy');
 assert.equal(calculate({...base,goalWeightKg:40}).reason,'underweight');
});
const evidence=(intake=2000,slope=0)=>({start:date(0),end:date(30),food:new Map(Array.from({length:30},(_,i)=>[date(i),intake])),weights:new Map(Array.from({length:30},(_,i)=>[date(i),80+i*slope])),maintenance:()=>2200});
test('21 completed days, three-day cadence, 40% correction and 100 kcal cap',()=>{
 const r=calibrationTimeline(evidence());
 assert.equal(r.get(date(20)),0);near(r.get(date(21)),-80);near(r.get(date(22)),-80);near(r.get(date(24)),-128);near(r.get(date(27)),-156.8);
 const capped=calibrationTimeline(evidence(1500));near(capped.get(date(21)),-100);near(capped.get(date(24)),-200);
});
test('weight-trend sign and 7700 kcal/kg conversion',()=>{
 const loss=calibrationTimeline(evidence(2000,-.6/21));near(loss.get(date(21)),8);
 const gain=calibrationTimeline(evidence(2300,.6/21));near(gain.get(date(21)),-48);
});
test('missing intake days are not zero and insufficient evidence retains previous correction',()=>{
 const e=evidence();for(let i=0;i<7;i++)e.food.delete(date(i));
 near(calibrationTimeline(e).get(date(21)),-80);
 e.food.delete(date(7));near(calibrationTimeline(e).get(date(21)),0);
 const f=evidence();for(let i=21;i<30;i++)f.food.delete(date(i));
 const r=calibrationTimeline(f);near(r.get(date(21)),-80);near(r.get(date(27)),-156.8);near(r.get(date(30)),-156.8);
 const sparse=evidence();sparse.weights=new Map(Array.from({length:6},(_,i)=>[date(i),80]));near(calibrationTimeline(sparse).get(date(21)),0);
});
function model(){return createTimelineModel({validDay:(d,t)=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&d<=t,augmentStepDays:math.augmentStepDays,calculateBudget:calculate,calibrate:calibrationTimeline,getNutrientKeys:()=>['calories','protein','fibre','fats','carbs']});}
function state(){return {targetsLoaded:true,details:{dateOfBirth:base.dateOfBirth,sex:base.sex,heightCm:base.heightCm},targets:{weight:80},weights:Array.from({length:30},(_,i)=>({date:date(i),kg:80,id:'w'+i})),foodEntries:Array.from({length:30},(_,i)=>({date:date(i),name:'Lunch',nutrition:{calories:2000},id:'f'+i})),stepDays:Array.from({length:30},(_,i)=>({date:date(i),steps:3000,complete:true})),waters:[],activityDays:[],noomDays:[]};}
const row=(r,i)=>r.rows.find(x=>x.date===date(i));
test('timeline learns on startup, retains correction across goal changes, recalculates historical edits and clears at account reset',()=>{
 const m=model(),s=state(),today=date(30);let r=m.rebuild({state:s,today});const c=row(r,30).calibration;assert(c<0);assert.equal(row(r,20).calibration,0);
 s.targets.weight=75;r=m.rebuild({state:s,today,all:true,kinds:new Set(['targets']),rows:r.rows});near(row(r,30).calibration,c);
 s.foodEntries[10].nutrition.calories=3000;r=m.rebuild({state:s,today,all:false,kinds:new Set(['foodEntries']),dates:new Set([date(10)]),rows:r.rows});assert(row(r,30).calibration>c);
 const full=model().rebuild({state:s,today});assert.deepEqual(r.rows,full.rows);
 m.reset();s.foodEntries=[];s.weights=[];r=m.rebuild({state:s,today});assert.equal(row(r,30).calibration,0);
});
test('Noom archive, water-only days, and today do not supply calibration evidence',()=>{
 const s=state();s.noomDays=[{date:date(0),noom:{calorieBudgetKcal:1700}},{date:date(15),noom:{calorieBudgetKcal:1800}}];
 let r=model().rebuild({state:s,today:date(30)});assert.equal(row(r,30).calibration,0);assert.equal(row(r,0).budget,1700);assert.equal(row(r,10).budget,null);
 s.noomDays=[];s.foodEntries=s.foodEntries.map(e=>({...e,name:'Water',nutrition:{calories:0}}));r=model().rebuild({state:s,today:date(30)});assert.equal(row(r,30).calibration,0);
 const m=model(),t=state();r=m.rebuild({state:t,today:date(30)});const c=row(r,30).calibration;t.foodEntries.push({date:date(30),name:'Lunch',nutrition:{calories:5000}});r=m.rebuild({state:t,today:date(30),all:false,kinds:new Set(['foodEntries']),dates:new Set([date(30)]),rows:r.rows});near(row(r,30).calibration,c);
});
test('historical edit reuses all earlier assessments and exactly matches a full replay',()=>{
 const e=evidence();const previous=calibrationTimeline(e);
 e.food.set(date(24),2500);
 const full=calibrationTimeline(e);let calls=0;
 const incremental=calibrationTimeline({...e,previous,changedFrom:date(24),maintenance:()=>{calls++;return 2200;}});
 assert.deepEqual(incremental,full);assert.equal(calls,42);
});
test('cached timeline hydration preserves calibration and reconciles subsequent historical edits',()=>{
 const s=state(),today=date(30);const original=model().rebuild({state:s,today});
 const fresh=model();let r=fresh.rebuild({state:s,today,rows:JSON.parse(JSON.stringify(original.rows)),hydrate:true});
 assert.deepEqual(r.rows,original.rows);
 s.foodEntries[10].nutrition.calories=3000;
 r=fresh.rebuild({state:s,today,rows:r.rows,all:false,kinds:new Set(['foodEntries']),dates:new Set([date(10)])});
 assert.deepEqual(r.rows,model().rebuild({state:s,today}).rows);
});

test('retained calibration and budget results survive a day rollover and match a clean replay',()=>{
 const s=state(),calls=[];
 const m=createTimelineModel({validDay:(d,t)=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&d<=t,
  augmentStepDays:math.augmentStepDays,calculateBudget:p=>{calls.push(p);return calculate(p);},
  calibrate:calibrationTimeline,getNutrientKeys:()=>['calories','protein','fibre','fats','carbs']});
 const a=m.rebuild({state:s,today:date(29)}),saved=JSON.parse(JSON.stringify(m.snapshot()));
 const initialRows=JSON.parse(JSON.stringify(a.rows));
 const second=createTimelineModel({validDay:(d,t)=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&d<=t,
  augmentStepDays:math.augmentStepDays,calculateBudget:p=>{calls.push(p);return calculate(p);},
  calibrate:calibrationTimeline,getNutrientKeys:()=>['calories','protein','fibre','fats','carbs']});
 calls.length=0;
 const b=second.rebuild({state:s,today:date(30),rows:initialRows,all:false,hydrate:true,retainedModel:saved});
 assert.deepEqual(b.rows,model().rebuild({state:s,today:date(30)}).rows);
 assert(calls.filter(p=>!p.maintenanceOnly).length<=2,'only the newly historical day and new today require budgets');
 assert(calls.filter(p=>p.maintenanceOnly).length<=3,'reuse earlier uncalibrated maintenance evidence');
 calls.length=0;
 s.targets.water=2.5;
 const updated=second.rebuild({state:s,today:date(30),rows:b.rows,all:true,kinds:new Set(['targets'])});
 assert.equal(calls.length,0,'changing water target must not call the energy calculator');
 assert.deepEqual(updated.rows,model().rebuild({state:s,today:date(30)}).rows);
});
