/** Shared contract between the rating engine, storage ranking and every screen.
 *
 * `score` stays a finite number so storage and arithmetic checks keep working.
 * Only `displayScore` may be shown to a person: a listing without enough data,
 * or one that is not a company share, has no score, and must never read as 0. */
export type RatingStatus = 'rated' | 'partial' | 'insufficient' | 'not-rated';

/** Full standing at or above this share of obtainable model inputs. */
export const FULL_COVERAGE_PCT = 80;
/** Below this share there is no score, only "not enough data". */
export const MINIMUM_COVERAGE_PCT = 60;

export type RatedEvaluation = {
  score: number;
  ratingStatus?: RatingStatus;
  dataCoveragePct?: number;
};

/** Evaluations saved before this contract carry no status and keep their score. */
export function ratingStatusOf(evaluation: RatedEvaluation): RatingStatus {
  return evaluation.ratingStatus ?? 'rated';
}

export function ratingStatusForCoverage(coveragePct: number): Exclude<RatingStatus, 'not-rated'> {
  if (!Number.isFinite(coveragePct) || coveragePct < MINIMUM_COVERAGE_PCT) return 'insufficient';
  return coveragePct < FULL_COVERAGE_PCT ? 'partial' : 'rated';
}

/** Sort key: complete ratings, then partial, then no score, then non-companies. */
export const RATING_TIER: Record<RatingStatus, number> = { rated: 0, partial: 1, insufficient: 2, 'not-rated': 3 };

export function displayScore(evaluation: RatedEvaluation): number | null {
  const status = ratingStatusOf(evaluation);
  return (status === 'rated' || status === 'partial') && Number.isFinite(evaluation.score) ? evaluation.score : null;
}

/** Status tier; a value outside the contract sorts after every known one. */
export function ratingTier(status: unknown): number {
  return typeof status === 'string' && Object.hasOwn(RATING_TIER, status) ? RATING_TIER[status as RatingStatus] : 4;
}

const units = (value: number) => Math.round(value * 100);
/** Points of one factor in hundredths; the score is their exact sum. Shared by
 * the engine and the browser check, so both do the same arithmetic. */
export function opportunityFactorPoints(score: number, effectiveWeight: number) { return Math.round(units(score) * units(effectiveWeight) / 1000) / 100; }
export function opportunityPointsTotal(factors: ReadonlyArray<{ points: number }>) { return factors.reduce((sum, factor) => sum + units(factor.points), 0) / 100; }

export function compareRatings(
  a: { symbol: string; evaluation: RatedEvaluation },
  b: { symbol: string; evaluation: RatedEvaluation },
) {
  return ratingTier(ratingStatusOf(a.evaluation)) - ratingTier(ratingStatusOf(b.evaluation))
    || b.evaluation.score - a.evaluation.score
    || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0);
}
