import type {Provenance,Snapshot} from './engine';
import type {ModelFactId,SecModelFacts} from './sec-opportunity';
import {derivedEvidence,evidenceTimestamp,usableEvidence,validEvidenceConversion} from './evidence';
import {commonEquityListing,commonPerShareMetricsApplicable,modelEvidenceAvailable,operatingIssuerMetricsApplicable} from './financial-integrity';
import {intrinsicValuationGrade,type OpportunityThesis} from './opportunity-thesis';
import {hasVerifiedShareRatio} from './research';
import {RATING_MODELS,businessKindForSic,peerMetricsForFamily,sicFromEvidenceTag,type BusinessKind,type MetricId,type RatingModelId} from './sector-models';
import type {IndustryObservation} from './industry-grades';
import {METRIC_DEPENDENCIES,conflictAffectsKeys} from './opportunity-conflicts';

/** Every ratio the rating models use, read from the saved snapshot only.
 *
 * Rules shared by all ratios:
 * - an observed bad value is observed: it gets a low grade, never "missing";
 * - an input that is absent makes the ratio missing, with a stated reason;
 * - when the absence itself is bounded by other evidence, the unfavourable
 *   bound is used, so leaving a number out can never help a company. */
export type MetricReasonCode=
 | 'wrong-market-source'|'unverified-share-ratio'|'per-share-instrument-inapplicable'
 | 'issuer-instrument-inapplicable'|'missing-value'|'invalid-value'|'missing-provenance'
 | 'invalid-evidence-date'|'future-evidence'|'future-retrieval'
 | 'invalid-source-url'|'invalid-currency-conversion'|'invalid-evidence-lineage'
 | 'non-consolidated-scope'|'invalid-observation-age'|'stale-price-observation'
 | 'stale-fundamental-observation'|'stale-market-dependency'|'market-price-dependency-unavailable'
 | 'incompatible-currency'|'incompatible-runway-period'|'intrinsic-valuation-unavailable'
 | 'financing-review-unavailable'|'earnings-outcome-unavailable'|'share-interval-not-annual'
 | 'market-cap-contradicts-share-count'|'insufficient-checks'|'industry-unclassified';
export type MetricReading={
 /** The ratio, or null when it is missing or has no meaningful finite value. */
 value:number|null;
 /** Grade that does not come from a curve: a documented rule or a categorical review. */
 grade?:number;
 /** An unfavourable bound stood in for an absent input; never used as a peer. */
 bounded?:true;
 note?:string;sources:Provenance[];reason?:MetricReasonCode;input?:string;
 /** Piotroski only: how many of the nine checks had data. */
 checks?:{known:number;passed:number;results:Record<string,boolean|null>};
};
export type CompanyMetrics={kind:BusinessKind;sic:number|null;model:RatingModelId|null;/** Share of total assets in one held asset class, when reported. */heldShare:number|null;read:(metric:MetricId)=>MetricReading};

const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value);
const clamp=(value:number,low=0,high=10)=>Math.max(low,Math.min(high,value));
const DAY=86_400_000,days=(from:string,to:string)=>(Date.parse(to)-Date.parse(from))/DAY;
const MARKET_KEYS=new Set(['price','ma30w','low52w','high52w','return12m']);
const CONSOLIDATED_KEYS=new Set(['revenue','netIncome','fcf','cash','debt','grossMargin','operatingMarginTrend','revenueGrowth']);

/** Symmetric change in −1…1 that stays ordered through zero and losses. */
export function relativeChange(now:number,before:number){const size=Math.abs(now)+Math.abs(before);return size?(now-before)/size:0;}

export function modelFactsSource(facts:SecModelFacts,ids:readonly string[]=[]):Provenance {
 return {source:'SEC Company Facts · aligned model inputs',url:`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(facts.cik).padStart(10,'0')}.json`,
  periodStart:facts.start,periodEnd:facts.end,availableAt:facts.availableAt,retrievedAt:facts.retrievedAt,currency:facts.unit,scope:'consolidated',
  rightsStatus:'redistribution-permitted',confidence:'high',tag:ids.map(id=>`${id}=${facts.tags[id as ModelFactId]??'?'}`).join('; ').slice(0,900)||'aligned model inputs'};
}

export type ObservationInspection={value:number|null;reason:MetricReasonCode|null};
/** One dated snapshot observation, or the reason it cannot be used. */
export function inspectObservation(snapshot:Snapshot,key:string):ObservationInspection {
 const source=snapshot.provenance?.[key],value=snapshot[key as keyof Snapshot],missing=(reason:MetricReasonCode)=>({value:null,reason});
 if(MARKET_KEYS.has(key)&&key!=='price'&&!source?.source?.startsWith('Yahoo Finance chart API · split-adjusted daily history'))return missing('wrong-market-source');
 if(key==='dilution'&&!hasVerifiedShareRatio(snapshot))return missing('unverified-share-ratio');
 if(key==='marketCap'&&!commonPerShareMetricsApplicable(snapshot))return missing('per-share-instrument-inapplicable');
 if(!operatingIssuerMetricsApplicable(snapshot)&&!MARKET_KEYS.has(key))return missing('issuer-instrument-inapplicable');
 if(!finite(value))return missing(value===null||value===undefined?'missing-value':'invalid-value');
 if(!source)return missing('missing-provenance');
 if(!modelEvidenceAvailable(source,snapshot.asOf))return missing(evidenceAvailabilityFailure(source,snapshot.asOf));
 if(CONSOLIDATED_KEYS.has(key)&&(source.scope??'consolidated')!=='consolidated')return missing('non-consolidated-scope');
 const market=MARKET_KEYS.has(key)||key==='marketCap',age=(Date.parse(snapshot.asOf)-Date.parse(source.periodEnd))/DAY;
 if(!Number.isFinite(age)||age<0)return missing('invalid-observation-age');
 if(age>(market?7:400))return missing(market?'stale-price-observation':'stale-fundamental-observation');
 return {value,reason:null};
}

