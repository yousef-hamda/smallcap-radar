import type {Snapshot,Provenance} from './engine';
import type {OpportunityEvidence,OpportunityEvidenceSet} from './opportunity-engine';
import {OPPORTUNITY_SPEC,type OpportunityFactorId} from './opportunity-spec';
import {commonEquityListing,modelEvidenceAvailable} from './financial-integrity';
import {industryGrade} from './industry-grades';
import {buildOpportunityThesis,type OpportunityThesis} from './opportunity-thesis';
import {METRIC_DEPENDENCIES,conflictAffectsKeys,modelFactorConflicts} from './opportunity-conflicts';
import {evidenceAvailabilityFailure,inspectObservation,modelComponents,readCompanyMetrics,type CompanyMetrics,type MetricReading,type MetricReasonCode} from './opportunity-metrics';
import {MODEL_CALIBRATION,RATING_MODELS,RATING_MODEL_LABELS,curveDirection,gradeOnCurve,type BusinessKind,type CalibratedFactor,type ComponentSpec,type MetricId,type RatingModelId} from './sector-models';
export {conflictAffectsKeys,modelFactorConflicts} from './opportunity-conflicts';

/** Screens hold a label for every code of this closed list. A newer, narrower
 * cause maps to its nearest code and says what happened in `text`. */
export type OpportunityAvailabilityReasonCode=
 |'wrong-market-source'|'unverified-share-ratio'|'per-share-instrument-inapplicable'|'issuer-instrument-inapplicable'|'missing-value'|'invalid-value'|'missing-provenance'
 |'invalid-evidence-date'|'future-evidence'|'future-retrieval'|'invalid-source-url'|'invalid-currency-conversion'|'invalid-evidence-lineage'
 |'non-consolidated-scope'|'invalid-observation-age'|'stale-price-observation'|'stale-fundamental-observation'|'stale-market-dependency'|'market-price-dependency-unavailable'
 |'incompatible-currency'|'incompatible-period-end'|'incompatible-period-start'|'invalid-fiscal-period'|'incompatible-runway-period'|'specialized-industry-model-required'
 |'security-not-applicable'|'source-conflict'|'intrinsic-valuation-unavailable'|'backlog-not-eligible'|'earnings-date-not-eligible'|'peer-context-unavailable'
 |'financing-review-unavailable'|'ownership-denominator-unavailable'|'earnings-outcome-unavailable'|'component-requirement-unmet';
type AvailabilityReason={code:OpportunityAvailabilityReasonCode;input?:string;text?:string};
const NARROW_REASONS:Partial<Record<MetricReasonCode,AvailabilityReason>>={
 'share-interval-not-annual':{code:'unverified-share-ratio',text:'المقارنة المتاحة لعدد الأسهم لا تغطي سنة كاملة'},
 'market-cap-contradicts-share-count':{code:'source-conflict',text:'القيمة السوقية لا تتفق مع عدد الأسهم في تقرير SEC'},
 'insufficient-checks':{code:'component-requirement-unmet',text:'أقل من ستة من الفحوص التسعة لها بيانات'},
 'industry-unclassified':{code:'specialized-industry-model-required',text:'تصنيف النشاط غير متاح'},
};
const publicReason=(reason:MetricReasonCode|undefined,input?:string):AvailabilityReason=>({...(reason?NARROW_REASONS[reason]??{code:reason as OpportunityAvailabilityReasonCode}:{code:'component-requirement-unmet' as const}),...(input?{input}:{})});
export type OpportunityAvailabilityReport={
 schemaVersion:'opportunity-component-availability-v2';scoreNeutral:true;horizonMonths:number;
 model:RatingModelId|null;businessKind:BusinessKind;
 factors:Array<{factorId:OpportunityFactorId;factorWeight:number;applicable:boolean;components:Array<{
  componentId:string;label:string;weight:number;optional:boolean;state:'usable'|'missing'|'withheld';gradeState:'positive'|'zero'|'unavailable';
  reasons:AvailabilityReason[];
  inputs:Array<{key:string;available:boolean;rightsStatus:string|null;reason:OpportunityAvailabilityReasonCode|null}>;
 }>}>;
};
/** Arabic names of every scored component, for screens. */
export const RATING_COMPONENT_LABELS:Readonly<Record<string,string>>=Object.fromEntries([...Object.values(RATING_MODELS).flat().map(item=>[item.id,item.label] as const),['reviewed-material-event','حدث جوهري موثق ضمن المدة'] as const]);

