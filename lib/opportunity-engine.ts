import type { Snapshot, Provenance, Status } from './engine';
import { proxyOpportunityEvidence } from './opportunity-proxies';
import { readCompanyMetrics } from './opportunity-metrics';
import { conflictAffectsKeys, modelFactorConflicts } from './opportunity-conflicts';
import { usableEvidence, evidenceTimestamp, validEvidenceConversion } from './evidence';
import { NOT_RATED_SECURITY_TYPES, OPPORTUNITY_SPEC, opportunityDataCoverage, opportunityEffectiveWeights, opportunityFactorPoints, opportunityPointsTotal, opportunitySpecHash, ratingArithmeticValid, type OpportunityFactorId, type OpportunityRiskTolerance } from './opportunity-spec';
import { commonEquityListing, financialIntegrityFindings, partnershipCommonUnits } from './financial-integrity';
import {buildOpportunityThesis,type OpportunityThesis} from './opportunity-thesis';
import {ratingStatusForCoverage,type RatingStatus} from './rating-status';
import {BUSINESS_KIND_LABELS,RATING_MODEL_LABELS,type BusinessKind,type RatingModelId} from './sector-models';

export type OpportunityEvidence = {
  score: number | null;
  /** A deterministic model grade based on observed inputs, not a reviewed dossier. */
  proxy?: boolean;
  /** Share of this factor backed by source-reviewed evidence (0–100). */
  coveragePct?: number;
  /** Whether the algorithm produced a bounded grade for the factor (0–100). */
  algorithmicCoveragePct?: number;
  rationale: string;
  sources: Provenance[];
  confidence?: 'low' | 'medium' | 'high';
  calculation?: { rubricId: string; inputs: Array<{ name: string; value: string | number; unit?: string }>; replayContext?: {schemaVersion:string;[key:string]:unknown} };
  conflicts?: string[];
};

export type OpportunityEvidenceSet = Partial<Record<OpportunityFactorId, OpportunityEvidence>>;
export type OpportunityState = 'ranked' | 'needs-research' | 'excluded';

export type OpportunityEvaluation = {
  strategy: typeof OPPORTUNITY_SPEC.id;
  version: typeof OPPORTUNITY_SPEC.version;
  hash: string;
  asOf: string;
  evaluationHash: string;
  snapshotHash: string;
  researchState: OpportunityState;
  sourceEligible: boolean;
  horizonMonths: number;
  riskTolerance: OpportunityRiskTolerance;
  state: OpportunityState;
  status: Status;
  /** Finite for storage; show `displayScore()` from rating-status, never this. */
  score: number;
  ratingStatus?: RatingStatus;
  /** Why a share with enough data still ranks with partial ratings. */
  ratingLimit?: 'thin-trading';
  /** Share of obtainable, applicable model inputs observed for this listing. */
  dataCoveragePct?: number;
  evidencedWeight: number;
  coveragePct: number;
  algorithmicCoveragePct: number;
  /** Same number as dataCoveragePct; kept for saved-row readers. */
  modelInputCoveragePct: number;
  /** Which sector model graded the listing; null when none applies. */
  ratingModel?: RatingModelId | null;
  businessKind?: BusinessKind;
  /** Arabic sentence that states what the rating covers. */
  ratingNote?: string;
  confidence: 'low' | 'medium' | 'high';
  rankingEligible: boolean;
  thesis: OpportunityThesis;
  factors: Array<{
    id: OpportunityFactorId;
    label: string;
    /** Published weight of the factor. */
    weight: number;
    /** False when the factor has no working source and left the denominator. */
    counted?: boolean;
    /** Percent of this listing's final score carried by the factor. */
    effectiveWeight?: number;
    /** True when the factor carries no part of this listing's score. */
    excluded?: boolean;
    /** Plain names of the factor's inputs that were not observed. */
    missingInputs?: string[];
    score: number;
    points: number;
    evidenced: boolean;
    complete: boolean;
    coveragePct: number;
    algorithmicCoveragePct: number;
    modelInputCoveragePct: number;
    confidence: 'low' | 'medium' | 'high';
    rationale: string;
    sources: Provenance[];
    calculation?: OpportunityEvidence['calculation'];
    conflicts: string[];
    proxy?: boolean;
  }>;
  checks: Array<{ id: string; status: Status; role: 'eligibility' | 'evidence'; explanation: string }>;
  reason: string;
};

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** A researched event must have auditable economics before it can support the
 * investment thesis. Proxy growth, backlog and an earnings date are discovery
 * signals; they cannot pass this separate decision gate. */
