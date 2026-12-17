import type { Snapshot, Provenance } from './engine';
import type { OpportunityEvidenceSet } from './opportunity-engine';
import { derivedEvidence } from './evidence';
import { OPPORTUNITY_SPEC, type OpportunityFactorId } from './opportunity-spec';
import { compatibleSnapshotMetrics, commercialObservationKind, operatingIssuerMetricsApplicable, commonPerShareMetricsApplicable,modelEvidenceAvailable } from './financial-integrity';
import {peerObservation,peerContext,uniqueIssuerPeers} from './opportunity-peers';
import {buildOpportunityThesis,intrinsicValuationGrade} from './opportunity-thesis';
import {MODEL_DEPENDENCIES,conflictAffectsKeys,modelFactorConflicts} from './opportunity-conflicts';
import {hasVerifiedShareRatio} from './research';
import {evidenceTimestamp, validEvidenceConversion, usableEvidence} from './evidence';
export {conflictAffectsKeys,modelFactorConflicts} from './opportunity-conflicts';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const clamp = (value: number, low = 0, high = 10) => Math.max(low, Math.min(high, value));
const auditableUrl=(value:string|undefined)=>{try{return !!value&&new URL(value).protocol==='https:';}catch{return false;}};
export type OpportunityAvailabilityReasonCode =
  | 'wrong-market-source' | 'unverified-share-ratio' | 'per-share-instrument-inapplicable'
  | 'issuer-instrument-inapplicable' | 'missing-value' | 'invalid-value' | 'missing-provenance'
  | 'invalid-evidence-date' | 'future-evidence' | 'future-retrieval'
  | 'invalid-source-url' | 'invalid-currency-conversion' | 'invalid-evidence-lineage'
  | 'non-consolidated-scope' | 'invalid-observation-age' | 'stale-price-observation'
  | 'stale-fundamental-observation' | 'stale-market-dependency' | 'market-price-dependency-unavailable'
  | 'incompatible-currency' | 'incompatible-period-end' | 'incompatible-period-start'
  | 'invalid-fiscal-period' | 'incompatible-runway-period' | 'specialized-industry-model-required'
  | 'security-not-applicable' | 'source-conflict' | 'intrinsic-valuation-unavailable'
  | 'backlog-not-eligible' | 'earnings-date-not-eligible' | 'peer-context-unavailable'
  | 'financing-review-unavailable' | 'ownership-denominator-unavailable' | 'earnings-outcome-unavailable'
  | 'component-requirement-unmet';

export type OpportunityAvailabilityReport = {
  schemaVersion: 'opportunity-component-availability-v1';
  scoreNeutral: true;
  horizonMonths: number;
  factors: Array<{
    factorId: OpportunityFactorId;
    factorWeight: number;
    applicable: boolean;
    components: Array<{
      componentId: string;
      weight: number;
      state: 'usable' | 'missing' | 'withheld';
      gradeState: 'positive' | 'zero' | 'unavailable';
      reasons: Array<{code: OpportunityAvailabilityReasonCode; input?: string}>;
      inputs: Array<{key: string; available: boolean; rightsStatus: string | null; reason: OpportunityAvailabilityReasonCode | null}>;
    }>;
  }>;
};

type AvailabilityReason = {code: OpportunityAvailabilityReasonCode; input?: string};
type ObservationInspection = {value: number | null; reason: OpportunityAvailabilityReasonCode | null};
type Component = { name: string; weight: number; grade: number | null; keys: string[]; values: Array<string | number>; unavailableReasons?: AvailabilityReason[] };

/** Fixed component denominators: missing observations earn zero, never a positive prior.
 * These are model estimates, not assertions of fair value, a moat, or reviewed governance. */
export function proxyOpportunityEvidence(snapshot: Snapshot,horizonMonths:number=OPPORTUNITY_SPEC.defaultHorizonMonths,{replayTrace=true}:{replayTrace?:boolean}={}): OpportunityEvidenceSet {
  return buildProxyOpportunityEvidence(snapshot,horizonMonths,undefined,replayTrace);
}

/** Read-only component availability diagnostics. This calls the same proxy
 * builder/checks as scoring and never writes diagnostic metadata into grades,
 * points, calculation traces, or evaluation hashes. */