type Graded={spec:ComponentSpec;reading:MetricReading;grade:number|null;absolute:number|null;peer:{grade:number;count:number;level:number}|null;blocked:boolean};
const hundredths=(value:number)=>Math.round(value*100)/100;
/** Readable precision for the saved trace; grades use the unrounded ratio. */
const shown=(value:number)=>Number(value.toPrecision(8));

/** Half fixed standard, half position among distinct industry issuers. With no
 * adequate peer group the fixed standard is the whole grade. */
function gradeComponent(spec:ComponentSpec,reading:MetricReading,snapshot:Snapshot,metrics:CompanyMetrics,blocked:boolean):Graded {
 const absolute=reading.grade??(reading.value!==null&&spec.curve?gradeOnCurve(spec.curve,reading.value):null);
 const peer=absolute!==null&&spec.peer&&spec.curve&&reading.grade===undefined&&!reading.bounded&&reading.value!==null&&metrics.sic!==null&&metrics.kind!=='shell'&&metrics.kind!=='asset-holding'&&metrics.kind!=='unclassified'
  ?industryGrade(snapshot.industryContext,metrics.kind,metrics.sic,spec.metric,reading.value,curveDirection(spec.curve)===1,snapshot.asOf):null;
 return {spec,reading,absolute,peer,blocked,grade:blocked||absolute===null?null:peer?(absolute+peer.grade)/2:absolute};
}

export function proxyOpportunityEvidence(snapshot:Snapshot,horizonMonths:number=OPPORTUNITY_SPEC.defaultHorizonMonths,{replayTrace=true,thesis}:{replayTrace?:boolean;thesis?:OpportunityThesis}={}):OpportunityEvidenceSet {
 return gradeFactors(snapshot,horizonMonths,replayTrace,undefined,thesis).output;
}

/** Read-only diagnostics built by the scoring code itself, so they cannot
 * disagree with the grade. Nothing here is written into an evaluation. */
export function auditOpportunityAvailability(snapshot:Snapshot,horizonMonths:number=OPPORTUNITY_SPEC.defaultHorizonMonths):OpportunityAvailabilityReport {
 const factors:OpportunityAvailabilityReport['factors']=[];
 const {metrics}=gradeFactors(snapshot,horizonMonths,false,factors);
 return {schemaVersion:'opportunity-component-availability-v2',scoreNeutral:true,horizonMonths,model:metrics.model,businessKind:metrics.kind,factors};
}

