import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { evidenceSourceReference, validateSourceRights } from './source-rights.mjs';
import { opportunityCoverageSourceLineage, validateOpportunityPanelEvidence } from './opportunity-panel-evidence.mjs';
import {validateOpportunityExecutionCostPolicy} from './opportunity-execution-cost-policy.mjs';

export const WEIGHTS = Object.freeze({ valuation: 25, catalysts: 20, financialStrength: 15, earningsQuality: 12, competitivePosition: 10, downsideRisk: 10, management: 5, technicalTiming: 3 });
export const PROTOCOL = Object.freeze({ version: 'opportunity-pit-six-month-v8-outcome-bars-sidecar', horizonDays: 183, maximumEntryLagDays: 7, maximumExitLagDays: 7, majorUpside: .50, trainFraction: .6, validationFraction: .2, issuerHoldoutPct: 20, minimumRows: 10000, minimumIssuers: 1000, minimumMonths: 60 });
const DAY = 864e5;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const hash = value => createHash('sha256').update(value).digest('hex');
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const binary = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const issuerBucket = id => parseInt(hash(String(id)).slice(0, 8), 16) % 100;

// Date.parse normalizes impossible calendar dates such as February 30. Those
// dates cannot identify a disclosure, signal or executable market session.
function timestamp(value) {
  if (!nonempty(value) || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`), result = Date.parse(value);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10) ? result : NaN;
}

export function validateObservation(row, cutoff = Date.now()) {
  const errors = [], asOf = timestamp(row?.asOf), factorCoverage = {};
  if (!nonempty(row?.symbol) || !nonempty(String(row?.issuerId ?? '')) || !Number.isFinite(asOf) || !finite(cutoff) || asOf > cutoff) errors.push('Missing or invalid security/issuer/as-of identity');
  const sourceLineage = Object.keys(WEIGHTS).flatMap(id => (Array.isArray(row?.factors?.[id]?.sources) ? row.factors[id].sources : [])
    .map(source => ({ role: `feature:${id}`, source: evidenceSourceReference(source) })));
  for (const [prefix, policy] of [['execution_cost', row?.costs?.policy], ['benchmark_execution_cost', row?.benchmark?.sourceValues?.costPolicy]]) {
    if (Array.isArray(policy?.components)) sourceLineage.push(...policy.components.map(component => ({
      role: `${prefix}:${component?.id ?? 'unknown'}`,
      source: evidenceSourceReference({source:component?.sourceEvidenceRef?.source}),
    })));
  }
  sourceLineage.push(
    { role: 'market_prices', source: evidenceSourceReference({ source: row?.prices?.source }) },
    { role: 'benchmark', source: evidenceSourceReference({ source: row?.benchmark?.source }) },
    { role: 'security_identity', source: evidenceSourceReference({ source: row?.securityMaster?.issuerMappingEvidence?.source }) },
    ...opportunityCoverageSourceLineage(row),
  );
  if (row?.prices?.delisting) sourceLineage.push({ role: 'terminal_payoff', source: evidenceSourceReference({ source: row.prices.delisting.payoffEvidence?.source }) });
  errors.push(...validateSourceRights(row?.dataRights, sourceLineage.map(item => item.source), 'opportunity observation'));
  const rightsReviewAt = timestamp(row?.dataRights?.review?.reviewedAt);
  if (row?.dataRights?.researchUse !== true || !nonempty(row?.dataRights?.license) || !nonempty(row?.dataRights?.evidence)
    || row?.dataRights?.review?.status !== 'approved' || !nonempty(row?.dataRights?.review?.reviewer)
    || !nonempty(row?.dataRights?.review?.scope) || !nonempty(row?.dataRights?.review?.evidence)
    || !Number.isFinite(rightsReviewAt)) errors.push('Research-use rights require an approved, dated review with reviewer, scope, and evidence');
  for (const id of Object.keys(WEIGHTS)) {
    const factor = row?.factors?.[id];
    if (!factor || !finite(factor.score) || factor.score < 0 || factor.score > 10 || !Array.isArray(factor.sources)) {
      errors.push('Missing bounded grade or point-in-time lineage: ' + id);
      continue;
    }
    // A complete numerical rank includes zero-credit factors with no usable
    // evidence. Preserve those observations in the historical cohort only when
    // the absence is explicit; silently empty lineage cannot validate credit.
    if (factor.coverageState === 'missing' && factor.score === 0 && factor.sources.length === 0) {
      factorCoverage[id] = 'missing';
      continue;
    }
    if (!factor.sources.length || (factor.coverageState !== undefined && factor.coverageState !== 'sourced')) {
      errors.push('Missing bounded grade or point-in-time lineage: ' + id);
      continue;
    }
    factorCoverage[id] = 'sourced';
    for (const source of factor.sources) {
      const availableAt = timestamp(source?.availableAt), periodEnd = timestamp(source?.periodEnd);
      if (!nonempty(source?.id) || !Number.isFinite(availableAt) || availableAt > asOf || !Number.isFinite(periodEnd) || periodEnd > asOf || periodEnd > availableAt) errors.push('Future or invalid point-in-time source: ' + id);
    }
  }
  const coverage = row?.coverage;
  if (timestamp(coverage?.membershipAsOf) !== asOf) errors.push('Point-in-time membership coverage date must equal asOf');
  if (coverage?.delistedIncluded !== true || coverage?.corporateActionsComplete !== true || coverage?.outcomesComplete !== true)
    errors.push('Legacy coverage summaries must agree with the detailed source-artifact attestations');
  errors.push(...validateOpportunityPanelEvidence(row, {cutoff}));
  if (row?.prices?.adjustment !== 'split-adjusted-entry-share-equivalent-close-separate-cash-dividends'
    || row?.prices?.dividendBasis !== 'ex-date-cash-per-entry-share-equivalent'
    || row?.prices?.shareBasis !== 'entry-share-equivalent'
    || !/^[A-Z]{3}$/.test(row?.prices?.currency ?? '')) errors.push('Split-adjusted closes, compatible ex-date dividends, and an ISO currency are required');

  const entry = row?.prices?.entry, entryAt = timestamp(entry?.at);
  if (!entry || !finite(entry.price) || entry.price <= 0 || !Number.isFinite(entryAt) || [0, 6].includes(new Date(entryAt).getUTCDay()) || entryAt <= asOf || entryAt - asOf > PROTOCOL.maximumEntryLagDays * DAY || entryAt > cutoff) errors.push('Entry must be an executable session within seven days after the signal');
  errors.push(...validateOpportunityExecutionCostPolicy(row?.costs?.policy, row?.costs?.roundTripBps, entry?.at).map(error => `Execution cost policy: ${error}`));
  // Holding duration begins at the executable entry, not at the signal.
  const end = entryAt + PROTOCOL.horizonDays * DAY;
  const bars = row?.prices?.bars, observedUntil = timestamp(row?.prices?.observedUntil);
  if (!Number.isFinite(observedUntil) || observedUntil > cutoff || observedUntil < entryAt) errors.push('Invalid observed-through date');
  if (!Array.isArray(bars) || !bars.length || bars.some((bar, index) => {
    const at = timestamp(bar?.at);
    return !finite(bar?.close) || bar.close <= 0 || !finite(bar?.dividend) || bar.dividend < 0 || !Number.isFinite(at) || [0, 6].includes(new Date(at).getUTCDay()) || at > cutoff || at > observedUntil || (index > 0 && at <= timestamp(bars[index - 1]?.at));
  })) errors.push('Invalid chronological price/dividend observations');
  if (!finite(row?.costs?.roundTripBps) || row.costs.roundTripBps <= 0 || row.costs.roundTripBps > 10000) errors.push('Explicit positive bounded execution costs are required');

  const delisting = row?.prices?.delisting, delistingAt = timestamp(delisting?.at);
  if (delisting && (!finite(delisting.proceedsPerEntryShare) || delisting.proceedsPerEntryShare < 0 || !Number.isFinite(delistingAt) || delistingAt > cutoff || delistingAt > observedUntil || delistingAt < entryAt)) errors.push('Delisting payoff and observed timestamp are required');
  if (delisting) {
    const evidenceAt = timestamp(delisting.payoffEvidence?.availableAt);
    const evidence = delisting.payoffEvidence;
    if (!nonempty(evidence?.source) || !nonempty(evidence?.evidenceRef) || !/^[a-f0-9]{64}$/i.test(evidence?.recordSha256 ?? '')
      || evidence?.currency !== row?.prices?.currency || evidence?.shareBasis !== 'entry-share-equivalent' || !finite(evidence?.proceedsPerEntryShare)
      || evidence.proceedsPerEntryShare !== delisting.proceedsPerEntryShare || !['settled', 'resolved_worthless'].includes(evidence?.settlementStatus)
      || (evidence?.settlementStatus === 'resolved_worthless' && evidence.proceedsPerEntryShare !== 0)
      || !Number.isFinite(evidenceAt) || evidenceAt > cutoff || evidenceAt > observedUntil) errors.push('Terminal shareholder payoff requires dated, hashed final source evidence in the price currency');
  }
  if (delisting && Array.isArray(bars) && bars.some(bar => timestamp(bar?.at) > delistingAt)) errors.push('Price/dividend observations cannot follow the terminal delisting payoff');

  const terminal = delisting && Number.isFinite(delistingAt) && delistingAt <= end;
  const exitBar = Array.isArray(bars) ? bars.find(bar => timestamp(bar?.at) >= end && timestamp(bar?.at) <= end + PROTOCOL.maximumExitLagDays * DAY) : undefined;
  const endpoint = terminal ? delistingAt : exitBar ? timestamp(exitBar.at) : end;
  const included = Array.isArray(bars) ? bars.filter(bar => timestamp(bar?.at) >= entryAt && timestamp(bar?.at) <= endpoint) : [];
  const coverageGap = !included.length || timestamp(included[0]?.at) - entryAt > 4 * DAY
    || endpoint - timestamp(included.at(-1)?.at) > 4 * DAY
    || included.some((bar, index) => index > 0 && timestamp(bar.at) - timestamp(included[index - 1].at) > 7 * DAY);
  const censored = coverageGap || (!terminal && (!exitBar || end > cutoff)) || observedUntil < endpoint;

  const benchmark = row?.benchmark;
  const benchmarkAvailableAt = timestamp(benchmark?.availableAt);
  if (!nonempty(benchmark?.source) || !finite(benchmark?.totalReturn) || benchmark.totalReturn < -1
    || !finite(benchmark?.roundTripBps) || benchmark.roundTripBps <= 0 || benchmark.roundTripBps > 10000
    || benchmark?.currency !== row?.prices?.currency
    || timestamp(benchmark?.entryAt) !== entryAt || timestamp(benchmark?.exitAt) !== endpoint
    || !Number.isFinite(benchmarkAvailableAt) || benchmarkAvailableAt < endpoint || benchmarkAvailableAt > cutoff) errors.push('Independent benchmark total return must match the executable entry and outcome exit with actual observed availability');
  errors.push(...validateOpportunityExecutionCostPolicy(benchmark?.sourceValues?.costPolicy, benchmark?.roundTripBps, entry?.at).map(error => `Benchmark execution cost policy: ${error}`));
  if (benchmark?.sourceValues?.roundTripBps !== benchmark?.roundTripBps) errors.push('Benchmark sourceValues round-trip cost contradicts the benchmark row cost');
  const statusAtOutcome = row?.securityMaster?.statusAtOutcome;
  const terminalStatus = ['delisted','acquired','bankrupt'].includes(statusAtOutcome);
  if (!nonempty(row?.securityMaster?.securityId) || row?.securityMaster?.securityType !== 'us-common-equity' || row?.securityMaster?.listedAtAsOf !== true
    || !['listed','delisted','acquired','bankrupt'].includes(statusAtOutcome)
    || (!!terminal !== terminalStatus)) errors.push('Permanent historical security identity and a matching listed/terminal outcome state are required');
  if (!nonempty(String(row?.securityMaster?.issuerId ?? '')) || String(row.securityMaster.issuerId) !== String(row?.issuerId ?? '')) errors.push('Permanent security-to-issuer association must match the feature issuer identity');
  const mappingEvidence = row?.securityMaster?.issuerMappingEvidence;
  if (!nonempty(mappingEvidence?.source) || !/^[a-f0-9]{64}$/i.test(mappingEvidence?.recordSha256 ?? '')
    || !Number.isFinite(timestamp(mappingEvidence?.availableAt)) || timestamp(mappingEvidence.availableAt) > asOf) errors.push('Security-to-issuer mapping requires dated, hashed source evidence available by asOf');
  if (errors.length) return { valid: false, errors, censored };

  let dividends = 0, peak = entry.price, maxDrawdown = 0, maxReturn = 0;
  const observe = value => {
    peak = Math.max(peak, value);
    maxDrawdown = Math.min(maxDrawdown, value / peak - 1);
    maxReturn = Math.max(maxReturn, value / entry.price - 1);
  };
  for (const bar of included) {
    // Entry is at the next session's open. A dividend whose ex-date is that
    // session is already detached from the shares being purchased.
    if (timestamp(bar.at) > entryAt) dividends += bar.dividend;
    observe(bar.close + dividends);
  }
  // Cash proceeds are the final portfolio value for both insolvency and a
  // profitable takeover. No post-delisting quote or dividend can revive it.
  if (terminal) observe(delisting.proceedsPerEntryShare + dividends);
  const cost = row.costs.roundTripBps / 10000;
  const score = Math.round(Object.entries(WEIGHTS).reduce((sum, [id, weight]) => sum + Math.round(row.factors[id].score * 100) * weight, 0) / 10) / 100;
  const exitValuePerEntryShare = terminal ? delisting.proceedsPerEntryShare : included.at(-1).close;
  const grossReturn = (exitValuePerEntryShare + dividends) / entry.price - 1;
  const totalReturn = grossReturn - cost;
  const maxReturnAfterCost = maxReturn - cost;
  return { valid: true, errors: [], censored, issuerId: String(row.issuerId), symbol: row.symbol, asOf, entryAt, end, exitAt: endpoint, observedUntil, outcomeObservedAt: Math.max(observedUntil, benchmarkAvailableAt), score, factorCoverage, sourceLineage, grossReturn, totalReturn, returnCalculation: { shareBasis: 'entry-share-equivalent', entryPrice: entry.price, exitValuePerEntryShare, cashDividendsPerEntryShare: dividends }, sourcePriceBars: included.map(bar => ({at:bar.at,close:bar.close,dividend:bar.dividend})), maxReturn: maxReturnAfterCost, maxDrawdown, majorUpside: totalReturn >= PROTOCOL.majorUpside, reachedMajorUpside: maxReturnAfterCost >= PROTOCOL.majorUpside, benchmarkReturn: benchmark.totalReturn - benchmark.roundTripBps / 10000 };
}

function summaries(rows) {
  return { rows: rows.length, issuers: new Set(rows.map(row => row.issuerId)).size, missingFactorGrades: rows.reduce((total, row) => total + Object.values(row.factorCoverage).filter(state => state === 'missing').length, 0), rowsWithMissingFactors: rows.filter(row => Object.values(row.factorCoverage).includes('missing')).length, majorUpsideRate: average(rows.map(row => Number(row.majorUpside))), reachedMajorUpsideRate: average(rows.map(row => Number(row.reachedMajorUpside))), meanReturn: average(rows.map(row => row.totalReturn)), meanDrawdown: average(rows.map(row => row.maxDrawdown)), benchmarkMeanReturn: average(rows.map(row => row.benchmarkReturn)) };
}
function cohort(rows) {
  const dates = new Map();
  for (const row of rows) { const group = dates.get(row.asOf) ?? []; group.push(row); dates.set(row.asOf, group); }
  const top = [...dates.values()].flatMap(group => group.sort((a, b) => b.score - a.score || binary(a.symbol, b.symbol)).slice(0, Math.ceil(group.length * .1)));
  return { ...summaries(rows), signalDates: dates.size, selection: 'Top decile selected independently at each signal date; SQLite BINARY symbol tie-break', topDecile: summaries(top) };
}

export function validateOpportunityDataset(rows, { cutoff = Date.now() } = {}) {
  const blockers = [], keys = new Set(), accepted = [], rejected = []; let censored = 0;
  for (const row of rows) {
    const dateKey = String(timestamp(row?.asOf));
    const securityKey = `security:${String(row?.securityMaster?.securityId ?? row?.symbol)}:${dateKey}`;
    const symbolKey = `symbol:${String(row?.symbol)}:${dateKey}`;
    const key = securityKey;
    if (keys.has(securityKey) || keys.has(symbolKey)) { rejected.push({ key, errors: ['Duplicate security/as-of observation'] }); continue; }
    keys.add(securityKey); keys.add(symbolKey);
    const result = validateObservation(row, cutoff);
    if (!result.valid) rejected.push({ key, errors: result.errors }); else if (result.censored) censored++; else accepted.push(result);
  }
  const sorted = accepted.sort((a, b) => a.asOf - b.asOf || binary(a.symbol, b.symbol)), dates = [...new Set(sorted.map(row => row.asOf))];
  const validationStart = dates[Math.floor(dates.length * PROTOCOL.trainFraction)], testStart = dates[Math.floor(dates.length * (PROTOCOL.trainFraction + PROTOCOL.validationFraction))];
  const holdout = sorted.filter(row => issuerBucket(row.issuerId) < PROTOCOL.issuerHoldoutPct), development = sorted.filter(row => issuerBucket(row.issuerId) >= PROTOCOL.issuerHoldoutPct);
  // A label is not safely available at its economic exit until both its
  // outcome observations and the benchmark evidence have arrived. Purge on
  // the later availability so neither can cross a chronological split.
  const train = development.filter(row => row.asOf < validationStart && row.outcomeObservedAt < validationStart), validation = development.filter(row => row.asOf >= validationStart && row.asOf < testStart && row.outcomeObservedAt < testStart), test = development.filter(row => row.asOf >= testStart);
  const firstDate = dates.length ? new Date(dates[0]) : null, lastDate = dates.length ? new Date(dates.at(-1)) : null;
  const months = dates.length
    ? (lastDate.getUTCFullYear() - firstDate.getUTCFullYear()) * 12 + lastDate.getUTCMonth() - firstDate.getUTCMonth()
    : 0;
  const issuers = new Set(sorted.map(row => row.issuerId)).size;
  if (sorted.length < PROTOCOL.minimumRows) blockers.push('Insufficient uncensored point-in-time rows: ' + sorted.length);
  if (issuers < PROTOCOL.minimumIssuers) blockers.push('Insufficient independent issuers: ' + issuers);
  if (months < PROTOCOL.minimumMonths) blockers.push('Insufficient historical coverage in months: ' + months.toFixed(1));
  if (rejected.length) blockers.push('Invalid or duplicate observations: ' + rejected.length);
  if ([train, validation, test, holdout].some(part => !part.length)) blockers.push('Purged chronological or issuer holdout partition is empty');
  return { status: blockers.length ? 'BLOCKED' : 'DIAGNOSTIC-READY', datasetHash: hash(JSON.stringify(rows)), protocol: PROTOCOL, weights: WEIGHTS, probability: null, calibrationStatus: 'unvalidated', counts: { total: rows.length, accepted: sorted.length, rejected: rejected.length, censored, issuers, purged: development.length - train.length - validation.length - test.length }, blockers, metrics: { all: cohort(sorted), train: cohort(train), validation: cohort(validation), test: cohort(test), issuerHoldout: cohort(holdout) }, rejected: rejected.slice(0, 100) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const input = process.argv[2]; const rows = input && fs.existsSync(input) ? fs.readFileSync(input, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  console.log(JSON.stringify(validateOpportunityDataset(rows), null, 2));
}
