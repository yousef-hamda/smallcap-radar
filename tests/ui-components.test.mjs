import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
function completedChartDays(count){
 const day=new Date(Date.now()-2*86_400_000),dates=[];
 while(dates.length<count){if(day.getUTCDay()!==0&&day.getUTCDay()!==6)dates.push(day.toISOString().slice(0,10));day.setUTCDate(day.getUTCDate()-1);}
 return dates.reverse();
}
const vite = await createServer({
  appType: "custom",
  configFile: false,
  root,
  resolve: { alias: { "@": root } },
  server: { middlewareMode: true },
});

after(async () => {
  await vite.close();
});

async function readCssTree(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const contents = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return readCssTree(entryPath);
      }
      return entry.name.endsWith(".css") ? readFile(entryPath, "utf8") : "";
    }),
  );
  return contents.join("\n");
}

test("emits the catalog's animation and scrolling utilities", async () => {
  const css = await readCssTree(path.join(root, "dist"));

  assert.match(css, /--tw-enter-opacity/);
  assert.match(css, /scrollbar-width:\s*thin/);
  assert.match(css, /scrollbar-width:\s*none/);
  assert.match(css, /scrollbar-gutter:\s*stable/);
  assert.match(css, /scroll-fade-reveal-b/);
  assert.match(css, /mask-image:/);
  assert.match(css, /tw-shimmer/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test("forwards progress semantics to the primitive", async () => {
  const { Progress } = await vite.ssrLoadModule("/components/ui/progress.tsx");
  const html = renderToStaticMarkup(React.createElement(Progress, { value: 37 }));

  assert.match(html, /aria-valuenow="37"/);
  assert.match(html, /aria-valuetext="37%"/);
  assert.match(html, /data-state="loading"/);
});

test('SEC scan progress copy matches the issuer-wide acquisition rules', async()=>{
 const {OPPORTUNITY_SEC_PROGRESS_DETAIL,scanProgress}=await vite.ssrLoadModule('/lib/scan-progress.ts');
 const state=scanProgress({id:'run',status:'running',source:'full',stage:11,offset:8,total:100,processed:8,failed:0,created_at:'2026-09-30',updated_at:'2026-09-30'});
 assert.match(state.phase,/SEC/);assert.match(OPPORTUNITY_SEC_PROGRESS_DETAIL,/لكل مُصدر مرتبط برقم CIK/);
 assert.match(OPPORTUNITY_SEC_PROGRESS_DETAIL,/لا يوقف الجلب/);assert.match(OPPORTUNITY_SEC_PROGRESS_DETAIL,/لا يحذف الدرجة النهائية/);
 assert.doesNotMatch(OPPORTUNITY_SEC_PROGRESS_DETAIL,/تعالج الشركات ذات السعر/);
});

test("emits chart themes for the starter's media dark mode", async () => {
  const { ChartStyle } = await vite.ssrLoadModule("/components/ui/chart.tsx");
  const html = renderToStaticMarkup(
    React.createElement(ChartStyle, {
      id: "contract",
      config: {
        latency: { theme: { light: "#ffffff", dark: "#000000" } },
      },
    }),
  );

  assert.match(html, /\[data-chart=contract\]/);
  assert.match(html, /@media \(prefers-color-scheme: dark\)/);
  assert.doesNotMatch(html, /\.dark/);
});

test("renders sidebar skeletons deterministically", async () => {
  const { SidebarMenuSkeleton } = await vite.ssrLoadModule(
    "/components/ui/sidebar.tsx",
  );
  const first = renderToStaticMarkup(React.createElement(SidebarMenuSkeleton));
  const second = renderToStaticMarkup(React.createElement(SidebarMenuSkeleton));

  assert.equal(first, second);
  assert.match(first, /--skeleton-width:70%/);
});

test('radar exposes one opportunity category, favorites and portfolio without bottom navigation', async()=>{
 const {default:Radar}=await vite.ssrLoadModule('/app/page.tsx');
 const html=renderToStaticMarkup(React.createElement(Radar));
 assert.match(html,/رادار الشركات الصغيرة/);assert.match(html,/aria-label="المفضلة: 0"/);
 assert.equal((html.match(/role="tab"/g)||[]).length,3);assert.match(html,/الفرص الاستثمارية/);assert.match(html,/محفظتي/);
 assert.doesNotMatch(html,/فرص الارتداد|القيمة الأساسية/);
 assert.doesNotMatch(html,/bottom-nav|terminal-shell|sidebar-head/);
});

test('methodology distinguishes formula completeness from per-stock data coverage',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 assert.match(source,/اكتمال حساب المعادلة/);
 assert.match(source,/لا يعني اكتمال بيانات السهم/);
 assert.match(source,/تظهر تغطية المدخلات ومراجعة المصادر لكل سهم على بطاقته/);
 assert.doesNotMatch(source,/تغطية الدرجات الحسابية/);
});

test('a dated saved profile cannot replace a newer completed-session quote',async()=>{
 const {mergeRecentQuote}=await vite.ssrLoadModule('/app/page.tsx');
 const source=(periodEnd,availableAt)=>({source:'fixture',periodEnd,availableAt,retrievedAt:availableAt,confidence:'high'});
 const current={symbol:'TEST',name:'Test',asOf:'2026-10-15T00:00:00Z',price:18,dailyChange:.03,provenance:{price:source('2026-10-14','2026-10-14T21:00:00Z'),dailyChange:source('2026-10-14','2026-10-14T21:00:00Z')}};
 const older={...current,price:12,dailyChange:-.07,provenance:{price:source('2026-10-13','2026-10-13T21:00:00Z'),dailyChange:source('2026-10-13','2026-10-13T21:00:00Z')}};
 assert.equal(mergeRecentQuote(older,current).price,18);
 assert.equal(mergeRecentQuote(current,older).price,18);
 assert.equal(mergeRecentQuote(current,older).dailyChange,.03);
 // A list card's equal quote has trimmed provenance; the profile keeps its own.
 const card={...current,provenance:{price:{periodEnd:'2026-10-14',availableAt:'2026-10-14T21:00:00Z'},dailyChange:{periodEnd:'2026-10-14',availableAt:'2026-10-14T21:00:00Z'}}};
 assert.equal(mergeRecentQuote(current,card).provenance.price,current.provenance.price);
});

test('company profile consumes only the canonical Opportunity evaluation',async()=>{
 const source=await readFile(path.join(root,'app/company-sheet.tsx'),'utf8');
 const route=await readFile(path.join(root,'app/api/company/route.ts'),'utf8');
 assert.match(source,/opportunityEvaluation\.factors\.map\(f=>/);assert.match(source,/standing\.grade\?\?'خارج الدرجة'/);
 assert.match(source,/displayScore\(opportunityEvaluation\)/);assert.doesNotMatch(source,/opportunityEvaluation\.score\b/,'a raw score is never shown directly');
 assert.match(source,/أدلة القوة المالية والسيولة/);assert.match(source,/unrestrictedCash/);assert.match(source,/النقص يقلل تغطية الأدلة المصدرية للعامل/);
 assert.doesNotMatch(source,/evaluateStrategy|SPECS\.(core|bounce)|فرص الارتداد|القيمة الأساسية/);
 assert.match(route,/evaluateOpportunityDossier\(snapshot,opportunityDossierFromSnapshot\(snapshot\)\)/);
});

test('company profile exposes collapsed Arabic availability diagnostics only for the exact evaluated snapshot and horizon',async()=>{
 const [source,module,engine]=await Promise.all([readFile(path.join(root,'app/company-sheet.tsx'),'utf8'),vite.ssrLoadModule('/app/company-sheet.tsx'),vite.ssrLoadModule('/lib/opportunity-engine.ts')]);
 assert.match(source,/درجة التقييم الموزونة/);assert.doesNotMatch(source,/درجة النموذج المطلقة/);
 assert.match(source,/opportunitySnapshotHash\(exactRatedSnapshot\)!==evaluation\.snapshotHash/);
 assert.match(source,/snapshot\.asOf!==evaluation\.asOf/);
 assert.match(source,/matchingAvailabilityReport\(s,opportunityEvaluation\)/);
 const snapshot={symbol:'AUDIT',name:'Fixture',asOf:'2026-10-03T12:00:00Z',revenue:987654321,provenance:{}};
 const evaluation=engine.evaluateOpportunity(snapshot,{}, {horizonMonths:9});
 const report=module.matchingAvailabilityReport(snapshot,evaluation);
 assert.equal(report.horizonMonths,9);
 assert.equal(module.matchingAvailabilityReport({...snapshot,history:[{date:'2026-10-02',close:10}],provenance:{history:{source:'display only',url:'https://example.test/chart',periodEnd:'2026-10-02',availableAt:'2026-10-03T12:00:00Z',retrievedAt:'2026-10-03T12:00:00Z',currency:'USD',confidence:'low',rightsStatus:'unknown'}}},evaluation)?.horizonMonths,9);
 assert.equal(module.matchingAvailabilityReport({...snapshot,revenue:987654322},evaluation),null);
 assert.equal(module.matchingAvailabilityReport({...snapshot,asOf:'2026-10-04T12:00:00Z'},evaluation),null);
 assert.equal(module.matchingAvailabilityReport(snapshot,{...evaluation,snapshotHash:'mismatch'}),null);
 assert.equal(module.matchingAvailabilityReport(snapshot,{...evaluation,horizonMonths:121}),null);
 const html=renderToStaticMarkup(React.createElement(module.OpportunityAvailabilityBreakdown,{report,horizonMonths:evaluation.horizonMonths,asOf:evaluation.asOf}));
 assert.match(html,/فجوات مدخلات العوامل/);
 // New shape: engine component labels, and a reason's own text before its code label.
 assert.match(html,/القيمة الجوهرية المقدرة/);
 const component=report.factors[0].components[0];
 const detailed={...report,factors:[{...report.factors[0],components:[{...component,state:'missing',reasons:[{code:'source-conflict',text:'القيمة السوقية لا تتفق مع عدد الأسهم في تقرير SEC',input:'marketCap'}],inputs:[{key:'marketCap',available:false,rightsStatus:'unknown',reason:'source-conflict'}]}]}]};
 const detailedHtml=renderToStaticMarkup(React.createElement(module.OpportunityAvailabilityBreakdown,{report:detailed,horizonMonths:9,asOf:evaluation.asOf}));
 assert.match(detailedHtml,/القيمة السوقية لا تتفق مع عدد الأسهم في تقرير SEC · القيمة السوقية/);assert.match(detailedHtml,/حالة الحقوق: غير معروف/);assert.match(html,/لا يغيّر الدرجة أو النقاط أو التغطية/);assert.match(html,/لا يثبت صلاحية البيانات أو حقوق استخدامها أو إعادة توزيعها/);
 assert.doesNotMatch(html,/987654321/);
});

test('radar displays numeric research scores, original ranks and separate session and snapshot dates',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 const storage=await readFile(path.join(root,'lib/storage.ts'),'utf8');
 assert.match(source,/<RatingScore evaluation=\{e\}/);assert.doesNotMatch(source,/e\.score\b/,'a raw score is never shown directly');
 assert.match(source,/rank:payload\.rankPositions\?\.\[index\]/);
 assert.match(source,/سهمًا لها درجة/);assert.match(source,/coverageText\(e\)/);assert.match(source,/مراجعة المصادر \{e\.coveragePct\.toFixed\(0\)\}%/);
 assert.match(source,/تغير آخر جلسة/);assert.match(source,/لقطة البيانات <time dir="ltr">\{day\(snapshotDate\(s\)\)\}/);
 assert.match(storage,/ROW_NUMBER\(\) OVER/);assert.match(storage,/symbol COLLATE BINARY ASC/);
 assert.match(storage,/ensureRunEvaluations/);
});

test('stock card keeps a newer verified close even when its daily change is missing',async()=>{
 const {cardSession}=await vite.ssrLoadModule('/app/card-session.ts');
 const source=(periodEnd,tag)=>({source:'market history',periodEnd,tag});
 const snapshot={price:10,dailyChange:.05,provenance:{price:source('2026-10-13','last completed session close'),dailyChange:source('2026-10-13','last completed close / previous completed close - 1')}};
 const laterPrice=source('2026-10-14','last completed session close');
 assert.deepEqual(cardSession(snapshot,{price:12,provenance:{price:laterPrice}}),{price:12,priceDate:'2026-10-14',completedClose:true,dailyChange:null,changeDate:null,hasPrice:true});
 assert.equal(cardSession(snapshot,{price:12,dailyChange:.2,provenance:{price:laterPrice,dailyChange:source('2026-10-13','last completed close / previous completed close - 1')}}).dailyChange,null,'a stale daily change must not be paired with the latest close');
 assert.equal(cardSession(snapshot,{price:12,dailyChange:.2,provenance:{price:laterPrice,dailyChange:source('2026-10-14','last completed close / previous completed close - 1')}}).dailyChange,.2);
 assert.equal(cardSession(snapshot,{price:11,provenance:{price:source('2026-10-13','last completed session close')}}).dailyChange,null,'a corrected close on the same date cannot reuse a change calculated from the old price');
 assert.equal(cardSession(snapshot,{price:10,provenance:{price:source('2026-10-13','last completed session close')}}).dailyChange,.05,'an identical same-session quote may keep the saved change');
 assert.equal(cardSession(snapshot,{price:8,dailyChange:-.2,provenance:{price:source('2026-10-12','last completed session close'),dailyChange:source('2026-10-12','last completed close / previous completed close - 1')}}).price,10,'a stale quote must not replace the saved close');
});

test('research-fit control keeps the full rank and names the evidence-limited view',async()=>{
 const [page,route,storage]=await Promise.all(['app/page.tsx','app/api/radar/route.ts','lib/storage.ts'].map(file=>readFile(path.join(root,file),'utf8')));
 assert.match(page,/\[listMode,setListMode\]=useState<ListMode>\('scored'\)/);
 assert.match(page,/fit=research/);
 assert.match(page,/aria-pressed=\{listMode===mode\}/);
 assert.match(page,/قائمة بحث أولية وليست فرص شراء مؤكدة/);
 assert.match(page,/بيانات السوق قد تكون حقوق استخدامها غير محسومة/);
 assert.match(page,/rank:payload\.rankPositions\?\.\[index\]/);
 assert.match(route,/researchFit:activeStrategy==='opportunity'&&url\.searchParams\.get\('fit'\)==='research'/);
 assert.match(storage,/INDEXED BY opportunity_research_fit_idx JOIN fundamental_snapshots/);
 assert.match(storage,/r\.research_fit=1\$\{ratingSql\} AND \$\{searchSql\} ORDER BY r\.rank_position LIMIT \? OFFSET \?/);
});

test('profile renders sourced financial-strength gaps without filling missing figures with zero',async()=>{
 const {FinancialStrengthEvidence}=await vite.ssrLoadModule('/app/company-sheet.tsx');
 const research={providerStatus:'retrieved',metrics:{unrestrictedCash:{value:1250000,unit:'USD',source:{source:'SEC fixture',url:'https://www.sec.gov/Archives/edgar/data/1/',periodEnd:'2026-06-30',availableAt:'2026-08-01T00:00:00.000Z',retrievedAt:'2026-09-30T12:00:00.000Z',currency:'USD',rightsStatus:'redistribution-permitted',confidence:'high'} }},missing:['rolling year-two debt maturity unavailable'],conflicts:[],limitations:['Standard concepts only'],readyForScoring:false};
 const html=renderToStaticMarkup(React.createElement(FinancialStrengthEvidence,{research}));
 assert.match(html,/أدلة القوة المالية والسيولة · 1\/6 مدخلات/);
 assert.match(html,/\$1\.25M/);
 assert.match(html,/rolling year-two debt maturity unavailable/);
 assert.match(html,/النقص يقلل تغطية الأدلة المصدرية للعامل ولا يُعامل كقيمة صفرية/);
 assert.doesNotMatch(html,/إجمالي الدين المعياري[\s\S]{0,80}>\$0/);
});

test('incomplete technical research does not claim the final factor weight is omitted',async()=>{
 const {TechnicalTimingEvidence}=await vite.ssrLoadModule('/app/company-sheet.tsx');
 const research={dailyBars:0,weeklyBars:0,monthlyBars:0,benchmarkBars:0,score:{score:null,indicators:{}},splitAdjusted:false,rightsStatus:'unverified',missing:['daily history unavailable']};
 const html=renderToStaticMarkup(React.createElement(TechnicalTimingEvidence,{research}));
 assert.match(html,/الدرجة النهائية للعامل معروضة أعلاه/);
 assert.match(html,/daily history unavailable/);
 assert.doesNotMatch(html,/لم يُحتسب وزن العامل|الدرجة التشخيصية/);
});

test('profile source ledger displays ECB conversion rate dates, method inputs, provider, and source link',async()=>{
 const {FinancialStrengthEvidence}=await vite.ssrLoadModule('/app/company-sheet.tsx');
 const research={providerStatus:'retrieved',metrics:{unrestrictedCash:{value:1250000,unit:'USD',source:{source:'SEC fact · analytical USD translation using ECB daily reference rates',url:'https://www.sec.gov/Archives/edgar/data/1/filing.htm',periodEnd:'2026-06-30',availableAt:'2026-09-30T12:00:00.000Z',retrievedAt:'2026-09-30T12:00:00.000Z',currency:'USD',rightsStatus:'redistribution-permitted',confidence:'high',conversion:{rate:0.0067,sourceCurrency:'JPY',targetCurrency:'USD',method:'period-average-daily-reference-cross-rate',ratePeriodStart:'2026-04-01',ratePeriodEnd:'2026-06-30',observationCount:63,sourceUrl:'https://api.frankfurter.dev/v2/providers/ecb/rates?from=2026-04-01&to=2026-06-30&base=EUR&quotes=JPY%2CUSD',rateProvider:'European Central Bank (ECB) via Frankfurter API',inputAvailableAt:'2026-08-01T00:00:00.000Z',inputRetrievedAt:'2026-08-15T00:00:00.000Z'}}}},missing:['other inputs remain unavailable'],conflicts:[],limitations:[],readyForScoring:false};
 const html=renderToStaticMarkup(React.createElement(FinancialStrengthEvidence,{research}));
 assert.match(html,/JPY→USD @ 0\.006700000/);assert.match(html,/2026-04-01…2026-06-30 · 63 rates/);assert.match(html,/SEC available 2026-08-01T00:00:00\.000Z/);assert.match(html,/European Central Bank \(ECB\) via Frankfurter API/);assert.match(html,/FX rate source/);assert.match(html,/api\.frankfurter\.dev/);
});

test('profile renders SEC filing links as bounded discovery metadata, not catalyst claims',async()=>{
 const {SecFilingEvidence}=await vite.ssrLoadModule('/app/company-sheet.tsx');
 const research={providerStatus:'retrieved',items:[{form:'8-K',filed:'2026-09-20',reportDate:'2026-09-18',accession:'0000000001-26-000001',title:'SEC filing: 8-K filed 2026-09-20',url:'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/current.htm'}],form8KItemIndex:{providerStatus:'retrieved',selectedDocuments:1,fetchedDocuments:1,failedDocuments:0,truncatedDocuments:0,items:[{form:'8-K',filed:'2026-09-20',accession:'0000000001-26-000001',url:'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/current.htm',referencedItemNumbers:['2.02','9.01']}],limitations:['Item numbers only; human review required.']},source:{source:'SEC EDGAR submissions',url:'https://data.sec.gov/submissions/CIK0000000001.json',periodEnd:'2026-09-20',availableAt:'2026-09-20T23:59:59Z',retrievedAt:'2026-09-21T00:00:00Z',confidence:'high'},limitations:['Older filing-history files are not loaded.']};
 const html=renderToStaticMarkup(React.createElement(SecFilingEvidence,{research}));
 assert.match(html,/إفصاحات الشركة الأولية · 1/);assert.match(html,/SEC filing: 8-K/);assert.match(html,/محتواه أو إلزاميته/);assert.match(html,/فهرس بنود 8-K/);assert.match(html,/Items 2\.02, 9\.01/);assert.match(html,/Item numbers only; human review required/);assert.match(html,/Older filing-history files are not loaded/);assert.match(html,/target="_blank"/);
 const partial=renderToStaticMarkup(React.createElement(SecFilingEvidence,{research:{...research,providerStatus:'partial',limitations:[...research.limitations,'1 malformed recent-index row was rejected.']}}));assert.match(partial,/الفهرس جزئي؛ استُبعدت سجلات غير صالحة/);assert.match(partial,/malformed recent-index row/);
});

test('empty chart keeps all seven period controls',async()=>{
 const {default:Chart}=await vite.ssrLoadModule('/app/price-chart.tsx');
 const html=renderToStaticMarkup(React.createElement(Chart,{snapshot:{symbol:'TEST',name:'Synthetic chart fixture',asOf:'2025-01-01',provenance:{},history:[]}}));
 assert.equal((html.match(/role="tab"/g)||[]).length,7);
 assert.match(html,/جارٍ تحميل الرسم اليومي/);
 assert.match(html,/لا تتوفر بيانات إغلاق جلستين/);
});

test('chart defaults to the daily session with clearly labeled close fallback',async()=>{
 const {default:Chart}=await vite.ssrLoadModule('/app/price-chart.tsx');
 const [previous,current]=completedChartDays(2);
 const html=renderToStaticMarkup(React.createElement(Chart,{snapshot:{symbol:'TEST',name:'Synthetic chart fixture',asOf:`${current}T23:00:00Z`,provenance:{},history:[{date:previous,close:10},{date:current,close:12}]}}));
 assert.match(html,/جلسة يومية/);
 assert.ok(html.includes(`إغلاق آخر جلستين مكتملتين من لقطة ${current}`));
 assert.ok(html.includes(`${current} · $12.00`));
 assert.match(html,/data-state="active"[^>]*>يوم</);
});

test('daily chart includes a newer independently sourced completed close without changing the saved snapshot',async()=>{
 const {default:Chart}=await vite.ssrLoadModule('/app/price-chart.tsx');
 const [older,previous,current]=completedChartDays(3);
 const snapshot={symbol:'TEST',name:'Synthetic chart fixture',asOf:`${previous}T23:00:00Z`,provenance:{},history:[{date:older,close:10},{date:previous,close:12}]};
 const html=renderToStaticMarkup(React.createElement(Chart,{snapshot,completedClose:{price:13,periodEnd:current,source:'Completed daily bars'}}));
 assert.ok(html.includes(`${current} · $13.00`));
 assert.ok(html.includes(`إغلاق ${current} من Completed daily bars`));
 assert.ok(html.includes(`مستقل عن لقطة التقييم ${previous}`));
 assert.equal(snapshot.history.length,2);
});

test('saved rating date does not truncate independently fetched completed chart history',async()=>{
 const {default:Chart}=await vite.ssrLoadModule('/app/price-chart.tsx');
 const [older,previous,current]=completedChartDays(3);
 const source={source:'Test daily history',periodEnd:current,availableAt:`${current}T21:00:00Z`,retrievedAt:new Date().toISOString(),tag:'display-only completed daily history; saved rating unchanged'};
 const snapshot={symbol:'TEST',name:'Synthetic chart fixture',asOf:`${older}T23:00:00Z`,provenance:{history:source},history:[{date:older,close:10},{date:previous,close:11},{date:current,close:12}]};
 const html=renderToStaticMarkup(React.createElement(Chart,{snapshot}));
 assert.ok(html.includes(`${current} · $12.00`));
 assert.ok(html.includes(`تاريخ حتى ${current} من Test daily history`));
 assert.ok(html.includes(`مستقل عن لقطة التقييم ${older}`));
 assert.equal(snapshot.asOf,`${older}T23:00:00Z`);
});

test('historical chart filters duplicate, future and nonfinite bars and displays actual extrema',async()=>{
 const {default:Chart}=await vite.ssrLoadModule('/app/price-chart.tsx');
 const [previous,current]=completedChartDays(2),future=new Date(Date.now()+2*86_400_000).toISOString().slice(0,10);
 const html=renderToStaticMarkup(React.createElement(Chart,{snapshot:{symbol:'TEST',name:'Synthetic chart fixture',asOf:`${current}T23:00:00Z`,provenance:{},history:[{date:previous,close:10},{date:previous,close:10},{date:current,close:12},{date:future,close:99999},{date:current,close:NaN}]}}));
 assert.match(html,/10\.00/);assert.match(html,/12\.00/);assert.doesNotMatch(html,/99999|NaN|Infinity/);
 assert.match(html,/polyline/);
});

test('portfolio chart ignores unavailable points without emitting an invalid SVG path',async()=>{
 const {PerformanceChart}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 const history={points:[
  {date:'2025-01-01',marketValue:0,realizedPnl:0,unrealizedPnl:0,totalPnl:0,returnPct:null,grossPurchases:0},
  {date:'2025-01-02',marketValue:110,realizedPnl:0,unrealizedPnl:10,totalPnl:10,returnPct:.1,grossPurchases:100},
  {date:'2025-01-03',marketValue:120,realizedPnl:0,unrealizedPnl:20,totalPnl:20,returnPct:.2,grossPurchases:100},
 ],unavailable:[],incompleteSymbols:[],sources:[],asOf:'2025-01-03T00:00:00Z'};
 const html=renderToStaticMarkup(React.createElement(PerformanceChart,{history}));
 assert.match(html,/أداء المحفظة من 2025-01-02 إلى 2025-01-03/);
 assert.match(html,/d="M18\.00,/);
 assert.doesNotMatch(html,/d="L18\.00,/);
});

test('portfolio allocation shows an explicit empty state when no position has a price',async()=>{
 const {AllocationTreemap}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 const html=renderToStaticMarkup(React.createElement(AllocationTreemap,{positions:[],onOpen:()=>{}}));
 assert.match(html,/لا يمكن رسم التوزيع/);
 assert.doesNotMatch(html,/portfolio-treemap/);
});

test('portfolio allocation keeps every company logo and percentage in a readable legend',async()=>{
 const [source,css]=await Promise.all([readFile(path.join(root,'app/portfolio-view.tsx'),'utf8'),readFile(path.join(root,'app/globals.css'),'utf8')]);
 assert.match(source,/className="allocation-legend"/);
 assert.match(source,/aria-label="نسب شركات المحفظة"/);
 assert.match(source,/className="treemap-node-logo"/);
 assert.doesNotMatch(source,/treemap-node-watermark/);
 assert.match(source,/className="treemap-node-copy"/);
 assert.match(source,/className="treemap-node-company"/);
 assert.match(source,/data-density=\{density\(node\)\}/);
 assert.match(source,/left: `\$\{node\.x\}%`/);
 assert.match(source,/treemapSquarify\.ratio\(1\)/);
 assert.match(source,/loading=\{eager \? 'eager' : 'lazy'\}/);
 assert.match(css,/data-density=micro/);
 assert.doesNotMatch(css,/\.portfolio-treemap \.treemap-node-logo\{display:none/);
 assert.match(css,/\.treemap-node-logo \.company-logo\{width:44px;height:44px/);
 assert.match(css,/@media\(max-width:600px\)\{\.allocation-legend\{grid-template-columns:1fr\}/);
 assert.match(css,/\.portfolio-visual-grid\{grid-template-columns:minmax\(0,1\.2fr\) minmax\(280px,\.8fr\);gap:16px;align-items:start\}/);
 assert.match(css,/\.portfolio-insights\{align-self:start;height:max-content\}/);
 assert.match(css,/\.portfolio-treemap\{position:relative;width:100%;height:auto;min-height:240px;aspect-ratio:1\.65\/1/);
 assert.match(css,/\.sector-bars>div\{grid-template-columns:minmax\(160px,1\.4fr\) minmax\(220px,2\.2fr\) 72px;gap:10px\}/);
 assert.match(css,/\.portfolio-treemap \.treemap-node-logo \.company-logo\{width:44px;height:44px;margin:0;padding:2px;border:2px solid #fff;border-radius:10px;background:#f8fafc/);
 assert.match(css,/\.portfolio-treemap>\.treemap-node\{container-type:size;container-name:allocation-tile;box-sizing:border-box/);
 assert.doesNotMatch(css,/\.portfolio-treemap[^}]*box-shadow/);
 assert.doesNotMatch(css,/\.portfolio-treemap[^}]*text-shadow/);
 assert.doesNotMatch(css,/\.portfolio-treemap[^}]*linear-gradient/);
 assert.match(css,/\.portfolio-treemap>\.treemap-node\[data-density=micro\] \.treemap-node-copy>span/);
 assert.match(css,/\.allocation-legend\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);gap:8px;margin-top:12px;direction:ltr\}/);
});

test('portfolio company picker keeps results in a large readable dialog row',async()=>{
 const css=await readFile(path.join(root,'app/globals.css'),'utf8');
 assert.match(css,/\.portfolio-dialog\[data-slot=dialog-content\]\{width:min\(760px/);
 assert.match(css,/\.portfolio-dialog\.picker-dialog\{height:min\(520px/);
 assert.match(css,/\.portfolio-search-results\.in-dialog\{position:static;grid-column:1 \/ -1/);
 assert.match(css,/\.dialog-search\{position:relative;display:grid;[^}]*overflow:hidden/);
 assert.match(css,/\.portfolio-search-results\.in-dialog\{[^}]*max-height:100%;height:100%;overflow:auto/);
 assert.match(css,/\.portfolio-search-results\.in-dialog button\{grid-template-columns:64px minmax\(0,1fr\) auto;min-height:84px/);
 assert.match(css,/\.portfolio-search-results\.in-dialog \.company-logo\{width:56px;height:56px/);
});

test('portfolio allocation uses proportional squarified geometry inside the frame',async()=>{
 const {squarifiedTreemap}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 const positions=[
  {symbol:'AAA',name:'A',quantity:1,averageCost:700,costBasis:700,currentPrice:700,marketValue:700,unrealizedPnl:0,unrealizedPct:0,realizedPnl:0,dailyPnl:0,weight:null,quoteAsOf:null},
  {symbol:'BBB',name:'B',quantity:1,averageCost:200,costBasis:200,currentPrice:200,marketValue:200,unrealizedPnl:0,unrealizedPct:0,realizedPnl:0,dailyPnl:0,weight:null,quoteAsOf:null},
  {symbol:'CCC',name:'C',quantity:1,averageCost:100,costBasis:100,currentPrice:100,marketValue:100,unrealizedPnl:0,unrealizedPct:0,realizedPnl:0,dailyPnl:0,weight:null,quoteAsOf:null},
 ];
 const nodes=squarifiedTreemap(positions),area=node=>node.width*node.height;
 assert.equal(nodes.length,3);assert(nodes.every(node=>node.x>=0&&node.y>=0&&node.x+node.width<=100.0001&&node.y+node.height<=100.0001));
 assert.deepEqual(nodes.map(node=>node.symbol),['AAA','BBB','CCC']);
 assert(area(nodes[0])>area(nodes[1]));assert(area(nodes[1])>area(nodes[2]));
 const visibleArea=nodes.reduce((sum,node)=>sum+area(node),0);
 assert(visibleArea<10000&&visibleArea>9000,'padding should leave only a small, bounded gutter around the treemap');
 for(let left=0;left<nodes.length;left+=1){
  for(let right=left+1;right<nodes.length;right+=1){
   const overlapWidth=Math.max(0,Math.min(nodes[left].x+nodes[left].width,nodes[right].x+nodes[right].width)-Math.max(nodes[left].x,nodes[right].x));
   const overlapHeight=Math.max(0,Math.min(nodes[left].y+nodes[left].height,nodes[right].y+nodes[right].height)-Math.max(nodes[left].y,nodes[right].y));
   assert(overlapWidth*overlapHeight<0.01,`treemap nodes overlap: ${nodes[left].symbol}/${nodes[right].symbol}`);
  }
 }
});

test('portfolio allocation keeps tiny holdings inside the frame and preserves descending order',async()=>{
 const {squarifiedTreemap}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 const base={quantity:1,averageCost:100,costBasis:100,currentPrice:100,unrealizedPnl:0,unrealizedPct:0,realizedPnl:0,dailyPnl:0,weight:null,quoteAsOf:null};
 const nodes=squarifiedTreemap([{...base,symbol:'LARGE',name:'Large',marketValue:720},{...base,symbol:'MID',name:'Mid',marketValue:195},{...base,symbol:'SMALL',name:'Small',marketValue:68},{...base,symbol:'TINY',name:'Tiny',marketValue:16}]);
 assert.deepEqual(nodes.map(node=>node.symbol),['LARGE','MID','SMALL','TINY']);
 assert(nodes.every(node=>node.x>=0&&node.y>=0&&node.x+node.width<=100.0001&&node.y+node.height<=100.0001));
 assert(nodes[0].width*nodes[0].height>nodes[1].width*nodes[1].height);
});

test('portfolio allocation colors tiles by the sourced daily move',async()=>{
 const {squarifiedTreemap}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 const base={quantity:1,averageCost:100,costBasis:100,currentPrice:100,marketValue:100,unrealizedPnl:0,unrealizedPct:0,realizedPnl:0,weight:null,quoteAsOf:null};
 const nodes=squarifiedTreemap([{...base,symbol:'GAIN',name:'Gain',dailyPnl:4},{...base,symbol:'LOSS',name:'Loss',dailyPnl:-4},{...base,symbol:'NONE',name:'None',dailyPnl:null}]);
 assert.match(nodes.find(node=>node.symbol==='GAIN').color,/hsl\(151/);
 assert.match(nodes.find(node=>node.symbol==='LOSS').color,/hsl\(3/);
 assert.equal(nodes.find(node=>node.symbol==='NONE').color,'#64748b');
});

test('portfolio exposes daily quote percentages and a force-refresh control',async()=>{
 const source=await readFile(path.join(root,'app/portfolio-view.tsx'),'utf8');
 const route=await readFile(path.join(root,'app/api/portfolio/route.ts'),'utf8');
 assert.match(source,/تغير يومي/);
 assert.match(source,/refresh\(true\)/);
 assert.match(source,/\/api\/portfolio\?refresh=1/);
 assert.match(route,/searchParams\.get\('refresh'\) === '1'/);
});

test('radar favorites send the displayed verified snapshot when saving',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 assert.match(source,/action:'favorite',symbol:s\.symbol,saved,\.\.\.\(saved\?\{snapshot:s\}:\{\}\)/);
});

test('unified opportunity view displays final grades and complete ranking',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 assert.match(source,/strategy=\$\{view==='opportunity'\?'opportunity':view\}/);
 assert.match(source,/state=\$\{opportunityState\}/);
 assert.match(source,/listStatuses\[listMode\]\.includes\(ratingStatusOf\(e\)\)/);
 assert.match(source,/<RatingScore evaluation=\{e\}/);assert.doesNotMatch(source,/e\.score\b/,'a raw score is never shown directly');
 assert.match(source,/className="card-open"/);
 assert.match(source,/className="copy-button"/);
 assert.match(source,/className=\{`star-button/);
 assert.match(source,/الشركات ذات البيانات الكافية أولًا، ثم ذات البيانات الجزئية/);assert.doesNotMatch(source,/ليست درجة نهائية|نقاط موثقة مؤقتة/);
 assert.match(source,/useState<OpportunityState>\('ranked'\)/);
 assert.match(source,/visibleEvaluated\.map\(\(\{s,e,rank\}\)=>/);
 assert.match(source,/visibleEvaluated\.length\} نتيجة معروضة/);
});

test('profile starts with the daily chart, then company description and research detail',async()=>{
 const source=await readFile(path.join(root,'app/company-sheet.tsx'),'utf8');
 const scroll=source.indexOf('className="sheet-scroll"');
 const chart=source.indexOf('<PriceChart key={s.symbol}');
 const description=source.indexOf('ماذا تفعل الشركة',chart);
 const summary=source.indexOf('className="company-summary opportunity"',description);
 const strategy=source.indexOf('className="detail-strategy opportunity"',summary);
 assert.ok(scroll>0&&chart>scroll&&description>chart&&summary>description&&strategy>summary);
 assert.match(source,/modelInputCoveragePct/);
});

test('opportunity report uses the unified evaluation and factor blockers',async()=>{
 const [route,component]=await Promise.all([readFile(path.join(root,'app/api/scan-report/route.ts'),'utf8'),readFile(path.join(root,'app/scan-report.tsx'),'utf8')]);
 assert.match(route,/requestedStrategy!=='opportunity'/);
 assert.match(route,/OPPORTUNITY_SPEC\.factors/);
 assert.match(component,/evaluation\.factors\.map/);
 assert.match(component,/ratingStatusText\[ratingStatusOf\(evaluation\)\]/);assert.match(component,/scoreText\(evaluation\)/);
 assert.match(component,/هذه الجولة لا تزال قيد التنفيذ/);
 assert.match(component,/stillRunning\?10_000:5_000/);
 assert.match(component,/evaluation_pending/);
});

test('opening a profile synchronizes its completed-session quote back into the visible card',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 assert.match(source,/function syncCardQuote\(profile:Snapshot\)/);
 assert.match(source,/syncCardQuote\(p\.snapshot\);setSelected\(previous=>previous\?\.symbol===p\.snapshot\.symbol\?mergeRecentQuote\(p\.snapshot,previous\):p\.snapshot\)/);
 assert.match(source,/ratedRows\.slice\(0,80\).*favorite-quotes/s);
 assert.match(source,/setCardQuotes\(current=>\(\{\.\.\.current,\.\.\.payload\.quotes\}\)\)/);
});

test('saved favorites render before the optional quote fetch, including when a provider fails',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 const savedRows=source.indexOf('setRatedRows(old=>append?');
 const quoteFetch=source.indexOf('void request<{quotes:Record<string,CardQuote>;errors?:string[]}>');
 assert.ok(savedRows>0&&quoteFetch>savedRows);
 assert.match(source,/cardSession\(s,cardQuotes\[s\.symbol\]\)/);
 assert.match(source,/if\(view==='favorites'&&result\.errors\?\.length&&!Object\.keys\(result\.quotes\)\.length\)setNotice/);
 assert.doesNotMatch(source,/if\(view==='favorites'&&snapshots\.length\)\{\s*try\{const quotePayload=await request/);
 assert.match(source,/listError\?<section className="empty-state" role="alert"/);
});

test('a portfolio profile retains a visible chart and retry when its canonical fetch fails',async()=>{
 const source=await readFile(path.join(root,'app/company-sheet.tsx'),'utf8');
 assert.match(source,/s&&!opportunityEvaluation&&<div className="sheet-scroll"/);
 assert.match(source,/التقييم غير متاح في هذه اللقطة/);
 assert.match(source,/ما زالت بيانات الشركة المحفوظة معروضة.*<button onClick=\{onRetry\}>إعادة المحاولة<\/button>/s);
});

test('a failed first portfolio fetch shows retry instead of claiming the wallet is empty',async()=>{
 const source=await readFile(path.join(root,'app/portfolio-view.tsx'),'utf8');
 assert.match(source,/if \(!data\) return <div className="portfolio-loading" role="alert"/);
 assert.match(source,/onClick=\{\(\) => void refresh\(\)\}>إعادة المحاولة/);
});

test('portfolio search clears stale results and aborts superseded account reads',async()=>{
 const source=await readFile(path.join(root,'app/portfolio-view.tsx'),'utf8');
 assert.match(source,/setQuery\(value\); setResults\(\[\]\); setSearching\(!!value\.trim\(\)\)/);
 assert.match(source,/portfolioRequest\.current\?\.abort\(\)/);
 assert.match(source,/apiJson<PortfolioData>\([^;]+\{ signal: controller\.signal \}\)/);
 assert.match(source,/historyRequest\.current\?\.abort\(\)/);
 assert.match(source,/if \(controller\.signal\.aborted\) return;/);
});

test('direct ticker lookup opens the same loading and retryable profile flow as a ranked row',async()=>{
 const [source,module]=await Promise.all([readFile(path.join(root,'app/page.tsx'),'utf8'),vite.ssrLoadModule('/app/page.tsx')]);
 assert.match(source,/await openCompany\(\{symbol,name:symbol,asOf:new Date\(\)\.toISOString\(\),provenance:\{\}\}\)/);
 assert.match(source,/setSelected\(s\);setSelectedOpportunity\(null\);setPreview\(ratedRows\.find/);
 assert.match(source,/setDetailLoading\(true\);setDetailError\(''\)/);
 assert.equal(module.isTickerSearch('3M'),true);
 assert.equal(module.isTickerSearch('SOFI'),true);
 assert.equal(module.isTickerSearch('NYSE:SOFI'),false);
});

test('scan report hides a stale page when a different page or run failed to load',async()=>{
 const [component,route]=await Promise.all([readFile(path.join(root,'app/scan-report.tsx'),'utf8'),readFile(path.join(root,'app/api/scan-report/route.ts'),'utf8')]);
 assert.match(component,/page:\{offset:number;hasMore:boolean\}/);
 assert.match(component,/report\.run\.id===runId&&report\.page\.offset===offset&&!loading/);
 assert.match(route,/page:\{offset,limit,hasMore:/);
});

test('account mode toggles expose button-group pressed state to assistive technology',async()=>{
 const source=await readFile(path.join(root,'app/page.tsx'),'utf8');
 assert.match(source,/className="account-mode" role="group" aria-label="نوع الحساب"/);
 assert.match(source,/aria-pressed=\{accountMode==='login'\}/);
 assert.match(source,/aria-pressed=\{accountMode==='signup'\}/);
 assert.doesNotMatch(source,/className="account-mode" role="tablist"/);
 assert.match(source,/accountError&&<div className="message error" role="alert">\{accountError\}<\/div>/);
 assert.match(source,/accountLoading\?\<p role="status">جارٍ التحقق من حالة الحساب…<\/p>:accountLoadError\?null:account\?/);
 assert.match(source,/accountLoadError&&<div className="message error" role="alert">/);
 assert.match(source,/onClick=\{\(\)=>void loadAccount\(\)\}>إعادة المحاولة/);
});

test('portfolio dialog keeps search and trade errors inside the active modal',async()=>{
 const source=await readFile(path.join(root,'app/portfolio-view.tsx'),'utf8');
 assert.match(source,/dialogError&&<div className="message error" role="alert">\{dialogError\}<\/div>/);
 assert.match(source,/if \(dialogOpen\) setDialogError\(message\); else setError\(message\)/);
 assert.match(source,/catch \(error\) \{ const message = error instanceof Error \? error\.message : 'تعذّر حفظ العملية\.'; setDialogError\(message\); setError\(message\); \}/);
});

test('offline snapshot labels saved view, search, page and remaining results',async()=>{
 const [page,offline]=await Promise.all([readFile(path.join(root,'app/page.tsx'),'utf8'),readFile(path.join(root,'public/offline.html'),'utf8')]);
 assert.match(page,/saveOffline\(\{savedAt:new Date\(\)\.toISOString\(\),view,query:search,offset,pageSize:40,hasMore:payload\.page\.hasMore/);
 assert.match(offline,/d\.view==='favorites'\?'المفضلة':d\.view==='opportunity'\?'قائمة الفرص':'القائمة'/);
 assert.match(offline,/const query=d\.query\?' · البحث: '\+d\.query:''/);
 assert.match(offline,/توجد نتائج أخرى لم تُحفظ في هذه اللقطة/);
 assert.match(offline,/textContent=/);
 assert.doesNotMatch(offline,/innerHTML/);
});

test('portfolio quote refresh does not write display quotes into the database',async()=>{
 const source=await readFile(path.join(root,'lib/portfolio-storage.ts'),'utf8');
 assert.match(source,/for\(let offset=0;offset<keys\.length;offset\+=D1_LOOKUP_CHUNK\)/);
 const chunk=Number(source.match(/const D1_LOOKUP_CHUNK=(\d+);/)?.[1]);assert(chunk>0&&chunk<=100,'lookup chunks stay within the D1 100-variable limit');
 const start=source.indexOf('export async function readPortfolioQuotes(');
 const end=source.indexOf('export async function canonicalPortfolioAsset(',start);
 const body=source.slice(start,end);
 assert.match(body,/rememberQuote\(quote,Date\.now\(\)\)/);
 assert.match(body,/yahooBulkQuotes\(missing\)\.catch\(\(\) => \[\]\)/);
 assert.doesNotMatch(body,/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/);
});

test('company and portfolio-history reads retain dated fallback without writing provider data',async()=>{
 const [company,history]=await Promise.all([
  readFile(path.join(root,'app/api/company/route.ts'),'utf8'),
  readFile(path.join(root,'app/api/portfolio-history/route.ts'),'utf8'),
 ]);
 assert.match(company,/deepCache\.get\(cacheKey/);
 assert.match(company,/cached:true,stale:true/);
 assert.match(company,/params\.get\('includeHistory'\)==='1'\?displayHistory/);
 assert.match(company,/const chartHistory=chart\?/);
 assert.match(history,/rememberHistory\(symbol,payload\)/);
 assert.match(history,/const fallback=hasBars\(local\?\.payload\)/);
 assert.match(history,/firstTradeBySymbol\.get\(symbol\)/);
 assert.match(history,/incompleteSymbols:\[\.\.\.new Set\(\[\.\.\.series\.incompleteSymbols,\.\.\.incompleteRange\]\)\]/);
 assert.doesNotMatch(history,/requestedFrom:firstDate/);
 for(const route of [company,history])assert.doesNotMatch(route,/\b(?:INSERT|UPDATE|DELETE|REPLACE)\s+(?:OR\s+\w+\s+)?(?:INTO|FROM)?\s*raw_cache/i);
});

test('screen refresh work is bounded while manual refresh remains available',async()=>{
 const [radar,portfolio]=await Promise.all([readFile(path.join(root,'app/page.tsx'),'utf8'),readFile(path.join(root,'app/portfolio-view.tsx'),'utf8')]);
 assert.match(radar,/if\(view==='portfolio'\)return/);
 assert.match(radar,/10\*60_000/);
 assert.match(radar,/aria-label="تحديث القائمة"/);
 assert.doesNotMatch(radar,/window\.addEventListener\('focus'/);
 assert.match(portfolio,/10 \* 60_000/);
 assert.doesNotMatch(portfolio,/window\.addEventListener\('focus'/);
});

test('company profile labels SEC fact-fetch failures and keeps the sourced financial ledger collapsed and phone-readable',async()=>{
 const [source,css,route]=await Promise.all([readFile(path.join(root,'app/company-sheet.tsx'),'utf8'),readFile(path.join(root,'app/globals.css'),'utf8'),readFile(path.join(root,'app/api/company/route.ts'),'utf8')]);
 assert.match(source,/<details className="audit-details financial-history">/);
 assert.match(source,/providerStatus==='unavailable'\?/);
 assert.match(source,/providerStatus==='empty'\?/);
 assert.match(source,/providerStatus==='invalid'\?/);
 assert.match(source,/providerStatus==='retrieved'\?/);
 assert.match(source,/حالة استجابة SEC غير معروفة/);
 assert.match(source,/providerMessage&&/);
 assert.match(route,/deep:\$\{secUserAgentCacheVersion\(\)\}:/);
 assert.doesNotMatch(route,/const cacheKey = `deep:v10:/);
 assert.match(source,/القوائم المالية المنظمة · 3 سنوات و8 أرباع/);
 for(const label of ['الإيرادات','صافي الدخل','الدخل التشغيلي','التدفق النقدي التشغيلي','الإنفاق الرأسمالي','تعويضات الأسهم'])assert(source.includes(label),`financial history is missing ${label}`);
 assert.match(css,/\.financial-periods\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
 const phoneRules=css.slice(css.indexOf('@media(max-width:600px)'));
 assert.match(phoneRules,/\.financial-periods\{grid-template-columns:minmax\(0,1fr\)\}/);
});

test('Arabic enrichment preserves sourced fields and translates company news',async()=>{
 const {translateSnapshotContent}=await vite.ssrLoadModule('/lib/translation.ts');
 const originalFetch=globalThis.fetch;
 const calls=[];
 globalThis.fetch=async url=>{
  const text=new URL(url).searchParams.get('q')||'';
  calls.push(text);
  const translations={
   'Synthetic Trading Company':'شركة التداول التجريبية',
   'A synthetic company description.':'وصف شركة تجريبية.',
   'Software':'برمجيات',
   'Synthetic headline':'عنوان تجريبي',
   'Newswire':'مصدر الأخبار',
  };
  return new Response(JSON.stringify([[ [translations[text]||'ترجمة عربية'] ]]),{status:200,headers:{'content-type':'application/json'}});
 };
 try{
  const result=await translateSnapshotContent({symbol:'ARTEST',name:'Synthetic Trading Company',description:'A synthetic company description.',sector:'Software',industry:'Software',asOf:'2025-01-01T00:00:00Z',price:10,news:[{title:'Synthetic headline',source:'Newswire',url:'https://example.test/news',publishedAt:'2025-01-01'},{title:'Second synthetic headline',source:'Newswire',url:'https://example.test/news-2',publishedAt:'2025-01-02'}],provenance:{}});
  assert.equal(result.name,'Synthetic Trading Company');
  assert.equal(result.nameAr,'شركة التداول التجريبية');
  assert.equal(result.descriptionAr,'وصف شركة تجريبية.');
  assert.equal(result.sectorAr,'برمجيات');
  assert.equal(result.news[0].title,'Synthetic headline');
  assert.equal(result.news[0].titleAr,'عنوان تجريبي');
  assert.equal(result.news[0].sourceAr,'مصدر الأخبار');
  assert.equal(result.news[1].sourceAr,'مصدر الأخبار');
  assert.equal(result.provenance.translation.confidence,'medium');
  assert(calls.length<=7,'duplicate source text should be translated once');
 } finally { globalThis.fetch=originalFetch; }
});

test('Arabic enrichment records a visible issue when the translation provider fails',async()=>{
 const {translateSnapshotContent}=await vite.ssrLoadModule('/lib/translation.ts');
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async()=>new Response('',{status:503});
 try{
  const result=await translateSnapshotContent({symbol:'ARFAIL',name:'Unique Failing Synthetic Company',description:'Unique failing synthetic description.',asOf:'2025-01-01T00:00:00Z',provenance:{}});
  assert.match((result.dataIssues||[]).join(' '),/تعذّرت ترجمة اسم الشركة/);
  assert.equal(result.nameAr,undefined);
 } finally { globalThis.fetch=originalFetch; }
});

test('portfolio logo source uses the verified public stock-logo endpoint',async()=>{
 const [route,view]=await Promise.all([readFile(path.join(root,'app/api/portfolio-logo/route.ts'),'utf8'),readFile(path.join(root,'app/portfolio-view.tsx'),'utf8')]);
 assert.match(route,/https:\/\/financialmodelingprep\.com\/image-stock\/\$\{encodeURIComponent\(symbol\)\}\.png/);
 assert.match(route,/marketCapLogo \|\| companyLogo \|\| parqetLogo \|\| financialLogo/);
 assert.match(route,/companiesmarketcap\.com\/img\/company-logos\/128/);
 assert.match(route,/logoInFlight/);
 assert.match(route,/FALLBACK_TTL/);
 assert.match(route,/forceRefresh/);
 assert.match(route,/KNOWN_DOMAINS/);
 assert.match(route,/DLO: 'dlocal\.com'/);
 assert.match(route,/white-only transparent mark/);
 assert.match(route,/www\.google\.com\/s2\/favicons/);
 assert.match(route,/linearGradient/);
 assert.match(view,/\/api\/portfolio-logo\?symbol=\$\{encodeURIComponent\(symbol\)\}/);
 assert.match(view,/logoVersion = '5'/);
 assert.match(view,/loading=\{eager \? 'eager' : 'lazy'\}/);
});

test('portfolio CSV export neutralizes spreadsheet formulas in text cells',async()=>{
 const {portfolioCsvCell}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 assert.equal(portfolioCsvCell('=HYPERLINK("https://evil.test")'), `"'=HYPERLINK(""https://evil.test"")"`);
 assert.equal(portfolioCsvCell('  @SUM(A1:A2)'), `"'  @SUM(A1:A2)"`);
 assert.equal(portfolioCsvCell('\ufeff+CMD'), `"'\ufeff+CMD"`);
 assert.equal(portfolioCsvCell('plain "quoted" note'), `"plain ""quoted"" note"`);
 assert.equal(portfolioCsvCell(-12.5), `"-12.5"`);
});

test('portfolio purchase totals add fees, skip sales and never hide a missing shekel rate',async()=>{
 const {purchaseTotals}=await vite.ssrLoadModule('/app/portfolio-view.tsx');
 const trade=(side,quantity,price,fees,rate)=>({side,quantity,price,fees,usdIls:rate?{rate,rateDate:'2026-09-01',source:'test'}:null});
 assert.deepEqual(purchaseTotals([trade('buy',10,10,2,3),trade('buy',1,100,0,4),trade('sell',5,20,1,3)]),{count:2,usd:202,ils:706,missing:0});
 assert.deepEqual(purchaseTotals([trade('buy',1,100,0,4),trade('buy',1,50,0,0)]),{count:2,usd:150,ils:400,missing:1});
 assert.deepEqual(purchaseTotals([]),{count:0,usd:0,ils:0,missing:0});
 const source=await readFile(path.join(root,'app/portfolio-view.tsx'),'utf8');
 assert.match(source,/totals\.missing \? `مبلغ الشيكل لا يشمل/);assert.match(source,/aria-label="تحديث أسعار المراكز المفتوحة"/);assert.match(source,/السعر الآن/);
});

test('a listing without a score shows words, never zero, and no text suggests a chance of profit',async()=>{
 const {RatingScore,scoreText,notRatedReason,factorEvidence,isExcludedFactor}=await vite.ssrLoadModule('/app/rating-display.tsx');
 const render=(evaluation,securityType)=>renderToStaticMarkup(React.createElement(RatingScore,{evaluation,securityType}));
 const full=render({score:81.234,ratingStatus:'rated',dataCoveragePct:92});assert.match(full,/81\.23/);assert.match(full,/تغطية البيانات 92%/);assert.doesNotMatch(full,/بيانات جزئية/);
 const partial=render({score:60,ratingStatus:'partial',dataCoveragePct:70});assert.match(partial,/60\.00/);assert.match(partial,/بيانات جزئية/);
 const thin=render({score:72,ratingStatus:'partial',ratingLimit:'thin-trading',dataCoveragePct:96});assert.match(thin,/72\.00/);assert.match(thin,/تداول ضعيف/);assert.doesNotMatch(thin,/بيانات جزئية/,'full data is never called partial data');
 const none=render({score:0,ratingStatus:'insufficient',dataCoveragePct:30});assert.match(none,/لا تتوفر بيانات كافية/);assert.doesNotMatch(none,/0\.00|\/ 100/);
 const warrant=render({score:0,ratingStatus:'not-rated'},'warrant');assert.match(warrant,/غير مقيَّم/);assert.match(warrant,/Warrant/);assert.doesNotMatch(warrant,/0\.00|\/ 100/);
 assert.equal(new Set(['warrant','preferred','unit','right','common'].map(notRatedReason)).size,5);
 const legacy=render({score:44.5,modelInputCoveragePct:61});assert.match(legacy,/44\.50/);assert.match(legacy,/درجة التقييم الموزونة/);
 assert.equal(scoreText({score:0,ratingStatus:'not-rated'}),'غير مقيَّم');assert.equal(scoreText({score:7,ratingStatus:'rated'}),'7.00 / 100');
 const factor={id:'valuation',weight:25,calculation:{inputs:[{name:'p-fcf:grade',value:7},{name:'ev-sales:grade',value:'missing-zero'},{name:'p-fcf:weight',value:3}]}};
 assert.deepEqual(factorEvidence(factor,{'p-fcf':'السعر إلى التدفق'},{}),{used:['السعر إلى التدفق'],missing:[{name:'ev-sales',reason:null}]});
 assert.equal(isExcludedFactor({...factor,excluded:true}),true);assert.equal(isExcludedFactor({...factor,weight:0}),true);assert.equal(isExcludedFactor(factor),false);
});

test('the results record shows its short history, missing prices and first due date',async()=>{
 const {ScoreboardBody}=await vite.ssrLoadModule('/app/scoreboard-view.tsx');
 const group=mean=>({stocks:10,mean,median:mean}),none={stopped:0,gap:0,noHistory:0,splitsUnverified:0};
 const empty=horizon=>({horizon,dates:0,separateWindows:0,enough:false,observations:0,missing:0,missingReasons:none,groups:Array.from({length:5},()=>({stocks:0,mean:null,median:null})),mean:null,median:null,spyMean:null,topMinusBottom:null,beatSpy:null,spearman:null,nextDue:'2027-01-18'});
 const board={minimumDates:20,minimumWindows:6,lists:0,firstDate:null,lastDate:null,latest:null,days:[],horizons:[20,60,126].map(empty)};
 const render=value=>renderToStaticMarkup(React.createElement(ScoreboardBody,{board:value}));
 assert.match(render(board),/لم تُحفظ أي قائمة بعد/);
 const waiting={...board,lists:1,firstDate:'2026-12-17',latest:{total:7,rated:2,partial:3,insufficient:1,notRated:1},days:[{date:'2026-12-17',measured:[]}]};
 assert.match(render(waiting),/أول النتائج مستحقة نحو <time dir="ltr">2027-01-18/);
 const measured={...waiting,horizons:[{...empty(20),dates:3,separateWindows:1,observations:50,missing:4,missingReasons:{...none,stopped:4},groups:[.04,.02,0,-.01,-.03].map(group),spyMean:.01,topMinusBottom:.07,beatSpy:.5,spearman:.12},empty(60),empty(126)]};
 const html=render(measured);assert.match(html,/سجل قصير، لا يكفي للحكم/);assert.match(html,/توقف التداول: 4/);assert.match(html,/الخُمس الأعلى رتبة/);assert.match(html,/قبل التكاليف/);
 assert.doesNotMatch(render({...measured,horizons:[{...measured.horizons[0],dates:30,separateWindows:7,enough:true},empty(60),empty(126)]}),/سجل قصير، لا يكفي للحكم/);
});

test('the preview server compresses large text only when asked and leaves downloads alone',async()=>{
 const [{compressResponse},http,zlib]=await Promise.all([vite.ssrLoadModule('/build/compress-responses.ts'),import('node:http'),import('node:zlib')]);
 const text=JSON.stringify({text:'سهم '.repeat(50_000)});
 const server=http.createServer(async(request,response)=>{compressResponse(request,response);const small=request.url==='/small';response.writeHead(200,{'Content-Type':request.url==='/image'?'image/png':'application/json',Vary:'Cookie',...(small?{'Content-Length':'2'}:{}),...(request.url==='/download'?{'Content-Disposition':'attachment'}:{})});if(small)return response.end('{}');for(let index=0;index<text.length;index+=20_000)if(!response.write(text.slice(index,index+20_000)))await new Promise(resolve=>response.once('drain',resolve));response.end();});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const get=(url,headers={})=>new Promise((resolve,reject)=>http.get({port:server.address().port,host:'127.0.0.1',path:url,headers},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({headers:response.headers,body:Buffer.concat(chunks)}));}).on('error',reject));
 try{
  const gzip=await get('/',{'accept-encoding':'gzip, br'});assert.equal(gzip.headers['content-encoding'],'gzip');assert.equal(gzip.headers.vary,'Cookie, Accept-Encoding');assert.equal(zlib.gunzipSync(gzip.body).toString(),text);assert(gzip.body.length<text.length/10);
  for(const [url,headers]of [['/',{}],['/small',{'accept-encoding':'gzip'}],['/image',{'accept-encoding':'gzip'}],['/download',{'accept-encoding':'gzip'}]])assert.equal((await get(url,headers)).headers['content-encoding'],undefined,url);
 }finally{server.close();}
});

test('factors outside the score are listed as such, with their missing inputs and reasons',async()=>{
 const [{factorEvidence,weightText,isExcludedFactor,RatingScore},{RATING_COMPONENT_LABELS},engine]=await Promise.all([vite.ssrLoadModule('/app/rating-display.tsx'),vite.ssrLoadModule('/lib/opportunity-proxies.ts'),vite.ssrLoadModule('/lib/opportunity-engine.ts')]);
 const factor={id:'valuation',label:'التقييم',weight:25,effectiveWeight:31.25,excluded:false,missingInputs:['fcf-yield'],calculation:{inputs:[{name:'sales-multiple:grade',value:6},{name:'fcf-yield:grade',value:'missing:issuer-negative-fcf'}]}};
 const report={factors:[{factorId:'valuation',components:[{componentId:'fcf-yield',label:'عائد التدفق النقدي الحر',state:'missing',reasons:[{code:'component-requirement-unmet',text:'التدفق النقدي الحر سالب'}],inputs:[]}]}]};
 const basis=factorEvidence(factor,{},report,()=>'سبب عام');
 assert.deepEqual(basis.used,[RATING_COMPONENT_LABELS['sales-multiple']]);
 assert.deepEqual(basis.missing,[{name:RATING_COMPONENT_LABELS['fcf-yield'],reason:'التدفق النقدي الحر سالب'}]);
 assert.deepEqual(factorEvidence({...factor,missingInputs:['runway'],calculation:{inputs:[]}},{},{factors:[]},()=>'').missing,[{name:RATING_COMPONENT_LABELS.runway,reason:null}]);
 assert.equal(weightText(factor),'الوزن الفعلي 31.25% (المعلن 25%)');assert.equal(weightText({...factor,effectiveWeight:25}),'الوزن 25%');assert.equal(weightText({weight:12}),'الوزن 12%','older ratings keep their weight');
 const outside={...factor,effectiveWeight:0,excluded:true};assert.equal(isExcludedFactor(outside),true);assert.equal(weightText(outside),'الوزن المعلن 25%','an excluded factor shows its published weight, never 0%');
 const card=renderToStaticMarkup(React.createElement(RatingScore,{evaluation:{score:72.5,ratingStatus:'partial',dataCoveragePct:70,factors:[outside,{...factor},{weight:10}]}}));
 assert.match(card,/72\.50/);assert.match(card,/1 من 3 عوامل خارج الدرجة/);
 const note='شركة استحواذ بلا نشاط تشغيلي، لذلك لا تُقيَّم.';
 const unrated=renderToStaticMarkup(React.createElement(RatingScore,{evaluation:{score:0,ratingStatus:'not-rated',ratingNote:note},securityType:'common'}));
 assert.match(unrated,new RegExp(note));assert.doesNotMatch(unrated,/0\.00/);
 // The engine's own output: no factor of an unrated listing reads as a zero weight.
 const source=await readFile(path.join(root,'app/company-sheet.tsx'),'utf8');
 const evaluation=engine.evaluateOpportunity({symbol:'NOTE',name:'Fixture',asOf:'2026-10-03T12:00:00Z',provenance:{}},{}, {horizonMonths:9});
 assert.equal(typeof evaluation.ratingNote,'string');assert(evaluation.factors.every(item=>isExcludedFactor(item)&&!/ 0%/.test(weightText(item))));
 assert.match(source,/\{standing\.reason&&<small>/);
 assert.match(source,/opportunityEvaluation\.ratingNote&&<p className="rating-note">/);assert.match(source,/item\.reason&&<span> · \{item\.reason\}/);
});

test('a listing without a score prints no factor points or grades, in the sheet and the scan report',async()=>{
 const {factorStanding}=await vite.ssrLoadModule('/app/rating-display.tsx');
 const factor=(id,extra={})=>({id,label:id,weight:25,effectiveWeight:40,excluded:false,score:4,points:1.6,...extra});
 // No score: even a factor with an effective weight reads as outside it, with no number.
 const unscored=factorStanding({score:0,ratingStatus:'insufficient'},factor('valuation'));
 assert.deepEqual(unscored,{inScore:false,reason:'لا توجد درجة لهذا السهم، فهذا العامل للاطلاع فقط',weight:'الوزن المعلن 25%',grade:null});
 assert.equal(factorStanding({score:0,ratingStatus:'not-rated'},factor('valuation')).grade,null);
 // Scored: the effective weight and the grade; excluded factors give their own reason.
 assert.deepEqual(factorStanding({score:61,ratingStatus:'partial'},factor('valuation')),{inScore:true,reason:null,weight:'الوزن الفعلي 40% (المعلن 25%)',grade:'4.00 / 10'});
 assert.equal(factorStanding({score:61,ratingStatus:'rated'},factor('catalysts',{excluded:true,effectiveWeight:0})).reason,'معلومة غير مؤكدة من الإفصاحات، لا تدخل في الدرجة');
 const noData=factorStanding({score:61,ratingStatus:'rated'},factor('management',{excluded:true,effectiveWeight:0,score:0}));
 assert.equal(noData.reason,'لم تتوفر بيانات كافية لهذا العامل، فهو خارج الدرجة');assert.equal(noData.grade,null);assert.equal(noData.weight,'الوزن المعلن 25%');
 // Ratings saved before the status contract keep their grade at the published weight.
 assert.deepEqual(factorStanding({score:55},{id:'valuation',weight:25,score:6,points:1.5}),{inScore:true,reason:null,weight:'الوزن 25%',grade:'6.00 / 10'});
 const [report,sheet]=await Promise.all(['app/scan-report.tsx','app/company-sheet.tsx'].map(file=>readFile(path.join(root,file),'utf8')));
 assert.match(report,/const standing=factorStanding\(evaluation,factor\)/);assert.match(report,/\{standing\.grade\?`\$\{factor\.points\.toFixed\(3\)\} نقطة/);assert.match(report,/خارج الدرجة · \$\{standing\.reason\}/);
 assert.doesNotMatch(report,/معلومة غير مؤكدة'/,'only catalysts are called unconfirmed, through the shared helper');
 assert.match(sheet,/standing=factorStanding\(opportunityEvaluation,f\)/);assert.match(sheet,/\{standing\.grade\?\?'خارج الدرجة'\}/);
 for(const source of [report,sheet])assert.doesNotMatch(source,/\$\{f(actor)?\.score\.toFixed\(2\)\} \/ 10/,'factor grades are printed only through factorStanding');
});

test('each listing shows its own data date, the run cutoff apart, and a calm note for a release rated under the previous method',async()=>{
 const {snapshotDate,PreviousMethodNote,PREVIOUS_METHOD_NOTE}=await vite.ssrLoadModule('/app/rating-display.tsx');
 assert.equal(snapshotDate({asOf:'2026-12-18T21:00:00Z',acquiredAt:'2026-12-15T14:00:00Z'}),'2026-12-15T14:00:00Z');
 assert.equal(snapshotDate({asOf:'2026-12-18T21:00:00Z'}),'2026-12-18T21:00:00Z','rows saved before acquiredAt fall back to asOf');
 // The note appears only for an explicit flag, never for a missing or false one.
 for(const release of [undefined,null,{},{previousMethod:false}])assert.equal(renderToStaticMarkup(React.createElement(PreviousMethodNote,{release})),'');
 const html=renderToStaticMarkup(React.createElement(PreviousMethodNote,{release:{previousMethod:true,rubricVersion:'opportunity-v7'}}));
 assert.match(html,/class="method-note"/);assert.match(html,/role="note"/);assert.ok(html.includes(PREVIOUS_METHOD_NOTE));assert.match(html,/الطريقة السابقة/);assert.match(html,/بعد الفحص الكامل التالي/);assert.match(html,/opportunity-v7/);
 assert.doesNotMatch(html,/role="alert"|warning|error/,'the note is calm, not an alarm');
 const [page,sheet,report,route,css]=await Promise.all(['app/page.tsx','app/company-sheet.tsx','app/scan-report.tsx','app/api/scan-report/route.ts','app/globals.css'].map(file=>readFile(path.join(root,file),'utf8')));
 const noteCss=css.match(/\.method-note\{[^}]*\}/)[0];assert.doesNotMatch(noteCss,/--red|--yellow|#/,'no alarm colours or raw hex');
 assert.match(page,/<PreviousMethodNote release=\{data\?\.release\}\/>/);assert.match(page,/<CompanySheet snapshot=\{selected\} release=\{data\?\.release\}/);assert.match(page,/حدّ التقييم <time dir="ltr">\{day\(s\.asOf\)\}/);
 assert.match(page,/const STATUS_FAILURES_SHOWN=3;/);assert.match(page,/\+\+failures>=STATUS_FAILURES_SHOWN\)setError/,'one failed status read during a scan tick is not shown as an error');assert.match(page,/failures=0;/);
 assert.match(page,/previousMethod\?'بيانات السوق المعروضة من الفحص السابق/,'the stale banner never claims the current model for a previous-method list');
 assert.equal(sheet.match(/<PreviousMethodNote release=\{release\}\/>/g)?.length,2,'both the card preview and the full file carry the note');
 assert.match(sheet,/لقطة البيانات <time dir="ltr">\{day\(snapshotDate\(s\)\)\}<\/time> · حدّ التقييم <time dir="ltr">\{day\(s\.asOf\)\}/);assert.match(sheet,/لقطة محفوظة · \{day\(snapshotDate\(s\)\)\}/);
 assert.match(report,/تاريخ اللقطة: <bdi dir="ltr">\{row\.acquiredAt\?\?row\.asOf\}<\/bdi> · حدّ التقييم: <bdi dir="ltr">\{row\.asOf\}/);
 assert.equal(route.match(/acquiredAt:snapshot\.acquiredAt\?\?snapshot\.asOf/g)?.length,2,'both report paths send the row capture time');
});