function gradeFactors(original:Snapshot,horizonMonths:number,replayTrace:boolean,availability?:OpportunityAvailabilityReport['factors'],suppliedThesis?:OpportunityThesis) {
 // An unconfirmed listing keeps its row and loses every observation.
 const snapshot=original.listingStatus==='not-confirmed-current'?{...original,provenance:{},industryContext:undefined,opportunityResearch:undefined}:original;
 const thesis=snapshot===original&&suppliedThesis?suppliedThesis:buildOpportunityThesis(snapshot,horizonMonths);
 const metrics=readCompanyMetrics(snapshot,thesis),table=modelComponents(metrics.model),output:OpportunityEvidenceSet={};
 const applicable=snapshot.listingStatus!=='not-confirmed-current'&&(commonEquityListing(snapshot)||snapshot.securityType==='adr')&&metrics.model!==null;
 for(const factor of OPPORTUNITY_SPEC.factors){
  if(factor.id==='catalysts'){
   output.catalysts=unverifiedCatalysts(snapshot,horizonMonths);
   availability?.push({factorId:'catalysts',factorWeight:factor.weight,applicable:false,components:[{componentId:'reviewed-material-event',label:RATING_COMPONENT_LABELS['reviewed-material-event'],weight:100,optional:true,state:'missing',gradeState:'unavailable',reasons:[{code:'component-requirement-unmet',text:'لا يوجد حدث جوهري مراجَع من مصدره'}],inputs:[]}]});
   continue;
  }
  const conflicts=modelFactorConflicts(snapshot,factor.id);
  const graded=table.filter(item=>item.factor===factor.id).map(spec=>gradeComponent(spec,applicable?metrics.read(spec.metric):{value:null,sources:[],reason:'issuer-instrument-inapplicable'},snapshot,metrics,conflictAffectsKeys(conflicts,METRIC_DEPENDENCIES[spec.metric])));
  // Less than a year of cash at the current burn caps downside risk however
  // clean the other parts look: 10 × years of cash (six months → at most 5).
  // A runway built on conflicted cash or cash-flow figures caps nothing.
  const runway=factor.id==='downsideRisk'&&applicable&&!conflictAffectsKeys(conflicts,METRIC_DEPENDENCIES.runway)?metrics.read('runway'):null;
  const runwayCap=runway&&runway.value!==null&&runway.value<1?{grade:hundredths(10*Math.max(0,runway.value)),years:runway.value,sources:runway.sources}:undefined;
  // The same market evidence caps valuation: a price the market has nearly
  // erased makes every price ratio look cheap, which is not evidence of value.
  const marketCap=(factor.id==='downsideRisk'||factor.id==='valuation')&&applicable?marketRiskCap(snapshot):undefined;
  output[factor.id]=factorEvidence(factor.id,graded,conflicts,metrics.model,applicable,runwayCap,marketCap);
  availability?.push({factorId:factor.id,factorWeight:factor.weight,applicable,components:graded.map(item=>({
   componentId:item.spec.id,label:item.spec.label,weight:item.spec.weight,optional:!!item.spec.optional,
   state:item.grade!==null?'usable':applicable&&!item.blocked?'missing':'withheld',gradeState:item.grade===null?'unavailable':item.grade===0?'zero':'positive',
   reasons:item.grade!==null?[]:!applicable?[{code:'security-not-applicable'}]:item.blocked?[{code:'source-conflict'}]:inputReasons(snapshot,item),
   inputs:(METRIC_DEPENDENCIES[item.spec.metric]??[]).filter(key=>key in snapshot.provenance).map(key=>{
    const source=snapshot.provenance[key],reason=modelEvidenceAvailable(source,snapshot.asOf)?INSPECTED.has(key)?inspectObservation(snapshot,key).reason:null:evidenceAvailabilityFailure(source,snapshot.asOf);
    return {key,available:reason===null,rightsStatus:source.rightsStatus??null,reason:reason===null?null:publicReason(reason).code};
   }),
  }))});
 }
 const intrinsic=output.valuation?.calculation?.inputs.find(item=>item.name==='intrinsic-value-sensitivity:grade');
 if(typeof intrinsic?.value==='number'&&thesis.valuation.status==='available'){
  output.valuation!.calculation!.inputs.push({name:'normalized owner cash flow',value:thesis.valuation.normalizedCashflow!,unit:'USD'},{name:'normalized net income',value:thesis.valuation.normalizedEarnings!,unit:'USD'},
   ...thesis.valuation.scenarios.flatMap(item=>[{name:`${item.name}:intrinsic estimate`,value:item.valuePerSecurity,unit:'USD'},{name:`${item.name}:upside`,value:item.upside},{name:`${item.name}:required return assumption`,value:item.requiredReturn},{name:`${item.name}:growth assumption`,value:item.initialGrowth}]));
 }
 if(replayTrace&&output.valuation?.calculation)output.valuation.calculation.replayContext={schemaVersion:'opportunity-valuation-factor-replay-v2',valuation:thesis.valuation.replayContext,intrinsicPolicy:thesis.valuation.assumptions,industryContext:snapshot.industryContext??null};
 return {output,metrics};
}
/** The model's own reason first, then every saved input of the component that
 * fails its date, source or scope checks, so one gap cannot hide another. */
function inputReasons(snapshot:Snapshot,item:Graded):AvailabilityReason[] {
 const reasons=[publicReason(item.reading.reason,item.reading.input)];
 for(const key of METRIC_DEPENDENCIES[item.spec.metric]??[])if(INSPECTED.has(key)&&(key in snapshot||key in (snapshot.provenance??{}))){
  const reason=inspectObservation(snapshot,key).reason;
  if(reason)reasons.push(publicReason(reason,key));
 }
 return [...new Map(reasons.map(reason=>[`${reason.code}:${reason.input??''}`,reason])).values()];
}
const INSPECTED=new Set(['price','marketCap','revenue','netIncome','fcf','cash','debt','return12m','low52w','high52w','ma30w','dilution','revenueGrowth','grossMargin','operatingMarginTrend']);