function materialReviewedCatalystScore(factor: OpportunityEvidence | undefined, asOf: string, horizonMonths: number): number | null {
  if (!factor || factor.proxy || factor.calculation?.rubricId !== 'catalysts-v2-explicit-units'
    || !finite(factor.score) || factor.score <= 0 || !factor.sources.length
    || factor.sources.some(source => !isOpportunityProvenanceValid(source, asOf))) return null;
  const inputs = new Map(factor.calculation.inputs.map(input => [input.name, input]));
  if (inputs.size !== factor.calculation.inputs.length || inputs.get('documented-search')?.value !== 1
    || inputs.get('event-aggregation')?.value !== 'strongest independently scored event; no announcement-count bonus'
    || inputs.get('horizon-months')?.value !== horizonMonths
    || !Number.isInteger(inputs.get('in-horizon-events')?.value) || Number(inputs.get('in-horizon-events')?.value) < 1) return null;
  const horizonEnd = Date.parse(asOf) + horizonMonths * 30.4375 * 86_400_000;
  const qualified: number[] = [];
  const eventScores: number[] = [];
  const certaintyCeilings: Record<string, number> = {
    'realized-revenue': 9, 'binding-contract': 8, 'funded-conditional': 6,
    regulatory: 5, operational: 5, 'customer-expansion': 6, guidance: 4,
    'non-binding': 2, unverified: 0,
  };
  for (const input of factor.calculation.inputs) {
    if (!input.name.startsWith('event:') || !input.name.endsWith(':classification')) continue;
    const prefix = input.name.slice(0, -'classification'.length);
    const classification = String(input.value);
    const impact = inputs.get(`${prefix}impact`);
    const unit = impact?.unit?.trim().toLowerCase();
    const ratio = unit === 'ratio-of-ttm-revenue' || unit === 'fraction-of-ttm-revenue'
      ? Number(impact?.value) : unit === 'percent-of-ttm-revenue' || unit === '%-of-ttm-revenue'
        ? Number(impact?.value) / 100 : null;
    const certainty = inputs.get(`${prefix}certainty`)?.value;
    const expected = evidenceTimestamp(String(inputs.get(`${prefix}expected-at`)?.value ?? ''));
    const pricing = inputs.get(`${prefix}market-pricing`)?.value;
    const eventScore = inputs.get(`${prefix}score`)?.value;
    const materiality = inputs.get(`${prefix}materiality`)?.value;
    const timing = inputs.get(`${prefix}timing`)?.value;
    const pricingGrade = inputs.get(`${prefix}pricing`)?.value;
    const validRatio = ratio === null || (typeof impact?.value === 'number' && finite(ratio) && ratio >= 0);
    const expectedMateriality = ratio == null ? 0 : ratio === 0 ? 0 : ratio < .01 ? 1 : ratio < .05 ? 3 : ratio < .1 ? 5 : ratio < .25 ? 7 : ratio < .5 ? 8 : 9;
    const daysToEvent = (expected - Date.parse(asOf)) / 86_400_000;
    const expectedTiming = daysToEvent <= 30 ? 9 : daysToEvent <= 90 ? 8 : daysToEvent <= 180 ? 7 : 5;
    const expectedPricing = pricing === 'not-priced' ? 9 : pricing === 'partly-priced' ? 6 : pricing === 'priced' ? 2 : pricing === 'unknown' ? 3 : null;
    const ceiling = classification === 'non-binding' ? 3 : classification === 'unverified' ? 1 : classification === 'guidance' ? 5 : 10;
    if (!(classification in certaintyCeilings) || !finite(certainty) || certainty < 0 || certainty > certaintyCeilings[classification]
      || !Number.isFinite(expected) || expected < Date.parse(asOf) || expected > horizonEnd
      || !validRatio || materiality !== expectedMateriality || timing !== expectedTiming
      || expectedPricing === null || pricingGrade !== expectedPricing || !finite(eventScore)
      || Math.abs(eventScore - Math.round(Math.min(certainty * .4 + expectedMateriality * .3 + expectedTiming * .2 + expectedPricing * .1, ceiling) * 100) / 100) > .011) return null;
    eventScores.push(eventScore);
    if (['binding-contract', 'funded-conditional', 'realized-revenue'].includes(classification)
      && finite(ratio) && ratio >= .05 && certainty >= 6
      && (pricing === 'not-priced' || pricing === 'partly-priced')) qualified.push(eventScore);
  }
  const originalGrade = inputs.get('reviewed-original-grade')?.value ?? factor.score;
  if (eventScores.length !== inputs.get('in-horizon-events')!.value
    || !finite(originalGrade) || Math.abs(Math.max(...eventScores) - originalGrade) > .011) return null;
  return qualified.length ? Math.max(...qualified) : null;
}

