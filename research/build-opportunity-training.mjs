/** Convert a frozen, rights-cleared, point-in-time Opportunity panel into the
 * strict JSONL contract consumed by weight-lab.mjs. Never manufactures labels.
 */
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {createInterface} from 'node:readline';
import { JSONL_INPUT_BUDGET, OPPORTUNITY_OUTCOME_METHOD, OPPORTUNITY_TARGET } from './weight-lab.mjs';
import { PROTOCOL, WEIGHTS, validateObservation } from './opportunity-validation.mjs';
import { evidenceSourceReference } from './source-rights.mjs';
import { verifySourceRightsSnapshots } from './source-rights-artifacts.mjs';
import {OPPORTUNITY_SOURCE_EVIDENCE_FIELDS} from './opportunity-source-evidence.mjs';
import {sortOpportunityJsonlInput,OPPORTUNITY_SORTED_INPUT_BUDGET} from './opportunity-jsonl-sort.mjs';
import {
  OPPORTUNITY_EXECUTION_COST_CALIBRATION,
  OPPORTUNITY_EXECUTION_COST_COMPONENTS,
  OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,
  validateOpportunityExecutionCostPolicy,
} from './opportunity-execution-cost-policy.mjs';
import {
  OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
  OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX,
  OPPORTUNITY_OUTCOME_BARS_SCHEMA,
  OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES,
  OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,
  createOpportunityOutcomeBarsRecord,
  serializeOpportunityOutcomeBarsRecord,
} from './opportunity-outcome-bars.mjs';
import {
  createOpportunityRowTraceRecord,
  OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,
  OPPORTUNITY_ROW_TRACE_MAX_BYTES,
  OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES,
  OPPORTUNITY_ROW_TRACE_MAX_RECORDS,
  OPPORTUNITY_ROW_TRACE_SCHEMA,
  OPPORTUNITY_ROW_TRACE_SUFFIX,
  serializeOpportunityRowTraceRecord,
} from './opportunity-row-trace.mjs';

const FACTOR_IDS = Object.keys(WEIGHTS);
export const OPPORTUNITY_BUILDER_INPUT_BUDGET = OPPORTUNITY_SORTED_INPUT_BUDGET;
export const OPPORTUNITY_BUILDER_OUTPUT_BUDGET = Object.freeze({
  version:'opportunity-builder-output-v1',
  maxPanelBytes:JSONL_INPUT_BUDGET.maxBytes,
  maxRows:JSONL_INPUT_BUDGET.maxObservations,
  maxRecordBytes:4*1024*1024,
  basis:'Keep the published panel within the learner preflight and bound one serialized row; these are local safeguards, not the 240-month scale budget.',
});
const finite = value => typeof value === 'number' && Number.isFinite(value);

/** Open a bounded one-record-at-a-time JSONL writer for builder pipelines. */
export async function openJsonlArtifactWriter(filePath, serialize, {
  maxBytes = OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxPanelBytes,
  maxRecords = OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows,
  maxRecordBytes = OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRecordBytes,
} = {}) {
  if (typeof serialize !== 'function' || !Number.isSafeInteger(maxBytes) || maxBytes < 1
    || !Number.isSafeInteger(maxRecords) || maxRecords < 1
    || !Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1) {
    throw new TypeError('bounded JSONL writer requires a serializer and positive safe limits');
  }
  const digest = crypto.createHash('sha256');
  let bytes = 0, recordCount = 0, closed = false;
  // These artifacts can contain licensed raw inputs. Keep newly built local
  // datasets private even when the process umask is permissive.
  const handle = await fs.open(filePath, 'wx', 0o600);
  return {
    async append(value) {
      if (closed) throw new Error('bounded JSONL writer is already closed');
      if (recordCount >= maxRecords) throw new Error(`RESOURCE_BLOCKED: JSONL record count exceeds ${maxRecords}`);
      const encoded = Buffer.from(`${serialize(value)}\n`, 'utf8');
      if (encoded.length > maxRecordBytes) throw new Error(`RESOURCE_BLOCKED: JSONL record ${recordCount + 1} exceeds ${maxRecordBytes} bytes`);
      if (bytes + encoded.length > maxBytes) throw new Error(`RESOURCE_BLOCKED: JSONL artifact exceeds ${maxBytes} bytes`);
      await handle.writeFile(encoded);digest.update(encoded);bytes += encoded.length;recordCount += 1;
    },
    async finish() {
      if (closed) throw new Error('bounded JSONL writer is already closed');
      closed = true;await handle.close();
      return {bytes,sha256:digest.digest('hex'),recordCount};
    },
    async abort() {
      if (!closed) {closed=true;await handle.close().catch(()=>{});}
      await fs.unlink(filePath).catch(()=>{});
    },
  };
}