export function evidenceAvailabilityFailure(source:Provenance,asOf:string):MetricReasonCode {
 const cutoff=evidenceTimestamp(asOf),available=evidenceTimestamp(source.availableAt),period=evidenceTimestamp(source.periodEnd),retrieved=evidenceTimestamp(source.retrievedAt);
 if(![cutoff,available,period,retrieved].every(Number.isFinite)||(source.periodStart!==undefined&&!Number.isFinite(evidenceTimestamp(source.periodStart))))return 'invalid-evidence-date';
 if(available>cutoff||period>cutoff)return 'future-evidence';
 if(retrieved>cutoff)return 'future-retrieval';
 if(period>available||(source.periodStart!==undefined&&evidenceTimestamp(source.periodStart)>period))return 'invalid-evidence-date';
 if(typeof source.source!=='string'||!source.source.trim())return 'invalid-evidence-lineage';
 try{if(!source.url||new URL(source.url).protocol!=='https:')return 'invalid-source-url';}catch{return 'invalid-source-url';}
 if(!validEvidenceConversion(source,asOf))return 'invalid-currency-conversion';
 return usableEvidence(source,asOf)?'invalid-evidence-lineage':'invalid-evidence-date';
}

/** The SEC SIC in the issuer evidence decides the model. A row that only
 * records the generic operating classification keeps the operating model. */
export function classifyBusiness(snapshot:Snapshot):{kind:BusinessKind;sic:number|null}{
 const source=snapshot.provenance?.industryModel,sic=modelEvidenceAvailable(source,snapshot.asOf)?sicFromEvidenceTag(source!.tag):null;
 if(sic!==null)return {kind:businessKindForSic(sic),sic};
 return {kind:snapshot.opportunityResearch?.financialStrength?.industryModel==='industrial-operating-company'?'operating':'unclassified',sic:null};
}

/** SEC facts of this issuer that were public and retrieved at the cutoff. */
export function usableModelFacts(snapshot:Snapshot):SecModelFacts|null {
 const facts=snapshot.opportunityResearch?.modelFacts;
 if(!facts||facts.version!=='sec-model-facts-v1'||facts.cik!==snapshot.cik||!operatingIssuerMetricsApplicable(snapshot)||!modelEvidenceAvailable(modelFactsSource(facts),snapshot.asOf))return null;
 const age=(Date.parse(snapshot.asOf)-Date.parse(facts.end))/DAY;
 return age>=0&&age<=400?facts:null;
}

type Flow={value:number;sources:Provenance[];bounded?:true};
type Inputs=Partial<Record<'revenue'|'netIncome'|'freeCashFlow'|'operatingCashFlow',Flow>>;

/** Read all ratios of one company. Ratios are computed once, on demand. */
/** Share of total assets held in one asset class at or above which no company
 * model applies: the value is the holding, not the business. */
export const ASSET_HOLDING_SHARE=.5;

