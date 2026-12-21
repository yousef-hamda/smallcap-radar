import type { EquityCapitalizationReview, Provenance, Snapshot } from './engine';
import type { EarningsPeriod, EarningsQualityAssessment, FinancialStrengthAssessment, SourcedValue } from './opportunity-scoring';
import { REVENUE_TAGS, COST_OF_REVENUE_TAGS, reportedBorrowings,observations,latestInstant,AGGREGATE_BORROWING_TAGS,CURRENT_BORROWING_TAGS,NONCURRENT_BORROWING_TAGS } from './sec';
import { isOpportunityProvenanceValid } from './opportunity-engine';
import { PROVEN_CAPITALIZATION_SOURCE } from './opportunity-thesis';
import { modelFactsSource, relativeChange } from './opportunity-metrics';
import { hasVerifiedShareRatio, reviewShareSplits } from './research';
import { businessKindForSic, sicFromEvidenceTag, type BusinessKind } from './sector-models';
import { commonEquityListing } from './financial-integrity';

type SecRow = { start?: string; end?: string; val?: number; filed?: string; form?: string; accn?: string };
type FactRow = SecRow & { start: string; end: string; val: number; filed: string; form: string; tag: string; unit: string; priority: number };
type PeriodValue = { start: string; end: string; value: number; unit: string; filed: string; concept: string; tag: string; method: 'reported' | 'ytd-difference' | 'annual-less-ytd' };
type MetricId = keyof EarningsPeriod;
type FinancialMetricId = keyof Omit<FinancialStrengthAssessment, 'asOf' | 'industryModel'>;

export type SecIssuerModelClassification = {
  sic: number;
  sicDescription: string;
  industryModel?: 'industrial-operating-company';
  reason: string;
};

/**
 * SEC submissions metadata is the source of the issuer SIC. Only use the
 * generic operating-company solvency model for a validated, non-specialized
 * SIC group. Sector labels supplied by quote vendors are not classification
 * evidence. SIC alone still cannot prove every accounting nuance, so the
 * model remains deliberately unavailable for financials, utilities, real
 * estate, government and unclassified issuers.
 */
/** The SIC evidence every sector model is chosen from, as the scan and the
 * profile both attach it from the issuer's SEC submissions record. */