function hasMaterialReviewedCatalyst(factor: OpportunityEvaluation['factors'][number] | undefined, asOf: string, horizonMonths: number) {
  return !!factor?.complete && materialReviewedCatalystScore(factor, asOf, horizonMonths) !== null;
}

export function marketWeekdayAge(availableAt: string, asOf: string) {
  const start = Date.parse(availableAt);
  const end = Date.parse(asOf);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return Number.POSITIVE_INFINITY;
  const from = new Date(start);
  const to = new Date(end);
  let cursor = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const final = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  let age = 0;
  while (cursor < final) {
    cursor += 86_400_000;
    const day = new Date(cursor).getUTCDay();
    if (day !== 0 && day !== 6) age += 1;
  }
  return age;
}

export function isOpportunityProvenanceValid(provenance: Provenance, asOf: string): boolean {
  return validProvenanceTree(provenance, asOf, new Set(), 0);
}

function validProvenanceTree(provenance: Provenance, asOf: string, ancestors: Set<Provenance>, depth: number): boolean {
  if (!provenance || typeof provenance !== 'object') return false;
  if (depth > 12 || ancestors.has(provenance)) return false;
  const lineage = new Set(ancestors).add(provenance);
  if (provenance.dependencies && (!Array.isArray(provenance.dependencies)
    || provenance.dependencies.some(source => !validProvenanceTree(source, asOf, lineage, depth + 1)
      || Date.parse(source.availableAt) > Date.parse(provenance.availableAt)
      || Date.parse(source.retrievedAt) > Date.parse(provenance.retrievedAt)))) return false;
  let hasAuditableUrl = false;
  try { hasAuditableUrl = !!provenance.url && new URL(provenance.url).protocol === 'https:'; } catch { /* not a canonical source URL */ }
  const conversionValid = validEvidenceConversion(provenance, asOf);
  const reusePermitted = provenance.rightsStatus === 'public-domain'
    || provenance.rightsStatus === 'redistribution-permitted'
    || provenance.rightsStatus === 'licensed';
  return usableEvidence(provenance, asOf)
    && hasAuditableUrl
    && conversionValid
    && reusePermitted
    && Number.isFinite(evidenceTimestamp(provenance.retrievedAt))
    && evidenceTimestamp(provenance.retrievedAt) <= evidenceTimestamp(asOf);
}

/** Issuer/listing facts can establish identity even when a market-data vendor's
 * redistribution terms are unresolved. Rights still gate scored market data. */
export function isOpportunityIdentityEvidenceValid(provenance:Provenance,asOf:string){
  if(!provenance||typeof provenance!=='object')return false;
  let auditable=false;
  try{auditable=!!provenance.url&&new URL(provenance.url).protocol==='https:';}catch{/* no canonical URL */}
  return usableEvidence(provenance,asOf)&&auditable
    &&Number.isFinite(evidenceTimestamp(provenance.retrievedAt))
    &&Date.parse(provenance.retrievedAt)<=Date.parse(asOf);
}

/**
 * One evaluator for every listing. The score is the weighted grade of the
 * inputs that were observed, out of the inputs obtainable for the kind of
 * company; a listing with too few of them, or one that is not a company share,
 * keeps its row and has no score. It measures quality and price of a company
 * against standards and peers. It is not a probability of any return.
 */
/** Calculators that regrade the same SEC and chart numbers the sector models
 * already read. They establish sourcing, while one rubric grades everybody. */
const SAME_INPUT_RUBRICS = /^(?:earnings-quality|financial-strength-industrial|technical-timing)/;