type MarketRiskCap={grade:number;reasons:Array<{id:'collapse'|'size'|'sub-dollar';value:number;grade:number}>;sources:Provenance[]};
/** The balance sheet cannot show the risk the market already priced: a share
 * that lost most of its value in a year, a company worth a few million dollars,
 * or a price under the $1 exchange minimum. Each caps downside risk and
 * valuation (such a price makes every ratio look cheap):
 * 12-month return −50% → 10, −75% → 5, −90% → 2; market value $5M → 0,
 * $22M → 5, $100M → 10 (logarithmic); a price under $1 → 3. */
export const MARKET_RISK_CAP={collapseFrom:-.5,sizeFloor:5e6,sizeFull:100e6,subDollarGrade:3} as const;
function marketRiskCap(snapshot:Snapshot):MarketRiskCap|undefined {
 const reasons:MarketRiskCap['reasons']=[],sources:Provenance[]=[];
 const read=(key:string)=>{const item=inspectObservation(snapshot,key);if(item.value!==null&&snapshot.provenance?.[key])sources.push(snapshot.provenance[key]);return item.value;};
 const yearReturn=read('return12m');
 if(yearReturn!==null&&yearReturn<MARKET_RISK_CAP.collapseFrom)reasons.push({id:'collapse',value:yearReturn,grade:hundredths(Math.max(0,Math.min(10,20*(1+yearReturn))))});
 const size=read('marketCap');
 if(size!==null&&size>0&&size<MARKET_RISK_CAP.sizeFull)reasons.push({id:'size',value:size,grade:hundredths(Math.max(0,Math.min(10,10*Math.log(size/MARKET_RISK_CAP.sizeFloor)/Math.log(MARKET_RISK_CAP.sizeFull/MARKET_RISK_CAP.sizeFloor))))});
 const price=read('price');
 if(price!==null&&price>0&&price<1)reasons.push({id:'sub-dollar',value:price,grade:MARKET_RISK_CAP.subDollarGrade});
 return reasons.length?{grade:Math.min(...reasons.map(item=>item.grade)),reasons,sources:[...new Map(sources.map(source=>[JSON.stringify(source),source])).values()]}:undefined;
}
const MARKET_RISK_TEXT={collapse:(value:number)=>`السعر هبط ${Math.round(-value*100)}% خلال سنة`,size:(value:number)=>`القيمة السوقية ${(value/1e6).toFixed(1)} مليون دولار فقط`,'sub-dollar':(value:number)=>`السعر ${value.toFixed(2)} دولار، أقل من الحد الأدنى للإدراج`};