export function auditOpportunityAvailability(snapshot: Snapshot,horizonMonths:number=OPPORTUNITY_SPEC.defaultHorizonMonths): OpportunityAvailabilityReport {
  const factors: OpportunityAvailabilityReport['factors'] = [];
  buildProxyOpportunityEvidence(snapshot,horizonMonths,factors);
  return {schemaVersion:'opportunity-component-availability-v1',scoreNeutral:true,horizonMonths,factors};
}

function buildProxyOpportunityEvidence(snapshot: Snapshot,horizonMonths:number=OPPORTUNITY_SPEC.defaultHorizonMonths,availability?:OpportunityAvailabilityReport['factors'],replayTrace=true): OpportunityEvidenceSet {
  if(snapshot.listingStatus==='not-confirmed-current')snapshot={...snapshot,provenance:{},peerContext:undefined,opportunityResearch:undefined};
  const output: OpportunityEvidenceSet = {};
  const ownPeer=peerObservation(snapshot);
  const completePeerCandidates=snapshot.peerReplayCandidates;
  const peerCandidates=completePeerCandidates??snapshot.peerContext?.peers??[];
  const validatedPeerContext=snapshot.peerContext?peerContext(snapshot,uniqueIssuerPeers(peerCandidates)):undefined;
  const derivedGrowth = deriveRevenueGrowth(snapshot);
  const oldGrowthSource=snapshot.provenance?.revenueGrowth;
  const useDerivedGrowth=!!derivedGrowth&&(!finite(snapshot.revenueGrowth)||!modelEvidenceAvailable(oldGrowthSource,snapshot.asOf)
    ||(oldGrowthSource!.scope??'consolidated')!=='consolidated'
    ||Date.parse(derivedGrowth.source.periodEnd)>=Date.parse(oldGrowthSource!.periodEnd));
  const growthTrace = useDerivedGrowth?derivedGrowth!.inputs:[];
  const inspectObservation = (key: string): ObservationInspection => {
    if (['ma30w','low52w','high52w','return12m'].includes(key)
      && !snapshot.provenance?.[key]?.source?.startsWith('Yahoo Finance chart API · split-adjusted daily history')) return {value:null,reason:'wrong-market-source'};
    if (key === 'dilution' && !hasVerifiedShareRatio(snapshot)) return {value:null,reason:'unverified-share-ratio'};
    if (['ps','evSales','fcfYield'].includes(key) && !commonPerShareMetricsApplicable(snapshot)) return {value:null,reason:'per-share-instrument-inapplicable'};
    if (!operatingIssuerMetricsApplicable(snapshot) && !['price','ma30w','low52w','high52w','return12m','nextEarnings'].includes(key)) return {value:null,reason:'issuer-instrument-inapplicable'};
    const value = key==='revenueGrowth'&&useDerivedGrowth ? derivedGrowth?.value : snapshot[key as keyof Snapshot];
    const source = key==='revenueGrowth'&&useDerivedGrowth ? derivedGrowth?.source : snapshot.provenance?.[key];
    if (!finite(value)) return {value:null,reason:value===null||value===undefined?'missing-value':'invalid-value'};
    if (!source) return {value:null,reason:'missing-provenance'};
    if (!modelEvidenceAvailable(source, snapshot.asOf)) return {value:null,reason:evidenceAvailabilityFailure(source,snapshot.asOf)};
    if(['revenue','netIncome','fcf','cash','debt','ps','evSales','fcfYield','grossMargin','operatingMarginTrend','revenueGrowth'].includes(key)
      &&(source.scope??'consolidated')!=='consolidated')return {value:null,reason:'non-consolidated-scope'};
    // Retain original rights metadata. Using an observed value in a model does
    // not certify its source, freshness or redistribution entitlement.
    const age = (Date.parse(snapshot.asOf) - Date.parse(source.periodEnd)) / 86_400_000;
    if (!Number.isFinite(age) || age < 0) return {value:null,reason:'invalid-observation-age'};
    if (age > (['price','ma30w','low52w','high52w','return12m'].includes(key) ? 7 : 400)) return {value:null,reason:['price','ma30w','low52w','high52w','return12m'].includes(key)?'stale-price-observation':'stale-fundamental-observation'};
    // Compound pricing ratios carry a fiscal period, not a quote period.
    // Require both a usable financial period and a fresh market dependency.
    if(['ps','evSales','fcfYield'].includes(key)){
      const marketAge=(Date.parse(snapshot.asOf)-Date.parse(source.availableAt))/86_400_000;
      const price=inspectObservation('price');
      if(marketAge>7)return {value:null,reason:'stale-market-dependency'};
      if(price.value===null || price.value<=0)return {value:null,reason:price.reason??'market-price-dependency-unavailable'};
    }
    return {value,reason:null};
  };
  const observation = (key: string): number | null => inspectObservation(key).value;
  const diagnosticObservationKeys=new Set(['price','marketCap','revenue','evSales','ps','netIncome','fcf','cash','debt','return12m','low52w','high52w','ma30w','dilution','fcfYield','revenueGrowth','grossMargin','operatingMarginTrend']);
  const inspectionForComponentInput=(key:string)=>diagnosticObservationKeys.has(key)?inspectObservation(key):null;
  const component = (name: string, weight: number, keys: string[], calculate: (...values: number[]) => number): Component => {
    const inspections = keys.map(inspectObservation);
    const values = inspections.map(item=>item.value);
    const flows = keys.filter(key => ['revenue','fcf','netIncome'].includes(key));
    const balances = keys.filter(key => ['cash','debt'].includes(key));
    const specialized=snapshot.opportunityResearch?.financialStrength && snapshot.opportunityResearch.financialStrength.industryModel!=='industrial-operating-company';
    const annualFlow=keys.includes('fcf')&&keys.includes('cash')?snapshot.provenance.fcf:undefined;
    const annualDays=annualFlow?.periodStart?(Date.parse(annualFlow.periodEnd)-Date.parse(annualFlow.periodStart))/864e5:0;
    const runwayCompatible=!keys.includes('cash')||!keys.includes('fcf')||(annualDays>=330&&annualDays<=380&&annualFlow?.currency===snapshot.provenance.cash?.currency&&annualFlow?.periodEnd===snapshot.provenance.cash?.periodEnd);
    const compatible = !(specialized&&['cash-debt','fcf-margin','runway','cash-conversion'].includes(name)) && runwayCompatible && (flows.length < 2 || compatibleSnapshotMetrics(snapshot, flows, 'flow'))
      && (balances.length < 2 || compatibleSnapshotMetrics(snapshot, balances, 'balance'));
    const unavailableReasons:AvailabilityReason[]=[];
    inspections.forEach((item,index)=>{if(item.reason)unavailableReasons.push({code:item.reason,input:keys[index]});});
    if(specialized&&['cash-debt','fcf-margin','runway','cash-conversion'].includes(name))unavailableReasons.push({code:'specialized-industry-model-required'});
    if(!runwayCompatible)unavailableReasons.push({code:'incompatible-runway-period'});
    if(flows.length>=2&&!compatibleSnapshotMetrics(snapshot,flows,'flow'))unavailableReasons.push(...financialCompatibilityReasons(snapshot,flows,'flow'));
    if(balances.length>=2&&!compatibleSnapshotMetrics(snapshot,balances,'balance'))unavailableReasons.push(...financialCompatibilityReasons(snapshot,balances,'balance'));
    const uniqueReasons=[...new Map(unavailableReasons.map(reason=>[`${reason.code}:${reason.input??''}`,reason])).values()];
    return { name, weight, keys, values: values.map(value => value ?? 'missing-or-ineligible'), grade: compatible && values.every(finite) ? clamp(calculate(...values as number[])) : null, unavailableReasons:uniqueReasons };
  };
  const set = (id: OpportunityFactorId, rationale: string, components: Component[]) => {
    const conflicts = modelFactorConflicts(snapshot, id);
    const applicable=snapshot.listingStatus!=='not-confirmed-current' && (id==='technicalTiming'||(operatingIssuerMetricsApplicable(snapshot)&&(id!=='valuation'||commonPerShareMetricsApplicable(snapshot))));
    const componentBlocked = (item: Component) => conflictAffectsKeys(conflicts, MODEL_DEPENDENCIES[id][item.name] ?? item.keys);
    if(availability){
      const factorWeight=OPPORTUNITY_SPEC.factors.find(item=>item.id===id)?.weight??0;
      availability.push({factorId:id,factorWeight,applicable,components:components.map(item=>{
        const blocked=componentBlocked(item),usable=applicable&&item.grade!==null&&!blocked;
        const reasons:AvailabilityReason[]=[...(item.unavailableReasons??[])];
        if(!applicable)reasons.push({code:'security-not-applicable'});
        else if(blocked)reasons.push({code:'source-conflict'});
        else if(item.grade===null&&!reasons.length)reasons.push({code:'component-requirement-unmet'});
        const uniqueReasons=[...new Map(reasons.map(reason=>[`${reason.code}:${reason.input??''}`,reason])).values()];
        const inputs=item.keys.map(key=>{
          const inspection=inspectionForComponentInput(key);
          const source=snapshot.provenance?.[key];
          return {key,available:inspection?inspection.reason===null:source?modelEvidenceAvailable(source,snapshot.asOf):false,
            rightsStatus:source?.rightsStatus??null,reason:inspection?.reason??(source&&!modelEvidenceAvailable(source,snapshot.asOf)?evidenceAvailabilityFailure(source,snapshot.asOf):null)};
        });
        return {componentId:item.name,weight:item.weight,state:usable?'usable':applicable&&!blocked?'missing':'withheld',gradeState:usable?(item.grade===0?'zero':'positive'):'unavailable',reasons:uniqueReasons,inputs};
      })});
    }
    const usable = !applicable ? [] : components.filter(item => item.grade !== null && !componentBlocked(item));
    const coveragePct = usable.reduce((sum, item) => sum + item.weight, 0);
    const sources: Provenance[] = [...new Map(usable.flatMap(item => item.keys.flatMap(key => {
      const source = snapshot.provenance?.[key];
      if(key==='revenueGrowth'&&useDerivedGrowth)return derivedGrowth!.sources.map(item=>[JSON.stringify(item),item] as const);
      return source ? [[JSON.stringify(source), source] as const] : [];
    }))).values()];
    output[id] = {
      score: Math.round(usable.reduce((sum, item) => sum + item.grade! * item.weight / 100, 0) * 100) / 100,
      proxy: true, coveragePct, confidence: 'low', sources, conflicts,
      rationale: `${rationale} Model components use a fixed denominator; missing components earn zero. Input coverage ${coveragePct}%; this is a model rating, not a qualitative review.${conflicts.length ? ' Unresolved source conflicts withhold dependent component points.' : ''}`,
      calculation: { rubricId: `${id}-model-v5-opportunity`, inputs: [...components.flatMap(item => [
        { name: `${item.name}:weight`, value: item.weight },
        { name: `${item.name}:grade`, value: !applicable ? 'withheld-instrument' : componentBlocked(item) ? 'withheld-conflict' : item.grade ?? 'missing-zero' },
        ...item.keys.map((key, index) => ({ name: `${item.name}:${key}`, value: item.values[index] })),
      ]), ...(components.some(item=>item.keys.includes('revenueGrowth')) ? growthTrace : [])] },
    };
  };
  const evSales=observation('evSales');
  const multiple = evSales!==null&&evSales>0 ? 'evSales' : 'ps';
  const thesis=buildOpportunityThesis(snapshot),intrinsicGrade=intrinsicValuationGrade(thesis);
  set('valuation', 'Intrinsic downside protection and base upside account for 60% of the fixed valuation denominator; relative sales pricing and observed FCF yield account for 25% and 15%. Unsupported intrinsic value earns zero.', [
    {name:'intrinsic-value-sensitivity',weight:60,grade:intrinsicGrade,keys:[],values:[intrinsicGrade??'missing-intrinsic-zero'],unavailableReasons:intrinsicGrade===null?[{code:'intrinsic-valuation-unavailable'}]:[]},
    component('sales-multiple',25,[multiple],value=>value<=0?0:value<=1?9:value<=3?7.5:value<=6?5.5:value<=10?3.5:1.5),
    observation('fcfYield')!==null
      ?component('fcf-yield',15,['fcfYield'],value=>clamp(value*100))
      :component('fcf-yield-from-margin-and-sales-multiple',15,['fcf','revenue','ps'],(fcf,sales,ps)=>sales>0&&ps>0?clamp(fcf/sales/ps*100):0),
  ]);
  if(replayTrace&&output.valuation?.calculation)output.valuation.calculation.replayContext={
    schemaVersion:'opportunity-valuation-factor-replay-v1',
    valuation:thesis.valuation.replayContext,
    intrinsicPolicy:thesis.valuation.assumptions,
    branchDecisions:{salesMultiple:multiple,fcfYield:observation('fcfYield')!==null?'direct':'from-margin-and-sales-multiple'},
  };
  if(intrinsicGrade!==null&&output.valuation&&output.valuation.calculation?.inputs.some(item=>item.name==='intrinsic-value-sensitivity:grade'&&typeof item.value==='number')){
    output.valuation.sources.push(...thesis.valuation.sources);
    output.valuation.calculation!.inputs.push(
      {name:'normalized owner cash flow',value:thesis.valuation.normalizedCashflow!,unit:'USD'},
      {name:'normalized net income',value:thesis.valuation.normalizedEarnings!,unit:'USD'},
      ...thesis.valuation.scenarios.flatMap(item=>[{name:item.name+':intrinsic estimate',value:item.valuePerSecurity,unit:'USD'},{name:item.name+':upside',value:item.upside},{name:item.name+':required return assumption',value:item.requiredReturn},{name:item.name+':growth assumption',value:item.initialGrowth}])
    );
  }
  const earningsDate = Date.parse(snapshot.nextEarnings ?? '');
  const inHorizon = Number.isFinite(earningsDate) && earningsDate > Date.parse(snapshot.asOf)
    && earningsDate <= Date.parse(snapshot.asOf) + horizonMonths * 30.4375 * 86_400_000
    && !!snapshot.provenance?.nextEarnings && modelEvidenceAvailable(snapshot.provenance.nextEarnings, snapshot.asOf)
    &&Number.isFinite(Date.parse(snapshot.provenance.nextEarnings.retrievedAt))&&Date.parse(snapshot.provenance.nextEarnings.retrievedAt)<=Date.parse(snapshot.asOf)
    &&(Date.parse(snapshot.asOf)-Date.parse(snapshot.provenance.nextEarnings.periodEnd))/864e5<=400
    &&auditableUrl(snapshot.provenance.nextEarnings.url);
  const backlog = snapshot.backlog;
  const revenue = observation('revenue');
  const backlogEligible = finite(backlog?.amount) && backlog!.amount! >= 0 && revenue !== null && revenue > 0
    && ['backlog','remaining-performance-obligation'].includes(commercialObservationKind(snapshot))
    && !!backlog?.expectedRecognitionBy && Date.parse(backlog.expectedRecognitionBy) > Date.parse(snapshot.asOf)
    && Date.parse(backlog.expectedRecognitionBy) <= Date.parse(snapshot.asOf) + horizonMonths * 30.4375 * 86_400_000
    && !!snapshot.provenance?.backlog && modelEvidenceAvailable(snapshot.provenance.backlog, snapshot.asOf)
    && Number.isFinite(Date.parse(snapshot.provenance.backlog.retrievedAt))&&Date.parse(snapshot.provenance.backlog.retrievedAt)<=Date.parse(snapshot.asOf)
    &&(Date.parse(snapshot.asOf)-Date.parse(snapshot.provenance.backlog.periodEnd))/864e5<=400
    &&!!snapshot.provenance.backlog.currency&&snapshot.provenance.backlog.currency===snapshot.provenance.revenue?.currency
    &&(!backlog.currency||backlog.currency===snapshot.provenance.backlog.currency)
    &&(snapshot.provenance.backlog.scope??'consolidated')==='consolidated'
    &&(snapshot.provenance.revenue?.scope??'consolidated')==='consolidated'
    &&auditableUrl(snapshot.provenance.backlog.url);
  set('catalysts', 'Historical growth, disclosed backlog and an earnings date are discovery signals only. Their 50/30/20 input coverage is traced, but none establishes a source-reviewed material future event or earns catalyst points.', [
    component('growth-momentum', 50, ['revenueGrowth'], () => 0),
    { name: 'backlog', weight: 30, grade: backlogEligible ? 0 : null, keys: ['backlog','revenue'], values: [backlog?.amount ?? 'missing', revenue ?? 'missing'],unavailableReasons:backlogEligible?[]:[{code:'backlog-not-eligible'}] },
    { name: 'earnings-window', weight: 20, grade: inHorizon ? 0 : null, keys: ['nextEarnings'], values: [snapshot.nextEarnings ?? 'missing'],unavailableReasons:inHorizon?[]:[{code:'earnings-date-not-eligible'}] },
  ]);
  set('competitivePosition', 'Margins and growth approximate business quality; they do not establish a durable competitive moat.', [
    component('gross-margin', 30, ['grossMargin'], value => value * 15),
    {name:'industry-peer-gross-margin',weight:20,grade:validatedPeerContext?.grade??null,keys:[],values:[snapshot.peerContext?.method??'missing comparable issuer peers'],unavailableReasons:validatedPeerContext?.grade!=null?[]:[{code:'peer-context-unavailable'}]},
    component('margin-trend', 30, ['operatingMarginTrend'], value => value > 0 ? clamp(value * 100) : 0),
    component('growth', 20, ['revenueGrowth'], value => clamp(value * 25)),
  ]);
  if(replayTrace&&output.competitivePosition?.calculation)output.competitivePosition.calculation.replayContext={
    schemaVersion:'opportunity-competitive-position-replay-v1',
    cutoff:snapshot.asOf,
    issuer:{symbol:snapshot.symbol,cik:snapshot.cik??null,securityType:snapshot.securityType??null,listingStatus:snapshot.listingStatus??null,industryModel:snapshot.opportunityResearch?.financialStrength?.industryModel??null,earningsConflicts:[...(snapshot.opportunityResearch?.earnings?.conflicts??[])],annual:[...(snapshot.opportunityResearch?.earnings?.annual??[])],quarterly:[...(snapshot.opportunityResearch?.earnings?.quarterly??[])]},
    observations:{grossMargin:snapshot.grossMargin??null,operatingMarginTrend:snapshot.operatingMarginTrend??null,revenueGrowth:snapshot.revenueGrowth??null,provenance:Object.fromEntries(['grossMargin','operatingMarginTrend','revenueGrowth','industryModel'].map(key=>[key,snapshot.provenance[key]??null])),sourceConflicts:[...(snapshot.sourceConflicts??[])]},
    inputPeerContext:snapshot.peerContext??null,
    peerCandidateSet:{complete:completePeerCandidates!==undefined,candidates:completePeerCandidates??snapshot.peerContext?.peers??[]},
    policy:{version:'sec-sic-size-period-v1',maximumPeers:20,minimumPeers:5,revenueRatioMinimum:.25,revenueRatioMaximum:4,maximumFiscalEndDistanceDays:45,equalMarginCredit:.5,percentileScale:10},
  };
  if(replayTrace&&output.competitivePosition){
    const peerReplaySources=[...(ownPeer?.sources??[]),...(completePeerCandidates??peerCandidates).flatMap(peer=>[
      ...peer.sources,...(peer.replayContext?.issuer.annual??[]).flatMap(period=>[period.metrics.revenue?.source,period.metrics.grossProfit?.source].filter((source):source is Provenance=>!!source)),
    ])];
    output.competitivePosition.sources=[...new Map([...output.competitivePosition.sources,...peerReplaySources].map(source=>[JSON.stringify(source),source] as const)).values()];
  }
  if(output.competitivePosition&&validatedPeerContext?.grade!=null&&output.competitivePosition.calculation?.inputs.some(item=>item.name==='industry-peer-gross-margin:grade'&&typeof item.value==='number')){
    if(!replayTrace)output.competitivePosition.sources.push(...(ownPeer?.sources??[]),...validatedPeerContext.peers.flatMap(peer=>peer.sources));
    output.competitivePosition.calculation?.inputs.push(...(ownPeer?[{name:"issuer:annual-gross-margin",value:ownPeer.grossMargin,unit:"ratio"}]:[]),...validatedPeerContext.peers.map(peer=>({name:'peer:'+peer.symbol+':gross-margin',value:peer.grossMargin,unit:'ratio'})));
  }
  const financingSource = snapshot.provenance?.deathSpiral;
  const financingKnown = !!financingSource && modelEvidenceAvailable(financingSource, snapshot.asOf)
    &&Number.isFinite(Date.parse(financingSource.retrievedAt))&&Date.parse(financingSource.retrievedAt)<=Date.parse(snapshot.asOf)
    &&(Date.parse(snapshot.asOf)-Date.parse(financingSource.periodEnd))/864e5<=400
    &&auditableUrl(financingSource.url)
    && ['clean','mild','elevated','severe'].includes(snapshot.deathSpiral ?? '');
  set('downsideRisk', 'Cash versus debt, dilution and observed financing findings approximate downside resilience.', [
    component('cash-debt', 40, ['cash','debt'], (cash, debt) => cash < 0 || debt < 0 ? 0 : debt === 0 ? 10 : clamp(cash / debt * 5)),
    component('dilution', 30, ['dilution'], value => clamp(10 - Math.max(0, value) * 40)),
    { name: 'financing-review', weight: 30, grade: financingKnown ? snapshot.deathSpiral === 'clean' ? 10 : snapshot.deathSpiral === 'mild' ? 7 : snapshot.deathSpiral === 'severe' ? 0 : 3 : null, keys: ['deathSpiral'], values: [snapshot.deathSpiral ?? 'missing'],unavailableReasons:financingKnown?[]:[{code:'financing-review-unavailable'}] },
  ]);
  set('management', 'Dilution discipline and earnings outcomes approximate alignment; observed insider buying receives no positive proxy grade without ownership or compensation context to judge materiality.', [
    component('dilution-discipline', 40, ['dilution'], value => clamp(10 - Math.max(0, value) * 40)),
    { name: 'insider-purchase-materiality', weight: 30, grade: null, keys: [], values: [snapshot.insiderBuyValue != null ? 'withheld-no-ownership-or-compensation-denominator' : 'missing'],unavailableReasons:[{code:'ownership-denominator-unavailable'}] },
    { name: 'earnings-outcome', weight: 30, grade: snapshot.provenance?.lastEarningsStatus && modelEvidenceAvailable(snapshot.provenance.lastEarningsStatus, snapshot.asOf)
      &&(Date.parse(snapshot.asOf)-Date.parse(snapshot.provenance.lastEarningsStatus.periodEnd))/864e5<=400 ? snapshot.lastEarningsStatus === 'إيجابي' ? 7 : snapshot.lastEarningsStatus === 'سلبي' ? 0 : null : null, keys: ['lastEarningsStatus'], values: [snapshot.lastEarningsStatus ?? 'missing'],unavailableReasons:snapshot.lastEarningsStatus==='إيجابي'||snapshot.lastEarningsStatus==='سلبي'?[]:[{code:'earnings-outcome-unavailable'}] },
  ]);
  set('technicalTiming', 'Observed trend, range and return approximate entry timing; dates and market-source metadata are retained.', [
    component('moving-average', 40, ['price','ma30w'], (price, average) => price > 0 && average > 0 ? clamp(5 + (price / average - 1) * 20) : 0),
    component('range', 30, ['price','low52w','high52w'], (price, low, high) => price > 0 && low > 0 && high > low ? clamp((price - low) / (high - low) * 10) : 0),
    component('trailing-return', 30, ['return12m'], value => clamp(5 + value * 10)),
  ]);
  set('financialStrength', 'Observed liquidity, FCF margin and cash runway approximate financial capacity when a reviewed industry model is unavailable.', [
    component('cash-debt', 40, ['cash','debt'], (cash, debt) => cash < 0 || debt < 0 ? 0 : debt === 0 ? 10 : clamp(cash / debt * 5)),
    component('fcf-margin', 40, ['fcf','revenue'], (fcf, sales) => sales > 0 ? clamp(fcf / sales * 50) : 0),
    component('runway', 20, ['cash','fcf'], (cash, fcf) => cash < 0 ? 0 : fcf > 0 ? 10 : fcf < 0 ? clamp(cash / -fcf * 5) : 0),
  ]);
  set('earningsQuality', 'Profit margin, FCF margin and cash conversion approximate quantitative earnings quality; no accounting review is inferred.', [
    component('profit-margin', 30, ['netIncome','revenue'], (profit, sales) => sales > 0 ? clamp(profit / sales * 50) : 0),
    component('fcf-margin', 40, ['fcf','revenue'], (fcf, sales) => sales > 0 ? clamp(fcf / sales * 50) : 0),
    component('cash-conversion', 30, ['fcf','netIncome'], (fcf, profit) => profit > 0 ? clamp(fcf / profit * 8) : 0),
  ]);
  return output;
}