export function evaluateOpportunity(
  snapshot: Snapshot,
  evidence: OpportunityEvidenceSet = {},
  options: { horizonMonths?: number; riskTolerance?: OpportunityRiskTolerance; replayTrace?: boolean } = {},
): OpportunityEvaluation {
  const horizonMonths = Number.isInteger(options.horizonMonths) && (options.horizonMonths ?? 0) > 0
    ? Math.min(options.horizonMonths!, 120)
    : OPPORTUNITY_SPEC.defaultHorizonMonths;
  const riskTolerance = options.riskTolerance ?? OPPORTUNITY_SPEC.defaultRiskTolerance;
  // Saved ratings omit the audit trace: it repeats saved inputs and is several
  // times larger than the rating. Rebuild it with replayOpportunityEvaluation.
  const replayTrace = options.replayTrace === true;
  const checks: OpportunityEvaluation['checks'] = [];
  const add = (id: string, status: Status, explanation: string, role: 'eligibility' | 'evidence' = 'eligibility') => checks.push({ id, status, role, explanation });

  const securityEvidence = snapshot.provenance.securityType;
  const exchangeEvidence = snapshot.provenance.exchange;
  const securityKnown = snapshot.listingStatus!=='not-confirmed-current' && !!snapshot.securityType && snapshot.securityType!=='unknown' && !!snapshot.exchange
    && !!securityEvidence && isOpportunityIdentityEvidenceValid(securityEvidence, snapshot.asOf)
    && !!exchangeEvidence && isOpportunityIdentityEvidenceValid(exchangeEvidence, snapshot.asOf);
  const securityValid = securityKnown
    && commonEquityListing(snapshot)
    && (OPPORTUNITY_SPEC.supportedExchanges as readonly string[]).includes(snapshot.exchange!);
  const adrNeedsConversion=securityKnown&&snapshot.securityType==='adr'&&(OPPORTUNITY_SPEC.supportedExchanges as readonly string[]).includes(snapshot.exchange!);
  if(snapshot.listingStatus==='not-confirmed-current')add('listing-membership','UNKNOWN','Current official listing is unconfirmed; the row is retained without a score.');
  add('security',!securityKnown?'UNKNOWN':securityValid?'PASS':adrNeedsConversion?'UNKNOWN':'FAIL',adrNeedsConversion?'ADR identified; per-ADR conversion ratio must be reconciled before per-share valuation.':`${snapshot.securityType ?? 'unknown security type'} / ${snapshot.exchange ?? 'unknown exchange'}`);

  const capEvidence = snapshot.provenance.marketCap;
  const capKnown = finite(snapshot.marketCap) && !!capEvidence && isOpportunityProvenanceValid(capEvidence, snapshot.asOf);
  const capFresh = capKnown && marketWeekdayAge(capEvidence!.availableAt, snapshot.asOf) <= OPPORTUNITY_SPEC.marketDataFreshnessMarketDays;
  const capValid = capKnown && snapshot.marketCap! > 0;
  add('market-cap', !capKnown || !capFresh ? 'UNKNOWN' : capValid ? 'PASS' : 'FAIL', !capKnown ? 'Dated market capitalization evidence is unavailable.' : !capFresh ? `Market capitalization is older than ${OPPORTUNITY_SPEC.marketDataFreshnessMarketDays} market weekdays.` : `${snapshot.marketCap} · positive capitalization required; no minimum or maximum`);

  const liquidityEvidence = snapshot.provenance.medianDollarVolume20d;
  const liquidityKnown = finite(snapshot.medianDollarVolume20d) && !!liquidityEvidence && isOpportunityProvenanceValid(liquidityEvidence, snapshot.asOf);
  const liquidityFresh = liquidityKnown && marketWeekdayAge(liquidityEvidence!.availableAt, snapshot.asOf) <= OPPORTUNITY_SPEC.marketDataFreshnessMarketDays;
  const liquidityPass = liquidityKnown && snapshot.medianDollarVolume20d! >= OPPORTUNITY_SPEC.medianDollarVolume20dMin;
  add('liquidity', !liquidityKnown || !liquidityFresh ? 'UNKNOWN' : liquidityPass ? 'PASS' : 'FAIL', !liquidityKnown ? 'Dated 20-session median dollar-volume evidence is unavailable.' : !liquidityFresh ? `20-session median dollar volume is older than ${OPPORTUNITY_SPEC.marketDataFreshnessMarketDays} market weekdays.` : `${snapshot.medianDollarVolume20d} · 20-session median minimum ${OPPORTUNITY_SPEC.medianDollarVolume20dMin}`);

  const priceEvidence = snapshot.provenance.price;
  const priceKnown = finite(snapshot.price) && snapshot.price! > 0 && !!priceEvidence && isOpportunityProvenanceValid(priceEvidence, snapshot.asOf);
  const priceFresh = priceKnown && marketWeekdayAge(priceEvidence!.availableAt, snapshot.asOf) <= OPPORTUNITY_SPEC.quoteFreshnessMarketDays;
  add('price', priceKnown ? (priceFresh ? 'PASS' : 'UNKNOWN') : 'UNKNOWN', priceKnown ? `Completed quote must be no older than ${OPPORTUNITY_SPEC.quoteFreshnessMarketDays} market weekdays.` : 'Positive price and dated price evidence are required.');

  const hardStatuses = checks.filter(check => check.role === 'eligibility').map(check => check.status);
  const hardFailure = hardStatuses.includes('FAIL');
  const hardUnknown = hardStatuses.includes('UNKNOWN');
  const sourceConflict = (snapshot.sourceConflicts ?? []).length > 0;
  if (sourceConflict) add('source-conflict', 'UNKNOWN', (snapshot.sourceConflicts ?? []).join('; '), 'evidence');
  const integrityFindings = financialIntegrityFindings(snapshot);
  if (integrityFindings.length) add('financial-integrity', 'UNKNOWN', integrityFindings.join('; '), 'evidence');

  const thesis = buildOpportunityThesis(snapshot, horizonMonths);
  const models = proxyOpportunityEvidence(snapshot, horizonMonths, {replayTrace, thesis});
  const business = readCompanyMetrics(snapshot, thesis);
  const instrumentExcluded = NOT_RATED_SECURITY_TYPES.has(snapshot.securityType ?? '') && !partnershipCommonUnits(snapshot), shell = business.kind === 'shell';
  const companyShare = snapshot.listingStatus !== 'not-confirmed-current' && (commonEquityListing(snapshot) || snapshot.securityType === 'adr') && !shell;
  // Without an SEC classification no model grades the company; only reviewed
  // factors can still be counted, which rarely reaches the minimum coverage.
  let evidencedWeight = 0;
  const graded = OPPORTUNITY_SPEC.factors.map(spec => {
    const supplied = evidence[spec.id];
    const model = models[spec.id]!;
    // Model scores and coverage are reconstructed from the snapshot. A supplied
    // proxy cannot replace the fixed component calculation or its source trace.
    const candidate = supplied?.proxy ? { ...model, rationale: supplied.rationale || model.rationale } : supplied;
    const rawConflicts = snapshot.sourceConflicts ?? [];
    const assessmentConflicts = (supplied?.conflicts ?? []).filter(conflict => !rawConflicts.includes(conflict));
    const conflicts = [...new Set([...modelFactorConflicts(snapshot, spec.id), ...assessmentConflicts])];
    const sources = (candidate?.sources ?? []).filter(source => isOpportunityProvenanceValid(source, snapshot.asOf));
    const calculationValid = !!candidate?.calculation?.rubricId?.trim()
      && candidate.calculation.inputs.length > 0
      && candidate.calculation.inputs.every(input => !!input.name.trim() && (typeof input.value === 'string' || finite(input.value)));
    const rawCoverage = candidate?.coveragePct ?? 100;
    const coverageValid = finite(rawCoverage) && rawCoverage > 0 && rawCoverage <= 100;
    const proxy = candidate?.proxy === true && finite(candidate?.score)
      && candidate!.score! >= 0 && candidate!.score! <= 10;
    const evidenced = conflicts.length === 0
      && finite(candidate?.score)
      && candidate!.score >= 0
      && candidate!.score <= 10
      && coverageValid
      && candidate!.rationale.trim().length > 0
      && calculationValid
      && sources.length > 0
      && sources.length === (candidate?.sources ?? []).length;
    // A generic grade or an unmaterial event cannot turn historical momentum,
    // backlog, or a calendar date into the user's future-catalyst thesis.
    const catalystScore = spec.id === 'catalysts' ? materialReviewedCatalystScore(candidate, snapshot.asOf, horizonMonths) : null;
    const catalystQualified = spec.id !== 'catalysts' || catalystScore !== null;
    const useReviewed = companyShare && evidenced && !proxy && catalystQualified;
    // Reviewed judgement replaces the model grade. A calculator over the same
    // reported numbers does not: it only confirms their sourcing.
    const replaceGrade = useReviewed && !SAME_INPUT_RUBRICS.test(candidate!.calculation!.rubricId);
    // A conflict inside a supplied assessment withholds that assessment. Model
    // grades read their own facts; conflicts in those facts are handled per
    // component (sourceConflicts) or drop the fact during SEC extraction.
    const withheld = !companyShare;
    const score = withheld ? 0 : replaceGrade ? Math.round((catalystScore ?? candidate!.score!) * 100) / 100 : model.score!;
    const coveragePct = useReviewed ? rawCoverage : 0;
    // What was not reviewed or observed is missing: it lowers data coverage and
    // the factor's share of the score, and never earns or costs points itself.
    const modelInputCoveragePct = withheld ? 0 : replaceGrade ? Math.floor(rawCoverage * 100 + 1e-7) / 100 : model.coveragePct ?? 0;
    const complete = useReviewed && coveragePct === 100;
    if (useReviewed) evidencedWeight += spec.weight * coveragePct / 100;
    return {
      id: spec.id,
      label: spec.label,
      weight: spec.weight,
      // Catalysts have no automatic source for anyone, so they count only when
      // a source-reviewed material event passes the strict check above.
      counted: spec.id !== 'catalysts' || replaceGrade,
      score,
      evidenced: useReviewed,
      complete,
      coveragePct,
      algorithmicCoveragePct: 100,
      modelInputCoveragePct,
      // Missing confidence on otherwise auditable evidence is uncertainty, not
      // proof of low-quality evidence. It can never contribute to high overall
      // confidence, but it may support medium confidence for a complete rank.
      confidence: useReviewed ? candidate!.confidence ?? 'medium' as const : 'low' as const,
      rationale: !companyShare ? model.rationale
        : replaceGrade ? `${candidate!.rationale} ${catalystScore !== null ? `يُحتسب أقوى حدث جوهري موثق فقط (${catalystScore}/10). ` : ''}راجعت المصادر ${rawCoverage}% من هذا العامل؛ الباقي غير متاح.`
        : assessmentConflicts.length ? `${model.rationale} تعارض في المراجعة المرفقة (${assessmentConflicts.slice(0, 3).join('; ')})؛ لم تُستخدم المراجعة.`
        : candidate?.proxy ? candidate.rationale : model.rationale,
      sources: replaceGrade ? sources : model.sources,
      calculation: replaceGrade ? { ...candidate!.calculation!, inputs: [...candidate!.calculation!.inputs, ...(catalystScore !== null ? [{ name: 'reviewed-original-grade', value: candidate!.score! }, { name: 'qualified-material-event-score', value: catalystScore }] : []), { name: 'reviewed-grade', value: catalystScore ?? candidate!.score! }, { name: 'reviewed-coverage-pct', value: rawCoverage }] } : model.calculation,
      conflicts,
      ...(!replaceGrade ? { proxy: true } : {}),
    };
  });
  const dataCoveragePct = opportunityDataCoverage(graded), weights = opportunityEffectiveWeights(graded);
  const coverageStatus: RatingStatus = instrumentExcluded || shell ? 'not-rated' : ratingStatusForCoverage(dataCoveragePct);
  // A share that fails the dated liquidity screen keeps its score, but its
  // price is too thinly traded to stand beside full ratings: it ranks with the
  // partial ratings, after every share that can be traded at its quoted price.
  // Judged by value and date, not by the redistribution rights of the quote
  // feed: the eligibility check above never passes on unlicensed market data.
  const dollarVolume = snapshot.medianDollarVolume20d;
  const thinTrading = (coverageStatus === 'rated' || coverageStatus === 'partial') && finite(dollarVolume) && dollarVolume >= 0
    && !!liquidityEvidence?.availableAt && marketWeekdayAge(liquidityEvidence.availableAt, snapshot.asOf) <= OPPORTUNITY_SPEC.marketDataFreshnessMarketDays
    && dollarVolume < OPPORTUNITY_SPEC.medianDollarVolume20dMin;
  const ratingStatus: RatingStatus = thinTrading ? 'partial' : coverageStatus;
  const scored = ratingStatus === 'rated' || ratingStatus === 'partial';
  // Without a rating there are no points; factor grades stay as diagnostics.
  const factors = graded.map((factor, index) => ({ ...factor, effectiveWeight: weights[index], excluded: weights[index] === 0, missingInputs: missingFactorInputs(factor.calculation?.inputs ?? []), points: scored ? opportunityFactorPoints(factor.score, weights[index]) : 0 }));

  const coveragePct = evidencedWeight;
  const algorithmicCoveragePct = Math.round(factors.reduce((total, factor) => total + (factor.algorithmicCoveragePct * factor.weight / 100), 0) * 100) / 100;
  const modelInputCoveragePct = dataCoveragePct;
  const ratingNote = instrumentExcluded ? 'هذه الورقة ليست سهم شركة عاديًا، لذلك لا تُقيَّم.'
    : shell ? 'شركة استحواذ بلا نشاط تشغيلي، لذلك لا تُقيَّم.'
    : snapshot.listingStatus === 'not-confirmed-current' ? 'الإدراج الحالي غير مؤكد، لذلك لا توجد درجة.'
    : !companyShare ? 'نوع الورقة غير معروف، لذلك لا توجد درجة.'
    : business.kind === 'asset-holding' ? `${Math.round((business.heldShare ?? 0) * 100)}% من أصول الشركة أصول رقمية؛ قيمتها تتبع هذا الأصل ولا يقيسها أي نموذج للشركات، لذلك لا توجد درجة.`
    : business.model === null ? `تصنيف نشاط الشركة لدى SEC غير متاح أو بلا نموذج مناسب؛ البيانات المراجعة ${dataCoveragePct}% من الممكن.${scored ? '' : ' لا توجد درجة.'}`
    : `${RATING_MODEL_LABELS[business.model!]} · ${BUSINESS_KIND_LABELS[business.kind]} · البيانات المتاحة ${dataCoveragePct}% من الممكن.${scored ? ' الدرجة تقيس جودة الشركة وسعرها، وليست احتمال ربح.' : ' البيانات لا تكفي لإعطاء درجة.'}${thinTrading ? ` التداول ضعيف: الوسيط اليومي ${Math.round(snapshot.medianDollarVolume20d! / 1000)} ألف دولار، أقل من ${OPPORTUNITY_SPEC.medianDollarVolume20dMin / 1000} ألف؛ لذلك يأتي ترتيبه بعد الأسهم ذات التداول الكافي.` : ''}`;
  const requiredFactorsPresent = OPPORTUNITY_SPEC.requiredRankedFactors.every(id => factors.find(factor => factor.id === id)?.complete);
  const sourceEligible = !hardFailure
    && !hardUnknown
    && !sourceConflict
    && requiredFactorsPresent
    && coveragePct >= OPPORTUNITY_SPEC.minimumEvidenceCoverage;
  const researchState: OpportunityState = hardFailure ? 'excluded' : sourceEligible ? 'ranked' : 'needs-research';
  const rankingEligible = true;
  const state: OpportunityState = 'ranked';
  const score = scored ? opportunityPointsTotal(factors) : 0;
  const requiredFactorConfidence = factors
    .filter(factor => (OPPORTUNITY_SPEC.requiredRankedFactors as readonly string[]).includes(factor.id))
    .map(factor => factor.confidence);
  const confidence = sourceEligible && coveragePct >= 95 && factors.every(factor => factor.confidence === 'high')
    ? 'high'
    : sourceEligible && requiredFactorConfidence.every(level => level !== 'low') ? 'medium' : 'low';
  const status: Status = researchState === 'excluded' ? 'FAIL' : sourceEligible ? 'PASS' : 'UNKNOWN';
  const reason = hardFailure
    ? 'Fails the common-security, positive-market-capitalization, liquidity, or verified-price safety screen.'
    : hardUnknown
      ? 'Needs verified security, price, market-cap, liquidity, or freshness evidence before a decision.'
      : sourceEligible
        ? 'Meets safety checks and has sourced evidence for all material diligence factors; score is diagnostic, not a return probability.'
        : 'Visible for research, but one or more material factors or the evidence-coverage threshold is incomplete.';

  if(!replayTrace)delete thesis.valuation.replayContext;
  const materialReviewedCatalyst = hasMaterialReviewedCatalyst(factors.find(factor => factor.id === 'catalysts'), snapshot.asOf, horizonMonths);
  const financingSource = snapshot.provenance.deathSpiral;
  const sourcedFinancingLevel = financingSource?.tag?.match(/(?:^|;)\s*financing-risk-v2;\s*(clean|mild|elevated|severe)(?:;|$)/)?.[1];
  const financingReviewed = (snapshot.deathSpiral === 'clean' || snapshot.deathSpiral === 'mild')
    && !!financingSource && isOpportunityProvenanceValid(financingSource, snapshot.asOf)
    && sourcedFinancingLevel === snapshot.deathSpiral
    && (Date.parse(snapshot.asOf) - Date.parse(financingSource.periodEnd)) / 86_400_000 <= 400
    && !conflictAffectsKeys(snapshot.sourceConflicts, ['cash','debt','debtTotal','debtCurrent','debtNoncurrent','fcf','ocf','capex','netIncome','shares','priorShares','dilution','deathSpiral'])
    && !(snapshot.opportunityResearch?.financialStrength?.conflicts?.length);
  add('thesis-catalyst', materialReviewedCatalyst ? 'PASS' : 'UNKNOWN', materialReviewedCatalyst
    ? 'A source-reviewed, quantified event within the horizon has material revenue impact, verified progress, and unresolved pricing upside.'
    : 'No source-reviewed material future catalyst qualifies. Historical growth, backlog and scheduled earnings are research signals only.', 'evidence');
  add('thesis-financing', financingReviewed ? 'PASS' : 'UNKNOWN', financingReviewed
    ? 'Financing review found clean or mild risk.'
    : 'Financing risk is unknown or elevated; verify capital needs and dilution before treating this as an investment candidate.', 'evidence');
  if((!sourceEligible || !materialReviewedCatalyst || !financingReviewed)&&thesis.action==='candidate-review')thesis.action='research-required';
  const fingerprintSnapshot={...snapshot};delete fingerprintSnapshot.peerReplayCandidates;
  return {
    strategy: OPPORTUNITY_SPEC.id,
    version: OPPORTUNITY_SPEC.version,
    hash: opportunitySpecHash(),
    asOf: snapshot.asOf,
    snapshotHash: opportunitySnapshotHash(snapshot),
    evaluationHash: evaluationFingerprint({ snapshot:fingerprintSnapshot, factors, score, ratingStatus, dataCoveragePct, horizonMonths, riskTolerance,thesis }),
    thesis,
    researchState,
    sourceEligible,
    horizonMonths,
    riskTolerance,
    state,
    status,
    score,
    ratingStatus,
    ...(thinTrading ? { ratingLimit: 'thin-trading' as const } : {}),
    dataCoveragePct,
    ratingModel: companyShare ? business.model : null,
    businessKind: business.kind,
    ratingNote,
    evidencedWeight,
    coveragePct,
    algorithmicCoveragePct,
    modelInputCoveragePct,
    confidence,
    rankingEligible,
    factors,
    checks,
    reason: `Deterministic research grade (${ratingStatus}); it is not a probability of profit. ${reason}`,
  };
}