/** Write a bounded array without materializing a complete JSONL artifact string. */
export async function writeJsonlArtifactWithinBudget(filePath, values, serialize, limits = {}) {
  if(!Array.isArray(values))throw new TypeError('bounded JSONL writer requires an array');
  const maxRecords=limits.maxRecords??OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows;
  if(values.length>maxRecords)throw new Error(`RESOURCE_BLOCKED: JSONL record count exceeds ${maxRecords}`);
  const writer=await openJsonlArtifactWriter(filePath,serialize,limits);
  try{
    for(const value of values)await writer.append(value);
    return await writer.finish();
  }catch(error){await writer.abort();throw error;}
}

async function hashFileWithinByteBudget(filePath, maxBytes) {
  const before = await fs.lstat(filePath);
  if (before.isSymbolicLink() || !before.isFile() || before.size > maxBytes) throw new Error('existing immutable artifact is unsafe or exceeds its byte limit');
  if ((before.mode & 0o077) !== 0) throw new Error('existing immutable training artifact must be private (expected mode 0600)');
  const handle = await fs.open(filePath,'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || (opened.mode & 0o077) !== 0) throw new Error('existing immutable artifact changed or became public while opening');
    const digest = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(1024*1024);
    let bytes = 0;
    while (true) {
      const {bytesRead} = await handle.read(buffer,0,buffer.length,bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > maxBytes) throw new Error('existing immutable artifact grew beyond its byte limit');
      digest.update(buffer.subarray(0,bytesRead));
    }
    const after = await handle.stat();
    if (bytes !== opened.size || after.size !== opened.size || after.dev !== opened.dev || after.ino !== opened.ino) throw new Error('existing immutable artifact changed while hashing');
    return {bytes,sha256:digest.digest('hex')};
  } finally { await handle.close(); }
}
function strictTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`), result = Date.parse(value);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10) ? result : NaN;
}
function normalizeCutoff(value) {
  const cutoff = typeof value === 'string' ? strictTimestamp(value) : value;
  if (!finite(cutoff) || !Number.isFinite(new Date(cutoff).getTime())) throw new TypeError('cutoff must be a valid timestamp or strict ISO date/timestamp');
  return cutoff;
}

function trainingFeatureRow(signal, cutoff) {
  const errors = [];
  if (signal?.dataRights?.researchUse !== true || typeof signal?.dataRights?.license !== 'string' || !signal.dataRights.license.trim()
    || typeof signal.dataRights?.evidence !== 'string' || !signal.dataRights.evidence.trim()
    || signal.dataRights?.review?.status !== 'approved' || typeof signal.dataRights.review.reviewer !== 'string' || !signal.dataRights.review.reviewer.trim()
    || typeof signal.dataRights.review.scope !== 'string' || !signal.dataRights.review.scope.trim()
    || typeof signal.dataRights.review.evidence !== 'string' || !signal.dataRights.review.evidence.trim()
    || !Number.isFinite(strictTimestamp(signal.dataRights.review.reviewedAt))) {
    errors.push('research-use rights need an approved, dated review with reviewer, scope, and evidence');
  }
  if (typeof signal?.prices?.source !== 'string' || !signal.prices.source.trim()) errors.push('market-price source is missing');
  if (typeof signal?.securityMaster?.securityId !== 'string' || !signal.securityMaster.securityId.trim()) errors.push('permanent security identifier is missing');
  if (!signal?.securityMaster?.issuerId || String(signal.securityMaster.issuerId) !== String(signal?.issuerId ?? '')) errors.push('permanent security must map to the same issuer as its point-in-time features');
  if (typeof signal?.securityMaster?.issuerMappingEvidence?.source !== 'string' || !signal.securityMaster.issuerMappingEvidence.source.trim()
    || !/^[a-f0-9]{64}$/i.test(signal.securityMaster.issuerMappingEvidence.recordSha256 ?? '')
    || !Number.isFinite(Date.parse(signal.securityMaster.issuerMappingEvidence.availableAt))
    || Date.parse(signal.securityMaster.issuerMappingEvidence.availableAt) > Date.parse(signal.asOf)) errors.push('dated, hashed security-to-issuer mapping evidence available by asOf is required');
  if (signal?.securityMaster?.listedAtAsOf !== true) errors.push('historical listing membership is not verified');
  if (typeof signal?.issuerId !== 'string' || !signal.issuerId.trim()) errors.push('issuer identity is missing');
  if (!signal?.safety || ['tradable','conflict','criticalData'].some(key => signal.safety[key] !== 'PASS')) errors.push('one or more safety gates are not PASS');
  if (errors.length) return { errors };

  // Pending rows may contain their eventual observed-through date after the
  // requested sample cutoff. Validate the full row against its declared data
  // horizon (never the wall clock), then the file builder excludes labels that
  // were not observed by the requested cutoff.
  const observedThrough = Date.parse(signal?.prices?.observedUntil);
  const benchmarkAvailableAt = Date.parse(signal?.benchmark?.availableAt);
  const validationCutoff = Math.max(cutoff, ...(Number.isFinite(observedThrough) ? [observedThrough] : []), ...(Number.isFinite(benchmarkAvailableAt) ? [benchmarkAvailableAt] : []));
  const observed = validateObservation(signal, validationCutoff);
  if (!observed.valid) return { errors: observed.errors };
  if (observed.censored) return { censored: true };

  const features = {}, availableAt = {}, periodEnd = {}, sources = {}, factorAudit = {};
  for (const id of FACTOR_IDS) {
    const factor = signal.factors[id];
    const factorSources = factor.sources ?? [];
    if (observed.factorCoverage[id] === 'missing') {
      features[id] = null;
      factorAudit[id] = {score:factor.score,featureValue:null,coverageState:'missing',proxy:factor.proxy === true,calculation:factor.calculation ?? null,sources:[]};
      continue;
    }
    if (!factorSources.length || factorSources.some(source => !source.availableAt || !source.periodEnd || !(source.source ?? source.id ?? source.url))) {
      return { errors: [`${id}: usable factor requires dated source lineage`] };
    }
    const availableDates = factorSources.map(source => Date.parse(source.availableAt));
    const periodDates = factorSources.map(source => Date.parse(source.periodEnd));
    if ([...availableDates, ...periodDates].some(value => !Number.isFinite(value))) return { errors: [`${id}: invalid source date`] };
    features[id] = factor.score / 10;
    availableAt[id] = new Date(Math.max(...availableDates)).toISOString();
    periodEnd[id] = new Date(Math.max(...periodDates)).toISOString();
    sources[id] = factorSources.map(source => evidenceSourceReference(source));
    factorAudit[id] = {
      score:factor.score,
      featureValue:features[id],
      coverageState:'sourced',
      proxy:factor.proxy === true,
      calculation:factor.calculation ?? null,
      sources:sources[id],
    };
  }

  const costBps = signal.costs.roundTripBps;
  const costPolicyErrors = validateOpportunityExecutionCostPolicy(signal.costs.policy, costBps, signal.prices.entry.at);
  if (costPolicyErrors.length) return {errors:costPolicyErrors.map(error=>`Execution cost policy: ${error}`)};
  const netReturn = observed.totalReturn;
  const grossReturn = netReturn + costBps / 10000;
  const benchmarkValues = signal.benchmark.sourceValues;
  const benchmarkCostPolicyErrors = validateOpportunityExecutionCostPolicy(benchmarkValues?.costPolicy, benchmarkValues?.roundTripBps, signal.benchmark.entryAt);
  if (benchmarkCostPolicyErrors.length) return {errors:benchmarkCostPolicyErrors.map(error=>`Benchmark execution cost policy: ${error}`)};
  const benchmarkObservations = benchmarkValues?.observations;
  const benchmarkDates = Array.isArray(benchmarkObservations) ? benchmarkObservations.map(item=>strictTimestamp(item?.at)) : [];
  const benchmarkDividends = Array.isArray(benchmarkObservations) ? benchmarkObservations.reduce((total,item)=>total+(strictTimestamp(item?.at)>Date.parse(signal.benchmark.entryAt)?item.dividend:0),0) : NaN;
  const benchmarkLastClose = Array.isArray(benchmarkObservations) ? benchmarkObservations.at(-1)?.close : NaN;
  const replayedBenchmarkGross = finite(benchmarkValues?.entryPrice) && benchmarkValues.entryPrice>0 && finite(benchmarkLastClose) && finite(benchmarkDividends)
    ? (benchmarkLastClose+benchmarkDividends)/benchmarkValues.entryPrice-1 : NaN;
  if (!benchmarkValues || benchmarkValues.shareBasis !== 'entry-share-equivalent'
    || !finite(benchmarkValues.entryPrice) || benchmarkValues.entryPrice <= 0
    || !Array.isArray(benchmarkObservations) || !benchmarkObservations.length
    || benchmarkObservations.some((item,index)=>!Number.isFinite(benchmarkDates[index]) || !finite(item?.close) || item.close<=0 || !finite(item?.dividend) || item.dividend<0 || (index>0&&benchmarkDates[index]<=benchmarkDates[index-1]))
    || benchmarkDates.some((at,index)=>index>0&&at-benchmarkDates[index-1]>7*86_400_000)
    || !finite(benchmarkValues.grossReturn) || !finite(benchmarkValues.roundTripBps)
    || benchmarkValues.roundTripBps <= 0 || benchmarkValues.roundTripBps > 10000
    || benchmarkValues.roundTripBps !== signal.benchmark.roundTripBps
    || benchmarkValues.currency !== signal.benchmark.currency
    || Date.parse(benchmarkValues.entryAt) !== Date.parse(signal.benchmark.entryAt)
    || Date.parse(benchmarkValues.exitAt) !== Date.parse(signal.benchmark.exitAt)
    || benchmarkDates[0] !== Date.parse(signal.benchmark.entryAt) || benchmarkDates.at(-1) !== Date.parse(signal.benchmark.exitAt)
    || Math.abs(replayedBenchmarkGross-benchmarkValues.grossReturn) > 1e-8
    || Math.abs(benchmarkValues.grossReturn - signal.benchmark.totalReturn) > 1e-8
    || Math.abs(benchmarkValues.roundTripBps - signal.benchmark.roundTripBps) > 1e-8) {
    return {errors:['benchmark sourceValues must contain replayable entry, exit, dividends, costs, dates, currency, and entry-share basis']};
  }
  const terminal = !!signal.prices.delisting && observed.exitAt === Date.parse(signal.prices.delisting.at);
  const entryAt = new Date(observed.entryAt).toISOString();
  const exitAt = new Date(observed.exitAt).toISOString();
  const observedAt = new Date(Math.max(Date.parse(signal.prices.observedUntil), Date.parse(signal.benchmark.availableAt))).toISOString();
  const statusAtOutcome = signal.securityMaster.statusAtOutcome;
  const benchmarkReturn = signal.benchmark.totalReturn - signal.benchmark.roundTripBps / 10000;
  const compactBenchmarkSourceValues=Object.fromEntries(Object.entries(benchmarkValues).filter(([field])=>field!=='observations'));

  const outcomeBars = createOpportunityOutcomeBarsRecord({
    securityId:signal.securityMaster.securityId,
    issuerId:signal.issuerId,
    asOf:signal.asOf,
    entryAt,
    exitAt,
    source:signal.prices.source,
    bars:observed.sourcePriceBars,
    benchmarkObservations,
    benchmarkSource:signal.benchmark.source,
    benchmarkEntryAt:signal.benchmark.entryAt,
    benchmarkExitAt:signal.benchmark.exitAt,
    benchmarkCurrency:benchmarkValues.currency,
    benchmarkShareBasis:benchmarkValues.shareBasis,
  });
  const row = {
      symbol: signal.symbol,
      asOf: signal.asOf,
      firmId: signal.issuerId,
      dataRights: signal.dataRights,
      features,
      factorAudit,
      availableAt,
      periodEnd,
      sources,
      sourceLineage: observed.sourceLineage,
      sourceEvidenceBindings: [
        ...(Array.isArray(signal.sourceEvidenceBindings) ? signal.sourceEvidenceBindings.filter(binding=>!['outcome_price_bars','benchmark_price_bars'].includes(binding?.role)) : []),
        {
          role:'outcome_price_bars',
          artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
          recordId:outcomeBars.reference.recordId,
          source:outcomeBars.reference.source,
          recordSha256:outcomeBars.reference.recordSha256,
          fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.outcome_price_bars,
        },
        {
          role:'benchmark_price_bars',
          artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
          recordId:outcomeBars.reference.recordId,
          source:outcomeBars.reference.benchmarkReference.source,
          recordSha256:outcomeBars.reference.recordSha256,
          fieldBindings:OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.benchmark_price_bars,
        },
      ],
      safety: signal.safety,
      securityMaster: {
        securityId: signal.securityMaster.securityId,
        issuerId: signal.securityMaster.issuerId,
        issuerMappingEvidence: signal.securityMaster.issuerMappingEvidence,
        membershipEvidence: signal.securityMaster.membershipEvidence,
        listedAtAsOf: true,
        securityType: signal.securityMaster.securityType,
        statusAtOutcome,
        ...(terminal ? { terminalAt: exitAt } : {}),
      },
      coverage: signal.coverage,
      benchmark: {
        score: observed.score / 100,
        source: signal.benchmark.source,
        currency: signal.benchmark.currency,
        entryAt,
        exitAt,
        availableAt: new Date(Date.parse(signal.benchmark.availableAt)).toISOString(),
        roundTripBps: benchmarkValues.roundTripBps,
        netReturn: benchmarkReturn,
        sourceValues: compactBenchmarkSourceValues,
        sourceValuesRef:outcomeBars.reference.benchmarkReference,
      },
      outcome: {
        targetId: OPPORTUNITY_TARGET,
        method: OPPORTUNITY_OUTCOME_METHOD,
        label: Number(netReturn >= 0.5),
        grossReturn,
        netReturn,
        netUtility: netReturn,
        returnCalculation: observed.returnCalculation,
        sourcePriceBarsRef:outcomeBars.reference,
        costBps,
        entryAt,
        exitAt,
        observedAt,
        dividendsIncluded: true,
        corporateActionsApplied: true,
        currency: signal.prices.currency,
        priceAdjustment: signal.prices.adjustment,
        dividendBasis: signal.prices.dividendBasis,
        terminalPayoffIncluded: terminal,
        terminalPayoffApplicable:terminal,
        costPolicy:signal.costs.policy,
        terminalPayoffEvidence:terminal ? {
          source:signal.prices.delisting.payoffEvidence.source,
          evidenceRef:signal.prices.delisting.payoffEvidence.evidenceRef,
          availableAt:new Date(Date.parse(signal.prices.delisting.payoffEvidence.availableAt)).toISOString(),
          recordSha256:signal.prices.delisting.payoffEvidence.recordSha256,
          currency:signal.prices.delisting.payoffEvidence.currency,
          proceedsPerEntryShare:signal.prices.delisting.payoffEvidence.proceedsPerEntryShare,
          shareBasis:signal.prices.delisting.payoffEvidence.shareBasis,
          settlementStatus:signal.prices.delisting.payoffEvidence.settlementStatus,
        } : null,
        source: signal.prices.source,
      },
    };
  return {row,outcomeBarsRecord:outcomeBars.record};
}

export function buildOpportunityTrainingRows(signals, { cutoff = Date.now() } = {}) {
  cutoff = normalizeCutoff(cutoff);
  const accepted = [], rejected = [], censored = [];
  for (const signal of signals) {
    const result = trainingFeatureRow(signal, cutoff);
    const identity = signal?.securityMaster?.securityId ?? signal?.symbol ?? 'unknown';
    const key = `${identity}:${signal?.asOf ?? 'unknown'}`;
    if (result.errors?.length) rejected.push({ key, errors: result.errors });
    else if (result.censored) censored.push(key);
    else accepted.push({row:result.row,outcomeBarsRecord:result.outcomeBarsRecord});
  }
  const uniqueKeys = new Set();
  const unique = [];
  for (const item of accepted) {
    const row = item.row;
    const key = `${row.securityMaster.securityId}:${row.asOf}`;
    if (uniqueKeys.has(key)) rejected.push({ key, errors: ['duplicate permanent-security/asOf row'] });
    else { uniqueKeys.add(key); unique.push(item); }
  }
  const ordered = unique.sort((a,b)=>Date.parse(a.row.asOf)-Date.parse(b.row.asOf)||(a.row.securityMaster.securityId < b.row.securityMaster.securityId ? -1 : a.row.securityMaster.securityId > b.row.securityMaster.securityId ? 1 : 0));
  const rows = [], pending = [], outcomeBarsRecords = [];
  for (const item of ordered) {
    const row = item.row;
    outcomeBarsRecords.push(item.outcomeBarsRecord);
    if (Date.parse(row.outcome.observedAt) <= cutoff) rows.push(row);
    else pending.push(`${row.securityMaster.securityId}:${row.asOf}`);
  }
  const matureKeys = new Set(rows.map(row=>`${row.securityMaster.securityId}:${row.asOf}`));
  return { rows, pending, rejected, censored, outcomeBarsRecords:ordered.filter(item=>matureKeys.has(`${item.row.securityMaster.securityId}:${item.row.asOf}`)).map(item=>item.outcomeBarsRecord) };
}

export async function buildTrainingFile({ input, output, cutoff = Date.now(), rightsSnapshotRoot = path.resolve('.local-data/research/source-rights') } = {}) {
  const cutoffMs=normalizeCutoff(cutoff);
  const sidecarOutput=`${output}${OPPORTUNITY_OUTCOME_BARS_RELATIVE_SUFFIX}`;
  const traceOutput=`${output}${OPPORTUNITY_ROW_TRACE_SUFFIX}`;
  await fs.mkdir(path.dirname(output),{recursive:true});
  const manifestPath=`${output}.manifest.json`;
  const temporaryId=`${process.pid}.${crypto.randomUUID()}`;
  const temporaryOutput=`${output}.${temporaryId}.part`;
  const temporarySidecar=`${sidecarOutput}.${temporaryId}.part`;
  const temporaryTrace=`${traceOutput}.${temporaryId}.part`;
  const temporaryManifest=`${manifestPath}.${temporaryId}.part`;
  const exists=async target=>{try{await fs.lstat(target);return true;}catch(error){if(error?.code==='ENOENT')return false;throw error;}};
  const outputExists=await exists(output),sidecarExists=await exists(sidecarOutput),traceExists=await exists(traceOutput),manifestExists=await exists(manifestPath);
  if(manifestExists){
    const existingManifestStat=await fs.lstat(manifestPath);
    if(existingManifestStat.isSymbolicLink()||!existingManifestStat.isFile()||(existingManifestStat.mode&0o077)!==0)
      throw new Error('existing immutable training manifest must be a private regular file');
  }
  if((outputExists||sidecarExists||traceExists)&&!manifestExists)throw new Error(`Refusing to repair orphaned immutable training artifacts without provenance: ${output}`);
  if(outputExists&&manifestExists)throw new Error(`Refusing to overwrite immutable training artifact: ${output}`);
  const temporaryRoot=await fs.mkdtemp(path.join(path.dirname(output),'.opportunity-sort-'));
  let panelWriter,barsWriter,traceWriter;
  try{
    const sorted=await sortOpportunityJsonlInput(input,temporaryRoot);
    panelWriter=await openJsonlArtifactWriter(temporaryOutput,JSON.stringify);
    barsWriter=await openJsonlArtifactWriter(temporarySidecar,serializeOpportunityOutcomeBarsRecord,{
      maxBytes:OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,maxRecords:OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows,maxRecordBytes:OPPORTUNITY_OUTCOME_BAR_MAX_RECORD_BYTES,
    });
    traceWriter=await openJsonlArtifactWriter(temporaryTrace,serializeOpportunityRowTraceRecord,{
      maxBytes:OPPORTUNITY_ROW_TRACE_MAX_BYTES,maxRecords:OPPORTUNITY_ROW_TRACE_MAX_RECORDS,maxRecordBytes:OPPORTUNITY_ROW_TRACE_MAX_RECORD_BYTES,
    });
    const rightsBySource=new Map(),rightsConflicts=[];
    const rejectedSample=[],censoredSample=[];
    const issuers=new Set();
    let inputSignals=0,matureRows=0,pendingRows=0,censored=0,rejected=0;
    let firstAsOf=null,lastAsOf=null,previousAcceptedKey=null;
    const signalStream=createReadStream(sorted.path,{encoding:'utf8',highWaterMark:64*1024});
    const lines=createInterface({input:signalStream,crlfDelay:Infinity});
    for await(const line of lines){
      if(!line)continue;
      const signal=JSON.parse(line);inputSignals+=1;
      const transformed=trainingFeatureRow(signal,cutoffMs);
      const sourceId=signal?.securityMaster?.securityId??signal?.symbol??'unknown';
      const rawKey=`${sourceId}:${signal?.asOf??'unknown'}`;
      if(transformed.errors?.length){
        rejected+=1;if(rejectedSample.length<100)rejectedSample.push({key:rawKey,errors:transformed.errors});continue;
      }
      if(transformed.censored){censored+=1;if(censoredSample.length<100)censoredSample.push(rawKey);continue;}
      const row=transformed.row;
      const uniqueKey=`${row.securityMaster.securityId}:${Date.parse(row.asOf)}`;
      if(uniqueKey===previousAcceptedKey){rejected+=1;if(rejectedSample.length<100)rejectedSample.push({key:rawKey,errors:['duplicate permanent-security/asOf row']});continue;}
      previousAcceptedKey=uniqueKey;
      if(Date.parse(row.outcome.observedAt)>cutoffMs){pendingRows+=1;if(censoredSample.length<100)censoredSample.push(rawKey);continue;}
      const rightsReviewBySource=new Map();
      for(const review of row.dataRights?.sourceReviews??[]){
        const source=typeof review?.source==='string'?review.source.trim():'';
        if(!source)continue;
        const signature=JSON.stringify({license:review.license,url:review.licenseEvidence?.url,snapshotRef:review.licenseEvidence?.snapshotRef,snapshotSha256:review.licenseEvidence?.snapshotSha256,capturedAt:review.licenseEvidence?.capturedAt});
        const prior=rightsBySource.get(source);
        if(prior&&prior.signature!==signature){prior.conflicted=true;rightsConflicts.push(`source ${source}: license evidence differs across rows in the training panel`);}
        else if(!prior)rightsBySource.set(source,{signature,review});
        rightsReviewBySource.set(source,review);
      }
      const trace=createOpportunityRowTraceRecord({
        securityId:row.securityMaster.securityId,issuerId:row.securityMaster.issuerId,asOf:row.asOf,
        dataRights:row.dataRights,factorAudit:row.factorAudit,sourceEvidenceBindings:row.sourceEvidenceBindings,
      });
      const compact={...row,traceRef:trace.reference};
      delete compact.dataRights;delete compact.factorAudit;delete compact.sourceEvidenceBindings;
      await panelWriter.append(compact);
      await barsWriter.append(transformed.outcomeBarsRecord);
      await traceWriter.append(trace.record);
      matureRows+=1;issuers.add(String(row.firmId));
      if(firstAsOf===null)firstAsOf=row.asOf;
      lastAsOf=row.asOf;
    }
    if(inputSignals!==sorted.recordCount)throw new Error('external sort record count did not match builder input count');
    const outputArtifact=await panelWriter.finish();panelWriter=null;
    const barsArtifact=await barsWriter.finish();barsWriter=null;
    const traceArtifact=await traceWriter.finish();traceWriter=null;
    const rightsRows=[...rightsBySource.values()].map(entry=>({sourceReviews:[entry.review]}));
    let rightsEvidenceAudit=await verifySourceRightsSnapshots(rightsRows,{snapshotRoot:rightsSnapshotRoot});
    if(rightsConflicts.length)rightsEvidenceAudit={...rightsEvidenceAudit,status:'INVALID',errors:[...rightsEvidenceAudit.errors,...rightsConflicts]};
    if(matureRows&&rightsEvidenceAudit.status!=='VERIFIED')throw new Error(`Cannot publish training panel because retained source-rights evidence failed verification: ${rightsEvidenceAudit.errors.join('; ')}`);
    const firstDate=firstAsOf===null?null:new Date(Date.parse(firstAsOf)),lastDate=lastAsOf===null?null:new Date(Date.parse(lastAsOf));
    const monthSpan=firstDate&&lastDate?(lastDate.getUTCFullYear()-firstDate.getUTCFullYear())*12+lastDate.getUTCMonth()-firstDate.getUTCMonth():0;
    const manifest={
      status:'PANEL_ONLY_NOT_A_MODEL',admissionStatus:'SOURCE_EVIDENCE_AND_CALCULATION_REPLAY_REQUIRED',trainingEligible:false,
      targetId:OPPORTUNITY_TARGET,outcomeMethod:OPPORTUNITY_OUTCOME_METHOD,protocolVersion:PROTOCOL.version,
      executionCostPolicy:{version:OPPORTUNITY_EXECUTION_COST_POLICY_VERSION,calibrationStatus:OPPORTUNITY_EXECUTION_COST_CALIBRATION,components:OPPORTUNITY_EXECUTION_COST_COMPONENTS,empiricalCalibration:'NOT_ESTABLISHED'},
      horizonDays:183,label:'net total return >= 50% after round-trip costs',strategy:'opportunity',features:FACTOR_IDS,weights:WEIGHTS,
      inputSha256:sorted.sha256,inputBytes:sorted.bytes,inputSignals:sorted.recordCount,
      builderInputBudget:{version:OPPORTUNITY_BUILDER_INPUT_BUDGET.version,maxTotalBytes:OPPORTUNITY_BUILDER_INPUT_BUDGET.maxTotalBytes,maxRecordBytes:OPPORTUNITY_BUILDER_INPUT_BUDGET.maxRecordBytes,maxSignals:OPPORTUNITY_BUILDER_INPUT_BUDGET.maxSignals,sortRunBytes:OPPORTUNITY_BUILDER_INPUT_BUDGET.sortRunBytes,mergeFanIn:OPPORTUNITY_BUILDER_INPUT_BUDGET.mergeFanIn},
      builderOutputBudget:{version:OPPORTUNITY_BUILDER_OUTPUT_BUDGET.version,maxPanelBytes:OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxPanelBytes,maxRows:OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRows,maxRecordBytes:OPPORTUNITY_BUILDER_OUTPUT_BUDGET.maxRecordBytes},
      outputSha256:outputArtifact.sha256,outputBytes:outputArtifact.bytes,
      outcomeBarsArtifact:{schemaVersion:OPPORTUNITY_OUTCOME_BARS_SCHEMA,artifactId:OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,path:path.basename(sidecarOutput),bytes:barsArtifact.bytes,sha256:barsArtifact.sha256,recordCount:barsArtifact.recordCount},
      rowTraceArtifact:{schemaVersion:OPPORTUNITY_ROW_TRACE_SCHEMA,artifactId:OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,path:path.basename(traceOutput),bytes:traceArtifact.bytes,sha256:traceArtifact.sha256,recordCount:traceArtifact.recordCount},
      cutoff:new Date(cutoffMs).toISOString(),
      counts:{inputSignals:inputSignals,matureRows,pendingRows,censored,rejected,issuers:issuers.size},
      dateRange:firstDate?{first:firstDate.toISOString(),last:lastDate.toISOString(),months:monthSpan}:null,
      modelMinimum:{rows:10000,issuers:1000,months:60,developmentHistoryFloorMonths:60,historyGateScope:'DEVELOPMENT_FLOOR_DIAGNOSTIC_ONLY'},
      finalTestWindow:{blockLengthMonths:6,minimumIndependentBlocks:8,minimumContiguousTestMonths:48,approximateContinuousHistoryMonthsAt20PercentTestSplit:240,gate:'derived from actual paired test months and calendar gaps before fitting, threshold selection, or final-test ledger access',partitions:['chronologicalTest','issuerHoldoutTest']},
      sourceRightsEvidence:rightsEvidenceAudit,rejectedSample,
      limitations:['Panel construction does not fit a model.','Builder external-sorts input with bounded runs and streams panel/price/benchmark/trace artifacts, but retains bounded issuer, rights-source, and duplicate diagnostics.','Independent source-evidence anchoring, all grade replay, and rights verification remain required before any research fit; this manifest alone is not a trust anchor.','No model output or return probability is created by this command.'],
    };
    try{
      if(manifestExists){
        const existingManifest=await fs.readFile(manifestPath,'utf8');
        if(existingManifest!==JSON.stringify(manifest,null,2)+'\n')throw new Error(`Refusing to reuse an incomplete training manifest for different inputs: ${manifestPath}`);
        if(sidecarExists){const existing=await hashFileWithinByteBudget(sidecarOutput,OPPORTUNITY_OUTCOME_BARS_MAX_BYTES);if(existing.bytes!==barsArtifact.bytes||existing.sha256!==barsArtifact.sha256)throw new Error(`Refusing to reuse mismatched outcome-bar sidecar: ${sidecarOutput}`);}
        if(traceExists){const existing=await hashFileWithinByteBudget(traceOutput,OPPORTUNITY_ROW_TRACE_MAX_BYTES);if(existing.bytes!==traceArtifact.bytes||existing.sha256!==traceArtifact.sha256)throw new Error(`Refusing to reuse mismatched row-trace sidecar: ${traceOutput}`);}
      }
      let linkedOutput=false,linkedSidecar=false,linkedTrace=false,linkedManifest=false;
      try{
        await fs.writeFile(temporaryManifest,JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
        if(!manifestExists){await fs.link(temporaryManifest,manifestPath);linkedManifest=true;}
        if(!sidecarExists){await fs.link(temporarySidecar,sidecarOutput);linkedSidecar=true;}
        if(!traceExists){await fs.link(temporaryTrace,traceOutput);linkedTrace=true;}
        if(!outputExists){await fs.link(temporaryOutput,output);linkedOutput=true;}
      }catch(error){
        if(linkedOutput)await fs.unlink(output).catch(()=>{});
        if(linkedTrace)await fs.unlink(traceOutput).catch(()=>{});
        if(linkedSidecar)await fs.unlink(sidecarOutput).catch(()=>{});
        if(linkedManifest)await fs.unlink(manifestPath).catch(()=>{});
        throw error;
      }finally{await fs.unlink(temporaryManifest).catch(()=>{});}
    }finally{
      await fs.unlink(temporaryOutput).catch(()=>{});await fs.unlink(temporarySidecar).catch(()=>{});await fs.unlink(temporaryTrace).catch(()=>{});
    }
    return {manifest,output,manifestPath,outcomeBarsSidecar:sidecarOutput,rowTraceSidecar:traceOutput};
  }catch(error){
    await panelWriter?.abort();await barsWriter?.abort();await traceWriter?.abort();
    await fs.unlink(temporaryOutput).catch(()=>{});await fs.unlink(temporarySidecar).catch(()=>{});await fs.unlink(temporaryTrace).catch(()=>{});await fs.unlink(temporaryManifest).catch(()=>{});
    throw error;
  }finally{await fs.rm(temporaryRoot,{recursive:true,force:true});}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((all,value,index,values)=>value.startsWith('--')?[...all,[value.slice(2),values[index+1]]]:all,[]));
  if (!args.input || !args.output) {
    console.error('Usage: node research/build-opportunity-training.mjs --input signals.jsonl --output opportunity-training.jsonl [--cutoff ISO_DATE]');
    process.exit(2);
  }
  const result = await buildTrainingFile({ input: args.input, output: args.output, cutoff: args.cutoff ?? Date.now() });
  console.log(JSON.stringify({ ...result.manifest, output: result.output, manifestPath: result.manifestPath },null,2));
}
