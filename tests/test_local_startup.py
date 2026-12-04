"""Browser regression: actual page, simulated retained storage and private streams.
Each fresh page receives the prior page’s saved storage; Firebase scripts are
not loaded. No real Firebase SDK, server, or localhost access is required.
"""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json
import re

ROOT=Path(__file__).resolve().parents[1]
# Test storage injected into fresh pages; browser network/navigation is not required.
HTML=(ROOT/'index.html').read_text()
for name in ['activity-math.js','calorie-budget.js','piechart-shared.js','piechart-entry-flows.js','piechart-fdm-flows.js','piechart-chart-data.js']:
    source=(ROOT/name).read_text().replace('</script','<\\/script')
    HTML=re.sub(r'<script src="'+re.escape(name)+r'\?[^"]+"></script>',lambda _: '<script>'+source+'</script>',HTML)
HTML=re.sub(r'<script[^>]+src="(?:piechart-db|piechart-updates)\.js[^"]*"[^>]*></script>','',HTML)
STORAGE={}
UID='test-local-account'
CACHE='piechartDerivedGraph:'+UID
ACCOUNT='piechartLocalAccountV1'
DAY='2026-11-27'
NEXT='2026-11-28'
READOUTS='''() => Object.fromEntries(['weight','steps','water','calories','protein','fibre','fats','carbs'].map(k=>[k,['reading','percent','target'].map(s=>document.getElementById(k+'-'+s).textContent)]))'''
STATE={
    'uid':UID,'mode':'connected','configured':True,'displayName':'Local account',
    'initialRemoteFoods':True,'foods':[],'activityLibrary':[], 'activityLibraryLoaded':True,
    'graphRevision':1,'graphChange':{'all':True},'libraryRevision':1,
    'favorites':{'foods':{},'activities':{}},'favoritesLoaded':True,
    'targetsLoaded':True,'defaultGraphDays':40,'privateServerReady':True,
    'weightsLoaded':True,'watersLoaded':True,'foodEntriesLoaded':True,'activityDaysLoaded':True,'stepDaysLoaded':True,
    'details':{'dateOfBirth':'1981-03-15','heightCm':175,'sex':'male'},
    'targets':{'weight':68,'water':2,'steps':8000,'protein':75,'fibre':24,'goalIntensity':'moderate'},
    'weights':[{'id':'weight','date':'2026-11-21','kg':68.2},{'id':'today','date':DAY,'kg':67.8}],
    'waters':[{'id':'water','date':DAY,'ml':350}],
    'foodEntries':[{'id':'food','date':DAY,'name':'Lunch','nutrition':{'calories':470,'protein':30,'fibre':5,'fats':10,'carbs':40},'waterMl':120}],
    'activityDays':[],
    'stepDays':[{'date':'2026-11-19','steps':7850,'complete':True},{'date':'2026-11-21','steps':6020,'complete':True},{'date':'2026-11-24','steps':5200,'complete':True},{'date':DAY,'steps':1920,'complete':False}],
    'noomDays':[{'date':'2026-11-18','noom':{'calories':1600,'calorieBudgetKcal':1850}},{'date':'2026-11-20','noom':{'calories':1800,'calorieBudgetKcal':1950}}]
}

def start(context, day=DAY):
    page=context.new_page()
    clock='''(()=>{const D=Date,t=new D(%s);function Clock(...a){return new D(...(a.length?a:[t.getTime()]));}Clock.now=()=>t.getTime();Clock.parse=D.parse;Clock.UTC=D.UTC;Clock.prototype=D.prototype;globalThis.Date=Clock;})();'''%json.dumps(day+'T10:10:00+13:00')
    storage='''(()=>{const data=%s;Object.defineProperty(window,'localStorage',{value:{getItem:k=>Object.hasOwn(data,k)?data[k]:null,setItem:(k,v)=>data[k]=String(v),removeItem:k=>delete data[k],clear:()=>{for(const k of Object.keys(data))delete data[k]},key:i=>Object.keys(data)[i],get length(){return Object.keys(data).length}}});window.__storage=data;})();'''%json.dumps(STORAGE.get(id(context),{}))
    errors=[]
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.set_content(HTML.replace('<head>','<head><script>'+clock+storage+'</script>',1),wait_until='domcontentloaded')
    page.wait_for_selector('#chart [data-series]',state='attached',timeout=3000)
    page.evaluate('''() => { const original=PieChartCalorieBudget.calculate;window.budgetCalls=0;PieChartCalorieBudget.calculate=(...args)=>{window.budgetCalls++;return original(...args);}; }''')
    return page,errors

def emit(page,state):
    page.evaluate('''s=>window.dispatchEvent(new CustomEvent('piechart-db-state',{detail:s}))''',state)
    page.wait_for_timeout(100)

