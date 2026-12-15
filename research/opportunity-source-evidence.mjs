import {verifySourceEvidenceBundleBatch} from './source-evidence-bundle.mjs';
import {OPPORTUNITY_EXECUTION_COST_COMPONENTS} from './opportunity-execution-cost-policy.mjs';
import {OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,OPPORTUNITY_OUTCOME_BARS_SCHEMA} from './opportunity-outcome-bars.mjs';
import {OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_SCHEMA} from './opportunity-row-trace.mjs';

const costEvidenceFields = observationPrefix => Object.freeze([
  {observationPath:`${observationPrefix}/roundTripBps`,recordPath:'/fields/roundTripBps'},
  {observationPath:`${observationPrefix}/assumption`,recordPath:'/fields/assumption'},
  ...['artifactId','recordId','source','evidenceRef','availableAt'].map(key=>({
    observationPath:`${observationPrefix}/sourceEvidenceRef/${key}`,
    recordPath:`/fields/sourceEvidenceRef/${key}`,
  })),
]);
const costRoles = OPPORTUNITY_EXECUTION_COST_COMPONENTS.flatMap((componentId,index)=>[
  [`execution_cost:${componentId}`,costEvidenceFields(`/outcome/costPolicy/components/${index}`)],
  [`benchmark_execution_cost:${componentId}`,costEvidenceFields(`/benchmark/sourceValues/costPolicy/components/${index}`)],
]);

export const OPPORTUNITY_SOURCE_EVIDENCE_ROLES = Object.freeze([
  'security_identity',
  'historical_membership',
  'outcome_entry',
  'outcome_price_bars',
  'benchmark_price_bars',
  'outcome_costs',
  ...costRoles.map(([role])=>role),
  'benchmark',
  'terminal_payoff',
  'feature:valuation',
  'feature:catalysts',
  'feature:financialStrength',
  'feature:earningsQuality',
  'feature:competitivePosition',
  'feature:downsideRisk',
  'feature:management',
  'feature:technicalTiming',
]);

/**
 * The training contract's fixed field map. The independent verifier cannot
 * accept a row that invents its own weaker set of fields. Some paths are
 * intentionally not emitted by the current panel builder yet; those rows
 * remain ineligible until the source-preserving schema is implemented.
 */
export const OPPORTUNITY_SOURCE_EVIDENCE_FIELDS = Object.freeze({
  security_identity: Object.freeze([
    {observationPath:'/securityMaster/securityId',recordPath:'/fields/securityId'},
    {observationPath:'/securityMaster/issuerId',recordPath:'/fields/issuerId'},
  ]),
  historical_membership: Object.freeze([
    {observationPath:'/securityMaster/listedAtAsOf',recordPath:'/fields/listedAtAsOf'},
    {observationPath:'/securityMaster/membershipEvidence/recordSha256',recordPath:'/fields/membershipRecordSha256'},
  ]),
  outcome_entry: Object.freeze([
    {observationPath:'/outcome/entryAt',recordPath:'/fields/entryAt'},
    {observationPath:'/outcome/returnCalculation/entryPrice',recordPath:'/fields/entryPrice'},
  ]),
  outcome_price_bars: Object.freeze([
    ...['artifactId','recordId','source','securityId','issuerId','asOf','entryAt','exitAt','barsSha256'].map(key=>({
      observationPath:`/outcome/sourcePriceBarsRef/${key}`,
      recordPath:`/fields/reference/${key}`,
    })),
    {observationPath:'/securityMaster/securityId',recordPath:'/fields/securityId'},
    {observationPath:'/securityMaster/issuerId',recordPath:'/fields/issuerId'},
    {observationPath:'/firmId',recordPath:'/fields/issuerId'},
    {observationPath:'/asOf',recordPath:'/fields/asOf'},
    {observationPath:'/outcome/entryAt',recordPath:'/fields/entryAt'},
    {observationPath:'/outcome/exitAt',recordPath:'/fields/exitAt'},
  ]),
  benchmark_price_bars: Object.freeze([
    ...['artifactId','recordId','source','securityId','issuerId','asOf','entryAt','exitAt','currency','shareBasis','observationsSha256'].map(key=>({
      observationPath:`/benchmark/sourceValuesRef/${key}`,
      recordPath:`/fields/benchmarkReference/${key}`,
    })),
  ]),
  outcome_costs: Object.freeze([
    {observationPath:'/outcome/costBps',recordPath:'/fields/roundTripBps'},
    {observationPath:'/outcome/costPolicy',recordPath:'/fields/costPolicy'},
  ]),
  ...Object.fromEntries(costRoles),
  benchmark: Object.freeze([
    ...['entryPrice','grossReturn','roundTripBps','costPolicy','entryAt','exitAt','currency','shareBasis'].map(key=>({observationPath:`/benchmark/sourceValues/${key}`,recordPath:`/fields/sourceValues/${key}`})),
    {observationPath:'/benchmark/availableAt',recordPath:'/fields/availableAt'},
  ]),
  terminal_payoff: Object.freeze([
    {observationPath:'/outcome/terminalPayoffApplicable',recordPath:'/fields/applicable'},
    {observationPath:'/outcome/terminalPayoffEvidence',recordPath:'/fields/terminalPayoffEvidence'},
  ]),
  ...Object.fromEntries([
    'valuation','catalysts','financialStrength','earningsQuality',
    'competitivePosition','downsideRisk','management','technicalTiming',
  ].map(id=>[`feature:${id}`,Object.freeze([
    {observationPath:`/features/${id}`,recordPath:'/fields/featureValue'},
    {observationPath:`/factorAudit/${id}`,recordPath:'/fields/factorAudit'},
  ])])),
});