function factorEvidence(id:OpportunityFactorId,graded:Graded[],conflicts:string[],model:RatingModelId|null,applicable:boolean,cap?:{grade:number;years:number;sources:Provenance[]},market?:MarketRiskCap):OpportunityEvidence {
 const observed=graded.filter(item=>item.grade!==null),weight=(items:Graded[])=>items.reduce((sum,item)=>sum+observedShare(item),0);
 // Optional parts join both sides only when reported; parts that had partial
 // data (Piotroski checks) count for the share that was actually observed.
 const obtainable=graded.filter(item=>!item.spec.optional||item.grade!==null).reduce((sum,item)=>sum+item.spec.weight,0),found=weight(observed);
 const coveragePct=obtainable?Math.floor(found/obtainable*10000+1e-7)/100:0;
 // Applied before the risk caps: a cap is a ceiling for every family.
 const calibration=model&&applicable?MODEL_CALIBRATION[model][id as CalibratedFactor]??0:0;
 const missing=graded.filter(item=>item.grade===null&&!item.spec.optional).map(item=>item.spec.label);
 return {
  score:found?Math.min(hundredths(Math.max(0,Math.min(10,observed.reduce((sum,item)=>sum+item.grade!*observedShare(item),0)/found+calibration))),cap?.grade??10,market?.grade??10):0,
  proxy:true,coveragePct,confidence:'low',conflicts,
  sources:[...new Map([...observed.flatMap(item=>item.reading.sources),...(market&&found?market.sources:[])].map(source=>[JSON.stringify(source),source] as const)).values()],
  rationale:!applicable?'لا يوجد نموذج مالي مناسب لهذه الورقة، فلا تُحسب لها درجة.'
   :`${RATING_MODEL_LABELS[model!]}. المدخلات المتاحة ${coveragePct}% من المدخلات الممكنة لهذا العامل، والدرجة محسوبة من المتاح فقط.${missing.length?` غير متاح: ${missing.join('، ')}.`:''}${conflicts.length?' حُجبت الأجزاء التي تتعارض مصادرها.':''}${cap&&found?` النقد يكفي أقل من سنة بمعدل الحرق الحالي، فالحد الأعلى ${cap.grade}/10.`:''}${calibration&&found?` معايرة النموذج ${calibration>0?'+':''}${calibration} لأن معايير هذه الفئة أسخى من معايير الشركات التشغيلية.`:''}${market&&found?` مخاطر السوق: ${market.reasons.map(item=>MARKET_RISK_TEXT[item.id](item.value)).join('، ')}؛ الحد الأعلى ${market.grade}/10${id==='valuation'?' لأن الرخص الظاهر في سعر منهار أو شركة صغيرة جدًا ليس دليلًا على قيمة':''}.`:''}`,
  calculation:{rubricId:`${id}-model-v7-sector`,inputs:[{name:'model',value:model??'none'},...(calibration?[{name:'model-calibration',value:calibration}]:[]),...(cap?[{name:'runway-cap:years',value:shown(cap.years)},{name:'runway-cap:grade',value:cap.grade}]:[]),...(market?[...market.reasons.flatMap(item=>[{name:`market-risk-cap:${item.id}`,value:shown(item.value)},{name:`market-risk-cap:${item.id}:grade`,value:item.grade}]),{name:'market-risk-cap:grade',value:market.grade}]:[]),...graded.flatMap(item=>[
   {name:`${item.spec.id}:weight`,value:item.spec.weight},
   {name:`${item.spec.id}:grade`,value:item.grade===null?!applicable?'not-applicable':item.blocked?'withheld-conflict':`missing:${item.reading.reason??'component-requirement-unmet'}`:shown(item.grade)},
   ...(item.grade===null?[]:[
    ...(item.reading.value!==null?[{name:`${item.spec.id}:value`,value:shown(item.reading.value)}]:[]),
    ...(item.peer?[{name:`${item.spec.id}:absolute`,value:shown(item.absolute!)},{name:`${item.spec.id}:peer`,value:shown(item.peer.grade)},{name:`${item.spec.id}:peer-count`,value:item.peer.count},{name:`${item.spec.id}:peer-level`,value:`SIC-${item.peer.level}`}]:[]),
    ...(item.reading.checks?[{name:`${item.spec.id}:known-checks`,value:item.reading.checks.known},{name:`${item.spec.id}:passed-checks`,value:item.reading.checks.passed},...Object.entries(item.reading.checks.results).map(([check,passed])=>({name:`${item.spec.id}:${check}`,value:passed===null?'missing':passed?'pass':'fail'}))]:[]),
    ...(item.reading.note?[{name:`${item.spec.id}:note`,value:item.reading.note}]:[]),
   ]),
  ])]},
 };
}
function observedShare(item:Graded){return item.reading.checks?item.spec.weight*item.reading.checks.known/9:item.spec.weight;}

/** Growth, backlog and an earnings date are shown, never scored: none of them
 * is a source-reviewed material future event. */
function unverifiedCatalysts(snapshot:Snapshot,horizonMonths:number):OpportunityEvidence {
 const usable=(key:string)=>modelEvidenceAvailable(snapshot.provenance?.[key],snapshot.asOf),sources:Provenance[]=[],inputs:NonNullable<OpportunityEvidence['calculation']>['inputs']=[{name:'reviewed-material-event',value:'none'}];
 const show=(key:string,name:string,value:string|number|null|undefined,unit?:string)=>{if(value!==null&&value!==undefined&&value!==''&&usable(key)){inputs.push({name,value,...(unit?{unit}:{})});sources.push(snapshot.provenance[key]);}};
 show('revenueGrowth','unverified:revenue-growth',snapshot.revenueGrowth);
 show('backlog','unverified:backlog',snapshot.backlog?.amount,snapshot.backlog?.currency);
 show('nextEarnings','unverified:next-earnings',snapshot.nextEarnings);
 return {score:0,proxy:true,coveragePct:0,confidence:'low',sources,conflicts:[],calculation:{rubricId:'catalysts-model-v7-sector',inputs},
  rationale:`لا يوجد حدث مستقبلي جوهري موثق ومراجَع خلال ${horizonMonths} شهرًا، لذلك هذا العامل خارج الدرجة ولا يخفضها. ${inputs.length>1?'المعلومات المعروضة غير متحقق منها ولا تمنح نقاطًا.':''}`.trim()};
}
export type {MetricId};