export function readCompanyMetrics(snapshot:Snapshot,thesis?:OpportunityThesis):CompanyMetrics {
 const classified=classifyBusiness(snapshot),facts=usableModelFacts(snapshot),now=facts?.current??{},before=facts?.prior??{},sic=classified.sic;
 const heldShare=finite(now.digitalAssets)&&finite(now.assets)&&now.assets>0?now.digitalAssets/now.assets:null;
 const kind:BusinessKind=classified.kind!=='shell'&&heldShare!==null&&heldShare>=ASSET_HOLDING_SHARE?'asset-holding':classified.kind;
 const cite=(...ids:ModelFactId[])=>facts?[modelFactsSource(facts,ids)]:[];
 const missing=(reason:MetricReasonCode='missing-value',input?:string):MetricReading=>({value:null,sources:[],reason,...(input?{input}:{})});
 const observed=(value:number,sources:Provenance[],extra:Partial<MetricReading>={}):MetricReading=>Number.isFinite(value)?{value,sources,...extra}:missing('invalid-value');
 const ruled=(grade:number,note:string,sources:Provenance[]):MetricReading=>({value:null,grade,note,sources});

 // Annual flows in the filing currency. The aligned SEC window comes first;
 // a saved annual or trailing snapshot value is used only when it is absent.
 // Margins only need one shared window; amounts compared with a price, a
 // balance or a year need a full year (330–380 days).
 const annual=(key:'revenue'|'netIncome'|'fcf',minimum=330):Flow|undefined=>{
  const value=inspectObservation(snapshot,key).value,source=snapshot.provenance?.[key];
  const length=source?.periodStart?days(source.periodStart,source.periodEnd):0;
  return value!==null&&length>=minimum&&length<=380&&source?.currency?{value,sources:[source]}:undefined;
 };
 const fullYear=(flow:Flow|undefined)=>{const source=flow?.sources[0],length=source?.periodStart?days(source.periodStart,source.periodEnd):0;return !!flow&&length>=330&&length<=380;};
 const flows:Inputs={};
 const ocf=finite(now.operatingCashFlow)?{value:now.operatingCashFlow,sources:cite('operatingCashFlow')}:undefined;
 if(ocf)flows.operatingCashFlow=ocf;
 flows.revenue=finite(now.revenue)?{value:now.revenue,sources:cite('revenue')}:annual('revenue',55);
 flows.netIncome=finite(now.netIncome)?{value:now.netIncome,sources:cite('netIncome')}:annual('netIncome',55);
 // Free cash flow needs the capital spending. Operating cash flow alone is
 // only its favourable bound, so every ratio built on free cash flow (margin,
 // yield, runway, conversion) is missing when capex is not reported. The one
 // thing the bound does prove is a burn: when operations already lose cash,
 // free cash flow is negative too, which selects the loss model.
 flows.freeCashFlow=ocf&&finite(now.capex)?{value:ocf.value-Math.abs(now.capex),sources:cite('operatingCashFlow','capex')}:annual('fcf',55);
 const {revenue,netIncome,freeCashFlow}=flows,cashFlow=freeCashFlow??(ocf&&ocf.value<0?{...ocf,bounded:true as const}:undefined);
 const cashFlowNonNegative=!!freeCashFlow&&freeCashFlow.value>=0;
 const sameWindow=(a:Flow,b:Flow)=>{const [x,y]=[a.sources[0],b.sources[0]];return !!x&&!!y&&x.currency===y.currency&&x.periodEnd===y.periodEnd&&x.periodStart===y.periodStart;};

 // Two loss signals select the loss model: a net loss with cash flowing out.
 const operatingLoss=finite(now.operatingIncome)&&now.operatingIncome<0;
 // Only an observed non-negative free cash flow keeps a net loss in the
 // profitable model; an unknown one does not.
 const lossMaking=netIncome?netIncome.value<0&&!cashFlowNonNegative:operatingLoss||(!!cashFlow&&cashFlow.value<0);
 const model:RatingModelId|null=kind==='operating'?lossMaking?'loss-making':'operating':kind==='shell'||kind==='asset-holding'||kind==='unclassified'?null:kind;
 /** No sales, a loss and cash going out: ratios to sales do not exist, and that
  * absence is the finding. They are graded zero instead of left out. */
 const preRevenue=(revenue?revenue.value<=0:!finite(now.grossProfit)&&!finite(now.costOfRevenue)&&!finite(snapshot.revenue))&&!!netIncome&&netIncome.value<0&&!!cashFlow&&cashFlow.value<0;
 const noSales=()=>ruled(0,'لا إيرادات معلنة مع خسارة وحرق نقد',[...netIncome!.sources,...cashFlow!.sources]);

 const balance=(id:ModelFactId)=>finite(now[id])?now[id]!:undefined;
 const equity=balance('equity'),assets=balance('assets'),minority=balance('minorityInterest');
 const liabilities=balance('liabilities')??(assets!==undefined&&(balance('totalEquity')??equity)!==undefined?assets-(balance('totalEquity')??equity)!-(now.totalEquity===undefined&&minority?minority:0):undefined);
 const parentEquity=equity===undefined?undefined:/IncludingPortionAttributable|^Equity$/.test(facts?.tags.equity??'')?equity-(minority??0):equity;

 // Cash and debt of one balance date. Debt that is not tagged is replaced by
 // total liabilities, the largest amount it could be.
 const position=((): {cash:number;debt:number;sources:Provenance[];bounded?:true}|MetricReasonCode=>{
  const cash=balance('cash');
  if(cash!==undefined&&cash>=0){
   const liquid=cash+Math.max(0,balance('shortTermInvestments')??0),debt=balance('debt'),source=snapshot.provenance?.debt;
   if(debt!==undefined&&debt>=0)return {cash:liquid,debt,sources:cite('cash','shortTermInvestments','debt')};
   const saved=inspectObservation(snapshot,'debt').value;
   if(saved!==null&&saved>=0&&source!.periodEnd===facts!.end&&source!.currency===facts!.unit)return {cash:liquid,debt:saved,sources:[...cite('cash','shortTermInvestments'),source!]};
   // Borrowings due within a year sit inside current liabilities, so long-term
   // debt plus all current liabilities is a tighter bound when both exist.
   const longTerm=balance('longTermDebt'),current=balance('currentLiabilities');
   const bound=Math.min(liabilities!==undefined&&liabilities>=0?liabilities:Infinity,longTerm!==undefined&&current!==undefined&&longTerm>=0&&current>=0?longTerm+current:Infinity);
   if(Number.isFinite(bound))return {cash:liquid,debt:bound,sources:cite('cash','liabilities','longTermDebt','currentLiabilities'),bounded:true};
  }
  const a=inspectObservation(snapshot,'cash'),b=inspectObservation(snapshot,'debt'),x=snapshot.provenance?.cash,y=snapshot.provenance?.debt;
  if(a.value===null||b.value===null)return a.reason??b.reason??'missing-value';
  if(!x?.currency||x.currency!==y?.currency||x.periodEnd!==y.periodEnd)return 'incompatible-currency';
  return a.value<0||b.value<0?'invalid-value':{cash:a.value,debt:b.value,sources:[x,y]};
 })();
 const cashDebt=typeof position==='string'?null:position;
 const liquid=cashDebt?{cash:cashDebt.cash,source:cashDebt.sources[0]}:balance('cash')!==undefined?{cash:balance('cash')!+Math.max(0,balance('shortTermInvestments')??0),source:cite('cash')[0]}
  :inspectObservation(snapshot,'cash').value!==null?{cash:snapshot.cash!,source:snapshot.provenance.cash}:null;

 /** A dollar capitalization of the whole common equity. An ADR needs its
  * conversion ratio first: a vendor figure built on an outdated ratio is wrong
  * by that factor and nothing else in the snapshot would reveal it. */
 const capitalization=(():number|MetricReasonCode=>{
  const price=inspectObservation(snapshot,'price'),cap=inspectObservation(snapshot,'marketCap');
  if(price.value===null||price.value<=0)return price.reason??'market-price-dependency-unavailable';
  if(cap.value===null||cap.value<=0)return cap.reason??'missing-value';
  if((Date.parse(snapshot.asOf)-Date.parse(snapshot.provenance.marketCap.availableAt))/DAY>7)return 'stale-market-dependency';
  if((snapshot.provenance.marketCap.currency??'USD')!=='USD')return 'incompatible-currency';
  // The official cover page counts more shares than the vendor does: the vendor
  // figure covers one class or is out of date, and would flatter every multiple.
  if(facts?.coverShares&&commonEquityListing(snapshot)&&cap.value<.6*price.value*facts.coverShares.value)return 'market-cap-contradicts-share-count';
  return cap.value;
 })();
 const perPrice=(flow:Flow|undefined,key:'revenue'|'netIncome'|'fcf'|null,calculate:(value:number,cap:number)=>number,extra:Partial<MetricReading>={}):MetricReading=>{
  if(!finite(capitalization))return missing(capitalization as MetricReasonCode,'marketCap');
  // A foreign-currency filing is priced from its documented dollar translation.
  const usable=fullYear(flow)&&flow!.sources[0]?.currency==='USD'?flow:key?annual(key):undefined;
  if(!usable)return missing(flow?'incompatible-currency':'missing-value',key??undefined);
  if(usable.sources[0]?.currency!=='USD')return missing('incompatible-currency',key??undefined);
  return observed(calculate(usable.value,capitalization),[...usable.sources,snapshot.provenance.marketCap],{...(usable.bounded?{bounded:true}:{}),...extra});
 };
 const bookFlow=parentEquity===undefined?undefined:{value:parentEquity-Math.max(0,balance('preferredEquity')??0),sources:cite('equity','preferredEquity')};

 // FFO = net income + depreciation − gains on sale. Many filers never tag a
 // gain; leaving it out would raise FFO, so operating cash flow then caps it.
 const ffo=((): Flow|undefined=>{
  if(!netIncome||!finite(now.netIncome)||!finite(now.depreciation))return;
  const base=now.netIncome+Math.abs(now.depreciation);
  if(finite(now.saleGains))return {value:base-now.saleGains,sources:cite('netIncome','depreciation','saleGains')};
  return ocf?{value:Math.min(base,ocf.value),sources:cite('netIncome','depreciation','operatingCashFlow')}:undefined;
 })();
 const perSales=(flow:Flow|undefined):MetricReading=>{
  if(preRevenue)return noSales();
  if(!flow||!revenue)return missing('missing-value',flow?'revenue':undefined);
  if(!sameWindow(flow,revenue))return missing('incompatible-runway-period');
  if(revenue.value<=0)return flow.value<0?ruled(0,'خسارة من دون إيرادات موجبة',flow.sources):missing('invalid-value','revenue');
  return observed(flow.value/revenue.value,[...flow.sources,...revenue.sources],flow.bounded?{bounded:true}:{});
 };
 const overBalance=(flow:number|undefined,base:number|undefined,...ids:ModelFactId[]):MetricReading=>flow===undefined||base===undefined?missing():base<=0?ruled(0,'رصيد صفري أو سالب في المقام',cite(...ids)):observed(flow/base,cite(...ids));
 const fact=(id:ModelFactId)=>finite(now[id])?{value:now[id]!,sources:cite(id)}:undefined;
 const burnYears=():{years:number;sources:Provenance[]}|MetricReading=>{
  // Cash divided by operating burn alone is the longest runway the company
  // could have; that bound would flatter it, so the runway is unknown.
  if(!freeCashFlow)return missing('missing-value',ocf?'capex':'fcf');
  const cashFlow=freeCashFlow;
  if(!fullYear(cashFlow))return missing('incompatible-runway-period');
  if(cashFlow.value>=0)return ruled(10,'التدفق النقدي غير سالب',cashFlow.sources);
  if(!liquid)return missing('missing-value','cash');
  if(liquid.source.currency!==cashFlow.sources[0].currency||liquid.source.periodEnd!==cashFlow.sources[0].periodEnd)return missing('incompatible-runway-period');
  return {years:Math.max(0,liquid.cash)/-cashFlow.value,sources:[liquid.source,...cashFlow.sources]};
 };

 const readers:Record<MetricId,()=>MetricReading>={
  'intrinsic-value-sensitivity':()=>{
   // A company that earns nothing for its owners now has no profitable-company
   // value: that is a finding about the company, so it is graded zero.
   const negative=[netIncome,cashFlow].find(flow=>flow&&flow.value<=0);
   if(negative)return ruled(0,'الربح أو التدفق النقدي الحر الحالي غير موجب',negative.sources);
   const grade=thesis?intrinsicValuationGrade(thesis):null;
   if(grade!==null&&finite(capitalization))return {value:null,grade,sources:thesis!.valuation.sources};
   return thesis?.valuation.nonpositiveOwnerEarnings?ruled(0,'التدفق النقدي للمالكين غير موجب في إحدى السنوات الثلاث',thesis.valuation.sources):missing('intrinsic-valuation-unavailable');
  },
  'sales-multiple':()=>{
   if(preRevenue)return finite(capitalization)?noSales():missing(capitalization as MetricReasonCode,'marketCap');
   if(revenue&&revenue.value<=0)return ruled(0,'لا إيرادات موجبة',revenue.sources);
   // Enterprise value = capitalization + debt − cash, in dollars. Net cash can
   // remove at most three quarters of the price actually paid for the shares.
   const dollars=cashDebt&&cashDebt.sources.every(source=>source.currency==='USD')?cashDebt:null;
   if(!dollars&&!finite(capitalization))return missing(capitalization as MetricReasonCode,'marketCap');
   if(!dollars)return missing(cashDebt?'incompatible-currency':position as MetricReasonCode,'debt');
   return perPrice(revenue,'revenue',(sales,cap)=>sales/Math.max(.25*cap,cap+dollars.debt-dollars.cash),dollars.bounded?{bounded:true}:{});
  },
  'price-sales':()=>{
   if(preRevenue)return finite(capitalization)?noSales():missing(capitalization as MetricReasonCode,'marketCap');
   if(revenue&&revenue.value<=0)return ruled(0,'لا إيرادات موجبة',revenue.sources);
   return perPrice(revenue,'revenue',(sales,cap)=>sales/cap);
  },
  'fcf-yield':()=>perPrice(freeCashFlow,'fcf',(value,cap)=>value/cap),
  'earnings-yield':()=>perPrice(netIncome,'netIncome',(value,cap)=>value/cap),
  'ffo-yield':()=>perPrice(ffo,null,(value,cap)=>value/cap),
  'book-yield':()=>bookFlow&&bookFlow.value<=0?ruled(0,'حقوق المساهمين العاديين غير موجبة',bookFlow.sources):perPrice(bookFlow,null,(value,cap)=>value/cap),
  'cash-debt':()=>!cashDebt?missing(position as MetricReasonCode):cashDebt.cash+cashDebt.debt<=0?ruled(0,'لا نقد',cashDebt.sources):observed(cashDebt.cash/(cashDebt.cash+cashDebt.debt),cashDebt.sources,cashDebt.bounded?{bounded:true,note:'الدين غير مفصّل؛ استُخدم إجمالي الالتزامات حدًا أعلى'}:{}),
  'fcf-margin':()=>perSales(freeCashFlow),
  runway:()=>{const burn=burnYears();return 'years' in burn?observed(burn.years,burn.sources):burn;},
  'months-of-cash':()=>{const burn=burnYears();return 'years' in burn?observed(burn.years*12,burn.sources):burn;},
  'profit-margin':()=>perSales(netIncome),
  'cash-conversion':()=>{
   if(!netIncome)return missing('missing-value','netIncome');
   if(netIncome.value<=0)return ruled(0,'لا ربح يمكن تحويله إلى نقد',netIncome.sources);
   if(!freeCashFlow||!revenue)return missing('missing-value',freeCashFlow?'revenue':'fcf');
   if(!sameWindow(freeCashFlow,netIncome)||!sameWindow(netIncome,revenue)||revenue.value<=0)return missing('incompatible-runway-period');
   // Profit near zero would make the ratio explode; the base is at least 2% of
   // sales and credit fades in as the margin rises from −2% to +2%.
   const margin=netIncome.value/revenue.value;
   return observed(freeCashFlow.value/Math.max(netIncome.value,.02*revenue.value)*clamp((margin+.02)/.04,0,1),[...freeCashFlow.sources,...netIncome.sources]);
  },
  'gross-margin':()=>{
   if(preRevenue)return noSales();
   if(revenue&&revenue.value>0&&finite(now.revenue)){
    if(finite(now.grossProfit))return observed(now.grossProfit/now.revenue,cite('grossProfit','revenue'));
    if(finite(now.costOfRevenue))return observed(1-now.costOfRevenue/now.revenue,cite('costOfRevenue','revenue'));
   }
   const item=inspectObservation(snapshot,'grossMargin');
   return item.value===null?missing(item.reason!,'grossMargin'):observed(item.value,[snapshot.provenance.grossMargin]);
  },
  'margin-trend':()=>{
   if(preRevenue)return noSales();
   if([now.revenue,before.revenue,now.operatingIncome,before.operatingIncome].every(finite)&&now.revenue!>0&&before.revenue!>0)
    return observed(now.operatingIncome!/now.revenue!-before.operatingIncome!/before.revenue!,cite('operatingIncome','revenue'));
   const item=inspectObservation(snapshot,'operatingMarginTrend');
   return item.value===null?missing(item.reason!,'operatingMarginTrend'):observed(item.value,[snapshot.provenance.operatingMarginTrend]);
  },
  growth:()=>{
   if(preRevenue)return noSales();
   if(finite(now.revenue)&&finite(before.revenue)&&before.revenue>0)return observed(now.revenue/before.revenue-1,cite('revenue'));
   const derived=deriveRevenueGrowth(snapshot);
   if(derived)return observed(derived.value,[derived.source]);
   const item=inspectObservation(snapshot,'revenueGrowth');
   return item.value===null?missing(item.reason!,'revenueGrowth'):observed(item.value,[snapshot.provenance.revenueGrowth]);
  },
  'burn-trend':()=>finite(now.operatingCashFlow)&&finite(before.operatingCashFlow)?observed(relativeChange(now.operatingCashFlow,before.operatingCashFlow),cite('operatingCashFlow')):missing('missing-value','operatingCashFlow'),
  'operating-loss':()=>perSales(fact('operatingIncome')??netIncome),
  roe:()=>overBalance(now.netIncome,parentEquity,'netIncome','equity'),
  roa:()=>overBalance(now.netIncome,assets,'netIncome','assets'),
  'equity-assets':()=>overBalance(parentEquity,assets,'equity','assets'),
  'liabilities-assets':()=>overBalance(liabilities,assets,'liabilities','assets'),
  'loans-deposits':()=>overBalance(balance('loans'),balance('deposits'),'loans','deposits'),
  'provision-rate':()=>overBalance(balance('provision'),balance('loans'),'provision','loans'),
  'expense-ratio':()=>finite(now.totalExpenses)&&finite(now.revenue)&&now.revenue>0?observed(now.totalExpenses/now.revenue,cite('totalExpenses','revenue')):missing('missing-value','totalExpenses'),
  'interest-coverage':()=>{
   const interest=balance('interestExpense'),income=finite(now.pretaxIncome)&&interest!==undefined?now.pretaxIncome+Math.abs(interest):now.operatingIncome;
   return interest===undefined||interest===0||!finite(income)?missing('missing-value',interest?'operatingIncome':'interestExpense'):observed(income/Math.abs(interest),cite('interestExpense','pretaxIncome','operatingIncome'));
  },
  'ffo-margin':()=>perSales(ffo),
  'ffo-payout':()=>!ffo?missing('missing-value','depreciation'):ffo.value<=0?ruled(0,'FFO غير موجب',ffo.sources):finite(now.dividends)?observed(Math.abs(now.dividends)/ffo.value,[...ffo.sources,...cite('dividends')]):missing('missing-value','dividends'),
  'worst-year':()=>!facts||facts.annualNetIncome.length<2?missing('missing-value','netIncome'):overBalance(Math.min(...facts.annualNetIncome.map(item=>item.value),...(finite(now.netIncome)?[now.netIncome]:[])),parentEquity,'netIncome','equity'),
  piotroski:()=>piotroski(facts,snapshot,cite),
  dilution:()=>{
   const item=inspectObservation(snapshot,'dilution');
   if(item.value===null)return missing(item.reason!,'dilution');
   const source=snapshot.provenance.dilution,length=days(source.periodStart!,source.periodEnd),sources=[source];
   if(length>=300)return length>1100?missing('share-interval-not-annual','dilution'):observed(length>430?item.value*365/length:item.value,sources);
   // A few weeks without issuance prove nothing about a year, but heavy
   // issuance inside a shorter interval is already at least that heavy.
   return item.value>=.125?observed(item.value,sources,{note:`خلال ${Math.round(length)} يومًا فقط`,bounded:true}):missing('share-interval-not-annual','dilution');
  },
  'financing-review':()=>{
   const source=snapshot.provenance?.deathSpiral,grade={clean:10,mild:7,elevated:3,severe:0}[snapshot.deathSpiral as string];
   return grade!==undefined&&modelEvidenceAvailable(source,snapshot.asOf)&&days(source!.periodEnd,snapshot.asOf)<=400&&operatingIssuerMetricsApplicable(snapshot)
    ?{value:null,grade,sources:[source!],note:snapshot.deathSpiral}:missing('financing-review-unavailable','deathSpiral');
  },
  'earnings-outcome':()=>{
   const result=facts?.result;
   if(!result||days(result.end,snapshot.asOf)>(result.basis==='quarter'?220:400))return missing('earnings-outcome-unavailable');
   return observed(relativeChange(result.netIncome,result.priorNetIncome),[{...modelFactsSource(facts!),periodStart:undefined,periodEnd:result.end,availableAt:result.availableAt,tag:`netIncome=${result.tag}; ${result.basis}; ${result.end} / ${result.priorEnd}`}],
    {note:result.basis==='quarter'?`الربع المنتهي ${result.end} مقابل ${result.priorEnd}`:`السنة المنتهية ${result.end} مقابل ${result.priorEnd}`});
  },
  'moving-average':()=>market(['price','ma30w'],(price,average)=>price>0&&average>0?clamp(5+(price/average-1)*20):0),
  range:()=>market(['price','low52w','high52w'],(price,low,high)=>price>0&&low>0&&high>low?clamp((price-low)/(high-low)*10):0),
  'trailing-return':()=>market(['return12m'],value=>clamp(5+value*10)),
 };
 const market=(keys:string[],calculate:(...values:number[])=>number):MetricReading=>{
  const items=keys.map(key=>inspectObservation(snapshot,key)),failed=items.findIndex(item=>item.value===null);
  return failed>=0?missing(items[failed].reason!,keys[failed]):{value:null,grade:calculate(...items.map(item=>item.value!)),sources:keys.map(key=>snapshot.provenance[key])};
 };
 // One unusual year must not carry a top grade by itself. Each of these ratios
 // is read as the lower of the current window and the median of the current
 // window with the company's own earlier fiscal years (same concepts). A
 // collapse in the current window therefore still counts in full, while a
 // windfall year is held to the company's record. Without earlier years the
 // current window stands: the record cannot be invented.
 const record=(facts?.annual??[]).filter(row=>row.end<facts!.end).slice(-3);
 const yearFcf=(row:typeof record[number])=>finite(row.operatingCashFlow)&&finite(row.capex)?row.operatingCashFlow-Math.abs(row.capex):undefined;
 const yearRatio=(top:number|undefined,row:typeof record[number])=>finite(top)&&finite(row.revenue)&&row.revenue>0?top/row.revenue:undefined;
 const history:Partial<Record<MetricId,(row:typeof record[number],index:number)=>number|undefined>>={
  'profit-margin':row=>yearRatio(row.netIncome,row),
  'fcf-margin':row=>yearRatio(yearFcf(row),row),
  'gross-margin':row=>yearRatio(row.grossProfit,row),
  'cash-conversion':row=>{const fcf=yearFcf(row);if(!finite(fcf)||!finite(row.netIncome)||!finite(row.revenue)||row.revenue<=0)return undefined;const margin=row.netIncome/row.revenue;return fcf/Math.max(row.netIncome,.02*row.revenue)*clamp((margin+.02)/.04,0,1);},
  growth:(row,index)=>{const previous=record[index-1];return index>0&&finite(row.revenue)&&finite(previous?.revenue)&&previous.revenue>0&&Math.abs(days(previous.end,row.end)-365)<=12?row.revenue/previous.revenue-1:undefined;},
 };
 const median=(values:number[])=>{const sorted=[...values].sort((a,b)=>a-b),middle=sorted.length>>1;return sorted.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;};
 for(const [metric,read] of Object.entries(history) as Array<[MetricId,(row:typeof record[number],index:number)=>number|undefined]>){
  const base=readers[metric];
  readers[metric]=()=>{
   const reading=base();
   if(reading.value===null||reading.grade!==undefined)return reading;
   const past=record.map(read).filter(finite);
   if(!past.length)return reading;
   const steady=Math.min(reading.value,median([reading.value,...past]));
   return steady<reading.value?{...reading,value:steady,sources:[...reading.sources,...cite()],note:`سنة استثنائية: استُخدم وسيط سجل الشركة (${past.length+1} فترات) بدل ${Math.round(reading.value*1000)/10}%`}:reading;
  };
 }
 // The operating-margin change starts from the same steadied margin.
 const trend=readers['margin-trend'];
 readers['margin-trend']=()=>{
  const reading=trend();
  if(reading.value===null||!finite(now.operatingIncome)||!finite(now.revenue)||now.revenue<=0||!finite(before.operatingIncome)||!finite(before.revenue)||before.revenue<=0)return reading;
  const past=record.map(row=>yearRatio(row.operatingIncome,row)).filter(finite),current=now.operatingIncome/now.revenue;
  if(!past.length)return reading;
  const steady=Math.min(current,median([current,...past]));
  return steady<current?{...reading,value:steady-before.operatingIncome/before.revenue,note:'سنة استثنائية: هامش التشغيل الحالي محسوب بوسيط سجل الشركة'}:reading;
 };
 const known=new Map<MetricId,MetricReading>();
 return {kind,sic,model,heldShare,read:metric=>{let reading=known.get(metric);if(!reading){reading=readers[metric]();known.set(metric,reading);}return reading;}};
}