def cached(page):
    return page.evaluate('''key=>{const saved=JSON.parse(localStorage.getItem(key));if(saved)saved.rows=PieChartChartData.unpackRows(saved.rows);return saved;}''',CACHE)

def make_context(browser):
    context=browser.new_context(viewport={'width':390,'height':850},timezone_id='Pacific/Auckland')
    STORAGE[id(context)]={}
    return context

def close_page(context,page):
    STORAGE[id(context)]=page.evaluate('window.__storage')
    page.close()

with sync_playwright() as p:
    browser=p.chromium.launch(headless=True,executable_path='/usr/bin/chromium',args=['--no-sandbox','--disable-dev-shm-usage'])
    context=make_context(browser)
    page,errors=start(context)
    emit(page,STATE)
    page.wait_for_function('key=>!!localStorage.getItem(key)',arg=CACHE,timeout=3000)
    saved=cached(page)
    assert saved['today']==DAY and saved['defaultGraphDays']==40
    initial_readouts=page.evaluate(READOUTS)
    initial_svg=page.locator('#chart').evaluate('(el)=>el.outerHTML')
    assert '470' in initial_readouts['calories'][0]
    assert page.evaluate('budgetCalls')>0
    assert not errors,errors
    close_page(context,page)
    page,errors=start(context)
    assert page.evaluate('typeof window.PieChartDB')=='undefined'
    assert page.evaluate(READOUTS)==initial_readouts
    assert page.locator('#chart').evaluate('(el)=>el.outerHTML')==initial_svg
    emit(page,{'mode':'connecting','uid':'','configured':True})
    emit(page,{'mode':'error','uid':'','configured':True})
    assert page.evaluate(READOUTS)==initial_readouts
    # A cached partial replay must not replace a previously complete graph.
    incomplete={**STATE,'privateServerReady':False,'foodEntries':[]}
    emit(page,incomplete)
    assert page.evaluate(READOUTS)==initial_readouts
    assert cached(page)==saved
    emit(page,STATE)
    assert page.evaluate('budgetCalls')==0
    assert page.locator('#chart').evaluate('(el)=>el.outerHTML')==initial_svg
    assert not errors,errors
    print('PASS closed/reopened graph and metrics before Firebase, unchanged reconciliation: zero budget calls')
    # Change a water record and verify no calorie recalculation.
    changed={**STATE,'waters':[{'id':'water','date':DAY,'ml':900}],
             'graphRevision':2,'graphChange':{'kind':'waterEntries','dates':[DAY]}}
    emit(page,changed)
    assert page.evaluate('budgetCalls')==0
    assert cached(page)['rows'][-1]['water']==1020
    print('PASS incomplete local replay retained; water-only change does not recalculate energy')
    close_page(context,page)
    page,errors=start(context,NEXT)
    assert page.evaluate('typeof window.PieChartDB')=='undefined'
    assert '67.80' in page.evaluate(READOUTS)['weight'][0]
    assert '470' not in page.evaluate(READOUTS)['calories'][0]
    assert page.locator('#chart [data-series]').count()==8
    emit(page,changed)
    after_rollover=cached(page)
    assert after_rollover['today']==NEXT
    assert page.evaluate('budgetCalls')<=2, page.evaluate('budgetCalls')
    assert after_rollover['rows'][-2]['partial'] is False
    assert after_rollover['rows'][-1]['partial'] is True
    # The new-day incremental result must exactly match a clean rebuild.
    fresh=make_context(browser)
    other,other_errors=start(fresh,NEXT)
    emit(other,changed)
    fresh_rows=cached(other)['rows']
    assert fresh_rows==after_rollover['rows']
    assert other.evaluate(READOUTS)==page.evaluate(READOUTS)
    assert not errors and not other_errors,(errors,other_errors)
    fresh.close()
    print('PASS calendar rollover retains historical results and matches full rebuild')
    # Revocation with the same UID must clear the graph and pointer immediately.
    emit(page,{'mode':'not-authorized','uid':UID,'configured':True})
    assert page.evaluate('key=>localStorage.getItem(key)',ACCOUNT) is None
    assert cached(page) is None
    assert '67.80' not in page.evaluate(READOUTS)['weight'][0]
    close_page(context,page)
    page,errors=start(context,NEXT)
    assert '67.80' not in page.evaluate(READOUTS)['weight'][0]
    emit(page,{'mode':'checking-membership','uid':'different-account','configured':True})
    assert '67.80' not in page.evaluate(READOUTS)['weight'][0]
    assert not errors,errors
    print('PASS same-UID revocation, subsequent startup and unconfirmed account isolation')
    context.close()
    browser.close()
