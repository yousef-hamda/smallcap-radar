import {CURVES,MODEL_CALIBRATION,RATING_MODELS} from './sector-models';
import {INDUSTRY_GRADES_VERSION,MINIMUM_INDUSTRY_ISSUERS,PEER_SHRINK_ISSUERS} from './industry-grades';
import {opportunityFactorPoints,opportunityPointsTotal,ratingStatusForCoverage} from './rating-status';

/** Single shared contract for the unified opportunity category. */
export const OPPORTUNITY_SPEC = {
  id: 'UNIFIED_OPPORTUNITY',
  version: '2.3.1-market-risk-valuation',
  defaultHorizonMonths: 6,
  inventoryPolicy:'complete-official-files-plus-unconfirmed-tracked-listings',
  supportedExchanges:['Nasdaq','NYSE','NYSE American','NYSE Arca','Cboe BZX','IEX','Texas Stock Exchange'],
  defaultRiskTolerance: 'medium' as const,
  // Include small and micro caps; liquidity is screened independently.
  marketCapMin: 0,
  medianDollarVolume20dMin: 150_000,
  quoteFreshnessMarketDays: 3,
  marketDataFreshnessMarketDays: 3,
  // Evidence coverage is disclosed separately from complete mathematical ranking.
  minimumEvidenceCoverage: 100,
  rankingPolicy: 'all-listings-numeric-grade' as const,
  // The score is the weighted grade of the inputs observed for a listing, out of
  // the inputs obtainable for its kind of company. A missing input lowers data
  // coverage; below the published minimum there is no score at all.
  missingComponentPolicy: 'excluded-and-counted-against-coverage' as const,
  peerGradeShare: 0.5,
  // Peer percentiles are shrunk toward the middle with weight n/(n+k): a rank
  // among few distinct issuers is weak evidence. Groups need 10 issuers.
  peerShrinkIssuers: 10,
  minimumIndustryIssuers: 10,
  // Unusual years: net, FCF and gross margin, cash conversion, revenue growth
  // and the operating-margin change use the lower of the current window and the
  // median of the current window with up to three earlier fiscal years of the
  // same concepts. A windfall cannot carry top grades; a collapse counts fully.
  unusualYearRule: 'min(current, median(current, up to 3 earlier fiscal years))' as const,
  // Less than a year of cash at the current burn caps downside risk at 10 × years.
  runwayDownsideCapYears: 1,
  // Every row of a run (scan list and early list alike) is rated at one cutoff:
  // the latest row clock of the run, saved on its evaluation job and written
  // into each row's asOf (its own acquisition time kept as acquiredAt). Peers
  // count only with evidence available at that cutoff. A live company profile
  // is rated at its own clock and has no industry position.
  evaluationCutoff: 'latest-row-clock-of-run' as const,
  // A run whose rows were captured more than this many days apart is refused:
  // not published, and readers keep the previous list.
  maxRunCaptureSpanDays: 7,
  // In a market-size run (releaseFloorMinimumRows) the same limit applies to
  // the run's price dates (the oldest 5% left out) and to how far its newest
  // price lags the cutoff.
  // A release is published only if at least this share of current common
  // operating companies with a fresh price is rated or partial; otherwise it
  // is refused and readers keep the previous list.
  minReleaseRatedShare: 0.5,
  // The floor and the price-date limit judge a market universe; a run with
  // fewer rows than this is a sample (tests, a quick scan) and is not held to them.
  releaseFloorMinimumRows: 500,
  // Digital assets at or above this share of total assets: no company model
  // fits, so the listing has no score (status insufficient, reason shown).
  assetHoldingShare: 0.5,
  // Partnership common units named as such by the official directory are
  // common equity; SPAC units and blank-check issuers remain not rated.
  partnershipCommonUnitsRated: true,
  tieBreak: 'symbol-ascending' as const,
  requiredRankedFactors: [
    'valuation',
    'catalysts',
    'financialStrength',
    'earningsQuality',
    'competitivePosition',
    'downsideRisk',
    'management',
    'technicalTiming',
  ] as const,
  factors: [
    { id: 'valuation', label: 'السعر مقابل القيمة العادلة', weight: 25 },
    { id: 'catalysts', label: 'محفزات النمو خلال المدة', weight: 20 },
    { id: 'financialStrength', label: 'القوة المالية والسيولة', weight: 15 },
    { id: 'earningsQuality', label: 'جودة الأرباح والتدفق النقدي', weight: 12 },
    { id: 'competitivePosition', label: 'الميزة التنافسية وجودة النشاط', weight: 10 },
    { id: 'downsideRisk', label: 'المخاطر وحماية الجانب السلبي', weight: 10 },
    { id: 'management', label: 'الإدارة والحوكمة وتوافق المصالح', weight: 5 },
    { id: 'technicalTiming', label: 'التشارت وتوقيت الدخول', weight: 3 },
  ] as const,
} as const;

export type OpportunityFactorId = (typeof OPPORTUNITY_SPEC.factors)[number]['id'];
export type OpportunityRiskTolerance = 'low' | 'medium' | 'high';

/** Security types that are a claim on something other than one company's common
 * equity. A company grade would describe a different instrument. */
export const NOT_RATED_SECURITY_TYPES:ReadonlySet<string>=new Set(['warrant','right','unit','preferred','debt','fund']);