export const PIOTROSKI_CHECKS={
 'positive-income':'صافي الربح موجب','positive-cash-flow':'التدفق التشغيلي موجب','rising-return':'تحسن العائد على الأصول','cash-above-income':'التدفق التشغيلي أعلى من الربح',
 'lower-leverage':'انخفاض نسبة الدين الطويل','higher-liquidity':'تحسن نسبة التداول','no-new-shares':'لا أسهم جديدة','higher-gross-margin':'تحسن الهامش الإجمالي','higher-turnover':'تحسن دوران الأصول',
} as const;
/** Nine yes/no accounting checks (Piotroski, 2000). The grade is the passed
 * share of the checks that had data, and needs at least six of the nine. */
function piotroski(facts:SecModelFacts|null,snapshot:Snapshot,cite:(...ids:ModelFactId[])=>Provenance[]):MetricReading {
 if(!facts)return {value:null,sources:[],reason:'missing-value'};
 const now=facts.current,before=facts.prior;
 const ratio=(a:number|undefined,b:number|undefined)=>finite(a)&&finite(b)&&b>0?a/b:null;
 const compare=(a:number|null,b:number|null,test:(x:number,y:number)=>boolean)=>a===null||b===null?null:test(a,b);
 const margin=(side:SecModelFacts['current'])=>ratio(side.grossProfit??(finite(side.revenue)&&finite(side.costOfRevenue)?side.revenue-side.costOfRevenue:undefined),side.revenue);
 const shares=inspectObservation(snapshot,'dilution').value,interval=snapshot.provenance?.dilution,annualShares=shares!==null&&days(interval.periodStart!,interval.periodEnd)>=300;
 const results:Record<keyof typeof PIOTROSKI_CHECKS,boolean|null>={
  'positive-income':finite(now.netIncome)?now.netIncome>0:null,
  'positive-cash-flow':finite(now.operatingCashFlow)?now.operatingCashFlow>0:null,
  'rising-return':compare(ratio(now.netIncome,now.assets),ratio(before.netIncome,before.assets),(x,y)=>x>y),
  'cash-above-income':finite(now.operatingCashFlow)&&finite(now.netIncome)?now.operatingCashFlow>now.netIncome:null,
  'lower-leverage':compare(ratio(now.longTermDebt,now.assets),ratio(before.longTermDebt,before.assets),(x,y)=>x<y||(x===0&&y===0)),
  'higher-liquidity':compare(ratio(now.currentAssets,now.currentLiabilities),ratio(before.currentAssets,before.currentLiabilities),(x,y)=>x>y),
  // Half a percent covers rounding and small employee grants net of buybacks.
  'no-new-shares':shares!==null&&(annualShares||shares>.005)?shares<=.005:null,
  'higher-gross-margin':compare(margin(now),margin(before),(x,y)=>x>y),
  'higher-turnover':compare(ratio(now.revenue,now.assets),ratio(before.revenue,before.assets),(x,y)=>x>y),
 };
 const answers=Object.values(results).filter((item):item is boolean=>item!==null),passed=answers.filter(Boolean).length,checks={known:answers.length,passed,results};
 const sources=cite('netIncome','operatingCashFlow','assets','longTermDebt','currentAssets','currentLiabilities','revenue');
 return answers.length<6?{value:null,sources:[],reason:'insufficient-checks',checks}:{value:passed/answers.length*9,grade:10*passed/answers.length,sources,checks,note:`${passed} من ${answers.length} فحوص متاحة من أصل 9`};
}