export function secIndustryEvidence(submissions: unknown, cik: number, availableAt: string, retrievedAt: string): Provenance | null {
  const issuer = classifySecIssuerModel(submissions, cik);
  return issuer ? {
    source: 'SEC EDGAR submissions · issuer SIC classification', url: `https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, periodEnd: availableAt.slice(0, 10),
    availableAt, retrievedAt, tag: `SIC ${issuer.sic}: ${issuer.sicDescription}`, confidence: 'high', rightsStatus: 'unknown',
  } : null;
}

export function classifySecIssuerModel(payload: unknown, expectedCik: number): SecIssuerModelClassification | null {
  if (!payload || typeof payload !== 'object' || !Number.isSafeInteger(expectedCik) || expectedCik <= 0) return null;
  const record = payload as Record<string, unknown>;
  const cik = Number(record.cik);
  const sic = Number(record.sic);
  const sicDescription = typeof record.sicDescription === 'string' ? record.sicDescription.trim() : '';
  if (cik !== expectedCik || !Number.isInteger(sic) || sic <= 0 || sic > 9999 || !sicDescription) return null;
  const specialized = (sic >= 4900 && sic <= 4999)
    || (sic >= 6000 && sic <= 6999 && sic !== 6794)
    || (sic >= 9000 && sic <= 9999);
  return specialized
    ? { sic, sicDescription, reason: 'SEC SIC identifies a specialized or non-operating balance-sheet group; the generic operating-company solvency formula is withheld.' }
    : { sic, sicDescription, industryModel: 'industrial-operating-company', reason: 'SEC SIC is outside the specialized financial, utility, real-estate and government groups excluded from the generic operating-company formula.' };
}

const METRICS: Record<MetricId, readonly string[]> = {
  revenue: REVENUE_TAGS,
  grossProfit: ['GrossProfit', 'GrossProfitLoss'],
  netIncome: ['NetIncomeLoss', 'ProfitLoss'],
  operatingIncome: ['OperatingIncomeLoss', 'OperatingProfitLoss', 'ProfitLossFromOperatingActivities'],
  operatingCashFlow: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations', 'NetCashFlowsFromUsedInOperatingActivities', 'CashFlowsFromUsedInOperatingActivities'],
  capitalExpenditure: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquirePropertyPlantAndEquipmentContinuingOperations', 'PurchaseOfPropertyPlantAndEquipment', 'PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities'],
  stockBasedCompensation: ['ShareBasedCompensation', 'ShareBasedCompensationArrangementByShareBasedPaymentAwardEquityInstrumentsOtherThanOptionsTotalCompensationCostRecognizedInIncomeStatement', 'ExpenseFromSharebasedPaymentTransactionsWithEmployees', 'ExpenseFromSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets', 'ExpenseFromEquitysettledSharebasedPaymentTransactionsInWhichGoodsOrServicesReceivedDidNotQualifyForRecognitionAsAssets'],
};
const REQUIRED_EARNINGS_METRICS: readonly MetricId[] = ['revenue', 'netIncome', 'operatingIncome', 'operatingCashFlow', 'capitalExpenditure', 'stockBasedCompensation'];
const ANNUAL_FORMS = new Set(['10-K', '10-K/A', '20-F', '20-F/A', '40-F', '40-F/A']);
const INTERIM_FORMS = new Set(['10-Q', '10-Q/A', '6-K', '6-K/A']);

export type EarningsDisclosureReview = { score: number; rationale: string; sources: Provenance[] };
export type SecCompanyFactsStatus = 'retrieved' | 'unavailable' | 'empty' | 'invalid';
const MAX_REVENUE_PERIOD_AGE_DAYS = 210;

/** Validate the issuer identity and standard-fact payload before calling SEC data retrieved. */
export function classifySecCompanyFacts(payload: unknown, expectedCik: number): Exclude<SecCompanyFactsStatus, 'unavailable'> {
  if (!Number.isSafeInteger(expectedCik) || expectedCik <= 0 || !payload || typeof payload !== 'object' || Array.isArray(payload)) return 'invalid';
  const record = payload as { cik?: unknown; facts?: unknown };
  const responseCik = typeof record.cik === 'number' && Number.isSafeInteger(record.cik)
    ? record.cik
    : typeof record.cik === 'string' && /^\d{1,10}$/.test(record.cik) ? Number(record.cik) : null;
  if (responseCik !== expectedCik || !record.facts || typeof record.facts !== 'object' || Array.isArray(record.facts)) return 'invalid';
  const facts = record.facts as Record<string, unknown>;
  const hasUsableStandardFacts = ['us-gaap', 'ifrs-full'].some(namespace => {
    const concepts = facts[namespace];
    if (!concepts || typeof concepts !== 'object' || Array.isArray(concepts)) return false;
    return Object.values(concepts).some((concept: any) => concept?.units && typeof concept.units === 'object'
      && Object.values(concept.units).some((rows: any) => Array.isArray(rows)
        && rows.some((row: any) => row && typeof row === 'object' && Number.isFinite(row.val) && validDate(row.end))));
  });
  return hasUsableStandardFacts ? 'retrieved' : 'empty';
}

export type SecEarningsBuild = {
  assessment?: EarningsQualityAssessment;
  coverage: { annualPeriodsFound: number; quarterlyPeriodsFound: number; selectedUnit: string };
  periods: {
    annual: Array<{ start: string; end: string; metrics: Partial<Record<MetricId, SourcedValue>> }>;
    quarterly: Array<{ start: string; end: string; metrics: Partial<Record<MetricId, SourcedValue>> }>;
  };
  missing: string[];
  conflicts: string[];
  limitations: string[];
};

export type SecFinancialStrengthBuild = {
  assessment?: FinancialStrengthAssessment;
  industryModel?: 'industrial-operating-company';
  metrics: Partial<Record<FinancialMetricId, SourcedValue>>;
  missing: string[];
  conflicts: string[];
  limitations: string[];
};

const validDate = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const daysBetween = (start: string, end: string) => (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000;
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function collectRows(payload: any, tags: readonly string[], unit: string, asOf: string): FactRow[] {
  const rows: FactRow[] = [];
  for (const [priority, tag] of tags.entries()) {
    for (const namespace of ['us-gaap', 'ifrs-full']) {
      const facts = payload?.facts?.[namespace]?.[tag]?.units?.[unit];
      if (!Array.isArray(facts)) continue;
      for (const row of facts as SecRow[]) {
        if (!validDate(row.start) || !validDate(row.end) || !validDate(row.filed)
          || !Number.isFinite(row.val) || !row.form || !row.accn
          || Date.parse(row.end!) > Date.parse(asOf) || Date.parse(`${row.filed}T23:59:59Z`) > Date.parse(asOf)
          || Date.parse(row.start!) > Date.parse(row.end!)) continue;
        rows.push({ ...row, start: row.start!, end: row.end!, val: row.val!, filed: row.filed!, form: row.form!, tag, unit, priority });
      }
    }
  }
  return rows;
}

function deduplicate(rows: FactRow[], conflicts: string[], metric: MetricId): FactRow[] {
  const selected = new Map<string, FactRow>();
  for (const row of rows) {
    const key = `${row.tag}|${row.start}|${row.end}|${row.form}`;
    const previous = selected.get(key);
    if (!previous || row.filed > previous.filed || (row.filed === previous.filed && (row.accn ?? '') > (previous.accn ?? ''))) selected.set(key, row);
    else if (row.filed === previous.filed && row.accn === previous.accn && row.val !== previous.val) conflicts.push(`${metric}: conflicting values in accession ${row.accn} for ${row.start}..${row.end}`);
  }
  return [...selected.values()];
}

function metricPeriods(raw: FactRow[], conflicts: string[], metric: MetricId): PeriodValue[] {
  const rows = deduplicate(raw, conflicts, metric);
  const periods: PeriodValue[] = [];
  const add = (period: PeriodValue) => {
    if (daysBetween(period.start, period.end) >= 55 && daysBetween(period.start, period.end) <= 400) periods.push(period);
  };

  for (const row of rows) {
    const duration = daysBetween(row.start, row.end);
    if (ANNUAL_FORMS.has(row.form) && duration >= 300 && duration <= 400) {
      add({ start: row.start, end: row.end, value: row.val, unit: row.unit, filed: row.filed, concept: row.tag, tag: `${row.tag}:${row.accn}`, method: 'reported' });
    } else if (INTERIM_FORMS.has(row.form) && duration >= 55 && duration <= 120) {
      add({ start: row.start, end: row.end, value: row.val, unit: row.unit, filed: row.filed, concept: row.tag, tag: `${row.tag}:${row.accn}`, method: 'reported' });
    }
  }

  // Interim cash-flow and some income-statement facts are year-to-date. Convert
  // each cumulative report into a standalone quarter only against the same
  // concept, unit, fiscal-year start, and prior-period family.
  const cumulative = rows.filter(row => INTERIM_FORMS.has(row.form) && daysBetween(row.start, row.end) > 120 && daysBetween(row.start, row.end) < 330);
  const yearToDate = rows.filter(row => INTERIM_FORMS.has(row.form) && daysBetween(row.start, row.end) >= 55 && daysBetween(row.start, row.end) < 330);
  for (const current of cumulative) {
    const prior = yearToDate.filter(row => row.tag === current.tag && row.unit === current.unit && row.start === current.start && row.end < current.end)
      .sort((a, b) => b.end.localeCompare(a.end) || b.filed.localeCompare(a.filed))[0];
    if (!prior) continue;
    const start = nextDay(prior.end);
    const duration = daysBetween(start, current.end);
    if (duration < 55 || duration > 120) continue;
    add({ start, end: current.end, value: current.val - prior.val, unit: current.unit, filed: current.filed > prior.filed ? current.filed : prior.filed, concept: current.tag, tag: `${current.tag}:${current.accn} minus ${prior.tag}:${prior.accn}`, method: 'ytd-difference' });
  }

  // Fiscal Q4 may only appear in the annual report. Derive it from the annual
  // total less the latest same-tag, same-unit, same-fiscal-year nine-month fact.
  const annualRows = rows.filter(row => ANNUAL_FORMS.has(row.form) && daysBetween(row.start, row.end) >= 300 && daysBetween(row.start, row.end) <= 400);
  for (const annual of annualRows) {
    const ytd = rows.filter(row => INTERIM_FORMS.has(row.form) && row.tag === annual.tag && row.unit === annual.unit && row.start === annual.start
      && row.end < annual.end && daysBetween(row.start, row.end) >= 200 && daysBetween(row.start, row.end) < 330)
      .sort((a, b) => b.end.localeCompare(a.end) || b.filed.localeCompare(a.filed))[0];
    if (!ytd) continue;
    const start = nextDay(ytd.end);
    const duration = daysBetween(start, annual.end);
    if (duration < 55 || duration > 120) continue;
    add({ start, end: annual.end, value: annual.val - ytd.val, unit: annual.unit, filed: annual.filed > ytd.filed ? annual.filed : ytd.filed, concept: annual.tag, tag: `${annual.tag}:${annual.accn} minus ${ytd.tag}:${ytd.accn}`, method: 'annual-less-ytd' });
  }

  return periods.sort((a, b) => a.end.localeCompare(b.end) || a.start.localeCompare(b.start)
    || a.filed.localeCompare(b.filed) || (a.method === 'reported' ? 1 : 0) - (b.method === 'reported' ? 1 : 0));
}

function selectPeriods(rows: PeriodValue[], isAnnual: boolean, limit: number, preferredConcepts: readonly string[] = []) {
  const selected = new Map<string, PeriodValue>();
  for (const row of rows.filter(period => (daysBetween(period.start, period.end) >= 300) === isAnnual)) {
    const key = `${row.start}/${row.end}`;
    const previous = selected.get(key);
    const priority=(period:PeriodValue)=>{const index=preferredConcepts.indexOf(period.concept);return index<0?Number.MAX_SAFE_INTEGER:index;};
    if (!previous || priority(row)<priority(previous) || (priority(row)===priority(previous)&&(row.filed > previous.filed || (row.filed === previous.filed && row.method === 'reported' && previous.method !== 'reported')))) selected.set(key, row);
  }
  return [...selected.values()].sort((a, b) => a.end.localeCompare(b.end)).slice(-limit);
}

function periodsAreContiguous(periods: Array<Pick<PeriodValue, 'start' | 'end'>>) {
  return periods.every((period, index) => index === 0
    || Math.abs(daysBetween(nextDay(periods[index - 1].end), period.start)) <= 3);
}

function toSourcedValue(metric: MetricId, period: PeriodValue, cik: number, retrievedAt: string): SourcedValue {
  const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`;
  return {
    value: period.value,
    unit: period.unit,
    source: {
      source: `SEC Company Facts · ${period.method} · ${metric}`,
      url,
      periodStart: period.start,
      periodEnd: period.end,
      availableAt: `${period.filed}T23:59:59Z`,
      retrievedAt,
      rightsStatus: 'redistribution-permitted',
      currency: period.unit,
      scope: /ContinuingOperations/.test(period.concept)?'continuing-operations':'consolidated',
      tag: period.tag,
      confidence: 'high',
    },
  };
}

const CASH_TAGS = ['CashAndCashEquivalentsAtCarryingValue', 'CashAndCashEquivalents'] as const;
// IFRS Company Facts coverage uses a different split from US-GAAP. Keep the
// aliases mutually exclusive at selection time (instantValue chooses one
// reported concept); never add broad `Borrowings` totals to their components.
const CURRENT_DEBT_TAGS = CURRENT_BORROWING_TAGS;
const NONCURRENT_DEBT_TAGS = [
  'LongTermDebtNoncurrent', 'BorrowingsNoncurrent', 'LongtermBorrowings',
  'NoncurrentPortionOfOtherNoncurrentBorrowings',
  'NoncurrentPortionOfNoncurrentSecuredBankLoansReceived',
] as const;
// This is the rolling-year-two fact, not the fiscal year-two maturity fact.
// FASB distinguishes the schedules and their tags: https://xbrl.fasb.org/resources/taxonomyfaq.pdf
const YEAR_TWO_MATURITY_TAGS = ['LongTermDebtMaturitiesRepaymentsOfPrincipalInYearTwo'] as const;
// Prefer explicit borrowing interest; FinanceCosts can include fees and other
// financing components. Evaluate one concept series at a time so issuers that
// report both a specific line and an aggregate do not create duplicate quarters.
const INTEREST_TAGS = ['InterestExpenseNonoperating', 'InterestAndDebtExpense', 'InterestExpenseDebt', 'InterestExpense', 'InterestExpenseOnBorrowings', 'FinanceCosts'] as const;

function instantValue(payload: any, tags: readonly string[], unit: string, asOf: string, cik: number, retrievedAt: string): SourcedValue | undefined {
  const candidates: Array<{ row: any; priority: number; tag: string }> = [];
  for (const [priority, tag] of tags.entries()) for (const namespace of ['us-gaap', 'ifrs-full']) {
    const rows = payload?.facts?.[namespace]?.[tag]?.units?.[unit];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row?.start || !validDate(row?.end) || !validDate(row?.filed) || !Number.isFinite(row?.val)
        || Date.parse(row.end) > Date.parse(asOf) || Date.parse(`${row.filed}T23:59:59Z`) > Date.parse(asOf)) continue;
      candidates.push({ row, priority, tag });
    }
  }
  const selected = candidates.sort((a, b) => b.row.end.localeCompare(a.row.end) || b.row.filed.localeCompare(a.row.filed) || a.priority - b.priority)[0];
  if (!selected) return;
  const fact = selected.row;
  return {
    value: fact.val,
    unit,
    source: {
      source: `SEC Company Facts · ${selected.tag}`,
      url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`,
      periodEnd: fact.end,
      availableAt: `${fact.filed}T23:59:59Z`,
      retrievedAt,
      currency: unit,
      rightsStatus: 'redistribution-permitted',
      tag: selected.tag,
      confidence: 'high',
    },
  };
}

function derivedSourcedValue(value: number, unit: string, source: string, tag: string, inputs: SourcedValue[]): SourcedValue {
  const latest = (field: 'availableAt' | 'retrievedAt') => inputs.map(item => item.source[field]).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1)!;
  return {
    value,
    unit,
    source: {
      source,
      dependencies: inputs.map(item => item.source),
      url: inputs[0].source.url,
      periodStart: inputs.map(item => item.source.periodStart).filter((date): date is string => !!date).sort()[0],
      periodEnd: inputs.map(item => item.source.periodEnd).sort().at(-1)!,
      availableAt: latest('availableAt'),
      retrievedAt: latest('retrievedAt'),
      currency: unit,
      scope: new Set(inputs.map(item=>item.source.scope??'consolidated')).size===1?(inputs[0].source.scope??'consolidated'):'mixed-scopes',
      rightsStatus: 'redistribution-permitted',
      tag,
      confidence: 'high',
    },
  };
}

/** Assemble only standard SEC facts that are period- and currency-comparable. */
export function buildSecFinancialStrengthInputs(
  cik: number,
  payload: unknown,
  asOf: string,
  retrievedAt: string,
  earnings: SecEarningsBuild,
  industryModel?: 'industrial-operating-company',
): SecFinancialStrengthBuild {
  const empty: SecFinancialStrengthBuild = { metrics: {}, missing: [], conflicts: [], limitations: [], };
  if (!Number.isSafeInteger(cik) || cik <= 0 || classifySecCompanyFacts(payload, cik) !== 'retrieved'
    || !Number.isFinite(Date.parse(asOf)) || !Number.isFinite(Date.parse(retrievedAt)) || Date.parse(retrievedAt) > Date.parse(asOf)) {
    return { ...empty, missing: ['A validated issuer-matched SEC Company Facts payload and valid retrieval/as-of timestamps are required.'] };
  }
  const record = payload as any;
  const unit = earnings.coverage.selectedUnit;
  const metrics: SecFinancialStrengthBuild['metrics'] = {};
  const missing: string[] = [];
  const cash = instantValue(record, CASH_TAGS, unit, asOf, cik, retrievedAt);
  const currentDebt = instantValue(record, CURRENT_DEBT_TAGS, unit, asOf, cik, retrievedAt);
  const shortTermDebt=instantValue(record,['ShortTermBorrowings'],unit,asOf,cik,retrievedAt);
  const noncurrentDebt = instantValue(record, NONCURRENT_DEBT_TAGS, unit, asOf, cik, retrievedAt);
  const yearTwoMaturities = instantValue(record, YEAR_TWO_MATURITY_TAGS, unit, asOf, cik, retrievedAt);
  for (const [name, value] of [['unrestricted cash', cash], ['current debt', currentDebt], ['noncurrent debt', noncurrentDebt], ['year-two debt maturities', yearTwoMaturities]] as const) {
    if (!value) missing.push(`${name}: no standard ${unit} Company Facts value`);
  }
  if (cash) metrics.unrestrictedCash = cash;
  if(currentDebt&&noncurrentDebt&&currentDebt.source.periodEnd!==noncurrentDebt.source.periodEnd)missing.push('total debt: current and noncurrent balances end on different dates');
  const borrowing = reportedBorrowings(record.facts,asOf,unit);
  if (borrowing) {
    const sources=borrowing.components.map(item=>({ value:item.val, unit,
      source:{ source:`SEC Company Facts · ${item.tag}`, url:`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10,'0')}.json`,
        periodEnd:item.end,availableAt:`${item.filed}T23:59:59Z`,retrievedAt,currency:unit,rightsStatus:'redistribution-permitted' as const,
        accession:item.accn,tag:item.tag,confidence:'high' as const } }));
    metrics.totalDebt=derivedSourcedValue(borrowing.val,unit,'SEC reported borrowings',borrowing.method,sources);
    metrics.totalDebt.source.metricScope=borrowing.scope;
  }else missing.push('total debt: supported aggregate or complete non-overlapping components are unavailable or inconsistent; incomplete components are not a substitute');
  const broadCurrent=currentDebt&&['BorrowingsCurrent','CurrentBorrowingsAndCurrentPortionOfNoncurrentBorrowings'].includes(currentDebt.source.tag??'');
  const currentPrincipal=broadCurrent?currentDebt:currentDebt&&shortTermDebt&&currentDebt.value>=0&&shortTermDebt.value>=0
    &&currentDebt.source.periodEnd===shortTermDebt.source.periodEnd?derivedSourcedValue(currentDebt.value+shortTermDebt.value,unit,'SEC complete current principal',`${currentDebt.source.tag} + ${shortTermDebt.source.tag}`,[currentDebt,shortTermDebt]):undefined;
  if (currentPrincipal && yearTwoMaturities) {
    if (currentPrincipal.source.periodEnd !== yearTwoMaturities.source.periodEnd) missing.push('24-month maturities: current debt and year-two maturity facts end on different dates');
    else {metrics.debtDueWithin24Months = derivedSourcedValue(currentPrincipal.value + yearTwoMaturities.value, unit, 'SEC Company Facts · complete current debt + year-two principal maturities', `${currentPrincipal.source.tag} + ${yearTwoMaturities.source.tag}`, [currentPrincipal, yearTwoMaturities]);metrics.debtDueWithin24Months.source.metricScope='complete-current-principal-plus-rolling-year-two';}
  }else if(currentDebt&&yearTwoMaturities)missing.push('24-month maturities: full current principal requires broad current borrowings or disclosed aligned short-term borrowing plus current long-term principal; absent short-term debt is not zero');

  const recentQuarters = [...earnings.periods.quarterly].sort((a, b) => a.end.localeCompare(b.end)).slice(-4);
  if (recentQuarters.length !== 4 || !periodsAreContiguous(recentQuarters)) {
    missing.push(`TTM cash flow and operating income: only ${recentQuarters.length}/4 consecutive standalone quarters`);
  } else {
    const keys = ['operatingCashFlow', 'capitalExpenditure', 'operatingIncome'] as const;
    const complete = keys.every(key => recentQuarters.every(period => !!period.metrics[key] && period.metrics[key]!.unit === unit));
    if (!complete) missing.push('TTM cash flow or operating income: one or more aligned quarterly values are unavailable in the issuer reporting currency');
    else {
      const sources = (key: typeof keys[number]) => recentQuarters.map(period => period.metrics[key]!);
      const cashFlow = sources('operatingCashFlow');
      const capex = sources('capitalExpenditure');
      const operating = sources('operatingIncome');
      const fcfDeps = [...cashFlow, ...capex];
      metrics.freeCashFlowTtm = derivedSourcedValue(cashFlow.reduce((sum, item) => sum + item.value, 0) - capex.reduce((sum, item) => sum + Math.abs(item.value), 0), unit, 'SEC Company Facts · trailing four completed quarters', 'TTM operating cash flow − absolute TTM capital expenditure', fcfDeps);
      metrics.operatingIncomeTtm = derivedSourcedValue(operating.reduce((sum, item) => sum + item.value, 0), unit, 'SEC Company Facts · trailing four completed quarters', 'TTM operating income', operating);
    }
  }

  const interestSeries = INTEREST_TAGS.map(tag => selectPeriods(metricPeriods(collectRows(record, [tag], unit, asOf), [], 'operatingIncome')
    .filter(period => daysBetween(period.start, period.end) >= 55 && daysBetween(period.start, period.end) <= 120),false,4,[tag]));
  const recentInterest = interestSeries.find(series => series.length === 4 && periodsAreContiguous(series)
    &&recentQuarters.length===4&&series.every((period,index)=>period.start===recentQuarters[index].start&&period.end===recentQuarters[index].end)) ?? [];
  if (recentInterest.length !== 4) {
    missing.push(`TTM interest expense: only ${recentInterest.length}/4 consecutive standalone quarters under a supported standard concept`);
  } else if (recentInterest.some(period => period.value < 0)) missing.push('TTM interest expense: a selected expense fact is negative and requires filing-level interpretation');
  else {
      const values = recentInterest.map(period => ({ value: period.value, unit: period.unit, source: {
        source: `SEC Company Facts · ${period.method} · interest expense`, url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`,
        periodStart: period.start, periodEnd: period.end, availableAt: `${period.filed}T23:59:59Z`, retrievedAt, currency: unit, rightsStatus: 'redistribution-permitted' as const, tag: period.tag, confidence: 'high' as const,
      } }));
      metrics.interestExpenseTtm = derivedSourcedValue(values.reduce((sum, item) => sum + item.value, 0), unit, 'SEC Company Facts · trailing four completed quarters', `TTM interest expense · ${recentInterest[0].concept}`, values);
  }

  const balanceDates = [metrics.unrestrictedCash, metrics.totalDebt, metrics.debtDueWithin24Months].filter((value): value is SourcedValue => !!value).map(value => value.source.periodEnd);
  if (new Set(balanceDates).size > 1) missing.push('Balance-sheet inputs do not share one reporting date; reconcile before scoring.');
  const limitations = [
    'Debt totals cover supported standard current/noncurrent borrowings; custom-tagged loans, leases, factoring and covenant terms are not inferred.',
    'The rolling year-two maturity concept is not broadly populated; fiscal-year maturity schedules are not interchangeable with rolling schedules. Missing disclosures require filing-level review and keep this factor unscored.',
    'SEC Company Facts standard concepts do not guarantee unrestricted-cash classification or complete foreign-filer coverage.',
    'The solvency formula is not suitable for banks, insurers, REITs, utilities, or issuers without a verified operating-company model classification.',
  ];
  const upstreamConflicts = (earnings.conflicts ?? []).filter(conflict => /\b(operatingCashFlow|capitalExpenditure|operatingIncome)\b/.test(conflict));
  if(!borrowing){
    const pick=(tags:string[])=>latestInstant(observations(record.facts,tags,unit),asOf);
    const aggregate=pick(AGGREGATE_BORROWING_TAGS),parts=[pick(CURRENT_BORROWING_TAGS),pick(NONCURRENT_BORROWING_TAGS)].filter(item=>item&&aggregate&&item.end===aggregate.end);
    if(aggregate&&parts.length&&((aggregate.val<0)||parts.some(item=>item!.val<0||item!.val>aggregate.val+Math.max(.01,Math.abs(aggregate.val)*.01))
      ||(parts.length===2&&['Borrowings','DebtAndCapitalLeaseObligations'].includes(aggregate.tag??'')&&parts.reduce((sum,item)=>sum+item!.val,0)>aggregate.val+Math.max(.01,Math.abs(aggregate.val)*.01))))
      upstreamConflicts.push('totalDebt: reported aggregate contradicts contemporaneous components; filing-level reconciliation is required');
  }
  const ids: FinancialMetricId[] = ['unrestrictedCash', 'totalDebt', 'freeCashFlowTtm', 'operatingIncomeTtm', 'interestExpenseTtm', 'debtDueWithin24Months'];
  if (industryModel !== 'industrial-operating-company') missing.push('industry model: a sourced operating-company classification is required; financial institutions, REITs and other specialized balance sheets need a separate formula');
  const complete = industryModel === 'industrial-operating-company' && upstreamConflicts.length === 0 && ids.every(id => !!metrics[id]) && new Set(balanceDates).size === 1 && unit === 'USD'
    && ids.every(id => Date.parse(asOf) - Date.parse(metrics[id]!.source.periodEnd) <= 400 * 86_400_000)
    && ids.every(id => isOpportunityProvenanceValid(metrics[id]!.source, asOf));
  if (unit !== 'USD') missing.push(`financial-strength scoring: reported currency ${unit} has no audited conversion to USD`);
  const assessment = complete ? { industryModel, asOf,
    unrestrictedCash: metrics.unrestrictedCash!, totalDebt: metrics.totalDebt!, freeCashFlowTtm: metrics.freeCashFlowTtm!,
    operatingIncomeTtm: metrics.operatingIncomeTtm!, interestExpenseTtm: metrics.interestExpenseTtm!, debtDueWithin24Months: metrics.debtDueWithin24Months!,
  } : undefined;
  return { ...(assessment ? { assessment } : {}), ...(industryModel ? { industryModel } : {}), metrics, missing: [...new Set(missing)], conflicts: upstreamConflicts, limitations };
}