export async function verifyOpportunitySourceEvidence(rows, {
  evidenceRoot,
  trustedManifestSha256,
  manifestPath = 'manifest.json',
  outcomeBarsArtifact,
  rowTraceArtifact,
  streamTraceObservations,
  expectedObservationCount,
} = {}) {
  if (!Array.isArray(rows)&&typeof streamTraceObservations!=='function') throw new TypeError('Opportunity source evidence requires rows or a trace-backed observation stream');
  const streamed=typeof streamTraceObservations==='function';
  const result = await verifySourceEvidenceBundleBatch(rows, {
    evidenceRoot,
    manifestPath,
    trustedManifestSha256,
    requiredRoles: OPPORTUNITY_SOURCE_EVIDENCE_ROLES,
    requiredFieldBindingsByRole: OPPORTUNITY_SOURCE_EVIDENCE_FIELDS,
    streamedArtifactIds: [OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,OPPORTUNITY_ROW_TRACE_ARTIFACT_ID],
    externallyVerifiedRoles: ['outcome_price_bars','benchmark_price_bars'],
    maxStreamedArtifactBytes:OPPORTUNITY_OUTCOME_BARS_MAX_BYTES,
    maxTotalArtifactBytes:12*1024*1024*1024,
    streamObservations:streamed?streamTraceObservations:undefined,
    expectedObservationCount:streamed?expectedObservationCount:undefined,
    externalJoin:streamed,
  });
  if (result.status !== 'VERIFIED_INTEGRITY_ONLY') return result;
  const errors = [];
  const evidenceBarsArtifact=result.artifacts.find(artifact=>artifact.artifactId===OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID);
  const evidenceTraceArtifact=result.artifacts.find(artifact=>artifact.artifactId===OPPORTUNITY_ROW_TRACE_ARTIFACT_ID);
  if (!outcomeBarsArtifact || outcomeBarsArtifact.schemaVersion!==OPPORTUNITY_OUTCOME_BARS_SCHEMA
    || outcomeBarsArtifact.artifactId!==OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID
    || !evidenceBarsArtifact || evidenceBarsArtifact.bytes!==outcomeBarsArtifact.bytes
    || evidenceBarsArtifact.sha256!==outcomeBarsArtifact.sha256
    || evidenceBarsArtifact.recordCount!==outcomeBarsArtifact.recordCount) {
    errors.push('outcome-bar sidecar must be independently pinned with matching bytes, SHA-256, and count by the trusted source-evidence manifest');
  }
  if(!rowTraceArtifact||rowTraceArtifact.schemaVersion!==OPPORTUNITY_ROW_TRACE_SCHEMA
    ||rowTraceArtifact.artifactId!==OPPORTUNITY_ROW_TRACE_ARTIFACT_ID||!evidenceTraceArtifact
    ||evidenceTraceArtifact.bytes!==rowTraceArtifact.bytes||evidenceTraceArtifact.sha256!==rowTraceArtifact.sha256
    ||evidenceTraceArtifact.recordCount!==rowTraceArtifact.recordCount){
    errors.push('row-trace sidecar must be independently pinned with matching bytes, SHA-256, and count by the trusted source-evidence manifest');
  }
  const checkRow=(row,rowIndex)=>{
    const ref=row.outcome?.sourcePriceBarsRef??{};
    const barBindings=(row.sourceEvidenceBindings??[]).filter(binding=>binding?.role==='outcome_price_bars');
    const benchmarkBarBindings=(row.sourceEvidenceBindings??[]).filter(binding=>binding?.role==='benchmark_price_bars');
    const exactFieldMap=(binding,requiredFields)=>{
      if(!Array.isArray(binding?.fieldBindings))return false;
      const actual=binding.fieldBindings;
      if(actual.some(field=>!field||typeof field.observationPath!=='string'||typeof field.recordPath!=='string'))return false;
      const actualPairs=actual.map(field=>`${field.observationPath}\0${field.recordPath}`);
      const uniquePairs=new Set(actualPairs);
      const requiredPairs=requiredFields.map(field=>`${field.observationPath}\0${field.recordPath}`);
      return uniquePairs.size===actualPairs.length&&actualPairs.length===requiredPairs.length
        &&requiredPairs.every(pair=>uniquePairs.has(pair));
    };
    if (barBindings.length!==1||ref.artifactId!==OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID
      ||barBindings[0].artifactId!==OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID
      ||barBindings[0].recordId!==ref.recordId||barBindings[0].source!==ref.source
      ||String(barBindings[0].recordSha256??'').toLowerCase()!==String(ref.recordSha256??'').toLowerCase()
      ||!exactFieldMap(barBindings[0],OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.outcome_price_bars)) {
      errors.push(`row ${rowIndex}: outcome_price_bars binding does not exactly reference its required sidecar record and fixed field map`);
    }
    const benchmarkRef=row.benchmark?.sourceValuesRef??{};
    if(benchmarkBarBindings.length!==1||benchmarkRef.artifactId!==OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID
      ||benchmarkBarBindings[0].artifactId!==OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID
      ||benchmarkBarBindings[0].recordId!==benchmarkRef.recordId||benchmarkBarBindings[0].source!==benchmarkRef.source
      ||String(benchmarkBarBindings[0].recordSha256??'').toLowerCase()!==String(row.outcome?.sourcePriceBarsRef?.recordSha256??'').toLowerCase()
      ||!exactFieldMap(benchmarkBarBindings[0],OPPORTUNITY_SOURCE_EVIDENCE_FIELDS.benchmark_price_bars)) {
      errors.push(`row ${rowIndex}: benchmark_price_bars binding does not exactly reference its fixed sidecar fields`);
    }
    for (const [policyPath,rolePrefix,policy] of [
      ['/outcome/costPolicy','execution_cost',row.outcome?.costPolicy],
      ['/benchmark/sourceValues/costPolicy','benchmark_execution_cost',row.benchmark?.sourceValues?.costPolicy],
    ]) for (const component of policy?.components ?? []) {
      const role = `${rolePrefix}:${component.id}`;
      const reference = component.sourceEvidenceRef ?? {};
      const matching = (row.sourceEvidenceBindings ?? []).filter(binding => binding.role === role);
      if (matching.length !== 1 || matching[0].artifactId !== reference.artifactId
        || matching[0].recordId !== reference.recordId || matching[0].source !== reference.source
        || String(matching[0].recordSha256 ?? '').toLowerCase() !== String(reference.recordSha256 ?? '').toLowerCase()) {
        errors.push(`row ${rowIndex}: ${policyPath} component ${component.id} source reference does not match its exact independently verified ${role} record`);
      }
    }
  };
  if(streamed){let streamIndex=0;await streamTraceObservations(async row=>{checkRow(row,streamIndex++);});}
  else for(const [rowIndex,row] of rows.entries())checkRow(row,rowIndex);
  return errors.length ? {...result,status:'INVALID',errors:[...result.errors,...errors]} : result;
}
