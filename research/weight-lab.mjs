import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {independentTimeBlockCoverage, pairedIssuerTimeBlockAucDelta} from './dependent-bootstrap.mjs';
import {claimFinalTestEvaluation} from './evaluation-ledger.mjs';
import {validateSourceRights} from './source-rights.mjs';
import {verifySourceRightsSnapshots} from './source-rights-artifacts.mjs';
import {opportunityCoverageSourceLineage, validateOpportunityPanelEvidence} from './opportunity-panel-evidence.mjs';
import {verifyOpportunitySourceEvidence} from './opportunity-source-evidence.mjs';
import {replayOpportunityFactor} from './opportunity-grade-replay.mjs';
import {
  OPPORTUNITY_EXECUTION_COST_CALIBRATION,
  OPPORTUNITY_EXECUTION_COST_COMPONENTS,
  OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,
  validateOpportunityExecutionCostPolicy,
} from './opportunity-execution-cost-policy.mjs';
import {
  OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
  OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES,
  OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,
  OPPORTUNITY_OUTCOME_BARS_SCHEMA,
  verifyOpportunityOutcomeBarsSidecar,
} from './opportunity-outcome-bars.mjs';
import {OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_MAX_BYTES,OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES,OPPORTUNITY_ROW_TRACE_MAX_RECORDS,OPPORTUNITY_ROW_TRACE_SCHEMA,verifyOpportunityRowTraceSidecar} from './opportunity-row-trace.mjs';
import {OPPORTUNITY_SORTED_INPUT_BUDGET} from './opportunity-jsonl-sort.mjs';
import {admitOpportunityPanelStream} from './opportunity-panel-admission.mjs';
import {aggregateOpportunityEvidenceFromStore,replayOpportunityObservationsFromStore} from './opportunity-panel-observations.mjs';
import {fitOpportunityPanelPartition,fitOpportunityPanelRollingFold} from './opportunity-stream-fit-adapter.mjs';
import {chooseOpportunityThresholdFromReplay} from './opportunity-stream-threshold.mjs';
import {compactFinalMetrics,compactFinalMetricsFromReplay} from './compact-final-metrics.mjs';
import {runFinalTestReplayLifecycle} from './final-test-replay-lifecycle.mjs';
import {summarizeOpportunityPanelReplay} from './opportunity-panel-report-summary.mjs';
import {planOpportunityRollingFolds} from './opportunity-rolling-fold-plan.mjs';
import {parseJsonlFileVerified,preflightJsonlFile} from './jsonl-stream.mjs';
import {digestOpportunityPanelPartitionRows} from './opportunity-panel-split-plan.mjs';

export const FEATURE_IDS = Object.freeze({
  core: Object.freeze(['valuation', 'quality', 'shareDiscipline', 'sizeCoverage', 'growth', 'insider', 'marginTrend', 'entry', 'balance']),
  bounce: Object.freeze(['collapse', 'reversal', 'liquidity', 'dilution', 'offLow', 'size']),
  opportunity: Object.freeze(['valuation', 'catalysts', 'financialStrength', 'earningsQuality', 'competitivePosition', 'downsideRisk', 'management', 'technicalTiming']),
});

export const MINIMUM = Object.freeze({
  bounce: Object.freeze({rows: 10000, companies: 1000, months: 120}),
  core: Object.freeze({rows: 20000, companies: 1500, months: 96}),
  opportunity: Object.freeze({rows: 10000, companies: 1000, months: 60}),
});

const SAFETY_KEYS = Object.freeze(['tradable', 'conflict', 'criticalData']);
export const OPPORTUNITY_TARGET = 'opportunity-net-total-return-50pct-183d-v2';
export const OPPORTUNITY_OUTCOME_METHOD = 'executable-next-open-total-return-v3';
const DAY_MS = 86_400_000;
const MINIMUM_LABELS_PER_SPLIT = 20;
const MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT = 20;
const MINIMUM_FEATURE_COVERAGE_PER_PARTITION = 0.8;