/**
 * Assemble the exact annual and standalone-quarter series needed by the
 * earnings-quality rubric. YTD flows are differenced only within the same XBRL
 * concept/currency/fiscal-year start. Unsupported or custom-only facts remain
 * missing; this adapter never fills gaps with estimates.
 */
export function buildSecEarningsQualityAssessment(
  cik: number,
  payload: unknown,
  asOf: string,
  retrievedAt: string,
  reviews?: { gaapNonGaapBridgeReview: EarningsDisclosureReview; oneOffsReview: EarningsDisclosureReview },
): SecEarningsBuild {
  if (!Number.isSafeInteger(cik) || cik <= 0 || typeof asOf !== 'string' || !Number.isFinite(Date.parse(asOf))
    || !validDate(asOf.slice(0, 10)) || !Number.isFinite(Date.parse(retrievedAt)) || Date.parse(retrievedAt) > Date.parse(asOf)) {
    return { coverage: { annualPeriodsFound: 0, quarterlyPeriodsFound: 0, selectedUnit: 'USD' }, periods: { annual: [], quarterly: [] }, missing: ['valid CIK and as-of/retrieval dates'], conflicts: [], limitations: [] };
  }
  const identity = classifySecCompanyFacts(payload, cik);
  if (identity !== 'retrieved') {
    const missing = identity === 'empty'
      ? ['SEC Company Facts contains no standard us-gaap/ifrs-full facts.']
      : ['SEC Company Facts identity/schema does not match the requested issuer CIK.'];
    return {
      coverage: { annualPeriodsFound: 0, quarterlyPeriodsFound: 0, selectedUnit: 'USD' },
      periods: { annual: [], quarterly: [] },
      missing,
      conflicts: identity === 'invalid' ? ['SEC payload CIK or facts namespace failed issuer identity validation.'] : [],
      limitations: ['No facts are parsed until response identity matches the requested CIK and a standard taxonomy is present.'],
    };
  }
  const record = payload as any;
  const currencyCandidates = new Map<string, {annual:number;quarterly:number;latestEnd:string}>();
  const asOfMillis = Date.parse(asOf);
  for (const namespace of ['us-gaap', 'ifrs-full']) for (const tag of REVENUE_TAGS) {
    const unitFacts = record?.facts?.[namespace]?.[tag]?.units;
    if (!unitFacts || typeof unitFacts !== 'object') continue;
    for (const [unit, rows] of Object.entries(unitFacts)) {
      if (!/^[A-Z]{3}$/.test(unit) || !Array.isArray(rows)) continue;
      if(!(rows as SecRow[]).some(row=>validDate(row.end)&&validDate(row.filed)&&Date.parse(`${row.end}T23:59:59Z`)<=asOfMillis&&Date.parse(`${row.filed}T23:59:59Z`)<=asOfMillis))continue;
      const periods=metricPeriods(collectRows(record,REVENUE_TAGS,unit,asOf),[],'revenue');
      const annual=selectPeriods(periods,true,3,REVENUE_TAGS),quarterly=selectPeriods(periods,false,8,REVENUE_TAGS),latestEnd=periods.at(-1)?.end??'';
      const previous=currencyCandidates.get(unit);
      const candidate={annual:annual.length,quarterly:quarterly.length,latestEnd};
      if(!previous||candidate.latestEnd>previous.latestEnd||(candidate.latestEnd===previous.latestEnd&&candidate.annual+candidate.quarterly>previous.annual+previous.quarterly))currencyCandidates.set(unit,candidate);
    }
  }
  // Pick the freshest valid revenue reporting currency, not simply the first
  // currency ever used. A historical USD series must not hide newer EUR
  // reporting. Coverage breaks recency ties; prefer USD only when both series
  // end in the same period and provide equal coverage. Non-USD remains visible
  // but cannot enter the USD-denominated score without a sourced conversion.
  const selectedUnit=[...currencyCandidates.entries()].sort((a,b)=>b[1].latestEnd.localeCompare(a[1].latestEnd)
    ||(b[1].annual+b[1].quarterly)-(a[1].annual+a[1].quarterly)
    ||Number(b[0]==='USD')-Number(a[0]==='USD')||a[0].localeCompare(b[0]))[0]?.[0]??'USD';
  const conflicts: string[] = [];
  const series = Object.fromEntries((Object.keys(METRICS) as MetricId[]).map(metric => [metric,
    metricPeriods(collectRows(record, METRICS[metric], selectedUnit, asOf), conflicts, metric),
  ])) as Record<MetricId, PeriodValue[]>;
  const annualAnchors = selectPeriods(series.revenue, true, 3, METRICS.revenue);
  const quarterlyAnchors = selectPeriods(series.revenue, false, 8, METRICS.revenue);
  const missing: string[] = [];
  if (annualAnchors.length < 3) missing.push(`revenue: only ${annualAnchors.length}/3 annual periods`);
  if (quarterlyAnchors.length < 8) missing.push(`revenue: only ${quarterlyAnchors.length}/8 standalone quarters`);
  const annualPeriodsContiguous = periodsAreContiguous(annualAnchors);
  const quarterlyPeriodsContiguous = periodsAreContiguous(quarterlyAnchors);
  if (annualAnchors.length === 3 && !annualPeriodsContiguous) missing.push('revenue: annual period history contains a gap or fiscal-period transition requiring review');
  if (quarterlyAnchors.length === 8 && !quarterlyPeriodsContiguous) missing.push('revenue: eight selected quarterly periods are not consecutive');
  const latestRevenuePeriod = [...annualAnchors, ...quarterlyAnchors].sort((a, b) => b.end.localeCompare(a.end))[0];
  const latestPeriodAgeDays = latestRevenuePeriod ? daysBetween(latestRevenuePeriod.end, asOf.slice(0, 10)) : Infinity;
  if (latestRevenuePeriod && latestPeriodAgeDays > MAX_REVENUE_PERIOD_AGE_DAYS) {
    missing.push(`revenue: latest reported period is stale (${Math.floor(latestPeriodAgeDays)} days old; maximum ${MAX_REVENUE_PERIOD_AGE_DAYS} days)`);
  }

  const assemble = (anchors: PeriodValue[], label: 'annual' | 'quarterly') => anchors.map(anchor => {
    const period = {} as EarningsPeriod;
    for (const metric of Object.keys(METRICS) as MetricId[]) {
      const matches = series[metric].filter(item => item.start === anchor.start && item.end === anchor.end && item.unit === selectedUnit);
      const concepts = new Map<string, PeriodValue>();
      for(const match of matches){
        const previous=concepts.get(match.concept);
        if(!previous||match.filed>previous.filed||(match.filed===previous.filed&&match.method==='reported'&&previous.method!=='reported'))concepts.set(match.concept,match);
      }
      const alternatives=[...concepts.values()].sort((a,b)=>{
        const priority=(period:PeriodValue)=>{const index=METRICS[metric].indexOf(period.concept);return index<0?Number.MAX_SAFE_INTEGER:index;};
        return priority(a)-priority(b)||b.filed.localeCompare(a.filed)||(a.method==='reported'?-1:0)-(b.method==='reported'?-1:0);
      });
      const exact = alternatives[0];
      if(alternatives.length>1){
        // Total operations and continuing operations are explicitly distinct
        // scopes, so different reported values do not contradict one another.
        const scope=(item:PeriodValue)=>/ContinuingOperations/.test(item.concept)?'continuing-operations':'total-operations';
        const comparable=alternatives.filter(item=>scope(item)===scope(exact));
        const values=comparable.map(item=>item.value),spread=Math.max(...values)-Math.min(...values),tolerance=Math.max(1,Math.max(...values.map(Math.abs))*1e-6);
        if(spread>tolerance)conflicts.push(`${label} ${anchor.start}..${anchor.end}: competing ${metric} concepts report different values (${comparable.map(item=>`${item.concept}=${item.value}`).join(', ')})`);
      }
      if (!exact) { missing.push(`${label} ${anchor.start}..${anchor.end}: ${metric}`); continue; }
      period[metric] = toSourcedValue(metric, exact, cik, retrievedAt);
    }
    return { anchor, period, metrics: period as Partial<Record<MetricId, SourcedValue>> };
  });
  const annual = assemble(annualAnchors, 'annual');
  const quarterly = assemble(quarterlyAnchors, 'quarterly');
  for (const metric of Object.keys(METRICS) as MetricId[]) {
    const selected = [...annual.map(item => item.period[metric]), ...quarterly.map(item => item.period[metric])].filter((value): value is SourcedValue => !!value);
    const concepts = new Set(selected.map(value => value.source.tag?.split(':')[0]));
    if (concepts.size > 1) conflicts.push(`${metric}: XBRL concept changes across the selected periods; concept comparability needs a filing-level review`);
  }
  const periodComplete = [...annual, ...quarterly].every(item => REQUIRED_EARNINGS_METRICS.every(metric => !!item.period[metric]));
  if (selectedUnit !== 'USD') missing.push(`currency ${selectedUnit} is not converted to USD; cross-currency scoring is withheld`);
  if (!reviews) missing.push('GAAP/non-GAAP adjustment review and one-off review are required');
  const reviewIsValid = (review?: EarningsDisclosureReview) => !!review && Number.isInteger(review.score) && review.score >= 0 && review.score <= 10
    && !!review.rationale?.trim() && !!review.sources?.length && review.sources.every(source => isOpportunityProvenanceValid(source, asOf));
  const reviewComplete = !!reviews && reviewIsValid(reviews.gaapNonGaapBridgeReview) && reviewIsValid(reviews.oneOffsReview);
  const ready = latestPeriodAgeDays <= MAX_REVENUE_PERIOD_AGE_DAYS && annual.length === 3 && annualPeriodsContiguous && quarterly.length === 8 && quarterlyPeriodsContiguous
    && periodComplete && selectedUnit === 'USD' && reviewComplete && conflicts.length === 0;
  const limitations = [
    'Company Facts omits custom taxonomy concepts; missing SBC or operating-income tags require filing-level XBRL/manual follow-up.',
    'This series uses standard facts and reported accessions; it does not review footnotes, non-GAAP bridges, segment economics, or one-off classification.',
    'Annual and quarterly datasets are separate windows and overlap by design; do not add the two arrays together.',
  ];
  return {
    ...(ready ? { assessment: {
      asOf,
      annual: annual.map(item => item.period),
      quarterly: quarterly.map(item => item.period),
      gaapNonGaapBridgeReview: reviews!.gaapNonGaapBridgeReview,
      oneOffsReview: reviews!.oneOffsReview,
    } } : {}),
    coverage: { annualPeriodsFound: annual.length, quarterlyPeriodsFound: quarterly.length, selectedUnit },
    periods: {
      annual: annual.map(item => ({ start: item.anchor.start, end: item.anchor.end, metrics: item.metrics })),
      quarterly: quarterly.map(item => ({ start: item.anchor.start, end: item.anchor.end, metrics: item.metrics })),
    },
    missing: [...new Set(missing)],
    conflicts: [...new Set(conflicts)],
    limitations,
  };
}