function evidenceAvailabilityFailure(source:Provenance,asOf:string):OpportunityAvailabilityReasonCode {
  const cutoff=evidenceTimestamp(asOf),available=evidenceTimestamp(source.availableAt),period=evidenceTimestamp(source.periodEnd),retrieved=evidenceTimestamp(source.retrievedAt);
  if(!Number.isFinite(cutoff)||!Number.isFinite(available)||!Number.isFinite(period)||!Number.isFinite(retrieved)
    ||(source.periodStart!==undefined&&!Number.isFinite(evidenceTimestamp(source.periodStart))))return 'invalid-evidence-date';
  if(available>cutoff||period>cutoff)return 'future-evidence';
  if(retrieved>cutoff)return 'future-retrieval';
  if(period>available||(source.periodStart!==undefined&&evidenceTimestamp(source.periodStart)>period))return 'invalid-evidence-date';
  if(typeof source.source!=='string'||!source.source.trim())return 'invalid-evidence-lineage';
  try{if(!source.url||new URL(source.url).protocol!=='https:')return 'invalid-source-url';}catch{return 'invalid-source-url';}
  if(!validEvidenceConversion(source,asOf))return 'invalid-currency-conversion';
  if(source.dependencies?.some(item=>!modelEvidenceAvailable(item,asOf)||Date.parse(item.availableAt)>Date.parse(source.availableAt)||Date.parse(item.retrievedAt)>Date.parse(source.retrievedAt)))return 'invalid-evidence-lineage';
  if(!usableEvidence(source,asOf))return 'invalid-evidence-date';
  return 'invalid-evidence-lineage';
}