/** Stable evaluation identity for the same source values and rubric, independent
 * of JSON object field order. Array order remains part of the input identity. */
function evaluationFingerprint(value: unknown) {
  let hash = 2166136261;
  const serialized=JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
  for (const character of serialized) { hash ^= character.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return `${opportunitySpecHash()}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/** Validate persisted shape and arithmetic, not merely a matching version label. */
/** Components traced as missing, withheld or not applicable, by plain name. */
function missingFactorInputs(inputs: ReadonlyArray<{ name: string; value: unknown }>): string[] {
  return inputs.filter(item => item.name.endsWith(':grade') && typeof item.value === 'string').map(item => item.name.slice(0, -6));
}

export function isCurrentOpportunityEvaluation(value: unknown): value is OpportunityEvaluation {
  if (!value || typeof value !== 'object') return false;
  const evaluation = value as OpportunityEvaluation;
  return evaluation.version === OPPORTUNITY_SPEC.version && evaluation.hash === opportunitySpecHash()
    && typeof evaluation.evaluationHash === 'string' && evaluation.evaluationHash.startsWith(evaluation.hash + ':')
    && typeof evaluation.snapshotHash === 'string' && evaluation.snapshotHash.startsWith(evaluation.hash + ':')
    && evaluation.state === 'ranked' && evaluation.rankingEligible === true
    && evaluation.ratingStatus !== undefined && ratingArithmeticValid(evaluation)
    && evaluation.modelInputCoveragePct === evaluation.dataCoveragePct
    && typeof evaluation.ratingNote === 'string' && evaluation.ratingNote.length > 0
    && (evaluation.ratingModel === null || (typeof evaluation.ratingModel === 'string' && evaluation.ratingModel in RATING_MODEL_LABELS))
    && evaluation.factors.every(factor => !!factor.calculation?.rubricId && factor.calculation.inputs.length > 0
      // Catalysts enter the score only with their reviewed-event calculation.
      && factor.excluded === (factor.effectiveWeight === 0)
      && Array.isArray(factor.missingInputs) && factor.missingInputs.every(item => typeof item === 'string')
      // An archived summary keeps the list but not the trace it came from.
      && (!(factor.calculation?.inputs ?? []).some(item => item.name.endsWith(':grade')) || JSON.stringify(factor.missingInputs) === JSON.stringify(missingFactorInputs(factor.calculation?.inputs ?? [])))
      && factor.counted === (factor.id !== 'catalysts' || (factor.calculation.rubricId === 'catalysts-v2-explicit-units' && factor.evidenced)));
}

export function opportunitySnapshotHash(snapshot: Snapshot) { const stable={...snapshot};delete stable.peerReplayCandidates;return evaluationFingerprint(stable); }

/** Publication floor input: of the run's common shares of operating companies
 * whose price was fresh at the cutoff (by its date: market-data rights do not
 * matter here), how many are rated or partial. */
export function releaseRatedShare(rows: ReadonlyArray<{ securityType?: unknown; businessKind?: unknown; ratingStatus?: unknown; price?: unknown; priceAvailableAt?: unknown }>, cutoff: string) {
  let total = 0, scored = 0;
  for (const row of rows) {
    if (row.securityType !== 'common' || row.businessKind !== 'operating') continue;
    if (typeof row.price !== 'number' || !(row.price > 0) || typeof row.priceAvailableAt !== 'string') continue;
    if (marketWeekdayAge(row.priceAvailableAt, cutoff) > OPPORTUNITY_SPEC.quoteFreshnessMarketDays) continue;
    total += 1;
    if (row.ratingStatus === 'rated' || row.ratingStatus === 'partial') scored += 1;
  }
  return { total, scored, share: total ? scored / total : 0 };
}