// ---------------------------------------------------------------------------
// Compact, period-aligned facts for the sector rating models.

const DEPRECIATION_TAGS = ['DepreciationDepletionAndAmortization', 'DepreciationAndAmortization', 'DepreciationAmortizationAndAccretionNet', 'Depreciation', 'DepreciationAndAmortisationExpense'];
const FLOW_TAGS = {
  netIncome: ['NetIncomeLoss', 'ProfitLoss', 'NetIncomeLossAvailableToCommonStockholdersBasic', 'ProfitLossAttributableToOwnersOfParent'],
  operatingIncome: METRICS.operatingIncome,
  pretaxIncome: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments', 'ProfitLossBeforeTax'],
  grossProfit: METRICS.grossProfit,
  costOfRevenue: [...COST_OF_REVENUE_TAGS, 'CostOfSales'],
  operatingCashFlow: METRICS.operatingCashFlow,
  interestExpense: [...INTEREST_TAGS, 'InterestExpenseOperating'],
  depreciation: DEPRECIATION_TAGS,
  saleGains: ['GainLossOnSaleOfProperties', 'GainsLossesOnSalesOfInvestmentRealEstate', 'GainLossOnDispositionOfRealEstateDiscontinuedOperations', 'GainLossOnSaleOfPropertyPlantEquipment', 'GainLossOnDispositionOfAssets1', 'GainLossOnDispositionOfAssets'],
  dividends: ['PaymentsOfDividendsCommonStock', 'PaymentsOfDividends', 'PaymentsOfOrdinaryDividends', 'DividendsPaidClassifiedAsFinancingActivities'],
  netInterestIncome: ['InterestIncomeExpenseNet'],
  noninterestIncome: ['NoninterestIncome'],
  provision: ['ProvisionForLoanLeaseAndOtherLosses', 'ProvisionForLoanAndLeaseLosses', 'FinancingReceivableCreditLossExpenseReversal', 'FinancingReceivableExcludingAccruedInterestCreditLossExpenseReversal', 'ProvisionForLoanLossesExpensed', 'CreditLossExpenseReversal'],
  totalExpenses: ['BenefitsLossesAndExpenses', 'CostsAndExpenses'],
} as const satisfies Record<string, readonly string[]>;
// Capital spending is split across industry-specific concepts. The largest one
// is used, so a narrow line cannot make free cash flow look better.
const CAPEX_TAGS = [...METRICS.capitalExpenditure, 'PaymentsToAcquireProductiveAssets', 'PaymentsToAcquireOilAndGasPropertyAndEquipment', 'PaymentsToExploreAndDevelopOilAndGasProperties', 'PaymentsToAcquireOtherPropertyPlantAndEquipment', 'PaymentsForCapitalImprovements'];
const INSTANT_TAGS = {
  assets: ['Assets'],
  equity: ['StockholdersEquity', 'EquityAttributableToOwnersOfParent', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest', 'Equity'],
  totalEquity: ['StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest', 'Equity', 'StockholdersEquity'],
  minorityInterest: ['MinorityInterest', 'NoncontrollingInterests', 'RedeemableNoncontrollingInterestEquityCarryingAmount'],
  preferredEquity: ['PreferredStockValue', 'PreferredStockValueOutstanding'],
  liabilities: ['Liabilities'],
  currentAssets: ['AssetsCurrent', 'CurrentAssets'],
  currentLiabilities: ['LiabilitiesCurrent', 'CurrentLiabilities'],
  longTermDebt: ['LongTermDebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations', 'LongTermDebt', 'BorrowingsNoncurrent', 'LongtermBorrowings'],
  cash: CASH_TAGS,
  /** Digital assets at fair value (ASU 2023-08); identifies asset-holding companies. */
  // Parts are read below (DIGITAL_ASSET_PARTS) only when the total is absent.
  digitalAssets: ['CryptoAssetFairValue'],
  shortTermInvestments: ['ShortTermInvestments', 'MarketableSecuritiesCurrent', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent', 'DebtSecuritiesAvailableForSaleCurrent', 'HeldToMaturitySecuritiesCurrent'],
  deposits: ['Deposits', 'DepositsFromCustomers'],
  loans: ['FinancingReceivableExcludingAccruedInterestAfterAllowanceForCreditLoss', 'LoansAndLeasesReceivableNetReportedAmount', 'FinancingReceivableAfterAllowanceForCreditLoss', 'LoansAndLeasesReceivableNetOfDeferredIncome', 'FinancingReceivableExcludingAccruedInterestBeforeAllowanceForCreditLoss', 'NotesReceivableNet', 'LoansAndAdvancesToCustomers'],
} as const satisfies Record<string, readonly string[]>;
/** Both parts of a split first; one part alone is the lower bound of the holding. */
const DIGITAL_ASSET_PARTS = [['CryptoAssetFairValueCurrent', 'CryptoAssetFairValueNoncurrent'], ['CryptoAssetFairValueRestricted', 'CryptoAssetFairValueUnrestricted'], ['CryptoAssetFairValueNoncurrent'], ['CryptoAssetFairValueUnrestricted'], ['CryptoAssetFairValueCurrent']] as const;
/** Contract revenue is only a small part of the revenue of a bank, insurer,
 * lessor or utility, so their reported total comes first. */
const TOTAL_REVENUE_TAGS = ['Revenues', 'RevenuesNetOfInterestExpense', 'RegulatedAndUnregulatedOperatingRevenue', 'ElectricUtilityRevenue', 'RealEstateRevenueNet', 'Revenue', ...REVENUE_TAGS];

/** Flows kept per fiscal year so a single unusual year can be told apart from the company's record. */
export const HISTORY_FACT_IDS = ['revenue', 'netIncome', 'grossProfit', 'operatingIncome', 'operatingCashFlow', 'capex'] as const;
export type HistoryFactId = typeof HISTORY_FACT_IDS[number];
export type ModelFactId = keyof typeof FLOW_TAGS | keyof typeof INSTANT_TAGS | 'revenue' | 'capex' | 'debt';
export type SecModelFacts = {
  version: 'sec-model-facts-v1'; cik: number; unit: string;
  /** Every flow covers start..end and every balance is dated `end`. */
  basis: 'ttm' | 'annual'; start: string; end: string; priorEnd?: string;
  availableAt: string; retrievedAt: string;
  current: Partial<Record<ModelFactId, number>>; prior: Partial<Record<ModelFactId, number>>;
  tags: Partial<Record<ModelFactId, string>>;
  /** Latest standalone quarter (or year for annual-only filers) against the same period a year earlier. */
  result?: { basis: 'quarter' | 'annual'; end: string; priorEnd: string; netIncome: number; priorNetIncome: number; tag: string; availableAt: string };
  /** Up to three latest fiscal years of net income from one concept. */
  annualNetIncome: Array<{ end: string; value: number }>;
  /** Up to four latest fiscal years, each flow from the concept the current window uses. */
  annual?: Array<{ end: string } & Partial<Record<HistoryFactId, number>>>;
  /** Undimensioned cover-page count; companies with several classes usually have none. */
  coverShares?: { value: number; end: string; filed: string; accession: string };
  conflicts: string[];
};
type Cell = { value: number; tag: string; filed: string };
type ModelRow = { start?: string; end: string; val: number; filed: string; form: string; accn: string };

/** Extract one aligned window (trailing twelve months when the year-to-date
 * bridge is complete, otherwise the fiscal year) and the same window a year
 * earlier. A fact that does not exist for that exact window stays missing. */
export function buildSecModelFacts(cik: number, payload: unknown, asOf: string, retrievedAt: string, kind: BusinessKind = 'operating'): SecModelFacts | null {
  if (classifySecCompanyFacts(payload, cik) !== 'retrieved' || !Number.isFinite(Date.parse(asOf)) || !Number.isFinite(Date.parse(retrievedAt)) || Date.parse(retrievedAt) > Date.parse(asOf)) return null;
  const facts = (payload as any).facts, cutoff = Date.parse(asOf), conflicts = new Set<string>(), cache = new Map<string, ModelRow[]>();
  const raw = (tag: string, unit: string): ModelRow[] => {
    const key = `${tag}|${unit}`, known = cache.get(key);
    if (known) return known;
    const rows = ['us-gaap', 'ifrs-full', 'dei'].flatMap(namespace => {
      const list = facts?.[namespace]?.[tag]?.units?.[unit];
      return Array.isArray(list) ? list.filter((row: any) => Number.isFinite(row?.val) && validDate(row.end) && validDate(row.filed) && typeof row.form === 'string' && typeof row.accn === 'string'
        && (row.start === undefined || row.start === null || (validDate(row.start) && row.start < row.end))
        && Date.parse(row.end) <= cutoff && row.filed >= row.end && Date.parse(`${row.filed}T23:59:59Z`) <= cutoff) as ModelRow[] : [];
    });
    cache.set(key, rows);
    return rows;
  };
  // The newest filing that states a period wins; two values inside one filing
  // cannot be resolved here, so the fact is dropped.
  const newest = (rows: ModelRow[], tag: string): (Cell & { row: ModelRow }) | null => {
    if (!rows.length) return null;
    const row = rows.reduce((best, item) => item.filed > best.filed || (item.filed === best.filed && item.accn > best.accn) ? item : best);
    if (rows.some(item => item.accn === row.accn && item.val !== row.val)) { conflicts.add(`${tag}: two values for ${row.end} in ${row.accn}`); return null; }
    return { value: row.val, tag, filed: row.filed, row };
  };
  const units = new Map<string, string>();
  for (const namespace of ['us-gaap', 'ifrs-full']) for (const unit of Object.keys(facts?.[namespace]?.Assets?.units ?? {})) if (/^[A-Z]{3}$/.test(unit)) {
    const end = raw('Assets', unit).reduce((latest, row) => row.end > latest ? row.end : latest, '');
    if (end > (units.get(unit) ?? '')) units.set(unit, end);
  }
  const unit = [...units].sort((a, b) => b[1].localeCompare(a[1]) || Number(b[0] === 'USD') - Number(a[0] === 'USD') || a[0].localeCompare(b[0]))[0]?.[0];
  if (!unit) return null;
  const span = (row: ModelRow) => row.start ? daysBetween(row.start, row.end) : 0;
  const annualRow = (tag: string, end: string) => newest(raw(tag, unit).filter(row => row.end === end && span(row) >= 345 && span(row) <= 380), tag);
  /** annual + current year-to-date − prior year-to-date, all from one concept. */
  const windowFlow = (tag: string, end: string, annualOnly = false): Cell | null => {
    const annual = annualRow(tag, end);
    if (annual || annualOnly) return annual;
    const rows = raw(tag, unit);
    const partial = rows.filter(row => row.end === end && span(row) >= 55 && span(row) < 345).sort((a, b) => span(b) - span(a));
    for (const length of new Set(partial.map(span))) {
      const current = newest(partial.filter(row => span(row) === length), tag);
      if (!current) continue;
      const yearEnd = rows.filter(row => span(row) >= 345 && span(row) <= 380 && Math.abs(daysBetween(row.end, current.row.start!) - 1) <= 6).map(row => row.end).sort().at(-1);
      const year = yearEnd ? annualRow(tag, yearEnd) : null;
      const before = newest(rows.filter(row => row.start && Math.abs(daysBetween(row.start, current.row.start!) - 365) <= 10 && Math.abs(span(row) - length) <= 10 && row.end < end), tag);
      if (year && before) return { value: year.value + current.value - before.value, tag, filed: [year.filed, current.filed, before.filed].sort().at(-1)! };
    }
    return null;
  };
  const instant = (tag: string, end: string) => newest(raw(tag, unit).filter(row => !row.start && row.end === end), tag);
  const first = (tags: readonly string[], read: (tag: string) => Cell | null): Cell | null => { for (const tag of tags) { const cell = read(tag); if (cell) return cell; } return null; };
  const collect = (end: string, annualOnly: boolean) => {
    const cells: Partial<Record<ModelFactId, Cell>> = {};
    const set = (id: ModelFactId, cell: Cell | null) => { if (cell) cells[id] = cell; };
    for (const [id, tags] of Object.entries(FLOW_TAGS)) set(id as ModelFactId, first(tags, tag => windowFlow(tag, end, annualOnly)));
    set('revenue', first(kind === 'operating' || kind === 'unclassified' ? [...REVENUE_TAGS, 'RevenuesNetOfInterestExpense'] : TOTAL_REVENUE_TAGS, tag => windowFlow(tag, end, annualOnly)));
    // Banks often report no revenue total; net interest income plus noninterest
    // income of the same window is the standard bank revenue measure.
    if (!cells.revenue && kind === 'bank' && cells.netInterestIncome && cells.noninterestIncome)
      cells.revenue = { value: cells.netInterestIncome.value + cells.noninterestIncome.value, tag: 'InterestIncomeExpenseNet+NoninterestIncome', filed: [cells.netInterestIncome.filed, cells.noninterestIncome.filed].sort().at(-1)! };
    const capex = [...new Set(CAPEX_TAGS)].map(tag => windowFlow(tag, end, annualOnly)).filter((cell): cell is Cell => !!cell);
    if (capex.length) set('capex', capex.reduce((largest, cell) => Math.abs(cell.value) > Math.abs(largest.value) ? cell : largest));
    for (const [id, tags] of Object.entries(INSTANT_TAGS)) set(id as ModelFactId, first(tags, tag => instant(tag, end)));
    // Holdings reported only in two parts of one filing date are added up.
    if (!cells.digitalAssets) for (const parts of DIGITAL_ASSET_PARTS) {
      const found = parts.map(tag => instant(tag, end));
      if (found.every(Boolean)) { cells.digitalAssets = { value: found.reduce((sum, cell) => sum + cell!.value, 0), tag: parts.join('+'), filed: found.map(cell => cell!.filed).sort().at(-1)! }; break; }
    }
    return cells;
  };
  const ends = [...new Set(FLOW_TAGS.netIncome.flatMap(tag => raw(tag, unit).filter(row => span(row) >= 55).map(row => row.end)))].filter(end => raw('Assets', unit).some(row => !row.start && row.end === end)).sort();
  const annualEnds = [...new Set(FLOW_TAGS.netIncome.flatMap(tag => raw(tag, unit).filter(row => span(row) >= 345 && span(row) <= 380).map(row => row.end)))].sort();
  const latestEnd = ends.at(-1), latestAnnual = annualEnds.at(-1);
  const windows = [...new Set([latestEnd, latestAnnual])].filter((end): end is string => !!end).map(end => ({ end, basis: annualEnds.includes(end) ? 'annual' as const : 'ttm' as const, cells: collect(end, false) })).filter(item => item.cells.netIncome || item.cells.operatingCashFlow);
  // Prefer the newest window unless it would lose a material share of the facts.
  const chosen = windows.length === 2 && Object.keys(windows[0].cells).length < Object.keys(windows[1].cells).length - 3 ? windows[1] : windows[0];
  if (!chosen) return null;
  const { end, basis, cells } = chosen;
  const borrowing = reportedBorrowings(facts, asOf, unit);
  if (borrowing && borrowing.end === end) cells.debt = { value: borrowing.val, tag: borrowing.method.slice(0, 200), filed: borrowing.filed };
  const near = (candidates: string[]) => candidates.filter(item => Math.abs(daysBetween(item, end) - 365) <= 12).sort((a, b) => Math.abs(daysBetween(a, end) - 365) - Math.abs(daysBetween(b, end) - 365))[0];
  const priorEnd = near(basis === 'annual' ? annualEnds : ends);
  const before = priorEnd ? collect(priorEnd, false) : {};
  // A comparison is meaningful only inside one concept.
  for (const id of Object.keys(before) as ModelFactId[]) if (cells[id] && before[id]!.tag !== cells[id]!.tag) {
    const tag = cells[id]!.tag, same = id in INSTANT_TAGS ? instant(tag, priorEnd!) : windowFlow(tag, priorEnd!);
    if (same) before[id] = same; else delete before[id];
  }
  const incomeTag = cells.netIncome?.tag;
  const annualNetIncome = incomeTag ? annualEnds.flatMap(date => { const cell = annualRow(incomeTag, date); return cell ? [{ end: date, value: cell.value }] : []; }).slice(-3) : [];
  const annual = annualEnds.slice(-4).map(date => ({ end: date, ...Object.fromEntries(HISTORY_FACT_IDS.flatMap(id => { const tag = cells[id]?.tag; const cell = tag && !tag.includes('+') ? annualRow(tag, date) : null; return cell ? [[id, cell.value]] : []; })) })).filter(row => Object.keys(row).length > 1);
  const used = [...Object.values(cells), ...Object.values(before)];
  const result = latestResult(tag => raw(tag, unit), newest, span);
  const cover = coverPageShares(facts, raw, newest);
  return {
    version: 'sec-model-facts-v1', cik, unit, basis, start: nextDay(new Date(Date.parse(`${end}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10)), end, ...(priorEnd ? { priorEnd } : {}),
    availableAt: `${used.map(cell => cell.filed).sort().at(-1)}T23:59:59Z`, retrievedAt,
    current: Object.fromEntries(Object.entries(cells).map(([id, cell]) => [id, cell.value])), prior: Object.fromEntries(Object.entries(before).map(([id, cell]) => [id, cell.value])),
    tags: Object.fromEntries(Object.entries(cells).map(([id, cell]) => [id, cell.tag])),
    annualNetIncome, ...(annual.length ? { annual } : {}), ...(result ? { result } : {}), ...(cover ? { coverShares: cover } : {}), conflicts: [...conflicts].slice(0, 12),
  };
}

/** Net income of the latest standalone quarter against the same quarter a year
 * earlier. Fiscal Q4 is the year less nine months. Filers without quarterly
 * facts are compared year on year and say so. */
function latestResult(raw: (tag: string) => ModelRow[], newest: (rows: ModelRow[], tag: string) => (Cell & { row: ModelRow }) | null, span: (row: ModelRow) => number): SecModelFacts['result'] {
  let best: NonNullable<SecModelFacts['result']> | undefined;
  for (const tag of FLOW_TAGS.netIncome) {
    const rows = raw(tag);
    const at = (end: string, low: number, high: number) => newest(rows.filter(row => row.end === end && span(row) >= low && span(row) <= high), tag);
    const quarter = (end: string): Cell | null => {
      const direct = at(end, 75, 105);
      if (direct) return direct;
      const year = at(end, 345, 380);
      const nineEnd = year && rows.filter(row => row.start === year.row.start && span(row) >= 250 && span(row) <= 290).map(row => row.end).sort().at(-1);
      const nine = nineEnd ? at(nineEnd, 250, 290) : null;
      return year && nine ? { value: year.value - nine.value, tag, filed: year.filed > nine.filed ? year.filed : nine.filed } : null;
    };
    for (const basis of ['quarter', 'annual'] as const) {
      const read = basis === 'quarter' ? quarter : (end: string) => at(end, 345, 380);
      const end = [...new Set(rows.map(row => row.end))].sort().reverse().slice(0, 4).find(item => read(item));
      const priorEnd = end && [...new Set(rows.map(row => row.end))].find(item => Math.abs(daysBetween(item, end) - 365) <= 12 && read(item));
      if (!end || !priorEnd) continue;
      if (best && (best.end > end || (best.end === end && best.basis === 'quarter'))) continue;
      const now = read(end)!, prior = read(priorEnd)!;
      best = { basis, end, priorEnd, netIncome: now.value, priorNetIncome: prior.value, tag, availableAt: `${[now.filed, prior.filed].sort().at(-1)}T23:59:59Z` };
    }
  }
  return best;
}

const COVER_TAG = 'EntityCommonStockSharesOutstanding';
const PERIODIC_FORMS = new Set(['10-K', '10-K/A', '10-KT', '10-Q', '10-Q/A', '20-F', '20-F/A', '40-F', '40-F/A']);

/** The undimensioned cover-page count of the newest periodic report. Company
 * Facts drops per-class values, so a newest report without this fact usually
 * means several share classes: an older count must not stand in for it. */
function coverPageShares(facts: any, raw: (tag: string, unit: string) => ModelRow[], newest: (rows: ModelRow[], tag: string) => (Cell & { row: ModelRow }) | null): SecModelFacts['coverShares'] {
  const reports = ['Assets', 'StockholdersEquity', 'Equity'].flatMap(tag => ['us-gaap', 'ifrs-full'].flatMap(namespace => Object.keys(facts?.[namespace]?.[tag]?.units ?? {}).flatMap(unit => raw(tag, unit)))).filter(row => PERIODIC_FORMS.has(row.form));
  const latest = reports.reduce<ModelRow | null>((best, row) => !best || row.filed > best.filed || (row.filed === best.filed && row.accn > best.accn) ? row : best, null);
  const rows = raw(COVER_TAG, 'shares').filter(row => latest && row.accn === latest.accn);
  const cell = rows.length ? newest(rows, COVER_TAG) : null;
  return cell && cell.value > 0 && new Set(rows.map(row => row.val)).size === 1 ? { value: cell.value, end: cell.row.end, filed: cell.filed, accession: cell.row.accn } : undefined;
}

/** Prove that the cover-page count is the whole common equity, or return null.
 * A company with an unlisted class can look single-class here because Company
 * Facts silently omits per-class facts, so three independent statements of the
 * same report have to agree:
 *  1. one undimensioned cover count on the newest 10-K/10-Q;
 *  2. the balance-sheet count (all classes) within 2%, or, when that line is
 *     split by class and therefore absent, the basic weighted-average count
 *     behind reported EPS within 2%;
 *  3. no material outside owners of the operating business (an Up-C structure
 *     reports them as noncontrolling interest above 2% of equity).
 * The evaluator still requires the vendor capitalization to imply the same
 * count within 2% and a single listed common class. */
export function proveEquityCapitalization(cik: number, payload: unknown, facts: SecModelFacts | null, asOf: string, retrievedAt: string): EquityCapitalizationReview | null {
  const cover = facts?.coverShares;
  if (!cover || facts!.cik !== cik || !/^\d{10}-\d{2}-\d{6}$/.test(cover.accession) || daysBetween(cover.end, asOf.slice(0, 10)) > 200) return null;
  const rows = (tag: string) => { const list = (payload as any)?.facts?.['us-gaap']?.[tag]?.units?.shares; return Array.isArray(list) ? list.filter((row: any) => row?.accn === cover.accession && Number.isFinite(row.val) && row.val > 0 && validDate(row.end)) : []; };
  const newestValue = (list: any[]) => { const end = list.map(row => row.end).sort().at(-1), at = list.filter(row => row.end === end); const values = new Set(at.map(row => row.val)); return values.size === 1 ? at[0].val as number : null; };
  const balanceRows = rows('CommonStockSharesOutstanding').filter((row: any) => !row.start), quarterRows = rows('WeightedAverageNumberOfSharesOutstandingBasic').filter((row: any) => validDate(row.start) && daysBetween(row.start, row.end) <= 105);
  const averageRows = quarterRows.length ? quarterRows : rows('WeightedAverageNumberOfSharesOutstandingBasic').filter((row: any) => validDate(row.start));
  const balance = balanceRows.length ? newestValue(balanceRows) : null, average = averageRows.length ? newestValue(averageRows) : null;
  if ((balanceRows.length && balance === null) || (averageRows.length && average === null)) return null;
  const gap = (value: number) => Math.abs(cover.value / value - 1);
  if (balance !== null ? gap(balance) > .02 || (average !== null && gap(average) > .1) : average === null || gap(average) > .02) return null;
  const { equity, minorityInterest, totalEquity } = facts!.current, outside = Math.max(minorityInterest ?? 0, (totalEquity ?? 0) - (equity ?? totalEquity ?? 0));
  if (!(Number(equity) > 0) || outside > .02 * equity!) return null;
  return { economicCommonClassCount: 1, totalCommonShares: cover.value, source: { source: PROVEN_CAPITALIZATION_SOURCE, url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`,
    accession: cover.accession, tag: `dei:${COVER_TAG} = ${balance !== null ? 'balance-sheet count' : 'basic weighted-average count'} within 2%; noncontrolling interest within 2% of equity`,
    periodEnd: cover.end, availableAt: `${cover.filed}T23:59:59Z`, retrievedAt, rightsStatus: 'redistribution-permitted', confidence: 'medium' } };
}

/** Share counts about one year apart from one concept, as a raw ratio. Cover
 * counts are preferred because later filings never restate them for a split. */
export function secAnnualShareChange(cik: number, payload: unknown, asOf: string, retrievedAt: string): { ratio: number; source: Provenance } | null {
  const cutoff = Date.parse(asOf);
  for (const [namespace, tag] of [['dei', COVER_TAG], ['us-gaap', 'CommonStockSharesOutstanding'], ['ifrs-full', 'NumberOfSharesOutstanding']] as const) {
    const list = (payload as any)?.facts?.[namespace]?.[tag]?.units?.shares;
    if (!Array.isArray(list)) continue;
    // The first filing that states a date holds the count as it was then.
    const byEnd = new Map<string, any>();
    for (const row of list) if (!row?.start && Number.isFinite(row?.val) && row.val > 0 && validDate(row.end) && validDate(row.filed) && row.filed >= row.end && Date.parse(`${row.filed}T23:59:59Z`) <= cutoff && typeof row.accn === 'string') {
      const known = byEnd.get(row.end);
      if (!known || row.filed < known.filed) byEnd.set(row.end, row);
      else if (row.accn === known.accn && row.val !== known.val) byEnd.set(row.end, { ...known, conflict: true });
    }
    const rows = [...byEnd.values()].filter(row => !row.conflict).sort((a, b) => b.end.localeCompare(a.end)), current = rows[0];
    if (!current || daysBetween(current.end, asOf.slice(0, 10)) > 400) continue;
    const prior = rows.filter(row => Math.abs(daysBetween(row.end, current.end) - 365) <= 50).sort((a, b) => Math.abs(daysBetween(a.end, current.end) - 365) - Math.abs(daysBetween(b.end, current.end) - 365))[0];
    if (!prior) continue;
    const base = { url: `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`, retrievedAt, rightsStatus: 'redistribution-permitted' as const, scope: 'consolidated', tag };
    const observation = (row: any): Provenance => ({ ...base, source: 'SEC EDGAR Company Facts (official)', periodEnd: row.end, availableAt: `${row.filed}T23:59:59Z`, accession: row.accn, confidence: 'high' });
    return { ratio: current.val / prior.val, source: { ...base, source: 'SEC reported share ratio; corporate actions unverified', periodStart: prior.end, periodEnd: current.end,
      availableAt: `${[current.filed, prior.filed].sort().at(-1)}T23:59:59Z`, accession: current.accn, tag: `${tag} current / about one year earlier`, confidence: 'low', dependencies: [observation(current), observation(prior)] } };
  }
  return null;
}

export type SplitEventHistory = { splits: { date: string; factor: number }[] | null; coverageStart: string; coverageEnd: string; evidence: Provenance };

/** Attach everything the rating models need from one issuer's SEC payload. It
 * only adds dated SEC observations; it never fills a gap with an estimate. */
export function applySecModelResearch(snapshot: Snapshot, payload: unknown, history?: SplitEventHistory): Snapshot {
  const cik = Number(snapshot.cik), asOf = snapshot.asOf, retrievedAt = snapshot.provenance.industryModel?.retrievedAt ?? asOf;
  if (classifySecCompanyFacts(payload, cik) !== 'retrieved') return snapshot;
  // The aligned model facts do not depend on the earnings-history research; a
  // row without it still gets them, with that research recorded as absent.
  const research = snapshot.opportunityResearch ?? { earnings: { providerStatus: 'unavailable' as const, coverage: { annualPeriodsFound: 0, quarterlyPeriodsFound: 0, selectedUnit: '' }, annual: [], quarterly: [], missing: [], conflicts: [], limitations: ['Earnings-history research was not run for this row.'], readyForScoring: false } };
  let next: Snapshot = { ...snapshot, provenance: { ...snapshot.provenance }, opportunityResearch: { ...research } };
  // Only a one-year interval is comparable between companies; the newest two
  // counts can be a few weeks apart. The split review itself is unchanged, and
  // an interval it cannot verify leaves the previous observation in place.
  const annualShares = secAnnualShareChange(cik, payload, asOf, retrievedAt);
  if (annualShares && history) {
    const raw: Snapshot = { ...next, shareCountRatio: annualShares.ratio, dilution: annualShares.ratio - 1, splitAdjusted: false, provenance: { ...next.provenance, shareCountRatio: annualShares.source, dilution: annualShares.source } };
    const reviewed = reviewShareSplits(raw, history.splits, history.coverageStart, history.coverageEnd, history.evidence);
    if (hasVerifiedShareRatio(reviewed)) next = reviewed;
    else if (!hasVerifiedShareRatio(next)) next = raw;
  }
  const facts = buildSecModelFacts(cik, payload, asOf, retrievedAt, businessKindForSic(sicFromEvidenceTag(next.provenance.industryModel?.tag)));
  if (!facts) return next;
  next.opportunityResearch!.modelFacts = facts;
  const { current, prior } = facts, has = (...values: Array<number | undefined>) => values.every(value => Number.isFinite(value));
  const write = (key: 'grossMargin' | 'revenueGrowth' | 'operatingMarginTrend', value: number, ids: ModelFactId[]) => {
    if (next[key] == null && Number.isFinite(value)) { next[key] = value; next.provenance[key] = modelFactsSource(facts, ids); }
  };
  if (has(current.revenue) && current.revenue! > 0) {
    if (has(current.grossProfit)) write('grossMargin', current.grossProfit! / current.revenue!, ['grossProfit', 'revenue']);
    else if (has(current.costOfRevenue)) write('grossMargin', 1 - current.costOfRevenue! / current.revenue!, ['costOfRevenue', 'revenue']);
    if (has(prior.revenue) && prior.revenue! > 0) {
      write('revenueGrowth', current.revenue! / prior.revenue! - 1, ['revenue']);
      if (has(current.operatingIncome, prior.operatingIncome)) write('operatingMarginTrend', current.operatingIncome! / current.revenue! - prior.operatingIncome! / prior.revenue!, ['operatingIncome', 'revenue']);
    }
  }
  if (facts.result && !next.lastEarningsStatus) {
    const change = relativeChange(facts.result.netIncome, facts.result.priorNetIncome);
    next.lastEarningsStatus = change > .02 ? 'إيجابي' : change < -.02 ? 'سلبي' : 'مختلط';
    next.provenance.lastEarningsStatus = { ...modelFactsSource(facts), source: 'SEC net income · year-over-year comparison', periodStart: undefined, periodEnd: facts.result.end, availableAt: facts.result.availableAt,
      tag: `${facts.result.basis === 'quarter' ? 'الربع المنتهي' : 'السنة المنتهية'} ${facts.result.end} مقابل ${facts.result.priorEnd} من SEC؛ ليست مقارنة بتوقعات المحللين` };
    delete next.provenance.lastEarningsStatus.periodStart;
  }
  if (!next.equityCapitalizationReview && commonEquityListing(next)) {
    const review = proveEquityCapitalization(cik, payload, facts, asOf, retrievedAt);
    if (review) next.equityCapitalizationReview = review;
  }
  return next;
}