/** Latest publication or retrieval time in a set of sources and everything
 * they were derived from; an unreadable time makes the set unusable. */
function latestEvidenceTime(sources:readonly Provenance[]):number{
 let latest=-Infinity;
 const visit=(source:Provenance|undefined,depth:number)=>{
  if(!source||depth>12){latest=Infinity;return;}
  for(const time of [source.availableAt,source.retrievedAt]){const ms=evidenceTimestamp(time);latest=Math.max(latest,Number.isFinite(ms)?ms:Infinity);}
  for(const item of Array.isArray(source.dependencies)?source.dependencies:[])visit(item,depth+1);
 };
 for(const source of sources)visit(source,0);
 return latest;
}

/** The ratios one company contributes to its industry distribution. A ratio
 * the company's own rating would withhold for a source conflict is withheld
 * here too, so it cannot set anybody else's grade. */
export function industryObservation(snapshot:Snapshot):IndustryObservation|null {
 if(!operatingIssuerMetricsApplicable(snapshot)||!Number.isSafeInteger(snapshot.cik)||snapshot.cik!<=0)return null;
 const metrics=readCompanyMetrics(snapshot),facts=usableModelFacts(snapshot);
 if(metrics.sic===null||metrics.model===null||metrics.kind==='shell'||metrics.kind==='asset-holding'||metrics.kind==='unclassified'||!facts)return null;
 const values:IndustryObservation['metrics']={};
 let latest=-Infinity;
 for(const {metric} of peerMetricsForFamily(metrics.kind)){
  if(conflictAffectsKeys(snapshot.sourceConflicts,METRIC_DEPENDENCIES[metric]))continue;
  const reading=metrics.read(metric);
  if(reading.value===null||reading.bounded||reading.grade!==undefined)continue;
  const sources=reading.sources.some(source=>source===snapshot.provenance.marketCap)&&snapshot.provenance.price?[...reading.sources,snapshot.provenance.price]:reading.sources;
  const time=latestEvidenceTime(sources);
  if(!Number.isFinite(time))continue;
  values[metric]=Number(reading.value.toPrecision(6));latest=Math.max(latest,time);
 }
 if(!Number.isFinite(Date.parse(snapshot.asOf)))return null;
 return {symbol:snapshot.symbol,cik:snapshot.cik!,family:metrics.kind,sic:metrics.sic,end:facts.end,asOf:snapshot.asOf,availableAt:new Date(Number.isFinite(latest)?latest:Date.parse(snapshot.asOf)).toISOString(),metrics:values};
}