async function writePrivateReport(outputPath, serialized) {
  const absolutePath = path.resolve(outputPath);
  const directory = path.dirname(absolutePath);
  await fs.mkdir(directory, {recursive: true, mode: 0o700});
  const temporaryPath = `${absolutePath}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporaryPath, 'wx', 0o600);
    await handle.writeFile(serialized);
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      const existing = await fs.lstat(absolutePath);
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('report output must be a regular file, not a symlink or directory');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await fs.rename(temporaryPath, absolutePath);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.unlink(temporaryPath).catch(() => {});
    throw error;
  }
}
const BOOTSTRAP_BLOCK_MONTHS = Object.freeze({core: 24, bounce: 3, opportunity: 6});
const MINIMUM_INDEPENDENT_TEST_BLOCKS = 8;
const MAXIMUM_FIT_ITERATIONS = 1800;
const FIT_L2_LAMBDA = 0.2;
export const JSONL_INPUT_BUDGET = Object.freeze({
  version: 'weight-lab-jsonl-preflight-v1',
  maxBytes: 64 * 1024 * 1024,
  maxObservations: 25_000,
  basis: '64 MiB is the per-file ceiling for the two-pass streaming reader; 25,000 rows bounds retained parsed objects, cross-row diagnostics, and legacy metric arrays on a 16-GiB workstation. Larger Opportunity panels require streamed validation and metrics, not a wider cap.',
});

export function inspectJsonlBufferBudget(buffer, {maxBytes = JSONL_INPUT_BUDGET.maxBytes, maxObservations = JSONL_INPUT_BUDGET.maxObservations} = {}) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('JSONL preflight requires a byte buffer');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxObservations) || maxObservations < 1) {
    throw new TypeError('JSONL preflight limits must be positive safe integers');
  }
  if (buffer.byteLength > maxBytes) return {status:'BLOCKED_BYTE_LIMIT', observedBytes:buffer.byteLength, observedObservations:null};
  let observations = 0, lineBytes = 0, lastByte = -1;
  for (const byte of buffer) {
    if (byte === 0x0a) {
      if (lineBytes - (lastByte === 0x0d ? 1 : 0) > 0) observations += 1;
      lineBytes = 0;
      lastByte = -1;
      if (observations > maxObservations) break;
    } else {
      lineBytes += 1;
      lastByte = byte;
    }
  }
  if (lineBytes > 0) observations += 1;
  return {
    status: observations > maxObservations ? 'BLOCKED_OBSERVATION_LIMIT' : 'ACCEPTED',
    observedBytes: buffer.byteLength,
    observedObservations: observations,
  };
}

const FIT_LEARNING_RATE = 0.04;
const FIT_GRADIENT_TOLERANCE = 2e-4;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const sigmoid = value => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, value))));
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
// Date.parse silently rolls dates such as 2024-02-30 into March. Research
// cutoffs and filing timestamps must identify real calendar instants.
function strictTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  const result = Date.parse(value);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10) ? result : NaN;
}

export function firmIdentity(row) {
  const value = row?.firmId ?? row?.firm ?? row?.cik ?? row?.companyId ?? row?.symbol;
  return value == null ? '' : String(value).trim();
}

function firmBucket(firmId) {
  let value = 2166136261;
  for (const character of `fixed-research-salt:${firmId}`) {
    value ^= character.charCodeAt(0);
    value = Math.imul(value, 16777619);
  }
  return (value >>> 0) % 100;
}

function auc(rows, score, label = row => row.outcome?.label ?? row.label) {
  const ranked = rows.map(row => ({row, score: score(row), label: label(row)})).sort((a, b) => a.score - b.score);
  const positives = ranked.filter(item => item.label === 1);
  const negatives = ranked.filter(item => item.label === 0);
  if (!positives.length || !negatives.length) return null;
  let index = 0;
  let positiveRankSum = 0;
  while (index < ranked.length) {
    let end = index + 1;
    while (end < ranked.length && ranked[end].score === ranked[index].score) end += 1;
    const averageRank = (index + 1 + end) / 2;
    positiveRankSum += ranked.slice(index, end).filter(item => item.label === 1).length * averageRank;
    index = end;
  }
  return (positiveRankSum - positives.length * (positives.length + 1) / 2) / (positives.length * negatives.length);
}

/** Non-interpolated average precision; tied scores enter the curve as one threshold. */
export function averagePrecision(rows,score,label=row=>row.outcome?.label??row.label){
  const ranked=rows.map(row=>({score:score(row),label:label(row)})).sort((a,b)=>b.score-a.score);
  const positives=ranked.reduce((sum,item)=>sum+Number(item.label===1),0);
  if(!positives)return null;
  let seen=0,ap=0,index=0;
  while(index<ranked.length){
    let end=index+1;
    while(end<ranked.length&&ranked[end].score===ranked[index].score)end++;
    const groupPositives=ranked.slice(index,end).reduce((sum,item)=>sum+Number(item.label===1),0);
    seen+=groupPositives;
    if(groupPositives)ap+=(groupPositives/positives)*(seen/end);
    index=end;
  }
  return ap;
}

const RETURN_REPLAY_TOLERANCE = 1e-8;
function validateOpportunityReturnReplay(row, key, sidecarBars, benchmarkObservationsOverride) {
  const errors = [];
  const outcome = row.outcome ?? {};
  const calc = outcome.returnCalculation ?? {};
  const bars = sidecarBars ?? outcome.sourcePriceBars;
  const entryAt = strictTimestamp(outcome.entryAt), exitAt = strictTimestamp(outcome.exitAt);
  errors.push(...validateOpportunityExecutionCostPolicy(outcome.costPolicy, outcome.costBps, outcome.entryAt)
    .map(message => `${key}: outcome ${message}`));
  if (!Array.isArray(bars) || !bars.length || !Number.isFinite(entryAt) || !Number.isFinite(exitAt)) {
    return [`${key}: retained executable entry and complete sourcePriceBars are required for return replay`];
  }
  let priorAt = -Infinity, dividends = 0;
  for (const [index, bar] of bars.entries()) {
    const at = strictTimestamp(bar?.at);
    if (!Number.isFinite(at) || at < entryAt || at > exitAt || at <= priorAt
      || !finite(bar?.close) || bar.close <= 0 || !finite(bar?.dividend) || bar.dividend < 0) {
      errors.push(`${key}: sourcePriceBars[${index}] is invalid, out of range, or unordered`);
      continue;
    }
    priorAt = at;
    if (at > entryAt) dividends += bar.dividend;
  }
  if (errors.length) return errors;
  if (strictTimestamp(bars[0]?.at) !== entryAt
    || (outcome.terminalPayoffIncluded ? exitAt - strictTimestamp(bars.at(-1)?.at) > 4 * DAY_MS : strictTimestamp(bars.at(-1)?.at)!==exitAt)) {
    errors.push(`${key}: retained price bars do not reach the executable entry and outcome endpoint`);
  }
  const terminal = outcome.terminalPayoffIncluded === true;
  if (outcome.terminalPayoffApplicable !== terminal) errors.push(`${key}: terminal-payoff applicability must match the recorded outcome`);
  const terminalEvidence = outcome.terminalPayoffEvidence;
  const exitValue = terminal ? terminalEvidence?.proceedsPerEntryShare : bars.at(-1)?.close;
  if (!finite(exitValue) || exitValue < 0) errors.push(`${key}: a source bar or verified terminal proceeds value is required for return replay`);
  if (finite(calc.entryPrice) && calc.entryPrice > 0 && finite(exitValue)) {
    if (Math.abs(calc.exitValuePerEntryShare - exitValue) > RETURN_REPLAY_TOLERANCE) errors.push(`${key}: exit value does not replay from retained source bars or terminal proceeds`);
    if (Math.abs(calc.cashDividendsPerEntryShare - dividends) > RETURN_REPLAY_TOLERANCE) errors.push(`${key}: cash dividends do not replay from retained source bars`);
    const gross = (exitValue + dividends) / calc.entryPrice - 1;
    const net = gross - outcome.costBps / 10000;
    if (Math.abs(gross - outcome.grossReturn) > RETURN_REPLAY_TOLERANCE) errors.push(`${key}: grossReturn does not replay from retained prices, dividends, and terminal proceeds`);
    if (Math.abs(net - outcome.netReturn) > RETURN_REPLAY_TOLERANCE) errors.push(`${key}: netReturn does not replay after round-trip costs`);
    if (outcome.label !== Number(net >= 0.5)) errors.push(`${key}: label does not replay from the cost-adjusted 50% outcome rule`);
  } else errors.push(`${key}: valid entry price is required for return replay`);

  const benchmark = row.benchmark ?? {};
  const values = benchmark.sourceValues ?? {};
  const observations = benchmarkObservationsOverride ?? values.observations;
  const benchmarkEntryAt = strictTimestamp(benchmark.entryAt), benchmarkExitAt = strictTimestamp(benchmark.exitAt);
  if (values.shareBasis !== 'entry-share-equivalent'
    || values.currency !== outcome.currency
    || strictTimestamp(values.entryAt) !== strictTimestamp(benchmark.entryAt)
    || strictTimestamp(values.exitAt) !== strictTimestamp(benchmark.exitAt)
    || !Array.isArray(observations) || !observations.length
    || !finite(values.entryPrice) || values.entryPrice <= 0
    || !finite(values.grossReturn) || !finite(values.roundTripBps) || values.roundTripBps <= 0 || values.roundTripBps > 10000
    || !finite(benchmark.roundTripBps) || Math.abs(benchmark.roundTripBps - values.roundTripBps) > RETURN_REPLAY_TOLERANCE) {
    errors.push(`${key}: complete source-linked benchmark return inputs are required`);
  } else {
    errors.push(...validateOpportunityExecutionCostPolicy(values.costPolicy, values.roundTripBps, benchmark.entryAt)
      .map(message => `${key}: benchmark ${message}`));
    let benchmarkDividends = 0, benchmarkPriorAt = -Infinity;
    for (const [index,bar] of observations.entries()) {
      const at = strictTimestamp(bar?.at);
      if (!Number.isFinite(at) || at < benchmarkEntryAt || at > benchmarkExitAt || at <= benchmarkPriorAt
        || !finite(bar?.close) || bar.close <= 0 || !finite(bar?.dividend) || bar.dividend < 0) {
        errors.push(`${key}: benchmark source observation ${index} is invalid, out of range, or unordered`);
        continue;
      }
      benchmarkPriorAt = at;
      if (at > benchmarkEntryAt) benchmarkDividends += bar.dividend;
    }
    if (strictTimestamp(observations[0]?.at) !== benchmarkEntryAt || strictTimestamp(observations.at(-1)?.at) !== benchmarkExitAt) {
      errors.push(`${key}: benchmark source observations must span the exact entry and exit dates`);
    }
    const benchmarkLastClose = observations.at(-1)?.close;
    const benchmarkGross = (benchmarkLastClose + benchmarkDividends) / values.entryPrice - 1;
    const benchmarkNet = benchmarkGross - values.roundTripBps / 10000;
    if (Math.abs(benchmarkGross - values.grossReturn) > RETURN_REPLAY_TOLERANCE
      || Math.abs(benchmarkNet - benchmark.netReturn) > RETURN_REPLAY_TOLERANCE) errors.push(`${key}: benchmark return does not replay from its entry, exit, dividends, and costs`);
  }
  return errors;
}

function isOutcomeReplayStatus(status) {
  return status !== null && typeof status === 'object' && !Array.isArray(status)
    && typeof status.verified === 'boolean'
    && Array.isArray(status.errors)
    && status.errors.every(error => typeof error === 'string')
    && status.verified === (status.errors.length === 0);
}

function validateRow(row, rowIndex, strategy, cutoff, {
  ids = FEATURE_IDS[strategy], seen = new Set(), firmDates = new Set(),
  conflictingCoverageCohorts = new Set(), verifiedOutcomeBars = new Set(), outcomeReplayErrors = new Map(),
} = {}) {
    const errors = [];
    const identity = strategy === 'opportunity' ? row.securityMaster?.securityId : row.symbol;
    const key = `${identity ?? row.symbol ?? ''}:${row.asOf ?? ''}`;
    const firm = firmIdentity(row);
    const firmDateKey = `${firm}:${row.asOf ?? ''}`;
    if (seen.has(key)) errors.push(`${key}: duplicate observation`);
    seen.add(key);
    if (!firm) errors.push(`${key}: firm identity missing`);
    else if (strategy !== 'opportunity' && firmDates.has(firmDateKey)) errors.push(`${key}: duplicate firm/date observation`);
    firmDates.add(firmDateKey);

    const asOf = strictTimestamp(row.asOf);
    const observedAt = strictTimestamp(row.outcome?.observedAt);
    if (!row.symbol || !Number.isFinite(asOf) || asOf > cutoff) errors.push(`${key}: invalid identity/date or signal after report cutoff`);
    if (![0, 1].includes(row.outcome?.label)) errors.push(`${key}: outcome.label must be 0 or 1`);
    if (!Number.isFinite(observedAt) || observedAt <= asOf || observedAt > cutoff) errors.push(`${key}: outcome must be dated after asOf and no later than report cutoff`);
    const rightsReviewAt = strictTimestamp(row.dataRights?.review?.reviewedAt);
    if (row.dataRights?.researchUse !== true || typeof row.dataRights?.license !== 'string' || !row.dataRights.license.trim()
      || typeof row.dataRights?.evidence !== 'string' || !row.dataRights.evidence.trim()
      || row.dataRights?.review?.status !== 'approved' || typeof row.dataRights.review.reviewer !== 'string' || !row.dataRights.review.reviewer.trim()
      || typeof row.dataRights.review.scope !== 'string' || !row.dataRights.review.scope.trim()
      || typeof row.dataRights.review.evidence !== 'string' || !row.dataRights.review.evidence.trim()
      || !Number.isFinite(rightsReviewAt)) errors.push(`${key}: research-use rights require an approved, dated review with reviewer, scope, and evidence`);
    const featureLineage = ids.flatMap(id => row.features?.[id] == null ? []
      : (Array.isArray(row.sources?.[id]) ? row.sources[id] : [null]).map(source => ({role: `feature:${id}`, source})));
    let sourceLineage = featureLineage;
    if (strategy === 'opportunity') {
      if (verifiedOutcomeBars.has(rowIndex)) errors.push(...(outcomeReplayErrors.get(rowIndex) ?? []));
      else if (row.outcome?.sourcePriceBarsRef && !Array.isArray(row.outcome?.sourcePriceBars)) errors.push(`${key}: outcome-bar sidecar record has not passed integrity verification and replay`);
      else errors.push(...validateOpportunityReturnReplay(row,key));
      for (const attestation of row.coverage?.attestations ?? []) {
        const cohortKey = `${row.asOf}:${attestation.scope}`;
        if (conflictingCoverageCohorts.has(cohortKey)) errors.push(`${key}: ${attestation.scope} attestation conflicts with another row in the same asOf cohort`);
      }
      const mappingSource = row.securityMaster?.issuerMappingEvidence?.source;
      const terminalEvidenceSource = row.outcome?.terminalPayoffEvidence?.source;
      const costLineage = (policy, rolePrefix) => (policy?.components ?? []).map(component => ({
        role: `${rolePrefix}:${component?.id}`,
        source: component?.sourceEvidenceRef?.source,
      }));
      const requiredLineage = [
        ...featureLineage,
        {role: 'market_prices', source: row.outcome?.source},
        {role: 'benchmark', source: row.benchmark?.source},
        {role: 'security_identity', source: mappingSource},
        ...costLineage(row.outcome?.costPolicy, 'execution_cost'),
        ...costLineage(row.benchmark?.sourceValues?.costPolicy, 'benchmark_execution_cost'),
        ...opportunityCoverageSourceLineage(row),
        ...(terminalEvidenceSource ? [{role: 'terminal_payoff', source: terminalEvidenceSource}] : []),
      ];
      const sortLineage = entries => entries.map(entry => ({role: entry?.role, source: entry?.source})).sort((a,b) => String(a.role).localeCompare(String(b.role)) || String(a.source).localeCompare(String(b.source)));
      if (!Array.isArray(row.sourceLineage)
        || JSON.stringify(sortLineage(row.sourceLineage)) !== JSON.stringify(sortLineage(requiredLineage))) errors.push(`${key}: sourceLineage must exactly match feature, price, benchmark, security-identity, and terminal inputs`);
      sourceLineage = Array.isArray(row.sourceLineage) ? row.sourceLineage : [];
    }
    errors.push(...validateSourceRights(row.dataRights, sourceLineage.map(entry => entry.source), key));
    if (strategy === 'opportunity') {
      errors.push(...validateOpportunityPanelEvidence(row, {cutoff}));
      const grossReturn = row.outcome?.grossReturn;
      const netReturn = row.outcome?.netReturn;
      const costBps = row.outcome?.costBps;
      const terminal = ['delisted','acquired','bankrupt'].includes(row.securityMaster?.statusAtOutcome);
      const entryAt = strictTimestamp(row.outcome?.entryAt);
      const exitAt = strictTimestamp(row.outcome?.exitAt);
      const terminalAt = strictTimestamp(row.securityMaster?.terminalAt);
      const horizonEnd = entryAt + 183 * DAY_MS;
      if (row.outcome?.targetId !== OPPORTUNITY_TARGET) errors.push(`${key}: opportunity targetId must be ${OPPORTUNITY_TARGET}`);
      if (row.outcome?.method !== OPPORTUNITY_OUTCOME_METHOD) errors.push(`${key}: opportunity outcome method must be ${OPPORTUNITY_OUTCOME_METHOD}`);
      if (!finite(grossReturn) || grossReturn < -1) errors.push(`${key}: opportunity grossReturn must be a finite total return`);
      // A worthless terminal payoff can produce a gross -100% return plus
      // bounded round-trip costs; permit down to -200% at the 10,000 bps cap.
      if (!finite(netReturn) || netReturn < -2) errors.push(`${key}: opportunity netReturn must be a finite total return`);
      if (!finite(costBps) || costBps <= 0 || costBps > 10000) errors.push(`${key}: opportunity round-trip costBps must be positive and bounded`);
      if (finite(grossReturn) && finite(costBps) && finite(netReturn)
        && Math.abs(netReturn - (grossReturn - costBps / 10000)) > 1e-6) errors.push(`${key}: opportunity netReturn does not reconcile to grossReturn and costs`);
      const returnCalculation = row.outcome?.returnCalculation;
      if (returnCalculation?.shareBasis !== 'entry-share-equivalent'
        || !finite(returnCalculation?.entryPrice) || returnCalculation.entryPrice <= 0
        || !finite(returnCalculation?.exitValuePerEntryShare) || returnCalculation.exitValuePerEntryShare < 0
        || !finite(returnCalculation?.cashDividendsPerEntryShare) || returnCalculation.cashDividendsPerEntryShare < 0
        || (finite(grossReturn) && finite(returnCalculation?.entryPrice) && finite(returnCalculation?.exitValuePerEntryShare)
          && finite(returnCalculation?.cashDividendsPerEntryShare)
          && Math.abs(grossReturn - ((returnCalculation.exitValuePerEntryShare + returnCalculation.cashDividendsPerEntryShare) / returnCalculation.entryPrice - 1)) > 1e-6)) errors.push(`${key}: gross total return must reconcile to entry-share-equivalent exit value, dividends, and entry price`);
      if (finite(netReturn) && finite(row.outcome?.netUtility) && Math.abs(row.outcome.netUtility - netReturn) > 1e-6) errors.push(`${key}: opportunity netUtility must equal the cost-adjusted net total return`);
      if (finite(netReturn) && row.outcome?.label !== Number(netReturn >= 0.5)) errors.push(`${key}: opportunity label must match net total return >= 50%`);
      if (!row.firmId && !row.cik && !row.companyId) errors.push(`${key}: opportunity issuer identity (firmId, CIK, or companyId) is required; ticker-only identity is unsafe`);
      if (typeof row.securityMaster?.securityId !== 'string' || !row.securityMaster.securityId.trim()) errors.push(`${key}: permanent securityMaster.securityId is required`);
      if (!row.securityMaster?.issuerId || String(row.securityMaster.issuerId) !== firm) errors.push(`${key}: security-to-issuer association must match the feature issuer identity`);
      const mappingEvidence = row.securityMaster?.issuerMappingEvidence;
      if (typeof mappingEvidence?.source !== 'string' || !mappingEvidence.source.trim()
        || !/^[a-f0-9]{64}$/i.test(mappingEvidence.recordSha256 ?? '')
        || !Number.isFinite(strictTimestamp(mappingEvidence.availableAt)) || strictTimestamp(mappingEvidence.availableAt) > asOf) errors.push(`${key}: dated, hashed security-to-issuer mapping evidence available by asOf is required`);
      if (row.securityMaster?.listedAtAsOf !== true) errors.push(`${key}: opportunity security must be verified as listed at asOf`);
      if (row.securityMaster?.securityType !== 'us-common-equity') errors.push(`${key}: opportunity universe requires a verified U.S.-listed common equity`);
      if (!/^[A-Z]{3}$/.test(row.outcome?.currency ?? '') || row.benchmark?.currency !== row.outcome?.currency) errors.push(`${key}: outcome and benchmark currencies must be the same ISO currency`);
      if (row.outcome?.priceAdjustment !== 'split-adjusted-entry-share-equivalent-close-separate-cash-dividends'
        || row.outcome?.dividendBasis !== 'ex-date-cash-per-entry-share-equivalent') errors.push(`${key}: opportunity outcome has an unsupported price/dividend basis`);
      if (!Number.isFinite(entryAt) || entryAt < asOf || entryAt > asOf + 7 * DAY_MS) errors.push(`${key}: executable entry must occur at or within seven days after asOf`);
      if (!Number.isFinite(exitAt) || exitAt < entryAt || !Number.isFinite(observedAt) || observedAt < exitAt) errors.push(`${key}: outcome exit/observed timestamps are invalid`);
      if (!terminal && Number.isFinite(exitAt) && (exitAt < horizonEnd || exitAt > horizonEnd + 7 * DAY_MS)) errors.push(`${key}: opportunity outcome has not matured for the 183-day horizon from executable entry`);
      if (terminal && (!Number.isFinite(terminalAt) || terminalAt !== exitAt || terminalAt > horizonEnd || row.outcome?.terminalPayoffIncluded !== true)) errors.push(`${key}: terminal outcome requires the dated final shareholder payoff within the 183-day holding horizon`);
      if (!terminal && (row.outcome?.terminalPayoffIncluded !== false || row.securityMaster?.terminalAt != null || row.outcome?.terminalPayoffEvidence != null)) errors.push(`${key}: nonterminal outcome cannot carry terminal payoff state or evidence`);
      if ((terminal && !['delisted','acquired','bankrupt'].includes(row.securityMaster?.statusAtOutcome))
        || (!terminal && row.securityMaster?.statusAtOutcome !== 'listed')) errors.push(`${key}: security status, terminal date, and terminal-payoff flag must agree`);
      if (terminal) {
        const payoffEvidence = row.outcome?.terminalPayoffEvidence;
        const evidenceAt = strictTimestamp(payoffEvidence?.availableAt);
        if (typeof payoffEvidence?.source !== 'string' || !payoffEvidence.source.trim()
          || typeof payoffEvidence?.evidenceRef !== 'string' || !payoffEvidence.evidenceRef.trim()
          || !/^[a-f0-9]{64}$/i.test(payoffEvidence?.recordSha256 ?? '')
          || payoffEvidence?.currency !== row.outcome?.currency
          || payoffEvidence?.shareBasis !== 'entry-share-equivalent'
          || !finite(payoffEvidence?.proceedsPerEntryShare) || payoffEvidence.proceedsPerEntryShare < 0
          || !['settled', 'resolved_worthless'].includes(payoffEvidence?.settlementStatus)
          || (payoffEvidence?.settlementStatus === 'resolved_worthless' && payoffEvidence.proceedsPerEntryShare !== 0)
          || !Number.isFinite(evidenceAt) || evidenceAt > observedAt || evidenceAt > cutoff) errors.push(`${key}: terminal shareholder payoff requires dated, hashed final source evidence in the outcome currency`);
        if (finite(returnCalculation?.exitValuePerEntryShare) && finite(payoffEvidence?.proceedsPerEntryShare)
          && returnCalculation.exitValuePerEntryShare !== payoffEvidence.proceedsPerEntryShare) errors.push(`${key}: terminal return calculation must use the evidenced proceeds per entry-share equivalent`);
      }
      if (row.outcome?.dividendsIncluded !== true || row.outcome?.corporateActionsApplied !== true) errors.push(`${key}: total return must include dividends and corporate actions`);
      if (typeof row.outcome?.source !== 'string' || !row.outcome.source.trim()) errors.push(`${key}: opportunity outcome source is required`);
      if (!['listed','delisted','acquired','bankrupt'].includes(row.securityMaster?.statusAtOutcome)) errors.push(`${key}: opportunity terminal security status is required`);
      const benchmarkAvailableAt = strictTimestamp(row.benchmark?.availableAt);
      const benchmarkExitAt = strictTimestamp(row.benchmark?.exitAt);
      if (!finite(row.benchmark?.score) || row.benchmark.score < 0 || row.benchmark.score > 1
        || typeof row.benchmark?.source !== 'string' || !row.benchmark.source.trim()
        || strictTimestamp(row.benchmark?.entryAt) !== entryAt || benchmarkExitAt !== exitAt
        || !Number.isFinite(benchmarkAvailableAt) || benchmarkAvailableAt < benchmarkExitAt || benchmarkAvailableAt > cutoff
        || !finite(row.benchmark?.netReturn)) errors.push(`${key}: locked benchmark must have a source and matching executable entry/exit observations`);
    }

    for (const id of ids) {
      const value = row.features?.[id];
      if (value != null && (!finite(value) || value < 0 || value > 1)) errors.push(`${key}: ${id} must be between 0 and 1`);
      if (strategy === 'opportunity') {
        const audit = row.factorAudit?.[id];
        const expectedState = value == null ? 'missing' : 'sourced';
        if (!audit || audit.coverageState !== expectedState || audit.featureValue !== value || !finite(audit.score)
          || audit.score < 0 || audit.score > 10 || (value == null ? audit.score !== 0 : Math.abs(audit.score / 10 - value) > RETURN_REPLAY_TOLERANCE)
          || JSON.stringify(audit.sources ?? []) !== JSON.stringify(row.sources?.[id] ?? [])) {
          errors.push(`${key}: ${id} factorAudit does not reconcile to the admitted feature value and source lineage`);
        }
        if (audit) {
          const replay=replayOpportunityFactor(id,audit);
          if (replay.status==='invalid') errors.push(...replay.errors.map(message=>`${key}: ${message}`));
        }
      }
      const availableAt = row.availableAt?.[id];
      const periodEnd = row.periodEnd?.[id];
      const source = row.sources?.[id];
      if (value != null && availableAt == null) errors.push(`${key}: ${id} availableAt missing`);
      if (value != null && periodEnd == null) errors.push(`${key}: ${id} periodEnd missing`);
      if (value != null && (!Array.isArray(source) || !source.length || source.some(reference => typeof reference !== 'string' || !reference.trim()))) errors.push(`${key}: ${id} source references missing`);
      if (availableAt != null) {
        const available = strictTimestamp(availableAt);
        if (!Number.isFinite(available)) errors.push(`${key}: ${id} has invalid availableAt`);
        else if (available > asOf) errors.push(`${key}: ${id} is future evidence`);
      }
      if (periodEnd != null) {
        const period = strictTimestamp(periodEnd);
        if (!Number.isFinite(period)) errors.push(`${key}: ${id} has invalid periodEnd`);
        else if (period > asOf) errors.push(`${key}: ${id} period ends after asOf`);
      }
    }
    if (row.benchmark?.availableAt != null && !Number.isFinite(strictTimestamp(row.benchmark.availableAt))) errors.push(`${key}: benchmark availableAt is invalid`);

    for (const safetyKey of SAFETY_KEYS) {
      if (!['PASS', 'FAIL', 'UNKNOWN'].includes(row.safety?.[safetyKey])) errors.push(`${key}: ${safetyKey} safety state missing`);
    }
    return errors;
}

function collectCoverageConflicts(rows) {
  const coverageByAsOf = new Map();
  const conflictingCoverageCohorts = new Set();
  for (const row of rows) for (const attestation of row.coverage?.attestations ?? []) {
    const cohortKey = `${row.asOf}:${attestation.scope}`;
    const signature = JSON.stringify({source:attestation.source,sourceArtifactSha256:attestation.sourceArtifactSha256,auditReportSha256:attestation.auditReportSha256,coverageStart:attestation.coverageStart,coverageEnd:attestation.coverageEnd,expectedRecords:attestation.expectedRecords,verifiedRecords:attestation.verifiedRecords});
    const existing = coverageByAsOf.get(cohortKey);
    if (existing !== undefined && existing !== signature) conflictingCoverageCohorts.add(cohortKey);
    else if (existing === undefined) coverageByAsOf.set(cohortKey, signature);
  }
  return conflictingCoverageCohorts;
}

export function validateRows(rows, strategy, cutoff, {verifiedOutcomeBars = new Set(), outcomeReplayErrors = new Map()} = {}) {
  const ids = FEATURE_IDS[strategy];
  const seen = new Set();
  const firmDates = new Set();
  const conflictingCoverageCohorts = strategy === 'opportunity' ? collectCoverageConflicts(rows) : new Set();
  const state = {ids, seen, firmDates, conflictingCoverageCohorts, verifiedOutcomeBars, outcomeReplayErrors};
  const rowErrors = rows.map((row, rowIndex) => validateRow(row, rowIndex, strategy, cutoff, state));
  return {errors:rowErrors.flat(), rowErrors};
}

/**
 * Validate a replayable Opportunity row stream without retaining its rows or
 * all error strings. The first pass records an ordered content digest and
 * cross-row coverage conflicts; the second pass validates rows and writes
 * exact per-row diagnostics in bounded transactional batches. The sink must
 * implement begin(), writeBatch(entries), commit(), and rollback(error); its
 * writes must remain staged and invisible until commit, since stream drift is
 * detected at the end of the second pass. The current in-memory identity sets
 * are explicitly capped at 50,000 rows pending a DB-backed duplicate index.
 * The result contains aggregate error counts and at most maxErrorSamples
 * {index,error} entries; errorSamplesTruncated is true when later errors were
 * omitted. Exact complete diagnostics are available only through the sink.
 * `outcomeReplayStatus(row, index)` may return {verified:true, errors:[]} after
 * a sidecar verifier has independently checked that row's outcome record.
 * `expandTrace(row, index)` may attach verified row-trace fields before checks.
 */
export async function validateOpportunityRowStream({
  streamRows,
  expectedRowCount,
  cutoff,
  featureIds = FEATURE_IDS.opportunity,
  outcomeReplayStatus = async () => null,
  expandTrace = async row => row,
  sink,
  batchSize = 256,
  maxErrorSamples = 100,
  maxObservations = 50_000,
  maxBytes = 256 * 1024 * 1024,
  maxRecordBytes = 4 * 1024 * 1024,
} = {}) {
  if (typeof streamRows !== 'function') throw new TypeError('streamRows must be a replayable row factory');
  if (!Number.isSafeInteger(expectedRowCount) || expectedRowCount < 0) throw new TypeError('expectedRowCount must be a non-negative safe integer');
  if (!finite(typeof cutoff === 'string' ? strictTimestamp(cutoff) : cutoff)) throw new TypeError('cutoff must be a finite timestamp or strict ISO date/timestamp');
  if (!Array.isArray(featureIds) || featureIds.length < 1 || featureIds.some(id => typeof id !== 'string' || !id.trim()) || new Set(featureIds).size !== featureIds.length) throw new TypeError('featureIds must contain unique non-empty strings');
  if (typeof outcomeReplayStatus !== 'function' || typeof expandTrace !== 'function') throw new TypeError('sidecar callbacks must be functions');
  if (!sink || ['begin','writeBatch','commit','rollback'].some(method => typeof sink[method] !== 'function')) throw new TypeError('diagnostic sink must implement begin, writeBatch, commit, and rollback');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 4096) throw new TypeError('batchSize must be from 1 to 4096');
  if (!Number.isSafeInteger(maxErrorSamples) || maxErrorSamples < 0 || maxErrorSamples > 10000) throw new TypeError('maxErrorSamples must be from 0 to 10000');
  if (!Number.isSafeInteger(maxObservations) || maxObservations < 1 || maxObservations > 50_000) throw new TypeError('maxObservations must be from 1 to 50000');
  if (expectedRowCount > maxObservations) throw new Error(`row stream declares ${expectedRowCount} rows; bounded validation limit is ${maxObservations}`);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024
    || !Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1 || maxRecordBytes > maxBytes) throw new TypeError('stream validation byte limits are invalid');

  const contentDigest = crypto.createHash('sha256');
  let firstPassCount = 0, firstPassBytes = 0;
  const coverageByAsOf = new Map();
  const conflictingCoverageCohorts = new Set();
  for await (const row of streamRows()) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError(`row stream entry ${firstPassCount} must be an object`);
    const serialized = JSON.stringify(row);
    if (typeof serialized !== 'string') throw new TypeError(`row stream entry ${firstPassCount} is not JSON serializable`);
    const serializedBytes = Buffer.byteLength(serialized);
    if (serializedBytes > maxRecordBytes) throw new Error(`row stream entry ${firstPassCount} exceeds the ${maxRecordBytes}-byte record limit`);
    firstPassBytes += serializedBytes + 1;
    if (firstPassBytes > maxBytes) throw new Error(`row stream exceeds the ${maxBytes}-byte validation limit`);
    contentDigest.update(serialized).update('\n');
    for (const attestation of row.coverage?.attestations ?? []) {
      const cohortKey = `${row.asOf}:${attestation.scope}`;
      const signature = JSON.stringify({source:attestation.source,sourceArtifactSha256:attestation.sourceArtifactSha256,auditReportSha256:attestation.auditReportSha256,coverageStart:attestation.coverageStart,coverageEnd:attestation.coverageEnd,expectedRecords:attestation.expectedRecords,verifiedRecords:attestation.verifiedRecords});
      const existing = coverageByAsOf.get(cohortKey);
      if (existing !== undefined && existing !== signature) conflictingCoverageCohorts.add(cohortKey);
      else if (existing === undefined) coverageByAsOf.set(cohortKey, signature);
    }
    firstPassCount += 1;
    if (firstPassCount > expectedRowCount) throw new Error(`row stream first pass yielded more than expected ${expectedRowCount} rows`);
  }
  if (firstPassCount !== expectedRowCount) throw new Error(`row stream first pass yielded ${firstPassCount} rows; expected ${expectedRowCount}`);
  const expectedDigest = contentDigest.digest('hex');

  const sharedState = {
    ids:featureIds,
    seen:new Set(),
    firmDates:new Set(),
    conflictingCoverageCohorts,
  };
  const batch = [];
  const samples = [];
  let secondPassCount = 0, secondPassBytes = 0, errorCount = 0, rejectedRows = 0, invalidRows = 0, excludedRows = 0;
  const secondPassDigest = crypto.createHash('sha256');
  let transactionStarted = false;
  try {
    await sink.begin({expectedRowCount});
    transactionStarted = true;
    const flush = async () => {
      if (!batch.length) return;
      await sink.writeBatch(batch.splice(0, batch.length));
    };
    for await (const originalRow of streamRows()) {
      if (!originalRow || typeof originalRow !== 'object' || Array.isArray(originalRow)) throw new TypeError(`row stream entry ${secondPassCount} must be an object`);
      const serialized = JSON.stringify(originalRow);
      if (typeof serialized !== 'string') throw new TypeError(`row stream entry ${secondPassCount} is not JSON serializable`);
      const serializedBytes = Buffer.byteLength(serialized);
      if (serializedBytes > maxRecordBytes) throw new Error(`row stream entry ${secondPassCount} exceeds the ${maxRecordBytes}-byte record limit`);
      secondPassBytes += serializedBytes + 1;
      if (secondPassBytes > maxBytes) throw new Error(`row stream exceeds the ${maxBytes}-byte validation limit`);
      secondPassDigest.update(serialized).update('\n');
      if (secondPassCount >= expectedRowCount) throw new Error(`row stream second pass yielded more than expected ${expectedRowCount} rows`);

      const row = await expandTrace(originalRow, secondPassCount);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError(`expanded row ${secondPassCount} must be an object`);
      const replay = await outcomeReplayStatus(originalRow, secondPassCount);
      if (replay != null && (typeof replay !== 'object' || Array.isArray(replay))) throw new TypeError(`outcome replay status for row ${secondPassCount} must be an object`);
      const verifiedOutcomeBars = replay?.verified === true ? new Set([secondPassCount]) : new Set();
      const replayErrors = Array.isArray(replay?.errors) ? replay.errors : [];
      if (replayErrors.some(message => typeof message !== 'string')) throw new TypeError(`outcome replay errors for row ${secondPassCount} must be strings`);
      const outcomeReplayErrors = replayErrors.length ? new Map([[secondPassCount,replayErrors]]) : new Map();
      const errors = validateRow(row, secondPassCount, 'opportunity', typeof cutoff === 'string' ? strictTimestamp(cutoff) : cutoff, {
        ...sharedState,
        verifiedOutcomeBars,
        outcomeReplayErrors,
      });
      const status = errors.length ? 'INVALID'
        : SAFETY_KEYS.every(key => row.safety?.[key] === 'PASS') ? 'VALID' : 'EXCLUDED';
      if (errors.length) { rejectedRows += 1; invalidRows += 1; }
      else if (status === 'EXCLUDED') excludedRows += 1;
      errorCount += errors.length;
      for (const message of errors) {
        if (samples.length >= maxErrorSamples) break;
        samples.push({index:secondPassCount,error:message});
      }
      batch.push({index:secondPassCount,status,errors});
      secondPassCount += 1;
      if (batch.length >= batchSize) await flush();
    }
    await flush();
    const actualDigest = secondPassDigest.digest('hex');
    if (secondPassCount !== expectedRowCount) throw new Error(`row stream second pass yielded ${secondPassCount} rows; expected ${expectedRowCount}`);
    if (actualDigest !== expectedDigest) throw new Error('row stream order or content changed between validation passes');
    await sink.commit();
    transactionStarted = false;
    return {
      status:'VALIDATED',
      rows:secondPassCount,
      validRows:secondPassCount-rejectedRows-excludedRows,
      invalidRows,
      excludedRows,
      rejectedRows,
      errorCount,
      errorSamples:samples,
      errorSamplesTruncated:errorCount>samples.length,
      contentSha256:actualDigest,
      coverageConflictCohorts:conflictingCoverageCohorts.size,
    };
  } catch (error) {
    if (transactionStarted) await sink.rollback(error).catch(() => {});
    throw error;
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0.5;
}

function fit(train, ids, maximumIterations = MAXIMUM_FIT_ITERATIONS) {
  const medians = Object.fromEntries(ids.map(id => [id, median(train.map(row => row.features?.[id]).filter(finite))]));
  const coefficients = ids.map(() => 0);
  let intercept = 0;
  if (!train.length) return {ids, coefficients, intercept, medians, converged: false, iterations: 0, gradientNorm: null, objective: null};

  const evaluate = () => {
    const gradient = ids.map(() => 0);
    let biasGradient = 0;
    let logLoss = 0;
    for (const row of train) {
      const vector = ids.map(id => finite(row.features?.[id]) ? row.features[id] : medians[id]);
      const linear = intercept + coefficients.reduce((sum, coefficient, index) => sum + coefficient * vector[index], 0);
      const error = sigmoid(linear) - row.outcome.label;
      const probability = Math.max(1e-12, Math.min(1 - 1e-12, sigmoid(linear)));
      logLoss -= row.outcome.label * Math.log(probability) + (1 - row.outcome.label) * Math.log(1 - probability);
      biasGradient += error;
      for (let index = 0; index < coefficients.length; index += 1) gradient[index] += error * vector[index];
    }
    const normalizedGradient = gradient.map((value, index) => value / train.length + FIT_L2_LAMBDA * coefficients[index]);
    const normalizedBiasGradient = biasGradient / train.length;
    const gradientNorm = Math.sqrt(normalizedBiasGradient ** 2 + normalizedGradient.reduce((sum, value) => sum + value ** 2, 0));
    const objective = logLoss / train.length + FIT_L2_LAMBDA * coefficients.reduce((sum, value) => sum + value ** 2, 0) / 2;
    return {gradient: normalizedGradient, biasGradient: normalizedBiasGradient, gradientNorm, objective};
  };

  let iterations = 0;
  for (let epoch = 0; epoch < maximumIterations; epoch += 1) {
    const state = evaluate();
    if (!finite(state.gradientNorm) || !finite(state.objective)) break;
    if (state.gradientNorm <= FIT_GRADIENT_TOLERANCE) break;
    intercept -= FIT_LEARNING_RATE * state.biasGradient;
    for (let index = 0; index < coefficients.length; index += 1) {
      coefficients[index] -= FIT_LEARNING_RATE * state.gradient[index];
    }
    iterations = epoch + 1;
  }
  const finalState = evaluate();
  return {
    ids, coefficients, intercept, medians,
    converged: finite(finalState.gradientNorm) && finalState.gradientNorm <= FIT_GRADIENT_TOLERANCE,
    iterations,
    gradientNorm: finite(finalState.gradientNorm) ? finalState.gradientNorm : null,
    objective: finite(finalState.objective) ? finalState.objective : null,
  };
}

function modelScore(model, row) {
  return model.intercept + model.ids.reduce((sum, id, index) => {
    const value = finite(row.features?.[id]) ? row.features[id] : model.medians[id];
    return sum + model.coefficients[index] * value;
  }, 0);
}

function chooseThreshold(model, rows) {
  if (!rows.length) return 0.5;
  const candidates = [...new Set(rows.map(row => sigmoid(modelScore(model, row))))].sort((a, b) => a - b);
  const minimumSelected = Math.max(10, Math.ceil(rows.length * 0.05));
  return candidates.reduce((best, threshold) => {
    const predicted = rows.filter(row => sigmoid(modelScore(model, row)) >= threshold);
    if (predicted.length < minimumSelected) return best;
    const positives = rows.filter(row => row.outcome.label === 1).length;
    const truePositives = predicted.filter(row => row.outcome.label === 1).length;
    const precision = predicted.length ? truePositives / predicted.length : 0;
    const recall = positives ? truePositives / positives : 0;
    const utilities = predicted.map(row => row.outcome?.netUtility).filter(finite);
    // Selection is for net utility when the validation data carries execution
    // costs. Classification quality is only a fallback for incomplete research
    // fixtures and can never approve a model because cost coverage is gated.
    const utility = utilities.length === predicted.length ? mean(utilities) : precision * 0.7 + recall * 0.3;
    return utility > best.utility ? {threshold, utility} : best;
  }, {threshold: 0.5, utility: -1}).threshold;
}

function monthKey(row) {
  return typeof row.asOf === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.asOf) ? row.asOf.slice(0, 7) : null;
}

function outcomeObservedAt(row) {
  const outcomeAt = strictTimestamp(row.outcome?.observedAt);
  const benchmarkAt = row.benchmark?.availableAt == null ? NaN : strictTimestamp(row.benchmark.availableAt);
  return Number.isFinite(benchmarkAt) ? Math.max(outcomeAt, benchmarkAt) : outcomeAt;
}

function monthlyTopDecile(rows, score) {
  const byMonth = new Map();
  for (const row of rows) {
    const month = monthKey(row);
    const value = score(row);
    if (month === null || !finite(value)) continue;
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push({row, score: value, tie: String(row.securityMaster?.securityId ?? row.symbol ?? row.firmId ?? row.cik ?? '')});
  }
  return [...byMonth.entries()].sort(([left], [right]) => left.localeCompare(right)).flatMap(([month, values]) => {
    const ordered = values.sort((left, right) => right.score - left.score || (left.tie < right.tie ? -1 : left.tie > right.tie ? 1 : 0));
    if (ordered.length < 10) return [];
    let remaining = ordered.length * 0.1, selectedWeight = 0, positiveWeight = 0, utilityTotal = 0, utilityComplete = true;
    for (const item of ordered) {
      if (remaining <= 0) break;
      const weight = Math.min(1, remaining);
      selectedWeight += weight;
      positiveWeight += item.row.outcome.label * weight;
      if (finite(item.row.outcome?.netUtility)) utilityTotal += item.row.outcome.netUtility * weight;
      else utilityComplete = false;
      remaining -= weight;
    }
    const baseRate = mean(values.map(item => item.row.outcome.label));
    return [{month, rows: values.length, baseRate, topDecileLift: baseRate > 0 ? (positiveWeight / selectedWeight) / baseRate : null, topDecileNetUtility: utilityComplete && selectedWeight ? utilityTotal / selectedWeight : null}];
  });
}

function monthlyRankingMetrics(rows, score) {
  const usable = rows.filter(row => finite(score(row)));
  const months = monthlyTopDecile(usable, score);
  const liftMonths = months.filter(month => month.baseRate > 0 && finite(month.topDecileLift));
  const utilityMonths = months.filter(month => finite(month.topDecileNetUtility));
  return {
    rows: usable.length,
    coverage: rows.length ? usable.length / rows.length : 0,
    auc: auc(usable, score),
    crossSections: months.length,
    topDecileLift: liftMonths.length ? mean(liftMonths.map(month => month.topDecileLift)) : null,
    topDecileNetUtility: utilityMonths.length === months.length && months.length ? mean(utilityMonths.map(month => month.topDecileNetUtility)) : null,
    utilityCoverage: months.length ? utilityMonths.length / months.length : 0,
  };
}

async function researchImplementationHash() {
  const dependencies = [
    'weight-lab.mjs', 'opportunity-validation.mjs', 'opportunity-panel-evidence.mjs',
    'build-opportunity-training.mjs', 'dependent-bootstrap.mjs', 'evaluation-ledger.mjs', 'source-rights.mjs', 'source-rights-artifacts.mjs',
    'opportunity-source-evidence.mjs', 'source-evidence-bundle.mjs', 'opportunity-grade-replay.mjs',
    'opportunity-execution-cost-policy.mjs',
    'opportunity-outcome-bars.mjs',
    'opportunity-row-trace.mjs','opportunity-jsonl-sort.mjs',
    'opportunity-panel-admission.mjs','opportunity-panel-observations.mjs','opportunity-panel-store.mjs','opportunity-panel-split-plan.mjs','opportunity-rolling-fold-plan.mjs','opportunity-panel-report-summary.mjs','opportunity-stream-fit.mjs','opportunity-stream-fit-adapter.mjs','opportunity-stream-threshold.mjs','compact-final-metrics.mjs','final-test-replay-lifecycle.mjs','jsonl-stream.mjs',
  ];
  const hashes = await Promise.all(dependencies.map(async name => {
    const contents = await fs.readFile(new URL(`./${name}`, import.meta.url));
    return [name, hash(contents)];
  }));
  return hash(JSON.stringify(hashes));
}

function researchProtocol(strategy, minimum, implementationHash, maximumIterations) {
  const bootstrapBlockMonths = BOOTSTRAP_BLOCK_MONTHS[strategy];
  return {
    features: FEATURE_IDS[strategy],
    implementationHash,
    minimum,
    inputResourceBudget: {
      version: JSONL_INPUT_BUDGET.version,
      maxBytes: JSONL_INPUT_BUDGET.maxBytes,
      maxObservations: JSONL_INPUT_BUDGET.maxObservations,
    },
    opportunityBuilderInputBudget:strategy==='opportunity'?OPPORTUNITY_SORTED_INPUT_BUDGET:null,
    outcomeBarsArtifact:strategy==='opportunity'?{
      schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,
      artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
      maxBytes:OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,
      maxRecordBytes:OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES,
      orderedJoin:'strictly sorted asOf/securityId panel rows and one exact stable record per row',
      trustAnchor:'independently trusted source-evidence manifest artifact SHA-256/bytes/recordCount; adjacent panel manifest is not sufficient',
      benchmarkObservations:'stored in the same hash-bound sidecar record; exact benchmark reference joins source, identity, entry, exit, currency, share basis, observations SHA-256',
    }:null,
    rowTraceArtifact:strategy==='opportunity'?{
      schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,
      artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,
      maxBytes:OPPORTUNITY_ROW_TRACE_MAX_BYTES,
      maxRecordBytes:OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES,
      maxRecords:OPPORTUNITY_ROW_TRACE_MAX_RECORDS,
      orderedJoin:'strictly sorted asOf/securityId panel rows and one exact stable record per row',
      movedFields:['factorAudit','dataRights','sourceEvidenceBindings'],
      independentlyPinned:true,
    }:null,
    developmentHistoryFloorMonths: strategy === 'opportunity' ? minimum.months : null,
    developmentHistoryFloorScope: strategy === 'opportunity' ? 'DIAGNOSTIC_ONLY' : null,
    executionCostPolicy: strategy === 'opportunity' ? {
      version: OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,
      calibrationStatus: OPPORTUNITY_EXECUTION_COST_CALIBRATION,
      components: [...OPPORTUNITY_EXECUTION_COST_COMPONENTS],
      empiricalCalibration: 'NOT_ESTABLISHED',
      sensitivity: 'BLOCKED_NOT_RUN_UNTIL_EMPIRICAL_INPUTS_EXIST',
    } : null,
    split: '60/20/20 chronological by unique asOf date; purge on the later of outcome observedAt and benchmark availableAt',
    holdout: 'fixed 20% firm hash bucket >= 80; firm identity uses firmId/firm/CIK before symbol, and all aliases are excluded from holdout training and threshold selection',
    regularization: `logistic L2 lambda=${FIT_L2_LAMBDA}; full-batch gradient descent with fixed step size ${FIT_LEARNING_RATE}; max ${maximumIterations} steps; convergence requires gradient norm <= ${FIT_GRADIENT_TOLERANCE}`,
    uncertainty: `paired issuer-cluster and contiguous calendar-month moving-block bootstrap; ${bootstrapBlockMonths}-month blocks for the ${strategy} outcome horizon; 1,000 repetitions; requires at least 20 issuer clusters and ${MINIMUM_INDEPENDENT_TEST_BLOCKS} independent test blocks; run on both chronological test and untouched-issuer test; interval is unavailable when test history is shorter`,
    finalTestWindow: strategy === 'opportunity' ? {
      blockLengthMonths: bootstrapBlockMonths,
      minimumIndependentBlocks: MINIMUM_INDEPENDENT_TEST_BLOCKS,
      minimumContiguousTestMonths: bootstrapBlockMonths * MINIMUM_INDEPENDENT_TEST_BLOCKS,
      approximateContinuousHistoryMonthsAt20PercentTestSplit: Math.ceil(bootstrapBlockMonths * MINIMUM_INDEPENDENT_TEST_BLOCKS / 0.2),
      partitions: ['chronologicalTest', 'issuerHoldoutTest'],
      gate: 'derived from the actual paired test months and their calendar gaps before fitting, threshold selection, or final-test ledger access',
    } : null,
    labels: strategy === 'opportunity'
      ? `${OPPORTUNITY_TARGET}; net total return >= 50% after round-trip cost, measured from next executable entry through the 183-day horizon or terminal payoff; no synthetic labels`
      : 'provided point-in-time future outcomes with gross return, execution cost and net utility; no synthetic labels',
    rankingMetrics:'report ROC-AUC and non-interpolated average precision with positive-rate baseline/lift for rare labels; report monthly top-decile lift and cost-adjusted net utility with paired uncertainty; raw sigmoid is not a probability',
    missingFeatureTreatment: 'training median only; missingness remains in source coverage and cannot become PASS',
    minimumFeatureCoveragePerPartition: MINIMUM_FEATURE_COVERAGE_PER_PARTITION,
    minimumDistinctIssuersPerOutcomeClassPerPartition: MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT,
    probability: 'not available until post-fit calibration passes the locked validation protocol; raw sigmoid is diagnostics only',
    safety: 'FAIL/UNKNOWN safety rows excluded from learning; they remain non-qualified in production',
    finalTestReuseControl: 'local hash-chained ledger with separate integrity head; overlapping signal-to-outcome-observation months are blocked for repeated evaluations of this strategy; local files are not tamper-proof',
  };
}

export function metrics(model, rows, threshold = 0.5) {
  const scored = rows.map(row => ({row, score: modelScore(model, row), rawProbability: sigmoid(modelScore(model, row))}));
  const predicted = scored.filter(item => item.rawProbability >= threshold);
  const positives = rows.filter(row => row.outcome.label === 1).length;
  const truePositives = predicted.filter(item => item.row.outcome.label === 1).length;
  const positiveRate=mean(rows.map(row=>row.outcome.label));
  const ap=averagePrecision(scored,item=>item.score,item=>item.row.outcome.label);
  return {
    rows: rows.length,
    positiveRate,
    auc: auc(scored, item => item.score, item => item.row.outcome.label),
    averagePrecision:ap,
    averagePrecisionBaseline:positiveRate,
    averagePrecisionLift:ap!==null&&positiveRate>0?ap/positiveRate:null,
    threshold,
    precision: predicted.length ? truePositives / predicted.length : 0,
    recall: positives ? truePositives / positives : 0,
    // The logistic output is deliberately not a publishable probability. No
    // calibration model has passed the locked validation protocol yet.
    probability: null,
    calibrationStatus: 'uncalibrated',
    uncalibratedSigmoidBrierDiagnostic: rows.length ? mean(scored.map(item => (item.rawProbability - item.row.outcome.label) ** 2)) : null,
    uncalibratedSigmoidLogLossDiagnostic: rows.length ? -mean(scored.map(item => {
      const probability = Math.max(1e-9, Math.min(1 - 1e-9, item.rawProbability));
      return item.row.outcome.label * Math.log(probability) + (1 - item.row.outcome.label) * Math.log(1 - probability);
    })) : null,
    ...monthlyRankingMetrics(rows, row => modelScore(model, row)),
  };
}

export function rankCorrelation(model, rows) {
  const usable = rows.filter(row => finite(row.outcome?.netUtility));
  if (usable.length < 3) return null;
  const rank = (values) => {
    const ordered = values.map((value, index) => ({value, index})).sort((a, b) => a.value - b.value);
    const result = Array(values.length);
    for (let start = 0; start < ordered.length;) {
      let end = start + 1;
      while (end < ordered.length && ordered[end].value === ordered[start].value) end += 1;
      const average = (start + end - 1) / 2;
      for (let index = start; index < end; index += 1) result[ordered[index].index] = average;
      start = end;
    }
    return result;
  };
  const x = rank(usable.map(row => modelScore(model, row))), y = rank(usable.map(row => row.outcome.netUtility));
  const mx = mean(x), my = mean(y);
  const numerator = x.reduce((sum, value, index) => sum + (value - mx) * (y[index] - my), 0);
  const denominator = Math.sqrt(x.reduce((sum, value) => sum + (value - mx) ** 2, 0) * y.reduce((sum, value) => sum + (value - my) ** 2, 0));
  return denominator ? numerator / denominator : null;
}

export {monthlyRankingMetrics};

function exactWeights(model) {
  const magnitudes = model.coefficients.map(Math.abs);
  const total = magnitudes.reduce((sum, value) => sum + value, 0);
  const rows = model.ids.map((id, index) => ({
    id,
    coefficient: model.coefficients[index],
    weight: null,
    direction: model.coefficients[index] === 0 ? 'neutral' : model.coefficients[index] > 0 ? 'positive' : 'negative',
  }));
  if (!total) return {rows, total: 0};

  const basis = magnitudes.map(value => value / total * 10000);
  let assigned = 0;
  for (let index = 0; index < rows.length; index += 1) {
    rows[index].weightBasisPoints = Math.floor(basis[index]);
    assigned += rows[index].weightBasisPoints;
  }
  const remainderOrder = basis.map((value, index) => ({index, remainder: value - Math.floor(value)})).sort((a, b) => b.remainder - a.remainder);
  for (let index = 0; index < 10000 - assigned; index += 1) rows[remainderOrder[index % remainderOrder.length].index].weightBasisPoints += 1;
  for (const row of rows) row.weight = row.weightBasisPoints / 100;
  return {rows, total};
}

function rollingSignStability(rows, strategy, maximumIterations) {
  const dates = [...new Set(rows.map(row => Date.parse(row.asOf)).filter(Number.isFinite))].sort((a, b) => a - b);
  if (dates.length < 6) return {
    stability: Object.fromEntries(FEATURE_IDS[strategy].map(id => [id, null])),
    folds: [],
  };
  const signs = Object.fromEntries(FEATURE_IDS[strategy].map(id => [id, []]));
  const folds = [];
  for (const fraction of [0.5, 0.65, 0.8]) {
    const cutoff = dates[Math.floor(dates.length * fraction)];
    // A historical fold may only use labels already observed at its cutoff.
    // Filtering by signal date alone leaked future outcomes into stability.
    const foldRows = rows.filter(row => Date.parse(row.asOf) <= cutoff && outcomeObservedAt(row) <= cutoff);
    const model = fit(foldRows, FEATURE_IDS[strategy], maximumIterations);
    folds.push({cutoff: new Date(cutoff).toISOString(), rows: foldRows.length, converged: model.converged, iterations: model.iterations, gradientNorm: model.gradientNorm, objective: model.objective});
    model.ids.forEach((id, index) => signs[id].push(Math.sign(model.coefficients[index])));
  }
  return {stability: Object.fromEntries(Object.entries(signs).map(([id, values]) => {
    const nonZero = values.filter(value => value !== 0);
    if (!nonZero.length) return [id, 0];
    const positive = nonZero.filter(value => value > 0).length;
    const negative = nonZero.length - positive;
    return [id, Math.max(positive, negative) / nonZero.length];
  })), folds};
}

function rollingFoldReferencePlan(rows,validRows,rowErrors,statusAtIndex){
  const dates=[...new Set(validRows.map(row=>Date.parse(row.asOf)).filter(Number.isFinite))].sort((a,b)=>a-b);
  if(dates.length<6)return [];
  return [0.5,0.65,0.8].map(fraction=>{
    const cutoff=dates[Math.floor(dates.length*fraction)],digest=crypto.createHash('sha256');let count=0;
    for(let index=0;index<rows.length;index++){
      const row=rows[index];
      const isValid=statusAtIndex?statusAtIndex(index)==='VALID':Array.isArray(rowErrors)&&!(rowErrors[index]?.length);
      if(!isValid||!SAFETY_KEYS.every(key=>row.safety?.[key]==='PASS'))continue;
      if(Date.parse(row.asOf)<=cutoff&&outcomeObservedAt(row)<=cutoff){digest.update(`${index}\n`);count++;}
    }
    return {cutoff,expectedRowCount:count,expectedIndexSha256:digest.digest('hex')};
  });
}

function rollingStabilitySummary(signs,strategy,folds){
  return {stability:Object.fromEntries(FEATURE_IDS[strategy].map(id=>{
    const values=signs[id],nonZero=values.filter(value=>value!==0);
    if(!nonZero.length)return [id,0];
    const positive=nonZero.filter(value=>value>0).length,negative=nonZero.length-positive;
    return [id,Math.max(positive,negative)/nonZero.length];
  })),folds};
}

async function rollingSignStabilityFromStore({store,strategy,maximumIterations,foldPlan,expectedPartitionVersion}={}){
  if(!store||!Number.isSafeInteger(expectedPartitionVersion)||store.partitionMetadata?.version!==expectedPartitionVersion)throw new Error('verified panel snapshot is required for streamed stability folds');
  if(!Array.isArray(foldPlan)||foldPlan.length!==3)throw new Error('three reference-verified rolling-fold memberships are required');
  const signs=Object.fromEntries(FEATURE_IDS[strategy].map(id=>[id,[]])),folds=[];
  for(const plan of foldPlan){
    const model=await fitOpportunityPanelRollingFold({store,featureIds:FEATURE_IDS[strategy],asOfCutoffMs:plan.cutoff,observedAtCutoffMs:plan.cutoff,
      expectedRowCount:plan.expectedRowCount,expectedIndexSha256:plan.expectedIndexSha256,expectedPartitionVersion,
      maximumIterations,l2Lambda:FIT_L2_LAMBDA,learningRate:FIT_LEARNING_RATE,gradientTolerance:FIT_GRADIENT_TOLERANCE});
    folds.push({cutoff:new Date(plan.cutoff).toISOString(),rows:plan.expectedRowCount,converged:model.converged,iterations:model.iterations,gradientNorm:model.gradientNorm,objective:model.objective});
    model.ids.forEach((id,index)=>signs[id].push(Math.sign(model.coefficients[index])));
  }
  if(store.partitionMetadata?.version!==expectedPartitionVersion)throw new Error('rolling-fold panel snapshot changed before fold sequence completed');
  return rollingStabilitySummary(signs,strategy,folds);
}

async function runLabInternal({strategy, input, output, registryPath = path.resolve('.local-data/research/final-test-access.jsonl'), rightsSnapshotRoot = path.resolve('.local-data/research/source-rights'), sourceEvidenceRoot, trustedSourceEvidenceManifestSha256, sourceEvidenceManifestPath = 'manifest.json', cutoff = Date.now(), fitMaxIterations = MAXIMUM_FIT_ITERATIONS} = {}, lifecycle={}) {
  if (!FEATURE_IDS[strategy]) throw new Error('strategy must be core, bounce, or opportunity');
  if (typeof input !== 'string' || !input.trim()) throw new Error('input must be a non-empty dataset path');
  const cutoffMs = typeof cutoff === 'string' ? strictTimestamp(cutoff) : cutoff;
  if (!finite(cutoffMs)) throw new Error('cutoff must be a finite timestamp or strict ISO date/timestamp');
  if (!Number.isSafeInteger(fitMaxIterations) || fitMaxIterations < 1 || fitMaxIterations > 100_000) throw new Error('fitMaxIterations must be an integer from 1 to 100000');
  let inputMissing = false;
  let resourceBlocked = false;
  let datasetHash=null;
  let resourcePreflight = {
    ...JSONL_INPUT_BUDGET,
    status: 'NOT_CHECKED',
    observedBytes: null,
    observedObservations: null,
  };
  let panelManifestStatus = strategy === 'opportunity' ? 'NOT_CHECKED' : null;
  let panelManifestHash = null;
  let rows = [];
  let inputPreflight=null;
  try {
    const stat = await fs.stat(input);
    resourcePreflight.observedBytes = stat.size;
    if (stat.size > JSONL_INPUT_BUDGET.maxBytes) {
      resourcePreflight.status = 'BLOCKED_BYTE_LIMIT';
      resourceBlocked = true;
    } else {
      const preflight=await preflightJsonlFile(input,{maxBytes:JSONL_INPUT_BUDGET.maxBytes,maxObservations:JSONL_INPUT_BUDGET.maxObservations});
      const {sha256,...budgetResult}=preflight;
      resourcePreflight = {...resourcePreflight,...budgetResult};
      if (resourcePreflight.status !== 'ACCEPTED') resourceBlocked = true;
      else {
        datasetHash=sha256;
        inputPreflight=preflight;
        if(strategy!=='opportunity')rows=await parseJsonlFileVerified(input,preflight);
      }
    }
  }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    inputMissing = true;
    resourcePreflight.status = 'MISSING';
  }
  let panelManifestData = null, panelManifestReadError = null;
  if (strategy === 'opportunity' && datasetHash !== null) {
    const manifestPath = `${input}.manifest.json`;
    try {
      const manifestStat = await fs.stat(manifestPath);
      if (manifestStat.size > 2 * 1024 * 1024) throw new Error('panel manifest exceeds 2097152 bytes');
      const manifestRaw = await fs.readFile(manifestPath, 'utf8');
      panelManifestHash = hash(manifestRaw);
      panelManifestData = JSON.parse(manifestRaw);
    } catch(error) {
      panelManifestStatus = error?.code === 'ENOENT' ? 'MISSING' : 'UNREADABLE';
      panelManifestReadError = error?.code === 'ENOENT'
        ? `Opportunity training panel manifest is required: ${manifestPath}`
        : `Opportunity training panel manifest is unreadable: ${manifestPath}`;
    }
  }
  let streamedAdmissionAudit={status:strategy==='opportunity'?'NOT_RUN':'NOT_APPLICABLE',executionScope:strategy==='opportunity'?'SHADOW_PARITY_AUDIT_ONLY_LEARNER_STILL_USES_BOUNDED_IN_MEMORY_ROWS':null,admissionOrder:strategy==='opportunity'?'NOT_RUN':null,parityStatus:'NOT_CHECKED',outcomeReplayParityStatus:'NOT_CHECKED',rowCount:0,cleanupStatus:'NOT_APPLICABLE',errors:[]};
  let diagnosticsBackedByStore=false,verifiedRejectedRowCount=null;
  let streamedAdmissionBlocker=null;
  let streamedSplitPlan=null;
  if(strategy==='opportunity'&&datasetHash!==null&&!resourceBlocked&&panelManifestData){
    streamedAdmissionAudit={...streamedAdmissionAudit,admissionOrder:'BEFORE_IN_MEMORY_REFERENCE_PARSE'};
    let admitted=null;
    try{
      admitted=await admitOpportunityPanelStream({
        inputPath:input,
        panelManifest:panelManifestData,
        rootPath:path.dirname(path.resolve(input)),
        cutoff:cutoffMs,
        featureIds:FEATURE_IDS.opportunity,
        targetId:OPPORTUNITY_TARGET,
        outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,
        validateStream:validateOpportunityRowStream,
        splitMinimums:{
          minimumLabelsPerSplit:MINIMUM_LABELS_PER_SPLIT,
          minimumIssuersPerClassPerSplit:MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT,
          minimumFeatureCoveragePerPartition:MINIMUM_FEATURE_COVERAGE_PER_PARTITION,
          blockLengthMonths:BOOTSTRAP_BLOCK_MONTHS.opportunity,
          minimumIndependentTestBlocks:MINIMUM_INDEPENDENT_TEST_BLOCKS,
        },
        replayOutcome:(row,bars,benchmarkObservations)=>validateOpportunityReturnReplay(
          row,`${row.securityMaster?.securityId??row.symbol??''}:${row.asOf??''}`,bars,benchmarkObservations,
        ),
        limits:{
          maxBytes:JSONL_INPUT_BUDGET.maxBytes,
          maxRows:JSONL_INPUT_BUDGET.maxObservations,
          maxRecordBytes:4*1024*1024,
          maxTempBytes:1024*1024*1024,
          batchRows:256,
        },
      });
      const {store,splitPlan,...audit}=admitted;
      if(store)lifecycle.retainStore?.(store);
      streamedSplitPlan=splitPlan;
      streamedAdmissionAudit={...audit,executionScope:'SHADOW_PARITY_AUDIT_ONLY_LEARNER_STILL_USES_BOUNDED_IN_MEMORY_ROWS',admissionOrder:'BEFORE_IN_MEMORY_REFERENCE_PARSE',cleanupStatus:admitted.store?'PENDING':'CLEANED_DURING_BLOCKED_ADMISSION'};
      if(admitted.status!=='SIDECARS_VERIFIED_VALIDATED'){
        streamedAdmissionBlocker=`disk-backed sidecar admission stopped at ${admitted.stage??'unknown'}; exact streamed pre-fit validation is unavailable`;
      }
    }catch(error){
      streamedAdmissionAudit={...streamedAdmissionAudit,status:'ERROR',parityStatus:'NOT_VERIFIED',rowCount:0,errors:[error instanceof Error?error.message:String(error)]};
      streamedAdmissionBlocker='disk-backed sidecar admission failed; fitting is withheld';
    }
  }
  // For Opportunity, admission above consumes and authenticates the panel from
  // disk before the bounded in-memory reference parse begins. Keep that parse
  // during this migration so the existing detailed diagnostics and parity
  // oracle remain available on both success and blocked-admission paths.
  if(strategy==='opportunity'&&inputPreflight&&!resourceBlocked&&!inputMissing){
    try{rows=await parseJsonlFileVerified(input,inputPreflight);}
    catch(error){
      if(error?.code!=='ENOENT')throw error;
      inputMissing=true;resourcePreflight.status='MISSING';panelManifestStatus='INVALID';
      streamedAdmissionBlocker='Opportunity input disappeared after preflight/admission; fitting is withheld';
    }
  }
  const verifiedOutcomeBars = new Set(), outcomeReplayErrors = new Map();
  let outcomeBarsAudit = {status:strategy==='opportunity'?'NOT_CHECKED':'NOT_APPLICABLE',integrity:'NOT_VERIFIED',verifiedRecords:0,errors:[]};
  let rowTraceAudit = {status:strategy==='opportunity'?'NOT_CHECKED':'NOT_APPLICABLE',integrity:'NOT_VERIFIED',verifiedRecords:0,errors:[]};
  if (strategy==='opportunity' && datasetHash!==null && !resourceBlocked && panelManifestData) {
    const artifact=panelManifestData.outcomeBarsArtifact;
    const sqliteOutcomeReplayAuthority=streamedAdmissionAudit.status==='SIDECARS_VERIFIED_VALIDATED'?lifecycle.getStore?.():null;
    let outcomeReplayParityMismatch=null,outcomeReplayParityRecords=0;
    outcomeBarsAudit=await verifyOpportunityOutcomeBarsSidecar({
      rows,rootPath:path.dirname(path.resolve(input)),artifact,
      onRecord:(row,bars,index,benchmarkObservations)=>{
        const key=`${row.securityMaster?.securityId??row.symbol??''}:${row.asOf??''}`;
        const replayErrors=validateOpportunityReturnReplay(row,key,bars,benchmarkObservations);
        if(sqliteOutcomeReplayAuthority){
          const stored=sqliteOutcomeReplayAuthority.getRowSidecar('outcome-bars',index);
          if(!stored||stored.verified!==(replayErrors.length===0)||JSON.stringify(stored.errors)!==JSON.stringify(replayErrors)){
            outcomeReplayParityMismatch=`SQLite outcome replay status or ordered errors differ from the reference at row ${index}`;
          }
          outcomeReplayParityRecords+=1;
        }else{
          verifiedOutcomeBars.add(index);
          if(replayErrors.length)outcomeReplayErrors.set(index,replayErrors);
        }
        return [];
      },
    });
    if(outcomeBarsAudit.status!=='VERIFIED_INTEGRITY_ONLY')panelManifestStatus='INVALID';
    if(sqliteOutcomeReplayAuthority){
      if(!outcomeReplayParityMismatch&&outcomeBarsAudit.status!=='VERIFIED_INTEGRITY_ONLY')outcomeReplayParityMismatch='reference outcome-bars verifier did not pass integrity';
      if(!outcomeReplayParityMismatch&&outcomeBarsAudit.verifiedRecords!==rows.length)outcomeReplayParityMismatch=`outcome-bars integrity verifier checked ${outcomeBarsAudit.verifiedRecords} rows; expected ${rows.length}`;
      if(!outcomeReplayParityMismatch&&outcomeReplayParityRecords!==rows.length)outcomeReplayParityMismatch=`reference outcome replay checked ${outcomeReplayParityRecords} rows; expected ${rows.length}`;
      const authorityRowCount=sqliteOutcomeReplayAuthority.aggregateCounts().rows;
      if(!outcomeReplayParityMismatch&&authorityRowCount!==rows.length)outcomeReplayParityMismatch=`SQLite outcome replay authority contains ${authorityRowCount} panel rows; expected ${rows.length}`;
      streamedAdmissionAudit={...streamedAdmissionAudit,
        outcomeReplayParityStatus:outcomeReplayParityMismatch?'MISMATCH':'VERIFIED',
        outcomeReplayParityError:outcomeReplayParityMismatch,
        outcomeReplayStorage:outcomeReplayParityMismatch?'SQLITE_WITHHELD_PARITY_MISMATCH':'SQLITE_SIDECAR_PARITY_NO_PER_ROW_REFERENCE_COLLECTIONS'};
      if(outcomeReplayParityMismatch)streamedAdmissionBlocker=`${outcomeReplayParityMismatch}; fitting is withheld`;
    }else if(strategy==='opportunity'&&outcomeBarsAudit.status==='VERIFIED_INTEGRITY_ONLY'){
      streamedAdmissionAudit={...streamedAdmissionAudit,outcomeReplayStorage:'IN_MEMORY_DIAGNOSTIC_FALLBACK'};
    }
  }
  const rightsReviewsBySource=new Map(),rightsReviewConflicts=[];
  let rowValidation;
  let streamedDiagnosticParity=null;
  const traceArtifact=panelManifestData?.rowTraceArtifact;
  const coverageByAsOf=new Map(),conflictingCoverageCohorts=new Set();
  if(strategy==='opportunity')for(const row of rows)for(const attestation of row.coverage?.attestations??[]){
    const cohortKey=`${row.asOf}:${attestation.scope}`;
    const signature=JSON.stringify({source:attestation.source,sourceArtifactSha256:attestation.sourceArtifactSha256,auditReportSha256:attestation.auditReportSha256,coverageStart:attestation.coverageStart,coverageEnd:attestation.coverageEnd,expectedRecords:attestation.expectedRecords,verifiedRecords:attestation.verifiedRecords});
    const prior=coverageByAsOf.get(cohortKey);
    if(prior!==undefined&&prior!==signature)conflictingCoverageCohorts.add(cohortKey);else if(prior===undefined)coverageByAsOf.set(cohortKey,signature);
  }
  const streamTraceObservations=async visitor=>{
    const store=lifecycle.getStore?.();
    if(store&&streamedAdmissionAudit?.status==='SIDECARS_VERIFIED_VALIDATED'){
      let streamed=0;
      for await(const row of replayOpportunityObservationsFromStore({store,expectedRowCount:rows.length,batchRows:256})){
        await visitor(row,streamed++);
      }
      if(streamed!==rows.length)throw new Error(`SQLite source-evidence observation replay returned ${streamed} rows; expected ${rows.length}`);
      return {status:'VERIFIED_INTEGRITY_ONLY',verifiedRecords:streamed,source:'VERIFIED_SQLITE_PANEL_AND_ROW_TRACE_REPLAY'};
    }
    // Preserve detailed source diagnostics for pre-admission failures. A model
    // fit can only use the successful disk-backed path above.
    const audit=await verifyOpportunityRowTraceSidecar({rows,rootPath:path.dirname(path.resolve(input)),artifact:traceArtifact,onRecord:async(row,fields,index)=>{
      await visitor({...row,dataRights:fields.dataRights,factorAudit:fields.factorAudit,sourceEvidenceBindings:fields.sourceEvidenceBindings},index);
      return [];
    }});
    if(audit.status!=='VERIFIED_INTEGRITY_ONLY')throw new Error(`row-trace stream verification failed: ${audit.errors.join('; ')}`);
    return audit;
  };
  if(inputMissing||resourceBlocked)rowValidation={errors:[],rowErrors:[]};
  else if(strategy!=='opportunity')rowValidation=validateRows(rows,strategy,cutoffMs);
  else{
    const sqliteDiagnosticAuthority=streamedAdmissionAudit.status==='SIDECARS_VERIFIED_VALIDATED'?lifecycle.getStore?.():null;
    const traceErrorsByIndex=sqliteDiagnosticAuthority?null:new Array(rows.length);
    const diagnosticErrorSamples=[];
    let diagnosticErrorCount=0,diagnosticParityCount=0,diagnosticParityMismatch=null;
    if(datasetHash!==null&&panelManifestData){
      rowTraceAudit=await verifyOpportunityRowTraceSidecar({rows,rootPath:path.dirname(path.resolve(input)),artifact:traceArtifact,onRecord:(row,fields,index)=>{
        const expanded={...row,dataRights:fields.dataRights,factorAudit:fields.factorAudit,sourceEvidenceBindings:fields.sourceEvidenceBindings};
        for(const review of fields.dataRights?.sourceReviews??[]){
          const source=typeof review?.source==='string'?review.source.trim():'';if(!source)continue;
          const signature=JSON.stringify({license:review.license,url:review.licenseEvidence?.url,snapshotRef:review.licenseEvidence?.snapshotRef,snapshotSha256:review.licenseEvidence?.snapshotSha256,capturedAt:review.licenseEvidence?.capturedAt});
          const existing=rightsReviewsBySource.get(source);
          if(existing&&existing.signature!==signature){existing.conflicted=true;rightsReviewConflicts.push(`source ${source}: license evidence differs across rows in the training panel`);}
          else if(!existing)rightsReviewsBySource.set(source,{signature,review});
        }
        const sqliteOutcomeReplayAuthority=streamedAdmissionAudit.status==='SIDECARS_VERIFIED_VALIDATED'?lifecycle.getStore?.():null;
        const replayStatus=sqliteOutcomeReplayAuthority?.getRowSidecar('outcome-bars',index);
        const replayStatusValid=sqliteOutcomeReplayAuthority?isOutcomeReplayStatus(replayStatus):true;
        const hasVerifiedOutcome=sqliteOutcomeReplayAuthority
          ?replayStatusValid&&replayStatus.verified===true
          :verifiedOutcomeBars.has(index);
        const rowReplayErrors=sqliteOutcomeReplayAuthority
          ?replayStatusValid?replayStatus.errors:[]
          :outcomeReplayErrors.get(index)??[];
        const localBars=new Set(hasVerifiedOutcome?[0]:[]);
        const localReplayErrors=new Map(rowReplayErrors.length?[[0,rowReplayErrors]]:[]);
        const rowErrors=validateRows([expanded],strategy,cutoffMs,{verifiedOutcomeBars:localBars,outcomeReplayErrors:localReplayErrors}).errors;
        if(sqliteOutcomeReplayAuthority&&!replayStatusValid)rowErrors.push(`${row.securityMaster?.securityId??row.symbol}:${row.asOf}: SQLite outcome replay status is missing or malformed`);
        for(const attestation of row.coverage?.attestations??[])if(conflictingCoverageCohorts.has(`${row.asOf}:${attestation.scope}`))rowErrors.push(`${row.securityMaster?.securityId??row.symbol}:${row.asOf}: ${attestation.scope} attestation conflicts with another row in the same asOf cohort`);
        diagnosticErrorCount+=rowErrors.length;
        for(const error of rowErrors)if(diagnosticErrorSamples.length<100)diagnosticErrorSamples.push(error);
        if(sqliteDiagnosticAuthority){
          const stored=sqliteDiagnosticAuthority.getRowDiagnostics(index);
          const expectedStatus=rowErrors.length?'INVALID':SAFETY_KEYS.every(key=>row.safety?.[key]==='PASS')?'VALID':'EXCLUDED';
          if(!stored||!Array.isArray(stored.errors)||stored.errors.some(error=>typeof error!=='string')
            ||JSON.stringify(stored.errors)!==JSON.stringify(rowErrors)||stored.status!==expectedStatus){
            diagnosticParityMismatch??=`SQLite validator diagnostics or status differ from the reference validator at row ${index}`;
          }
          diagnosticParityCount+=1;
        }else if(rowErrors.length)traceErrorsByIndex[index]=rowErrors;
        return [];
      }});
      if(rowTraceAudit.status!=='VERIFIED_INTEGRITY_ONLY')panelManifestStatus='INVALID';
    }
    if(sqliteDiagnosticAuthority){
      const sqliteRows=sqliteDiagnosticAuthority.aggregateCounts().rows;
      if(!diagnosticParityMismatch&&rowTraceAudit.status!=='VERIFIED_INTEGRITY_ONLY')diagnosticParityMismatch='row-trace verifier did not pass integrity';
      if(!diagnosticParityMismatch&&rowTraceAudit.verifiedRecords!==rows.length)diagnosticParityMismatch=`row-trace verifier checked ${rowTraceAudit.verifiedRecords} rows; expected ${rows.length}`;
      if(!diagnosticParityMismatch&&diagnosticParityCount!==rows.length)diagnosticParityMismatch=`reference diagnostic parity checked ${diagnosticParityCount} rows; expected ${rows.length}`;
      if(!diagnosticParityMismatch&&sqliteRows!==rows.length)diagnosticParityMismatch=`SQLite diagnostic authority contains ${sqliteRows} panel rows; expected ${rows.length}`;
      streamedDiagnosticParity={status:diagnosticParityMismatch?'MISMATCH':'VERIFIED',rows:diagnosticParityCount,errorCount:diagnosticErrorCount,errorSamples:diagnosticErrorSamples,mismatch:diagnosticParityMismatch};
      rowValidation={errors:diagnosticErrorSamples,rowErrors:null};
      if(diagnosticParityMismatch)streamedAdmissionBlocker=`${diagnosticParityMismatch}; fitting is withheld`;
    }else{
      rowValidation={errors:traceErrorsByIndex.flat(),rowErrors:traceErrorsByIndex};
    }
    if(!sqliteDiagnosticAuthority&&rowTraceAudit.status!=='VERIFIED_INTEGRITY_ONLY'){
      for(const [index,row] of rows.entries())(traceErrorsByIndex[index]??=[]).push(`${row.securityMaster?.securityId??row.symbol??''}:${row.asOf??''}: row-trace record has not passed integrity verification`);
      rowValidation={errors:traceErrorsByIndex.flat(),rowErrors:traceErrorsByIndex};
    }
  }
  if(strategy==='opportunity'&&streamedAdmissionAudit.status==='SIDECARS_VERIFIED_VALIDATED'){
    try{
      const store=lifecycle.getStore?.();
      if(!store)throw new Error('successful pre-parse disk admission did not retain its verified panel store');
        let index=0,mismatch=streamedDiagnosticParity?.status==='VERIFIED'?null:streamedDiagnosticParity?.mismatch??null;
        if(!streamedDiagnosticParity){
          for await(const entry of store.replayRows({batchRows:256})){
            if(entry.index!==index){mismatch=`disk-backed diagnostic replay expected row ${index}, received ${entry.index}`;break;}
            const expectedErrors=rowValidation.rowErrors[index]??[];
            if(JSON.stringify(entry.errors)!==JSON.stringify(expectedErrors)){
              mismatch=`disk-backed validator diagnostics differ from the reference validator at row ${index}`;break;
            }
            const expectedStatus=expectedErrors.length?'INVALID'
              :SAFETY_KEYS.every(key=>entry.row.safety?.[key]==='PASS')?'VALID':'EXCLUDED';
            if(entry.status!==expectedStatus){mismatch=`disk-backed validator status differs from the reference validator at row ${index}`;break;}
            index+=1;
          }
          if(!mismatch&&index!==rows.length)mismatch=`disk-backed diagnostic replay returned ${index} rows; expected ${rows.length}`;
        }else if(!mismatch)index=streamedDiagnosticParity.rows;
        const outcomeReplayMismatch=streamedAdmissionAudit.outcomeReplayParityStatus==='VERIFIED'?null
          :streamedAdmissionAudit.outcomeReplayParityError??'SQLite outcome replay status was not independently verified';
        streamedAdmissionAudit={...streamedAdmissionAudit,executionScope:'SHADOW_PARITY_AUDIT_ONLY_LEARNER_STILL_USES_BOUNDED_IN_MEMORY_ROWS',rowCount:index,parityStatus:mismatch?'MISMATCH':'VERIFIED',diagnosticsStorage:mismatch?'IN_MEMORY_REFERENCE':'SQLITE_AFTER_EXACT_PARITY',diagnosticReferenceParity:streamedDiagnosticParity?{status:streamedDiagnosticParity.status,rows:streamedDiagnosticParity.rows,errorCount:streamedDiagnosticParity.errorCount,errorSamples:streamedDiagnosticParity.errorSamples.slice(0,10),mismatch:streamedDiagnosticParity.mismatch}:null,outcomeReplayParityStatus:mismatch?'NOT_CHECKED':outcomeReplayMismatch?'MISMATCH':'VERIFIED',outcomeReplayParityError:outcomeReplayMismatch,splitParityStatus:streamedSplitPlan?'PENDING':'NOT_RUN',parityError:mismatch,cleanupStatus:'PENDING'};
        if(!mismatch){
          diagnosticsBackedByStore=true;
          verifiedRejectedRowCount=store.aggregateCounts().statusCounts.INVALID??0;
          rowValidation={errors:rowValidation.errors,rowErrors:null};
          if(outcomeReplayMismatch){
            streamedAdmissionBlocker=`${outcomeReplayMismatch}; fitting is withheld`;
          }else if(streamedAdmissionAudit.outcomeReplayStorage!=='SQLITE_SIDECAR_PARITY_NO_PER_ROW_REFERENCE_COLLECTIONS'){
            // The SQLite sidecar is now the verified outcome replay authority;
            // release the per-row reference collections after exact parity.
            verifiedOutcomeBars.clear();
            outcomeReplayErrors.clear();
          }
        }
        if(mismatch)streamedAdmissionBlocker=`${mismatch}; fitting is withheld`;
    }catch(error){
      streamedAdmissionAudit={...streamedAdmissionAudit,parityStatus:'NOT_VERIFIED',rowCount:0,parityError:error instanceof Error?error.message:String(error)};
      streamedAdmissionBlocker='pre-parse SQLite admission parity failed; fitting is withheld';
    }
  }
  let evidenceAggregationAudit={status:strategy==='opportunity'?'NOT_RUN':'NOT_APPLICABLE',rows:0,rightsSourceCount:0,rightsConflictCount:0,coverageCohortCount:0,coverageConflictCohortCount:0,parityStatus:'NOT_CHECKED',errors:[]};
  if(strategy==='opportunity'&&streamedAdmissionAudit.status==='SIDECARS_VERIFIED_VALIDATED'){
    const store=lifecycle.getStore?.();
    try{
      if(!store)throw new Error('verified SQLite panel store is unavailable for evidence aggregation');
      const streamedEvidence=await aggregateOpportunityEvidenceFromStore({store,expectedRowCount:rows.length,batchRows:256});
      const rightsReference=[...rightsReviewsBySource.entries()].map(([source,value])=>[source,value.signature,value.review,Boolean(value.conflicted)]);
      const rightsStreamed=[...streamedEvidence.rightsReviewsBySource.entries()].map(([source,value])=>[source,value.signature,value.review,Boolean(value.conflicted)]);
      const coverageReference=[...coverageByAsOf.entries()];
      const coverageStreamed=[...streamedEvidence.coverageByAsOf.entries()];
      const conflictCount=streamedAdmissionAudit.validation?.coverageConflictCohorts;
      const mismatch=JSON.stringify(rightsReference)!==JSON.stringify(rightsStreamed)
        ?'SQLite rights-review aggregation differs from the verified row-trace reference'
        :JSON.stringify(rightsReviewConflicts)!==JSON.stringify(streamedEvidence.rightsReviewConflicts)
          ?'SQLite rights-review conflict diagnostics differ from the reference'
          :JSON.stringify(coverageReference)!==JSON.stringify(coverageStreamed)
            ?'SQLite coverage aggregation differs from the compact-panel reference'
            :JSON.stringify([...conflictingCoverageCohorts])!==JSON.stringify([...streamedEvidence.conflictingCoverageCohorts])
              ?'SQLite coverage conflict cohorts differ from the compact-panel reference'
              :conflictCount!==conflictingCoverageCohorts.size
                ?'SQLite validator coverage conflict count differs from the reference cohort count'
                :null;
      evidenceAggregationAudit={status:mismatch?'MISMATCH':'VERIFIED',rows:streamedEvidence.rows,rightsSourceCount:streamedEvidence.rightsReviewsBySource.size,rightsConflictCount:streamedEvidence.rightsReviewConflicts.length,coverageCohortCount:streamedEvidence.coverageByAsOf.size,coverageConflictCohortCount:streamedEvidence.conflictingCoverageCohorts.size,parityStatus:mismatch?'MISMATCH':'VERIFIED',errors:mismatch?[mismatch]:[]};
      streamedAdmissionAudit={...streamedAdmissionAudit,evidenceAggregation:evidenceAggregationAudit};
      if(mismatch){
        streamedAdmissionBlocker=`${mismatch}; fitting is withheld`;
      }else{
        // The verified disk replay is now the canonical rights aggregation for
        // the rights snapshot check below. Reference arrays remain the parity oracle.
        rightsReviewsBySource.clear();
        for(const [source,value] of streamedEvidence.rightsReviewsBySource)rightsReviewsBySource.set(source,value);
        rightsReviewConflicts.splice(0,rightsReviewConflicts.length,...streamedEvidence.rightsReviewConflicts);
      }
    }catch(error){
      evidenceAggregationAudit={...evidenceAggregationAudit,status:'ERROR',parityStatus:'NOT_VERIFIED',errors:[error instanceof Error?error.message:String(error)]};
      streamedAdmissionAudit={...streamedAdmissionAudit,evidenceAggregation:evidenceAggregationAudit};
      streamedAdmissionBlocker='SQLite evidence aggregation or its parity check failed; fitting is withheld';
    }
  }
  const resourceError = resourcePreflight.status === 'BLOCKED_BYTE_LIMIT'
    ? `Training dataset exceeds the ${JSONL_INPUT_BUDGET.maxBytes}-byte JSONL preflight budget`
    : resourcePreflight.status === 'BLOCKED_OBSERVATION_LIMIT'
      ? `Training dataset exceeds the ${JSONL_INPUT_BUDGET.maxObservations}-observation JSONL preflight budget`
      : null;
  const errors = inputMissing ? [`Training dataset file not found: ${input}`]
    : resourceError ? [resourceError] : rowValidation.errors;
  if(streamedAdmissionBlocker)errors.push(streamedAdmissionBlocker);
  const manifestErrors = [];
  if(panelManifestReadError){errors.push(panelManifestReadError);manifestErrors.push(panelManifestReadError);}
  if(strategy==='opportunity'&&datasetHash!==null&&outcomeBarsAudit.status!=='VERIFIED_INTEGRITY_ONLY') {
    const message=`Opportunity outcome-bar sidecar status ${outcomeBarsAudit.status}; integrity verification and return replay are required`;
    errors.push(message);manifestErrors.push(message);
  }
  if(strategy==='opportunity'&&datasetHash!==null&&rowTraceAudit.status!=='VERIFIED_INTEGRITY_ONLY'){
    const message=`Opportunity row-trace sidecar status ${rowTraceAudit.status}; rights, grade audit, and source bindings remain unavailable`;
    errors.push(message);manifestErrors.push(message);
  }
  const rightsRows=[...rightsReviewsBySource.values()].map(entry=>({sourceReviews:[entry.review]}));
  let rightsSnapshotAudit = inputMissing || resourceBlocked
    ? {status:'NOT_CHECKED',verifiedSources:0,errors:[]}
    : await verifySourceRightsSnapshots(rightsRows,{snapshotRoot:rightsSnapshotRoot});
  if(rightsReviewConflicts.length)rightsSnapshotAudit={...rightsSnapshotAudit,status:'INVALID',errors:[...rightsSnapshotAudit.errors,...rightsReviewConflicts]};
  errors.push(...rightsSnapshotAudit.errors);
  let sourceEvidenceAudit = strategy === 'opportunity'
    ? {status:'NOT_CHECKED',integrity:'NOT_VERIFIED',authenticity:'NOT_ESTABLISHED',rights:'NOT_ASSESSED',verifiedObservations:0,observationCount:rows.length,errors:[]}
    : null;
  if (strategy === 'opportunity') {
    if (resourceBlocked) {
      sourceEvidenceAudit = {...sourceEvidenceAudit,status:'NOT_CHECKED_RESOURCE_LIMIT',errors:[]};
    } else if (!sourceEvidenceRoot || !/^[a-f0-9]{64}$/i.test(trustedSourceEvidenceManifestSha256 ?? '')) {
      sourceEvidenceAudit = {...sourceEvidenceAudit,status:resourceBlocked?'NOT_CHECKED_RESOURCE_LIMIT':'MISSING_TRUST_ANCHOR',errors:resourceBlocked?[]:['an evidence root and independently reviewed source-evidence manifest SHA-256 are required']};
    } else if (!inputMissing && !resourceBlocked) {
      sourceEvidenceAudit = await verifyOpportunitySourceEvidence(undefined, {
        evidenceRoot:sourceEvidenceRoot,
        manifestPath:sourceEvidenceManifestPath,
        trustedManifestSha256:trustedSourceEvidenceManifestSha256,
        outcomeBarsArtifact:panelManifestData?.outcomeBarsArtifact,
        rowTraceArtifact:panelManifestData?.rowTraceArtifact,
        streamTraceObservations:async visitor=>{
          await streamTraceObservations(async(row,index)=>visitor(row,index));
        },
        expectedObservationCount:rows.length,
      });
    }
  }
  if (strategy === 'opportunity' && datasetHash !== null) {
    const manifest=panelManifestData;
    if (manifest) {
      let manifestValid = true;
      const rejectManifest = message => { manifestValid = false; errors.push(message); manifestErrors.push(message); };
      const manifestCutoff = strictTimestamp(manifest.cutoff);
      const manifestCounts = manifest.counts ?? {};
      const matureAsOf = Math.max(0, ...rows.map(row => strictTimestamp(row.asOf)).filter(Number.isFinite));
      const matureObservedAt = Math.max(0, ...rows.map(outcomeObservedAt).filter(Number.isFinite));
      if (manifest.status !== 'PANEL_ONLY_NOT_A_MODEL' || manifest.strategy !== 'opportunity'
        || manifest.targetId !== OPPORTUNITY_TARGET || manifest.outcomeMethod !== OPPORTUNITY_OUTCOME_METHOD) {
        rejectManifest('Opportunity panel manifest identity does not match the training protocol');
      }
      if (manifest.admissionStatus !== 'SOURCE_EVIDENCE_AND_CALCULATION_REPLAY_REQUIRED' || manifest.trainingEligible !== false) {
        rejectManifest('Opportunity panel manifest must explicitly remain training-ineligible until source binding and deterministic replay are complete');
      }
      if (manifest.executionCostPolicy?.version !== OPPORTUNITY_EXECUTION_COST_POLICY_VERSION
        || manifest.executionCostPolicy?.calibrationStatus !== OPPORTUNITY_EXECUTION_COST_CALIBRATION
        || JSON.stringify(manifest.executionCostPolicy?.components) !== JSON.stringify(OPPORTUNITY_EXECUTION_COST_COMPONENTS)
        || manifest.executionCostPolicy?.empiricalCalibration !== 'NOT_ESTABLISHED') {
        rejectManifest('Opportunity panel manifest must identify the locked, explicitly uncalibrated execution-cost policy');
      }
      if (manifest.modelMinimum?.developmentHistoryFloorMonths !== MINIMUM.opportunity.months
        || manifest.modelMinimum?.historyGateScope !== 'DEVELOPMENT_FLOOR_DIAGNOSTIC_ONLY'
        || manifest.finalTestWindow?.blockLengthMonths !== BOOTSTRAP_BLOCK_MONTHS.opportunity
        || manifest.finalTestWindow?.minimumIndependentBlocks !== MINIMUM_INDEPENDENT_TEST_BLOCKS
        || manifest.finalTestWindow?.minimumContiguousTestMonths !== BOOTSTRAP_BLOCK_MONTHS.opportunity * MINIMUM_INDEPENDENT_TEST_BLOCKS
        || manifest.finalTestWindow?.approximateContinuousHistoryMonthsAt20PercentTestSplit !== Math.ceil(BOOTSTRAP_BLOCK_MONTHS.opportunity * MINIMUM_INDEPENDENT_TEST_BLOCKS / 0.2)
        || manifest.finalTestWindow?.gate !== 'derived from actual paired test months and calendar gaps before fitting, threshold selection, or final-test ledger access') {
        rejectManifest('Opportunity panel manifest development-history floor or actual-gap-derived final-test policy does not match learner protocol');
      }
      if (!/^[a-f0-9]{64}$/i.test(manifest.outputSha256 ?? '') || manifest.outputSha256.toLowerCase() !== datasetHash) {
        rejectManifest('Opportunity panel manifest outputSha256 does not match the exact JSONL bytes');
      }
      if (!/^[a-f0-9]{64}$/i.test(manifest.inputSha256 ?? '')
        || !Number.isInteger(manifestCounts.matureRows) || manifestCounts.matureRows !== rows.length
        || !Number.isInteger(manifestCounts.inputSignals) || manifestCounts.inputSignals < rows.length
        || !['pendingRows','censored','rejected'].every(key => Number.isInteger(manifestCounts[key]) && manifestCounts[key] >= 0)
        || manifestCounts.inputSignals !== manifestCounts.matureRows + manifestCounts.pendingRows + manifestCounts.censored + manifestCounts.rejected
        || !Number.isInteger(manifestCounts.issuers) || manifestCounts.issuers !== new Set(rows.map(row => String(row.firmId ?? ''))).size
        || !Number.isFinite(manifestCutoff) || manifestCutoff > cutoffMs || manifestCutoff < matureAsOf || manifestCutoff < matureObservedAt) {
        rejectManifest('Opportunity panel manifest counts, source hash, or cutoff are invalid');
      }
      if (Number.isInteger(manifestCounts.rejected) && manifestCounts.rejected > 0) {
        rejectManifest('Opportunity panel manifest reports rejected source signals; an audited exclusion policy is required before fitting');
      }
      if (Number.isInteger(manifestCounts.censored) && manifestCounts.censored > 0) {
        rejectManifest('Opportunity panel manifest reports censored outcomes; an audited outcome-coverage policy is required before fitting');
      }
      if (!Array.isArray(manifest.features) || JSON.stringify(manifest.features) !== JSON.stringify(FEATURE_IDS.opportunity)) {
        rejectManifest('Opportunity panel manifest feature schema does not match the learner');
      }
      panelManifestStatus = manifestValid && outcomeBarsAudit.status==='VERIFIED_INTEGRITY_ONLY'&&rowTraceAudit.status==='VERIFIED_INTEGRITY_ONLY' ? 'OUTPUT_HASH_VERIFIED' : 'INVALID';
    }
  }
  const diagnosticStore=lifecycle.getStore?.();
  const validRows = rows.filter((row, index) => {
    const isValid=diagnosticsBackedByStore?diagnosticStore?.getRowStatus(index)==='VALID'
      :streamedDiagnosticParity?streamedDiagnosticParity.status==='VERIFIED'&&!(rowValidation.rowErrors?.[index]?.length)
        :!(rowValidation.rowErrors[index]?.length);
    return isValid&&SAFETY_KEYS.every(key => row.safety?.[key] === 'PASS');
  });
  const symbols = new Set(validRows.map(row => row.symbol));
  const dates = [...new Set(validRows.map(row => Date.parse(row.asOf)).filter(Number.isFinite))].sort((a, b) => a - b);
  // The dataset is a monthly panel. Measure its coverage by calendar-month
  // boundaries so a panel spanning exactly ten years is not rejected because
  // an average month is fractionally longer than 30 days.
  const firstDate = dates.length ? new Date(dates[0]) : null;
  const lastDate = dates.length ? new Date(dates.at(-1)) : null;
  const spanMonths = dates.length
    ? (lastDate.getUTCFullYear() - firstDate.getUTCFullYear()) * 12 + lastDate.getUTCMonth() - firstDate.getUTCMonth()
    : 0;
  const trainEnd = dates[Math.max(0, Math.floor(dates.length * 0.6) - 1)] ?? 0;
  const validationEnd = dates[Math.max(0, Math.floor(dates.length * 0.8) - 1)] ?? 0;
  const validationStart = dates.find(date => date > trainEnd) ?? Infinity;
  const testStart = dates.find(date => date > validationEnd) ?? Infinity;
  // Purge overlapping labels: a row may train a split only when its outcome was
  // fully observed before the next split began.
  const train = validRows.filter(row => Date.parse(row.asOf) <= trainEnd && outcomeObservedAt(row) < validationStart);
  const validation = validRows.filter(row => Date.parse(row.asOf) >= validationStart && Date.parse(row.asOf) <= validationEnd && outcomeObservedAt(row) < testStart);
  const test = validRows.filter(row => Date.parse(row.asOf) > validationEnd);
  const minimum = MINIMUM[strategy];
  const firms = new Set(validRows.map(firmIdentity));
  const holdoutFirms = new Set([...firms].filter(firm => firmBucket(firm) >= 80));
  const firmTrain = train.filter(row => !holdoutFirms.has(firmIdentity(row)));
  const firmValidation = validation.filter(row => !holdoutFirms.has(firmIdentity(row)));
  const firmTest = test.filter(row => holdoutFirms.has(firmIdentity(row)));
  const aggregateMinimumsMet = validRows.length >= minimum.rows && firms.size >= minimum.companies && spanMonths >= minimum.months;
  const partitions = {train, validation, test, firmTrain, firmValidation, firmTest};
  // Require the same usable, contiguous calendar-month support that the
  // paired bootstrap needs before fitting or claiming the final-test window.
  // Candidate scores are finite for a converged model; benchmark.score is the
  // other paired-bootstrap input that can be checked before fitting.
  const potentialPairedRows=rows=>({*[Symbol.iterator](){for(const row of rows)if(finite(row.benchmark?.score))yield row;}});
  const bootstrapBlockMonths = BOOTSTRAP_BLOCK_MONTHS[strategy];
  const testUncertainty = {
    chronological: independentTimeBlockCoverage(potentialPairedRows(test), {
      blockLengthMonths: bootstrapBlockMonths,
      minimumIndependentBlocks: MINIMUM_INDEPENDENT_TEST_BLOCKS,
    }),
    issuerHoldout: independentTimeBlockCoverage(potentialPairedRows(firmTest), {
      blockLengthMonths: bootstrapBlockMonths,
      minimumIndependentBlocks: MINIMUM_INDEPENDENT_TEST_BLOCKS,
    }),
  };
  const splitReadiness = Object.fromEntries(Object.entries(partitions).map(([name, part]) => {
    let positive=0;
    const allFirms=new Set(),positiveFirms=new Set(),negativeFirms=new Set();
    for(const row of part){
      const firm=firmIdentity(row),label=row.outcome.label;
      allFirms.add(firm);
      if(label===1){positive+=1;positiveFirms.add(firm);}
      else if(label===0)negativeFirms.add(firm);
    }
    const negative=part.length-positive;
    return [name,{rows:part.length,firms:allFirms.size,positive,negative,positiveFirms:positiveFirms.size,negativeFirms:negativeFirms.size}];
  }));
  const splitBlockers = [];
  for (const [name, counts] of Object.entries(splitReadiness)) {
    if (counts.rows < MINIMUM_LABELS_PER_SPLIT * 2) splitBlockers.push(`${name} partition has fewer than ${MINIMUM_LABELS_PER_SPLIT * 2} rows`);
    if (counts.positive < MINIMUM_LABELS_PER_SPLIT || counts.negative < MINIMUM_LABELS_PER_SPLIT) splitBlockers.push(`${name} partition requires at least ${MINIMUM_LABELS_PER_SPLIT} positive and ${MINIMUM_LABELS_PER_SPLIT} negative outcomes`);
    if (counts.positiveFirms < MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT || counts.negativeFirms < MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT) splitBlockers.push(`${name} partition requires at least ${MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT} distinct issuers in each outcome class`);
  }
  if (strategy === 'opportunity') for (const [name, coverage] of Object.entries(testUncertainty)) {
    if (!coverage.ready) splitBlockers.push(`${name === 'chronological' ? 'chronological test' : 'issuer-holdout test'} has ${coverage.independentBlocks} independent contiguous ${coverage.blockLengthMonths}-month blocks; ${coverage.minimumIndependentBlocks} are required before fitting or final-test access`);
  }
  const testUncertaintyReady = Object.values(testUncertainty).every(coverage => coverage.ready);
  const featureCoverageByPartition = Object.fromEntries(Object.entries(partitions).map(([name, part]) => {
    const observedCounts=Object.fromEntries(FEATURE_IDS[strategy].map(id=>[id,0]));
    for(const row of part)for(const id of FEATURE_IDS[strategy])if(finite(row.features?.[id]))observedCounts[id]+=1;
    return [name,Object.fromEntries(FEATURE_IDS[strategy].map(id=>{
      const observedRows=observedCounts[id];
      return [id,{rows:part.length,observedRows,missingRows:part.length-observedRows,coverage:part.length?observedRows/part.length:0}];
    }))];
  }));
  const featureCoverageBlockers = Object.entries(featureCoverageByPartition).flatMap(([name, features]) => {
    const insufficient = Object.entries(features).filter(([, counts]) => counts.coverage < MINIMUM_FEATURE_COVERAGE_PER_PARTITION);
    return insufficient.length
      ? [`${name} partition feature coverage below ${(MINIMUM_FEATURE_COVERAGE_PER_PARTITION * 100).toFixed(0)}%: ${insufficient.map(([id, counts]) => `${id} ${(counts.coverage * 100).toFixed(1)}%`).join(', ')}`]
      : [];
  });
  let inMemoryPartitionIndexDigests=null;
  if(streamedSplitPlan&&streamedAdmissionAudit.status==='SIDECARS_VERIFIED_VALIDATED'){
    const partitionIndexDigests=digestOpportunityPanelPartitionRows({rows,...(diagnosticsBackedByStore?{statusAtIndex:index=>diagnosticStore?.getRowStatus(index)}:{rowErrors:rowValidation.rowErrors}),featureIds:FEATURE_IDS[strategy],safetyKeys:SAFETY_KEYS,cutoffs:{
      trainEnd:dates.length?new Date(trainEnd).toISOString():null,
      validationStart:Number.isFinite(validationStart)?new Date(validationStart).toISOString():null,
      validationEnd:dates.length?new Date(validationEnd).toISOString():null,
      testStart:Number.isFinite(testStart)?new Date(testStart).toISOString():null,
    }});
    inMemoryPartitionIndexDigests=partitionIndexDigests;
    const expectedCutoffs={
      trainEnd:dates.length?new Date(trainEnd).toISOString():null,
      validationStart:Number.isFinite(validationStart)?new Date(validationStart).toISOString():null,
      validationEnd:dates.length?new Date(validationEnd).toISOString():null,
      testStart:Number.isFinite(testStart)?new Date(testStart).toISOString():null,
    };
    const currentActiveMonths=new Set(dates.map(value=>new Date(value).toISOString().slice(0,7))).size;
    const currentExpectedMonths=dates.length?Math.max(1,(new Date(dates.at(-1)).getUTCFullYear()-new Date(dates[0]).getUTCFullYear())*12+new Date(dates.at(-1)).getUTCMonth()-new Date(dates[0]).getUTCMonth()+1):0;
    const expectedPlan={
      validRows:validRows.length,
      purgedRows:validRows.length-train.length-validation.length-test.length,
      distinctFirms:firms.size,
      distinctCompanies:symbols.size,
      distinctSignalDates:dates.length,
      activeMonths:currentActiveMonths,
      expectedMonths:currentExpectedMonths,
      monthCoverage:currentExpectedMonths?currentActiveMonths/currentExpectedMonths:0,
      monthSpan:spanMonths,
      cutoffs:expectedCutoffs,
      splitReadiness,
      featureCoverageByPartition,
      featureCoverageBlockers,
      splitBlockers,
      testUncertainty,
      partitionIndexDigests,
    };
    const splitParityErrors=Object.entries(expectedPlan).flatMap(([key,expected])=>
      JSON.stringify(streamedSplitPlan[key])===JSON.stringify(expected)?[]:[`disk-backed ${key} differs from the in-memory reference`],
    );
    streamedAdmissionAudit={...streamedAdmissionAudit,splitParityStatus:splitParityErrors.length?'MISMATCH':'VERIFIED',splitParityErrors,splitPlanSummary:{
      validRows:streamedSplitPlan.validRows,purgedRows:streamedSplitPlan.purgedRows,
      distinctFirms:streamedSplitPlan.distinctFirms,distinctCompanies:streamedSplitPlan.distinctCompanies,
      distinctSignalDates:streamedSplitPlan.distinctSignalDates,monthSpan:streamedSplitPlan.monthSpan,
      cutoffs:streamedSplitPlan.cutoffs,splitReadiness:streamedSplitPlan.splitReadiness,
      featureCoverageByPartition:streamedSplitPlan.featureCoverageByPartition,
      testUncertainty:streamedSplitPlan.testUncertainty,partitionIndexDigests:streamedSplitPlan.partitionIndexDigests,
    }};
    if(splitParityErrors.length)streamedAdmissionBlocker=`disk-backed split diagnostics differ from the in-memory reference (${splitParityErrors.join('; ')}); fitting is withheld`;
  }
  let opportunityReportSummary=null,opportunityFoldPlan=null;
  if(strategy==='opportunity'&&diagnosticsBackedByStore&&streamedSplitPlan&&streamedAdmissionAudit.splitParityStatus==='VERIFIED'&&!streamedAdmissionBlocker){
    try{
      const store=lifecycle.getStore?.();
      if(!store)throw new Error('verified Opportunity report summary requires its retained panel store');
      const streamedSummary=await summarizeOpportunityPanelReplay({store,expectedRowCount:rows.length,splitPlan:streamedSplitPlan,batchRows:256});
      let utilityRows=0,costRows=0,securityMasterRows=0,delistedOutcomes=0;
      for(const row of validRows){
        if(finite(row.outcome?.netUtility))utilityRows+=1;
        if(finite(row.outcome?.costBps)&&row.outcome.costBps>=0&&finite(row.outcome?.grossReturn))costRows+=1;
        if(row.securityMaster?.listedAtAsOf===true&&['listed','delisted','acquired','bankrupt'].includes(row.securityMaster?.statusAtOutcome))securityMasterRows+=1;
        if(row.securityMaster?.statusAtOutcome==='delisted'||row.securityMaster?.statusAtOutcome==='bankrupt')delistedOutcomes+=1;
      }
      let testStartMonth=null,testSignalEndMonth=null,testEndMonth=null;
      for(const row of test){
        const signalMonth=monthKey(row);
        if(signalMonth){
          if(testStartMonth===null||signalMonth<testStartMonth)testStartMonth=signalMonth;
          if(testSignalEndMonth===null||signalMonth>testSignalEndMonth)testSignalEndMonth=signalMonth;
        }
        const observedAt=outcomeObservedAt(row);
        const outcomeMonth=monthKey({asOf:Number.isFinite(observedAt)?new Date(observedAt).toISOString():row.outcome?.observedAt});
        if(outcomeMonth&&(testEndMonth===null||outcomeMonth>testEndMonth))testEndMonth=outcomeMonth;
      }
      const legacySummary={rawRows:rows.length,validRows:validRows.length,companies:symbols.size,firms:firms.size,holdoutFirms:holdoutFirms.size,
        train:train.length,validation:validation.length,test:test.length,firmTrain:firmTrain.length,firmValidation:firmValidation.length,firmHoldout:firmTest.length,
        activeMonths:new Set(dates.map(value=>new Date(value).toISOString().slice(0,7))).size,
        expectedMonths:dates.length?Math.max(1,(new Date(dates.at(-1)).getUTCFullYear()-new Date(dates[0]).getUTCFullYear())*12+new Date(dates.at(-1)).getUTCMonth()-new Date(dates[0]).getUTCMonth()+1):0,
        spanMonths,utilityCoverage:validRows.length?utilityRows/validRows.length:0,
        executionCostCoverage:validRows.length?costRows/validRows.length:0,
        securityMasterCoverage:validRows.length?securityMasterRows/validRows.length:0,
        delistedOutcomes,testStartMonth,testSignalEndMonth,
        testEndMonth:testEndMonth??testSignalEndMonth};
      const parityKeys=Object.keys(legacySummary);
      const summaryParityErrors=parityKeys.flatMap(key=>streamedSummary[key]===legacySummary[key]?[]:[`streamed ${key} ${streamedSummary[key]} differs from in-memory ${legacySummary[key]}`]);
      const referenceFolds=rollingFoldReferencePlan(rows,validRows,rowValidation.rowErrors,index=>diagnosticStore?.getRowStatus(index));
      const replayFolds=await planOpportunityRollingFolds({streamRows:()=>store.replayRows({batchRows:256}),expectedRowCount:rows.length});
      if(JSON.stringify(replayFolds)!==JSON.stringify(referenceFolds))summaryParityErrors.push('streamed rolling-fold cutoffs/counts/digests differ from the in-memory reference');
      if(summaryParityErrors.length){
        streamedAdmissionBlocker=`disk-backed report summary parity failed (${summaryParityErrors.join('; ')}); fitting is withheld`;
        streamedAdmissionAudit={...streamedAdmissionAudit,reportSummaryParityStatus:'MISMATCH',reportSummaryParityErrors:summaryParityErrors};
      }else{
        opportunityReportSummary=streamedSummary;opportunityFoldPlan=replayFolds;
        streamedAdmissionAudit={...streamedAdmissionAudit,reportSummaryParityStatus:'VERIFIED',releasedReferenceRows:true};
        rows.length=0;validRows.length=0;dates.length=0;
        for(const part of new Set(Object.values(partitions)))part.length=0;
        symbols.clear();firms.clear();holdoutFirms.clear();
      }
    }catch(error){
      streamedAdmissionBlocker=`disk-backed report summary replay failed closed: ${error instanceof Error?error.message:String(error)}`;
      streamedAdmissionAudit={...streamedAdmissionAudit,reportSummaryParityStatus:'ERROR',reportSummaryParityError:error instanceof Error?error.message:String(error),releasedReferenceRows:false};
    }
  }
  const reportSummary=opportunityReportSummary;
  const rawRowCount=reportSummary?.rawRows??rows.length;
  const validRowCount=reportSummary?.validRows??validRows.length;
  const companyCount=reportSummary?.companies??symbols.size;
  const firmCount=reportSummary?.firms??firms.size;
  const holdoutFirmCount=reportSummary?.holdoutFirms??holdoutFirms.size;
  const trainRowCount=reportSummary?.train??train.length;
  const validationRowCount=reportSummary?.validation??validation.length;
  const testRowCount=reportSummary?.test??test.length;
  const firmTrainRowCount=reportSummary?.firmTrain??firmTrain.length;
  const firmTestRowCount=reportSummary?.firmHoldout??firmTest.length;
  const summarySpanMonths=reportSummary?.spanMonths??spanMonths;
  const summaryActiveMonths=reportSummary?.activeMonths??new Set(dates.map(value=>new Date(value).toISOString().slice(0,7))).size;
  const summaryExpectedMonths=reportSummary?.expectedMonths??(dates.length?Math.max(1,(new Date(dates.at(-1)).getUTCFullYear()-new Date(dates[0]).getUTCFullYear())*12+new Date(dates.at(-1)).getUTCMonth()-new Date(dates[0]).getUTCMonth()+1):0);
  const summaryMonthCoverage=reportSummary?.monthCoverage??(summaryExpectedMonths?summaryActiveMonths/summaryExpectedMonths:0);
  const summaryUtilityCoverage=reportSummary?.utilityCoverage??(validRows.length?validRows.filter(row=>finite(row.outcome?.netUtility)).length/validRows.length:0);
  const summaryExecutionCostCoverage=reportSummary?.executionCostCoverage??(validRows.length?validRows.filter(row=>finite(row.outcome?.costBps)&&row.outcome.costBps>=0&&finite(row.outcome?.grossReturn)).length/validRows.length:0);
  const summarySecurityMasterCoverage=reportSummary?.securityMasterCoverage??(validRows.length?validRows.filter(row=>row.securityMaster?.listedAtAsOf===true&&['listed','delisted','acquired','bankrupt'].includes(row.securityMaster?.statusAtOutcome)).length/validRows.length:0);
  const summaryDelistedOutcomes=reportSummary?.delistedOutcomes??validRows.filter(row=>row.securityMaster?.statusAtOutcome==='delisted'||row.securityMaster?.statusAtOutcome==='bankrupt').length;
  const preFitBlockers = [...splitBlockers];
  if(streamedAdmissionBlocker)preFitBlockers.push(streamedAdmissionBlocker);
  if (rightsSnapshotAudit.status === 'INVALID') preFitBlockers.push('source-rights terms snapshots failed byte-integrity verification; fitting is withheld');
  if (inputMissing) preFitBlockers.push('training dataset is missing; fitting is withheld');
  if (resourceBlocked) preFitBlockers.push(`${resourceError}; parsing, fitting, and final-test access were withheld by ${JSONL_INPUT_BUDGET.version}`);
  if (strategy === 'opportunity' && panelManifestStatus !== 'OUTPUT_HASH_VERIFIED') {
    preFitBlockers.push(`Opportunity panel manifest status ${panelManifestStatus}; fitting and final-test access require OUTPUT_HASH_VERIFIED`);
  }
  if (strategy === 'opportunity' && sourceEvidenceAudit.status !== 'VERIFIED_INTEGRITY_ONLY') {
    preFitBlockers.push(`Opportunity source evidence status ${sourceEvidenceAudit.status}; fitting and final-test access require VERIFIED_INTEGRITY_ONLY`);
  }
  if (strategy === 'opportunity' && sourceEvidenceAudit.status === 'VERIFIED_INTEGRITY_ONLY') {
    preFitBlockers.push('Opportunity source evidence establishes byte and field integrity only; source authenticity is still unestablished, so fitting remains withheld');
  }
  if (strategy === 'opportunity') {
    preFitBlockers.push('Opportunity execution costs are assumption-only and have no empirical quote, spread, commission, or market-impact calibration; conservative-cost sensitivity was not run, so fitting remains withheld');
  }
  if (manifestErrors.length) preFitBlockers.push(...manifestErrors);
  preFitBlockers.push(...featureCoverageBlockers);
  const rejectedRowCount = diagnosticsBackedByStore?verifiedRejectedRowCount
    :streamedDiagnosticParity?streamedDiagnosticParity.status==='VERIFIED'?verifiedRejectedRowCount??0:rows.length
      :rowValidation.rowErrors.filter(rowErrors => rowErrors?.length).length;
  if (rejectedRowCount) preFitBlockers.push(`input validation rejected ${rejectedRowCount} row(s); fitting is withheld`);
  let fitEligible = aggregateMinimumsMet && preFitBlockers.length === 0;
  const implementationHash = await researchImplementationHash();
  const protocol = researchProtocol(strategy, minimum, implementationHash, fitMaxIterations);
  const protocolHash = hash(JSON.stringify(protocol));
  const emptyModel = {ids: FEATURE_IDS[strategy], coefficients: FEATURE_IDS[strategy].map(() => 0), intercept: 0, medians: Object.fromEntries(FEATURE_IDS[strategy].map(id => [id, 0.5])), converged: false, iterations: 0, gradientNorm: null, objective: null};
  let streamedTrainModel=null,streamedFirmTrainModel=null,streamedThresholds=null,streamedStabilityResult=null,learnerFitMode=fitEligible?(strategy==='opportunity'?'SQLITE_STREAMED_TRAIN_FIRM_TRAIN_VALIDATION_THRESHOLDS_AND_STABILITY':'IN_MEMORY_BOUNDED'):'NOT_FIT';
  if(strategy==='opportunity'&&fitEligible){
    try{
      const store=lifecycle.getStore?.();
      if(!store||streamedAdmissionAudit.status!=='SIDECARS_VERIFIED_VALIDATED'||streamedAdmissionAudit.parityStatus!=='VERIFIED'
        ||streamedAdmissionAudit.splitParityStatus!=='VERIFIED'||streamedAdmissionAudit.reportSummaryParityStatus!=='VERIFIED'||!inMemoryPartitionIndexDigests||!opportunityReportSummary||!opportunityFoldPlan){
        throw new Error('verified disk-backed admission, split/report parity, and partition snapshot are required for streamed fitting');
      }
      const pinnedStoreVersion=store.partitionMetadata?.version;
      if(!Number.isSafeInteger(pinnedStoreVersion)||pinnedStoreVersion<1)throw new Error('verified SQLite partition snapshot is not published');
      const foldPlan=opportunityFoldPlan;
      if(foldPlan.length!==3)throw new Error('three chronological stability folds are required before streamed fitting');
      const counts={train:trainRowCount,firmTrain:firmTrainRowCount};
      for(const partition of ['train','firmTrain']){
        const expectedCount=streamedSplitPlan?.splitReadiness?.[partition]?.rows;
        const expectedDigest=streamedSplitPlan?.partitionIndexDigests?.[partition];
        if(expectedCount!==counts[partition]||expectedDigest!==inMemoryPartitionIndexDigests[partition]){
          throw new Error(`${partition} partition count or membership differs between the verified disk plan and learner reference`);
        }
      }
      const fitOptions={store,featureIds:FEATURE_IDS.opportunity,maximumIterations:fitMaxIterations,expectedPartitionVersion:pinnedStoreVersion};
      streamedTrainModel=await fitOpportunityPanelPartition({...fitOptions,partition:'train',expectedRowCount:counts.train,expectedIndexSha256:inMemoryPartitionIndexDigests.train,
        l2Lambda:FIT_L2_LAMBDA,learningRate:FIT_LEARNING_RATE,gradientTolerance:FIT_GRADIENT_TOLERANCE});
      streamedFirmTrainModel=await fitOpportunityPanelPartition({...fitOptions,partition:'firmTrain',expectedRowCount:counts.firmTrain,expectedIndexSha256:inMemoryPartitionIndexDigests.firmTrain,
        l2Lambda:FIT_L2_LAMBDA,learningRate:FIT_LEARNING_RATE,gradientTolerance:FIT_GRADIENT_TOLERANCE});
      const replayThreshold=async(model,partition)=>chooseOpportunityThresholdFromReplay({model,featureIds:FEATURE_IDS.opportunity,
        streamRows:()=>store.replayRows({partition}),expectedRowCount:streamedSplitPlan?.splitReadiness?.[partition]?.rows,
        expectedIndexSha256:inMemoryPartitionIndexDigests[partition]});
      streamedThresholds={validation:await replayThreshold(streamedTrainModel,'validation'),firmValidation:await replayThreshold(streamedFirmTrainModel,'firmValidation')};
      if(store.partitionMetadata?.version!==pinnedStoreVersion)throw new Error('SQLite partition snapshot changed before rolling stability folds');
      streamedStabilityResult=await rollingSignStabilityFromStore({store,strategy,maximumIterations:fitMaxIterations,foldPlan,expectedPartitionVersion:pinnedStoreVersion});
      streamedAdmissionAudit={...streamedAdmissionAudit,executionScope:'SHADOW_PARITY_PLUS_SQLITE_STREAMED_TRAIN_FITS_VALIDATION_THRESHOLDS_AND_STABILITY_FOLDS; FINAL_TEST_METRICS_REPLAYED_AFTER_LEDGER_CLAIM_WITH_IN_MEMORY_PARITY_CHECK'};
    }catch(error){
      const message=`disk-backed Opportunity fit/validation/stability replay failed closed: ${error instanceof Error?error.message:String(error)}`;
      preFitBlockers.push(message);errors.push(message);fitEligible=false;
      streamedTrainModel=null;streamedFirmTrainModel=null;streamedThresholds=null;streamedStabilityResult=null;learnerFitMode='NOT_FIT_STREAM_FAILURE';
    }
  }
  // Do not fit a main or stability model until each chronological and issuer-
  // holdout partition has enough examples of both classes.
  const model = fitEligible ? (strategy==='opportunity'?streamedTrainModel:fit(train, FEATURE_IDS[strategy], fitMaxIterations)) : emptyModel;
  const threshold = fitEligible ? (strategy==='opportunity'?streamedThresholds.validation:chooseThreshold(model, validation)) : 0.5;
  const holdoutModel = fitEligible ? (strategy==='opportunity'?streamedFirmTrainModel:fit(firmTrain, FEATURE_IDS[strategy], fitMaxIterations)) : emptyModel;
  const holdoutThreshold = fitEligible ? (strategy==='opportunity'?streamedThresholds.firmValidation:chooseThreshold(holdoutModel, firmValidation)) : 0.5;
  const stabilityResult = fitEligible ? (strategy==='opportunity'?streamedStabilityResult:rollingSignStability(validRows, strategy, fitMaxIterations)) : {stability: Object.fromEntries(FEATURE_IDS[strategy].map(id => [id, null])), folds: []};
  let fitConverged = fitEligible && model.converged && holdoutModel.converged && stabilityResult.folds.length === 3 && stabilityResult.folds.every(fold => fold.converged);
  if (fitEligible && !model.converged) preFitBlockers.push(`chronological training fit did not converge within ${fitMaxIterations} iterations (gradient norm ${model.gradientNorm ?? 'unknown'})`);
  if (fitEligible && !holdoutModel.converged) preFitBlockers.push(`unseen-issuer training fit did not converge within ${fitMaxIterations} iterations (gradient norm ${holdoutModel.gradientNorm ?? 'unknown'})`);
  if (fitEligible && stabilityResult.folds.length !== 3) preFitBlockers.push('rolling sign-stability fits require three historical folds');
  if (fitEligible) for (const [index, fold] of stabilityResult.folds.entries()) {
    if (!fold.converged) preFitBlockers.push(`rolling sign-stability fit ${index + 1} did not converge within ${fitMaxIterations} iterations (gradient norm ${fold.gradientNorm ?? 'unknown'})`);
  }
  let referenceTestStartMonth=null,referenceTestSignalEndMonth=null,referenceTestEndMonth=null;
  for(const row of test){
    const signalMonth=monthKey(row);
    if(signalMonth){
      if(referenceTestStartMonth===null||signalMonth<referenceTestStartMonth)referenceTestStartMonth=signalMonth;
      if(referenceTestSignalEndMonth===null||signalMonth>referenceTestSignalEndMonth)referenceTestSignalEndMonth=signalMonth;
    }
    const observedAt=outcomeObservedAt(row);
    const outcomeMonth=monthKey({asOf:Number.isFinite(observedAt)?new Date(observedAt).toISOString():row.outcome?.observedAt});
    if(outcomeMonth&&(referenceTestEndMonth===null||outcomeMonth>referenceTestEndMonth))referenceTestEndMonth=outcomeMonth;
  }
  const testStartMonth=reportSummary?.testStartMonth??referenceTestStartMonth;
  const testSignalEndMonth=reportSummary?.testSignalEndMonth??referenceTestSignalEndMonth;
  const testEndMonth=reportSummary?.testEndMonth??referenceTestEndMonth??testSignalEndMonth;
  let evaluationLedger = {status: fitConverged ? 'NOT_CLAIMED' : fitEligible ? 'NOT_CLAIMED_NON_CONVERGED' : 'NOT_CLAIMED_PREFIT_BLOCKED', registryPath: fitConverged ? path.resolve(registryPath) : null, testStartMonth, testSignalEndMonth, testEndMonth};
  let testDiagnostics=null,holdoutDiagnostics=null;
  if(strategy==='opportunity'&&lifecycle.hasStore?.()){
    const shouldClaim=fitConverged;
    const flow=await runFinalTestReplayLifecycle({
      claimAccess:async()=>shouldClaim
        ?claimFinalTestEvaluation({registryPath,strategy,datasetHash,protocolHash,testStartMonth,testSignalEndMonth,testEndMonth})
        :evaluationLedger,
      scoreFinalTest:async()=>{
        const store=lifecycle.getStore?.(),version=store?.partitionMetadata?.version;
        if(!store||!Number.isSafeInteger(version)||version<1||!streamedSplitPlan||streamedAdmissionAudit.splitParityStatus!=='VERIFIED'||streamedAdmissionAudit.reportSummaryParityStatus!=='VERIFIED')throw new Error('verified pinned SQLite test partitions are required for replayed final metrics');
        const testMetricResult=await compactFinalMetricsFromReplay({streamRows:()=>store.replayRows({partition:'test',batchRows:256}),
          expectedRowCount:streamedSplitPlan.splitReadiness.test.rows,expectedIndexSha256:streamedSplitPlan.partitionIndexDigests.test,
          scoreForRow:row=>modelScore(model,row),threshold});
        const holdout=await compactFinalMetricsFromReplay({streamRows:()=>store.replayRows({partition:'firmTest',batchRows:256}),
          expectedRowCount:streamedSplitPlan.splitReadiness.firmTest.rows,expectedIndexSha256:streamedSplitPlan.partitionIndexDigests.firmTest,
          scoreForRow:row=>modelScore(holdoutModel,row),threshold:holdoutThreshold});
        if(store.partitionMetadata?.version!==version)throw new Error('SQLite final-test partition snapshot changed during metric replay');
        return {test:testMetricResult,holdout};
      },
      cleanupStore:()=>lifecycle.cleanupStore(),
    });
    evaluationLedger={registryPath:path.resolve(registryPath),...flow.ledgerAccess};
    if(shouldClaim&&evaluationLedger.status==='BLOCKED_OVERLAPPING_FINAL_TEST')preFitBlockers.push(`final test signal/outcome window ${evaluationLedger.testStartMonth}–${evaluationLedger.testEndMonth} overlaps a previously inspected ${strategy} test window; final metrics withheld`);
    if(shouldClaim&&evaluationLedger.status==='BLOCKED_LEDGER_ERROR'){
      errors.push(`final-test access ledger failed closed: ${evaluationLedger.error}`);preFitBlockers.push(`final-test access ledger failed closed: ${evaluationLedger.error}`);
    }
    if(flow.replayError){
      const message=`final-test metric replay failed closed after ledger claim: ${flow.replayError}`;
      errors.push(message);preFitBlockers.push(message);fitConverged=false;
    }
    if(flow.cleanup.status==='FAILED'){
      const message=evaluationLedger.status==='CLAIMED'
        ?'disk-backed panel cleanup failed after final-test access; test metrics and weights are withheld and the ledger claim remains consumed'
        :'disk-backed admission temporary-store cleanup failed; fitting and final-test access are withheld';
      preFitBlockers.push(message);errors.push(message);fitConverged=false;
      streamedAdmissionBlocker=message;
      if(evaluationLedger.status!=='CLAIMED')learnerFitMode='NOT_FIT_CLEANUP_FAILURE';
    }
    if(flow.cleanup.status==='CLEANED_AFTER_RETRY'){
      streamedAdmissionAudit={...streamedAdmissionAudit,cleanupError:flow.cleanup.cleanupError};
    }
    streamedAdmissionAudit={...streamedAdmissionAudit,cleanupStatus:flow.cleanup.status,...(flow.cleanup.cleanupRetryError?{cleanupRetryError:flow.cleanup.cleanupRetryError}:{})};
    testDiagnostics=flow.metrics?.test??null;holdoutDiagnostics=flow.metrics?.holdout??null;
  }else{
    if(fitConverged){
      try{
        evaluationLedger={registryPath:path.resolve(registryPath),...(await claimFinalTestEvaluation({registryPath,strategy,datasetHash,protocolHash,testStartMonth,testSignalEndMonth,testEndMonth}))};
        if(evaluationLedger.status!=='CLAIMED')preFitBlockers.push(`final test signal/outcome window ${evaluationLedger.testStartMonth}–${evaluationLedger.testEndMonth} overlaps a previously inspected ${strategy} test window; final metrics withheld`);
      }catch(error){
        evaluationLedger={status:'BLOCKED_LEDGER_ERROR',registryPath:path.resolve(registryPath),testStartMonth,testSignalEndMonth,testEndMonth,error:error instanceof Error?error.message:String(error)};
        preFitBlockers.push(`final-test access ledger failed closed: ${evaluationLedger.error}`);
      }
    }
    if(fitConverged&&evaluationLedger.status==='CLAIMED'){
      testDiagnostics=compactFinalMetrics({rows:test,scoreForRow:row=>modelScore(model,row),threshold});
      holdoutDiagnostics=compactFinalMetrics({rows:firmTest,scoreForRow:row=>modelScore(holdoutModel,row),threshold:holdoutThreshold});
    }
  }
  const testMetrics=testDiagnostics?.metrics??null,holdout=holdoutDiagnostics?.metrics??null;
  const weightResult = fitConverged ? exactWeights(model) : {rows: [], total: 0};
  const stability = stabilityResult.stability;
  const inputErrorCount=errors.length;
  const blockers = errors;
  const activeMonths=summaryActiveMonths,expectedMonths=summaryExpectedMonths,monthCoverage=summaryMonthCoverage;
  const utilityCoverage=summaryUtilityCoverage,executionCostCoverage=summaryExecutionCostCoverage;
  const securityMasterCoverage=summarySecurityMasterCoverage,delistedOutcomes=summaryDelistedOutcomes;
  const pairedTestRows=testDiagnostics?.pairedRows??[],pairedFirmTestRows=holdoutDiagnostics?.pairedRows??[];
  const candidatePairedTestRanking=testDiagnostics?.pairedCandidateRanking??monthlyRankingMetrics([],()=>NaN);
  const incumbentRatingBaseline=testDiagnostics?.pairedBenchmarkRanking??monthlyRankingMetrics([],()=>NaN);
  const candidatePairedFirmHoldoutRanking=holdoutDiagnostics?.pairedCandidateRanking??monthlyRankingMetrics([],()=>NaN);
  const incumbentFirmHoldoutBaseline=holdoutDiagnostics?.pairedBenchmarkRanking??monthlyRankingMetrics([],()=>NaN);
  const marketBenchmark=testDiagnostics?.marketBenchmark??{crossSections:0,universeMeanMonthlyNetReturn:null};
  const aucDeltaBootstrap = testMetrics ? pairedIssuerTimeBlockAucDelta(pairedTestRows, row => row.score, row => row.benchmark?.score, {
    seed: datasetHash, firmIdentity, blockLengthMonths: bootstrapBlockMonths, minimumIndependentBlocks: MINIMUM_INDEPENDENT_TEST_BLOCKS,
  }) : null;
  const firmHoldoutBootstrap = holdout ? pairedIssuerTimeBlockAucDelta(pairedFirmTestRows, row => row.score, row => row.benchmark?.score, {
    seed: `${datasetHash}:firm-holdout`, firmIdentity, blockLengthMonths: bootstrapBlockMonths, minimumIndependentBlocks: MINIMUM_INDEPENDENT_TEST_BLOCKS,
  }) : null;
  // All later gates and report fields are compact scalars/diagnostics. Release
  // source-row references after the claimed test summaries and bootstrap finish.
  pairedTestRows.length=0;pairedFirmTestRows.length=0;
  for(const part of new Set(Object.values(partitions)))part.length=0;
  validRows.length=0;rows.length=0;
  if (validRowCount < minimum.rows) blockers.push(`valid rows ${validRowCount} < ${minimum.rows}`);
  if (firmCount < minimum.companies) blockers.push(`issuers ${firmCount} < ${minimum.companies}`);
  if (summarySpanMonths < minimum.months) blockers.push(`coverage ${summarySpanMonths.toFixed(1)} months < ${minimum.months}`);
  if (monthCoverage < 0.8) blockers.push(`active-month coverage ${(monthCoverage * 100).toFixed(1)}% < 80%`);
  blockers.push(...preFitBlockers);
  if (utilityCoverage < 0.95) blockers.push(`netUtility coverage ${(utilityCoverage * 100).toFixed(1)}% < 95%`);
  if (executionCostCoverage < 0.95) blockers.push(`execution-cost coverage ${(executionCostCoverage * 100).toFixed(1)}% < 95%`);
  if (securityMasterCoverage < 0.99) blockers.push(`historical security-master coverage ${(securityMasterCoverage * 100).toFixed(1)}% < 99%`);
  if (!delistedOutcomes) blockers.push('no delisted/bankrupt outcomes; survivorship correction is unproven');
  if (incumbentRatingBaseline.coverage < 0.95) blockers.push(`incumbent rating baseline coverage ${(incumbentRatingBaseline.coverage * 100).toFixed(1)}% < 95%`);
  if (fitConverged && evaluationLedger.status === 'CLAIMED') {
    if (testMetrics?.auc == null || testMetrics.auc < 0.55) blockers.push(`final test AUC ${testMetrics?.auc ?? 'unknown'} < 0.55`);
    if (candidatePairedFirmHoldoutRanking.auc == null || candidatePairedFirmHoldoutRanking.auc < 0.53) blockers.push(`firm holdout AUC ${candidatePairedFirmHoldoutRanking.auc ?? 'unknown'} < 0.53`);
    if (testMetrics?.topDecileLift == null || testMetrics.topDecileLift <= 1) blockers.push(`final test top-decile lift ${testMetrics?.topDecileLift ?? 'unknown'} <= 1`);
    if (testMetrics?.topDecileNetUtility == null || testMetrics.topDecileNetUtility <= 0) blockers.push(`final test top-decile net utility ${testMetrics?.topDecileNetUtility ?? 'unknown'} <= 0`);
    if (candidatePairedTestRanking.topDecileLift == null || candidatePairedTestRanking.topDecileLift <= 1) blockers.push(`paired final-test top-decile lift ${candidatePairedTestRanking.topDecileLift ?? 'unknown'} <= 1`);
    if (candidatePairedTestRanking.topDecileNetUtility == null || candidatePairedTestRanking.topDecileNetUtility <= 0) blockers.push(`paired final-test top-decile net utility ${candidatePairedTestRanking.topDecileNetUtility ?? 'unknown'} <= 0`);
    if (candidatePairedTestRanking.auc == null || incumbentRatingBaseline.auc == null || candidatePairedTestRanking.auc <= incumbentRatingBaseline.auc) blockers.push(`candidate AUC ${candidatePairedTestRanking.auc ?? 'unknown'} does not beat incumbent rating baseline ${incumbentRatingBaseline.auc ?? 'unknown'}`);
    if (candidatePairedTestRanking.topDecileNetUtility == null || incumbentRatingBaseline.topDecileNetUtility == null || candidatePairedTestRanking.topDecileNetUtility <= incumbentRatingBaseline.topDecileNetUtility) blockers.push(`candidate monthly top-decile ranking utility ${candidatePairedTestRanking.topDecileNetUtility ?? 'unknown'} does not beat incumbent rating baseline ${incumbentRatingBaseline.topDecileNetUtility ?? 'unknown'}`);
    if (aucDeltaBootstrap == null || aucDeltaBootstrap.lower95 <= 0) blockers.push(`time-and-issuer-block AUC improvement lower bound ${aucDeltaBootstrap?.lower95 ?? 'unknown'} <= 0; at least ${MINIMUM_INDEPENDENT_TEST_BLOCKS} independent ${bootstrapBlockMonths}-month test blocks are required`);
    if (aucDeltaBootstrap?.topDecileNetUtilityDelta?.lower95 == null || aucDeltaBootstrap.topDecileNetUtilityDelta.lower95 <= 0) blockers.push(`time-and-issuer-block top-decile net-utility improvement lower bound ${aucDeltaBootstrap?.topDecileNetUtilityDelta?.lower95 ?? 'unknown'} <= 0`);
    if (candidatePairedFirmHoldoutRanking.auc == null || incumbentFirmHoldoutBaseline.auc == null || candidatePairedFirmHoldoutRanking.auc <= incumbentFirmHoldoutBaseline.auc) blockers.push(`untouched-issuer AUC ${candidatePairedFirmHoldoutRanking.auc ?? 'unknown'} does not beat untouched-issuer incumbent rating baseline ${incumbentFirmHoldoutBaseline.auc ?? 'unknown'}`);
    if (firmHoldoutBootstrap == null || firmHoldoutBootstrap.lower95 <= 0) blockers.push(`untouched-issuer paired AUC improvement lower bound ${firmHoldoutBootstrap?.lower95 ?? 'unknown'} <= 0`);
    if (firmHoldoutBootstrap?.topDecileNetUtilityDelta?.lower95 == null || firmHoldoutBootstrap.topDecileNetUtilityDelta.lower95 <= 0) blockers.push(`untouched-issuer paired top-decile ranking utility improvement lower bound ${firmHoldoutBootstrap?.topDecileNetUtilityDelta?.lower95 ?? 'unknown'} <= 0`);
    if (!weightResult.total) blockers.push('no learned signal; refusing to invent equal weights');
    for (const row of weightResult.rows) if (row.coefficient < 0) blockers.push(`${row.id} learned direction is negative; refusing to publish its absolute magnitude as a positive factor weight`);
    for (const [id, value] of Object.entries(stability)) if (value != null && value < 2 / 3) blockers.push(`${id} sign stability ${value.toFixed(2)} < 0.67`);
  }
  const candidateReady = fitConverged && evaluationLedger.status === 'CLAIMED' && blockers.length === 0 && weightResult.total > 0;
  const result = {
    status: candidateReady ? 'RESEARCH_CANDIDATE' : 'BLOCKED',
    evaluationScope: 'HISTORICAL_RESEARCH_DIAGNOSTICS_ONLY',
    deploymentEligible: false,
    performanceClaimEligible: false,
    probabilityStatus: 'NOT_CALIBRATED',
    strategy,
    input: { path: input, status: inputMissing ? 'MISSING' : resourceBlocked ? 'RESOURCE_BLOCKED' : 'PRESENT' },
    resourcePreflight,
    datasetHash,
    panelManifest: strategy === 'opportunity'
      ? {path: `${input}.manifest.json`, status: inputMissing ? 'DATASET_MISSING' : panelManifestStatus, sha256: panelManifestHash}
      : null,
    sourceEvidence: sourceEvidenceAudit,
    outcomeBars: strategy==='opportunity' ? outcomeBarsAudit : null,
    rowTrace: strategy==='opportunity' ? rowTraceAudit : null,
    streamedAdmission: strategy==='opportunity' ? streamedAdmissionAudit : null,
    executionCosts: strategy === 'opportunity' ? {
      policyVersion: OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,
      calibrationStatus: OPPORTUNITY_EXECUTION_COST_CALIBRATION,
      components: [...OPPORTUNITY_EXECUTION_COST_COMPONENTS],
      status: 'BLOCKED_UNCALIBRATED',
      empiricalEvidence: 'NOT_AVAILABLE',
      conservativeSensitivity: {status: 'NOT_RUN', reason: 'Empirical quote, spread, commission, and market-impact calibration data are unavailable.'},
    } : null,
    sourceRightsEvidence: rightsSnapshotAudit,
    protocolHash,
    implementationHash,
    evaluationId: datasetHash ? hash(`${datasetHash}:${protocolHash}`) : null,
    cutoff: new Date(cutoffMs).toISOString(),
    createdAt: new Date().toISOString(),
    protocol,
    evaluationLedger,
    fitDiagnostics: {
      mode: learnerFitMode,
      maximumIterations: fitMaxIterations,
      gradientTolerance: FIT_GRADIENT_TOLERANCE,
      learningRate: FIT_LEARNING_RATE,
      l2Lambda: FIT_L2_LAMBDA,
      converged: fitConverged,
      train: {converged: model.converged, iterations: model.iterations, gradientNorm: model.gradientNorm, objective: model.objective},
      firmTrain: {converged: holdoutModel.converged, iterations: holdoutModel.iterations, gradientNorm: holdoutModel.gradientNorm, objective: holdoutModel.objective},
      stabilityFolds: stabilityResult.folds,
    },
    counts: {rawRows: rawRowCount, validRows: validRowCount, excludedRows: rawRowCount - validRowCount, companies: companyCount, firms: firmCount, holdoutFirms: holdoutFirmCount, train: trainRowCount, validation: validationRowCount, test: testRowCount, firmHoldout: firmTestRowCount, activeMonths, expectedMonths, delistedOutcomes},
    preFit: {aggregateMinimumsMet, minimumLabelsPerPartition: MINIMUM_LABELS_PER_SPLIT, minimumIssuersPerOutcomeClassPerPartition: MINIMUM_ISSUERS_PER_CLASS_PER_SPLIT, splitReadiness: evaluationLedger.status === 'CLAIMED' ? splitReadiness : Object.fromEntries(Object.entries(splitReadiness).map(([name, value]) => ['test','firmTest'].includes(name) ? [name, {...value, positive: null, negative: null, positiveFirms: null, negativeFirms: null}] : [name, value])), testUncertainty, featureCoverageByPartition, featureCoverageBlockers, blockers: preFitBlockers},
    metrics: {test: testMetrics ? {...testMetrics, rankCorrelation:testDiagnostics.rankCorrelation} : null, firmHoldout: holdout ? {...holdout, rankCorrelation:holdoutDiagnostics.rankCorrelation} : null, pairedTestRanking: candidatePairedTestRanking, incumbentRatingBaseline, pairedFirmHoldoutRanking: candidatePairedFirmHoldoutRanking, incumbentFirmHoldoutBaseline, marketBenchmark, aucDeltaBootstrap, firmHoldoutBootstrap},
    rankingMetricDefinition: 'Cross-sectional top decile is selected independently within each signal month; monthly top-decile lift and net utility are averaged equally across months. This is a ranking diagnostic, not a portfolio backtest or investable return estimate.',
    coverage: {months: monthCoverage, netUtility: utilityCoverage, executionCosts: executionCostCoverage, securityMaster: securityMasterCoverage, incumbentRatingBaseline: incumbentRatingBaseline.coverage, featuresByPartition: featureCoverageByPartition},
    stability,
    model: candidateReady ? {intercept: model.intercept, medians: model.medians} : null,
    modelFitStatus: inputMissing ? 'not-fit-input-missing'
      : resourceBlocked ? 'not-fit-input-resource-budget'
      : rawRowCount === 0 ? 'not-fit-empty-input'
          : validRowCount === 0 ? 'not-fit-no-admissible-rows'
          : inputErrorCount ? 'not-fit-input-validation-errors'
          : strategy === 'opportunity' && !testUncertaintyReady ? 'not-fit-insufficient-test-window'
          : !aggregateMinimumsMet ? 'not-fit-insufficient-data'
            : strategy === 'opportunity' && sourceEvidenceAudit.status !== 'VERIFIED_INTEGRITY_ONLY' ? 'not-fit-source-evidence'
              : strategy === 'opportunity' ? 'not-fit-calculation-replay'
            : featureCoverageBlockers.length ? 'not-fit-low-feature-coverage'
              : splitBlockers.length ? 'not-fit-invalid-partitions'
              : candidateReady ? 'candidate-passed-research-gates'
                : fitEligible && !fitConverged ? 'fit-non-converged'
                  : weightResult.total ? 'fit-blocked-validation-gates' : 'fit-no-learned-signal',
    weights: candidateReady ? weightResult.rows.map(row => ({...row, magnitudeWeight: row.weight})) : [],
    weightInterpretation: 'Magnitude only. A negative coefficient blocks publication and must never be converted into a positive production factor.',
    weightBasisPointsTotal: weightResult.rows.reduce((sum, row) => sum + (row.weightBasisPoints ?? 0), 0),
    blockers,
  };
  if (output) {
    await writePrivateReport(output, JSON.stringify(result, null, 2));
  }
  return result;
}

export async function runLab(options={}){
  let retainedStore=null;
  const lifecycle={
    retainStore(store){
      if(retainedStore&&retainedStore!==store)throw new Error('runLab already owns an Opportunity panel store');
      retainedStore=store;
    },
    getStore(){return retainedStore;},
    hasStore(){return retainedStore!==null;},
    async cleanupStore(){
      if(!retainedStore)return {status:'NOT_REQUIRED'};
      const store=retainedStore;
      try{await store.cleanup();retainedStore=null;return {status:'CLEANED'};}
      catch(error){
        const cleanupError=error instanceof Error?error.message:String(error);
        try{await fs.rm(store.directory,{recursive:true,force:true});retainedStore=null;return {status:'CLEANED_AFTER_RETRY',cleanupError};}
        catch(retryError){return {status:'FAILED',cleanupError,cleanupRetryError:retryError instanceof Error?retryError.message:String(retryError)};}
      }
    },
  };
  try{return await runLabInternal(options,lifecycle);}
  finally{
    if(retainedStore){
      const cleanup=await lifecycle.cleanupStore();
      if(cleanup.status==='FAILED')console.error(`Opportunity panel cleanup failed after retry: ${cleanup.cleanupError}; ${cleanup.cleanupRetryError}`);
    }
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((values, value, index, all) => value.startsWith('--') ? [...values, [value.slice(2), all[index + 1]]] : values, []));
  if (!args.input || !args.strategy) {
    console.error('Usage: node research/weight-lab.mjs --strategy core|bounce|opportunity --input dataset.jsonl --output report.json [--cutoff ISO_DATE] [--source-evidence-root PATH --source-evidence-manifest-sha256 HEX]');
    process.exit(2);
  }
  const result = await runLab({strategy: args.strategy, input: args.input, output: args.output, cutoff: args.cutoff ?? Date.now(), sourceEvidenceRoot:args['source-evidence-root'], trustedSourceEvidenceManifestSha256:args['source-evidence-manifest-sha256']});
  console.log(JSON.stringify({status: result.status, evaluationId: result.evaluationId, protocolHash: result.protocolHash, implementationHash: result.implementationHash, evaluationLedger: result.evaluationLedger, resourcePreflight:result.resourcePreflight, sourceEvidence:result.sourceEvidence, counts: result.counts, metrics: result.metrics, stability: result.stability, blockers: result.blockers, weights: result.weights}, null, 2));
  if (result.status === 'BLOCKED') process.exitCode = 3;
}