/** Version of the rating code itself: SIC classification, metric formulas,
 * peer grading and evidence rules. Raise it with any change to that code that
 * can move a saved grade; it is part of the rubric hash, so a code-only
 * deploy re-evaluates every saved rating instead of keeping stale ones.
 * 3: SIC 6794 rated as operating; point-in-time peer distributions; conflicted
 * ratios out of peer groups; no free cash flow without capex.
 * 4: one evaluation cutoff per run.
 * 5: continuous intrinsic-value grade on market-base assumptions (v4); market
 * risk caps downside risk; thin trading ranks with partial ratings; family
 * calibration (MODEL_CALIBRATION).
 * 6: the market-risk cap also caps valuation. */
export const RUBRIC_CODE_VERSION = 6;

let specHash='';
/** Identity of the whole rubric: weights, model tables, grading curves, the
 * peer-grading constants and the code version. */
export function opportunitySpecHash() {
  if (specHash) return specHash;
  let hash = 2166136261;
  for (const character of JSON.stringify([OPPORTUNITY_SPEC, RATING_MODELS, CURVES, MODEL_CALIBRATION, RUBRIC_CODE_VERSION, INDUSTRY_GRADES_VERSION, MINIMUM_INDUSTRY_ISSUERS, PEER_SHRINK_ISSUERS])) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return specHash = (hash >>> 0).toString(16);
}

type WeightedFactor = { weight: number; counted?: boolean; modelInputCoveragePct: number };
const units = (value: number) => Math.round(value * 100);

/** Share of the obtainable weight that was observed, rounded down so rounding
 * can never lift a listing into a higher status. */
export function opportunityDataCoverage(factors: readonly WeightedFactor[]) {
  const counted = factors.filter(factor => factor.counted), total = counted.reduce((sum, factor) => sum + factor.weight, 0);
  return total ? Math.floor(counted.reduce((sum, factor) => sum + factor.weight * units(factor.modelInputCoveragePct), 0) / total + 1e-9) / 100 : 0;
}

/** Percent of the final score carried by each factor: its spec weight times its
 * observed share. Whole hundredths that always add up to exactly 100. */
export function opportunityEffectiveWeights(factors: readonly WeightedFactor[]): number[] {
  const raw = factors.map(factor => factor.counted ? factor.weight * units(factor.modelInputCoveragePct) : 0), total = raw.reduce((sum, value) => sum + value, 0);
  if (!total) return factors.map(() => 0);
  const exact = raw.map(value => value * 10_000 / total), result = exact.map(Math.floor);
  const order = exact.map((value, index) => ({ index, rest: value - Math.floor(value) })).sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (let left = 10_000 - result.reduce((sum, value) => sum + value, 0), next = 0; left > 0; left -= 1, next += 1) result[order[next].index] += 1;
  return result.map(value => value / 100);
}

/** Points of one factor in hundredths; the score is their exact sum. */
export { opportunityFactorPoints, opportunityPointsTotal } from './rating-status';

/** Recompute a saved rating from its own factors. Screens use this instead of
 * trusting a stored total; it needs no snapshot and no rubric tables. */
export function ratingArithmeticValid(value: { score: number; ratingStatus?: string; ratingLimit?: string; dataCoveragePct?: number; factors: ReadonlyArray<WeightedFactor & { id: string; score: number; points: number; effectiveWeight?: number }> }): boolean {
  const whole = (item: unknown, limit: number): item is number => typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= limit && Math.abs(item * 100 - Math.round(item * 100)) < 1e-6;
  if (!Array.isArray(value.factors) || value.factors.length !== OPPORTUNITY_SPEC.factors.length || !whole(value.score, 100) || !whole(value.dataCoveragePct, 100)) return false;
  if (!value.factors.every((factor, index) => factor.id === OPPORTUNITY_SPEC.factors[index].id && factor.weight === OPPORTUNITY_SPEC.factors[index].weight && typeof factor.counted === 'boolean'
    && whole(factor.score, 10) && whole(factor.points, 100) && whole(factor.modelInputCoveragePct, 100) && whole(factor.effectiveWeight, 100))) return false;
  const scored = value.ratingStatus === 'rated' || value.ratingStatus === 'partial', weights = opportunityEffectiveWeights(value.factors);
  const coverageStatus = ratingStatusForCoverage(value.dataCoveragePct!);
  // Thin trading moves a share with enough data down to partial, never up and
  // never out of the score.
  const statusValid = value.ratingLimit === undefined ? value.ratingStatus === 'not-rated' || value.ratingStatus === coverageStatus
    : value.ratingLimit === 'thin-trading' && value.ratingStatus === 'partial' && coverageStatus !== 'insufficient';
  return statusValid
    && Math.abs(value.dataCoveragePct! - opportunityDataCoverage(value.factors)) < 1e-9
    && value.factors.every((factor, index) => factor.effectiveWeight === weights[index] && factor.points === (scored ? opportunityFactorPoints(factor.score, weights[index]) : 0))
    && value.score === (scored ? opportunityPointsTotal(value.factors) : 0);
}
/** Publication floor; see OPPORTUNITY_SPEC.minReleaseRatedShare. */
export const MIN_RELEASE_RATED_SHARE=OPPORTUNITY_SPEC.minReleaseRatedShare,RELEASE_FLOOR_MINIMUM_ROWS=OPPORTUNITY_SPEC.releaseFloorMinimumRows;