export function modelComponents(model:RatingModelId|null){return RATING_MODELS[model??'operating'];}

/** Reproducible observed growth: eight adjacent quarters, otherwise annual
 * disclosures. This is operating momentum, never a promised future event. */
export function deriveRevenueGrowth(snapshot: Snapshot) {
  const research=snapshot.opportunityResearch?.earnings;
  if(!research || (research.conflicts??[]).length)return null;
  type Metric={value:number;unit:string;source:Provenance};
  const metrics=(periods:typeof research.annual,annual:boolean):Metric[]=>Array.isArray(periods)?periods.flatMap(period=>{
    const metric=period?.metrics?.revenue;
    const duration=period?(Date.parse(period.end)-Date.parse(period.start))/864e5:NaN;
    if(!metric||!finite(metric.value)||metric.value<=0||!metric.unit||!modelEvidenceAvailable(metric.source,snapshot.asOf)
      ||!Number.isFinite(duration)||(annual?(duration<330||duration>380):(duration<55||duration>120))
      ||metric.source.periodStart!==period.start||metric.source.periodEnd!==period.end
      ||metric.source.currency!==metric.unit||(metric.source.scope??'consolidated')!=='consolidated'
      ||!Number.isFinite(Date.parse(metric.source.retrievedAt))||Date.parse(metric.source.retrievedAt)>Date.parse(snapshot.asOf))return [];
    try{if(new URL(metric.source.url!).protocol!=='https:')return [];}catch{return [];}
    return [metric];
  }).sort((a,b)=>Date.parse(a.source.periodEnd)-Date.parse(b.source.periodEnd)):[];
  const quarters=metrics(research.quarterly,false),annual=metrics(research.annual,true);
  let selected:Metric[]=[],value:number|null=null,method='';
  if(quarters.length>=8){
    const last=quarters.slice(-8);
    const adjacent=last.every((item,index)=>index===0||Date.parse(item.source.periodStart!)-Date.parse(last[index-1].source.periodEnd)===86_400_000);
    const windowDays=(items:Metric[])=>items.length===4?(Date.parse(items[3].source.periodEnd)-Date.parse(items[0].source.periodStart!))/86_400_000:NaN;
    if(adjacent&&windowDays(last.slice(0,4))>=330&&windowDays(last.slice(0,4))<=400
      &&windowDays(last.slice(4))>=330&&windowDays(last.slice(4))<=400&&new Set(last.map(item=>item.unit)).size===1){
      selected=last;value=last.slice(4).reduce((sum,item)=>sum+item.value,0)/last.slice(0,4).reduce((sum,item)=>sum+item.value,0)-1;method='latest-four-quarter-revenue / prior-four-quarter-revenue - 1';
    }
  }
  if(value===null&&annual.length>=2){
    const last=annual.at(-1)!,prior=annual.at(-2)!;
    const years=(Date.parse(last.source.periodEnd)-Date.parse(prior.source.periodEnd))/(365.25*86_400_000);
    // Adjacent reported fiscal years are comparable without normalizing by
    // exponentiation, whose final bits depend on the runtime's math library.
    if(years>=0.9&&years<=1.1&&last.unit===prior.unit&&Date.parse(last.source.periodStart!)-Date.parse(prior.source.periodEnd)===86_400_000){selected=[prior,last];value=last.value/prior.value-1;method='latest-reported-annual-revenue / prior-reported-annual-revenue - 1';}
  }
  if(value===null||!finite(value)||!selected.length)return null;
  const latest=selected.at(-1)!;
  if((Date.parse(snapshot.asOf)-Date.parse(latest.source.periodEnd))/86_400_000>400)return null;
  const source=derivedEvidence('Observed SEC revenue growth', [...selected].reverse().map(item=>item.source),snapshot.asOf,method);
  if(!source)return null;
  return {value,source,sources:selected.map(item=>item.source),inputs:[
    {name:'observed-growth-method',value:method},
    ...selected.flatMap((item,index)=>[{name:`growth-revenue-${index}:value`,value:item.value,unit:item.unit},{name:`growth-revenue-${index}:period`,value:item.source.periodEnd}]),
    {name:'derived-observed-revenue-growth',value},
  ]};
}
