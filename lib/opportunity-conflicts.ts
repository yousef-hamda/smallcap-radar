import type { Snapshot } from './engine';
import type { OpportunityFactorId } from './opportunity-spec';
import { RATING_MODELS, type MetricId } from './sector-models';

// Source disagreements written by the SEC comparison and snapshot reconciler
// identify a field before the colon. A free-form or unfamiliar disagreement
// cannot be safely localized, so it continues to withhold every model factor.
const DEBT = ['debt','debtTotal','debtCurrent','debtNoncurrent'] as const, CASH_FLOW = ['fcf','ocf','capex'] as const, SHARES = ['dilution','shareCountRatio','shares','priorShares'] as const;
export const METRIC_DEPENDENCIES: Record<MetricId, readonly string[]> = {
  'intrinsic-value-sensitivity': ['price','marketCap','revenue','netIncome',...CASH_FLOW,'shares','priorShares','shareCountRatio'],
  'sales-multiple': ['price','marketCap','revenue','cash',...DEBT],
  'price-sales': ['price','marketCap','revenue'],
  'fcf-yield': ['price','marketCap',...CASH_FLOW],
  'earnings-yield': ['price','marketCap','netIncome'],
  'ffo-yield': ['price','marketCap','netIncome','ocf'],
  'book-yield': ['price','marketCap'],
  'cash-debt': ['cash',...DEBT],
  'fcf-margin': [...CASH_FLOW,'revenue'],
  runway: ['cash',...CASH_FLOW],
  'months-of-cash': ['cash',...CASH_FLOW],
  'profit-margin': ['netIncome','revenue'],
  'cash-conversion': [...CASH_FLOW,'netIncome','revenue'],
  'gross-margin': ['grossMargin','revenue','costOfRevenue'],
  'margin-trend': ['operatingMarginTrend','revenue'],
  growth: ['revenueGrowth','revenue'],
  'burn-trend': ['ocf'],
  'operating-loss': ['revenue','netIncome'],
  roe: ['netIncome'], roa: ['netIncome'], 'equity-assets': [], 'liabilities-assets': [],
  'loans-deposits': [], 'provision-rate': [], 'expense-ratio': ['revenue'], 'interest-coverage': ['netIncome'],
  'ffo-margin': ['netIncome','revenue','ocf'], 'ffo-payout': ['netIncome','ocf'], 'worst-year': ['netIncome'],
  piotroski: ['netIncome','revenue','ocf','costOfRevenue','debtNoncurrent','shares','priorShares'],
  dilution: SHARES,
  'financing-review': ['deathSpiral','cash',...DEBT,...CASH_FLOW,'netIncome','shares','priorShares'],
  'earnings-outcome': ['lastEarningsStatus'],
  'moving-average': ['price','ma30w'], range: ['price','low52w','high52w'], 'trailing-return': ['return12m'],
};
const FACTOR_FIELDS = (() => {
  const fields = new Map<OpportunityFactorId, Set<string>>();
  for (const item of Object.values(RATING_MODELS).flat()) {
    const known = fields.get(item.factor) ?? new Set<string>();
    for (const key of METRIC_DEPENDENCIES[item.metric]) known.add(key);
    fields.set(item.factor, known);
  }
  return fields;
})();
const REPORTED_CONFLICT_FIELDS = new Set([
  'marketCap','revenue','netIncome','fcf','evSales','ocf','capex','shares','priorShares','cash',
  'debtCurrent','debtNoncurrent','debtTotal','costOfRevenue','backlog','contractLiabilities',
]);
const RECONCILED_CONFLICT_FIELDS = new Set(['marketCap','revenue','netIncome','fcf','evSales']);

function conflictField(conflict: string): string | null {
  const separator = conflict.indexOf(': ');
  if (separator <= 0) return null;
  const field = conflict.slice(0, separator);
  const detail = conflict.slice(separator + 2);
  if (REPORTED_CONFLICT_FIELDS.has(field)
    && detail.includes('; same fiscal window/unit/scope; symmetric difference ')
    && detail.endsWith('% > 1%')) return field;
  if (RECONCILED_CONFLICT_FIELDS.has(field)
    && /^اختلاف \d+(?:\.\d+)?% لنفس الفترة بين اللقطتين$/.test(detail)) return field;
  return null;
}

/** True when a known, field-identified conflict touches an input dependency.
 * Unknown formats fail closed and affect any requested set of inputs. */
export function conflictAffectsKeys(conflicts: readonly string[] | undefined, keys: readonly string[]): boolean {
  const relevant = new Set(keys);
  return (conflicts ?? []).some(conflict => {
    const field = typeof conflict === 'string' ? conflictField(conflict) : null;
    return field === null || relevant.has(field);
  });
}

/** Keep raw disagreements in the snapshot for the global decision gate while
 * exposing only dependent disagreements to each numerical model factor. */
export function modelFactorConflicts(snapshot: Snapshot, factor: OpportunityFactorId): string[] {
  const fields = [...(FACTOR_FIELDS.get(factor) ?? [])];
  return (snapshot.sourceConflicts ?? []).filter(conflict => conflictAffectsKeys([conflict], fields));
}