function financialCompatibilityReasons(snapshot:Snapshot,keys:string[],kind:'flow'|'balance'):AvailabilityReason[] {
  const sources=keys.map(key=>snapshot.provenance?.[key]);
  const reasons:AvailabilityReason[]=[];
  sources.forEach((source,index)=>{if(!source)reasons.push({code:'missing-provenance',input:keys[index]});});
  const present=sources.filter((source):source is Provenance=>!!source);
  if(present.some(source=>!source.currency))present.forEach((source,index)=>{if(!source.currency)reasons.push({code:'incompatible-currency',input:keys[index]});});
  if(new Set(present.map(source=>source.currency)).size>1)reasons.push({code:'incompatible-currency'});
  if(present.some(source=>!Number.isFinite(evidenceTimestamp(source.periodEnd))))reasons.push({code:'invalid-fiscal-period'});
  if(new Set(present.map(source=>source.periodEnd)).size>1)reasons.push({code:'incompatible-period-end'});
  if(new Set(present.map(source=>source.scope??'consolidated')).size>1)reasons.push({code:'non-consolidated-scope'});
  if(kind==='balance'&&present.some(source=>source.periodStart!==undefined))reasons.push({code:'invalid-fiscal-period'});
  if(kind==='flow'){
    if(present.some(source=>!source.periodStart||!Number.isFinite(evidenceTimestamp(source.periodStart))||evidenceTimestamp(source.periodStart)>=evidenceTimestamp(source.periodEnd)))reasons.push({code:'invalid-fiscal-period'});
    if(new Set(present.map(source=>source.periodStart)).size>1)reasons.push({code:'incompatible-period-start'});
  }
  return [...new Map(reasons.map(reason=>[`${reason.code}:${reason.input??''}`,reason])).values()];
}


/** Reproducible observed growth: eight adjacent quarters, otherwise annual
 * disclosures. This is operating momentum, never a promised future event. */
function deriveRevenueGrowth(snapshot: Snapshot) {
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
