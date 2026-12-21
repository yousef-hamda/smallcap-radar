import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildOpportunityTrainingRows, buildTrainingFile, writeJsonlArtifactWithinBudget } from '../research/build-opportunity-training.mjs';
import { PROTOCOL, WEIGHTS } from '../research/opportunity-validation.mjs';
import { runLab } from '../research/weight-lab.mjs';
import { verifySourceRightsSnapshots } from '../research/source-rights-artifacts.mjs';
import { canonicalEvidenceJson } from '../research/source-evidence-bundle.mjs';
import {ensureSyntheticRightsSnapshot,refreshSyntheticOpportunityPanelEvidence, syntheticOpportunityPanelEvidence} from './opportunity-panel-evidence-fixture.mjs';
import {syntheticOpportunityCostPolicy} from './opportunity-cost-policy-fixture.mjs';

test.before(async()=>{await ensureSyntheticRightsSnapshot();});

test('bounded JSONL writer accepts exact limits and removes partial artifacts on either limit',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-jsonl-writer-'));
  try{
    const target=path.join(root,'exact.jsonl');
    const expected='{"a":1}\n{"b":2}\n';
    const result=await writeJsonlArtifactWithinBudget(target,[{a:1},{b:2}],JSON.stringify,{maxBytes:Buffer.byteLength(expected),maxRecords:2,maxRecordBytes:8});
    assert.deepEqual(result,{bytes:Buffer.byteLength(expected),sha256:createHash('sha256').update(expected).digest('hex'),recordCount:2});
    assert.equal((await fs.stat(target)).mode&0o777,0o600,'licensed local artifacts must be private regardless of process umask');
    assert.equal(await fs.readFile(target,'utf8'),expected);
    for(const [name,values,limits] of [
      ['bytes',[{a:1},{b:2}],{maxBytes:Buffer.byteLength(expected)-1,maxRecords:2,maxRecordBytes:8}],
      ['row',[{a:'123456789'}],{maxBytes:100,maxRecords:2,maxRecordBytes:8}],
      ['count',[{a:1},{b:2}],{maxBytes:100,maxRecords:1,maxRecordBytes:20}],
    ]){
      const failedPath=path.join(root,`${name}.jsonl`);
      await assert.rejects(writeJsonlArtifactWithinBudget(failedPath,values,JSON.stringify,limits),/RESOURCE_BLOCKED/);
      await assert.rejects(fs.lstat(failedPath),{code:'ENOENT'});
    }
  }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('rights snapshot verifier hashes retained bytes and rejects unsafe or altered references', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rights-snapshot-'));
  try {
    await fs.mkdir(path.join(root, 'terms'));
    await fs.writeFile(path.join(root, 'terms', 'license.txt'), 'test terms');
    const expected = createHash('sha256').update('test terms').digest('hex');
    const dataRights = [{sourceReviews:[{source:'verified-source',license:'test',licenseEvidence:{url:'https://example.test/license',snapshotRef:'terms/license.txt',snapshotSha256:expected,capturedAt:'2020-01-01'}}]}];
    const verified = await verifySourceRightsSnapshots(dataRights,{snapshotRoot:root});
    assert.equal(verified.status,'VERIFIED');
    assert.equal(verified.verifiedSources,1);
    await fs.writeFile(path.join(root, 'terms', 'license.txt'), 'altered terms');
    const mismatch = await verifySourceRightsSnapshots(dataRights,{snapshotRoot:root});
    assert.equal(mismatch.status,'INVALID');
    assert.match(mismatch.errors.join(' '),/do not match/);
    dataRights[0].sourceReviews[0].licenseEvidence.snapshotRef='../outside.txt';
    const traversal = await verifySourceRightsSnapshots(dataRights,{snapshotRoot:root});
    assert.equal(traversal.status,'INVALID');
    assert.match(traversal.errors.join(' '),/reference.*invalid/);
    await fs.symlink(path.join(root, 'terms', 'license.txt'), path.join(root, 'terms', 'link.txt'));
    dataRights[0].sourceReviews[0].licenseEvidence.snapshotRef='terms/link.txt';
    const symlink = await verifySourceRightsSnapshots(dataRights,{snapshotRoot:root});
    assert.equal(symlink.status,'INVALID');
    assert.match(symlink.errors.join(' '),/symlink|cannot verify/i);
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

const DAY = 86_400_000;
const iso = at => new Date(at).toISOString().slice(0, 10);
const approvedSourceReviews = references => [...new Set(references)].map(source => ({ source, researchUse: true, machineLearningTraining: true, license: 'CC0-1.0', evidence: 'Synthetic fixture license evidence', licenseEvidence: { url: 'https://example.test/licenses/synthetic', snapshotRef: 'test-fixtures/synthetic-terms.txt', snapshotSha256: '20be0914c5832b7ed77326b61a4056a390db3fd2f4152ff97876b72d9e847ac0', capturedAt: '2020-01-01' }, review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture machine-learning tests', evidence: 'Synthetic source-rights review record' } }));
const technicalTimingCalculation={rubricId:'technicalTiming-model-v5-opportunity',inputs:[
  {name:'moving-average:weight',value:40},{name:'moving-average:grade',value:5},{name:'moving-average:price',value:100},{name:'moving-average:ma30w',value:100},
  {name:'range:weight',value:30},{name:'range:grade',value:5},{name:'range:price',value:100},{name:'range:low52w',value:50},{name:'range:high52w',value:150},
  {name:'trailing-return:weight',value:30},{name:'trailing-return:grade',value:5},{name:'trailing-return:return12m',value:0},
]};
const financialStrengthCalculation={rubricId:'financialStrength-model-v5-opportunity',inputs:[
  {name:'cash-debt:weight',value:40},{name:'cash-debt:grade',value:5},{name:'cash-debt:cash',value:100},{name:'cash-debt:debt',value:100},
  {name:'fcf-margin:weight',value:40},{name:'fcf-margin:grade',value:2.5},{name:'fcf-margin:fcf',value:5},{name:'fcf-margin:revenue',value:100},
  {name:'runway:weight',value:20},{name:'runway:grade',value:10},{name:'runway:cash',value:100},{name:'runway:fcf',value:5},
]};
const earningsQualityCalculation={rubricId:'earningsQuality-model-v5-opportunity',inputs:[
  {name:'profit-margin:weight',value:30},{name:'profit-margin:grade',value:5},{name:'profit-margin:netIncome',value:10},{name:'profit-margin:revenue',value:100},
  {name:'fcf-margin:weight',value:40},{name:'fcf-margin:grade',value:3.977272727272727},{name:'fcf-margin:fcf',value:7.954545454545454},{name:'fcf-margin:revenue',value:100},
  {name:'cash-conversion:weight',value:30},{name:'cash-conversion:grade',value:6.363636363636363},{name:'cash-conversion:fcf',value:7.954545454545454},{name:'cash-conversion:netIncome',value:10},
]};
const downsideRiskCalculation={rubricId:'downsideRisk-model-v5-opportunity',inputs:[
  {name:'cash-debt:weight',value:40},{name:'cash-debt:grade',value:6.5},{name:'cash-debt:cash',value:130},{name:'cash-debt:debt',value:100},
  {name:'dilution:weight',value:30},{name:'dilution:grade',value:5},{name:'dilution:dilution',value:.125},
  {name:'financing-review:weight',value:30},{name:'financing-review:grade',value:3},{name:'financing-review:deathSpiral',value:'elevated'},
]};
const managementCalculation={rubricId:'management-model-v5-opportunity',inputs:[
  {name:'dilution-discipline:weight',value:40},{name:'dilution-discipline:grade',value:7.25},{name:'dilution-discipline:dilution',value:.06875},
  {name:'insider-purchase-materiality:weight',value:30},{name:'insider-purchase-materiality:grade',value:'missing-zero'},
  {name:'earnings-outcome:weight',value:30},{name:'earnings-outcome:grade',value:7},{name:'earnings-outcome:lastEarningsStatus',value:'إيجابي'},
]};
const catalystsCalculation={rubricId:'catalysts-model-v5-opportunity',inputs:[
  {name:'growth-momentum:weight',value:50},{name:'growth-momentum:grade',value:0},{name:'growth-momentum:revenueGrowth',value:.1},
  {name:'backlog:weight',value:30},{name:'backlog:grade',value:0},{name:'backlog:backlog',value:100},{name:'backlog:revenue',value:100},
  {name:'earnings-window:weight',value:20},{name:'earnings-window:grade',value:0},{name:'earnings-window:nextEarnings',value:'2020-02-01'},
]};
function attachSourceReviews(row) {
  const references = [
    ...Object.values(row.factors).flatMap(factor => factor.sources.map(source => source.source ?? source.id ?? source.url)),
    row.prices.source,
    row.benchmark.source,
    row.securityMaster.issuerMappingEvidence.source,
    row.securityMaster.membershipEvidence.source,
    ...row.coverage.attestations.map(attestation => attestation.source),
    ...row.costs.policy.components.map(component=>component.sourceEvidenceRef.source),
    ...row.benchmark.sourceValues.costPolicy.components.map(component=>component.sourceEvidenceRef.source),
    ...(row.prices.delisting ? [row.prices.delisting.payoffEvidence.source] : []),
  ].map(value => typeof value === 'string' ? value.trim() : '');
  row.dataRights.sourceReviews = approvedSourceReviews(references.filter(Boolean));
  return row;
}

function signal({ securityId = 'SEC-1', symbol = 'ABC', terminal = false, asOf = '2020-01-01' } = {}) {
  const asOfAt = Date.parse(asOf);
  let entryAt = asOfAt + DAY;
  while ([0, 6].includes(new Date(entryAt).getUTCDay())) entryAt += DAY;
  const horizon = entryAt + 183 * DAY;
  let exitAt = horizon;
  while ([0, 6].includes(new Date(exitAt).getUTCDay())) exitAt += DAY;
  const bars = [];
  for (let at = entryAt; at <= exitAt; at += DAY) {
    if (![0, 6].includes(new Date(at).getUTCDay())) bars.push({ at: iso(at), close: 10, dividend: 0 });
  }
  const panelEvidence = syntheticOpportunityPanelEvidence({securityId, symbol, asOf, entryAt:iso(entryAt), observedUntil:iso(exitAt)});
  const costEvidenceAt = iso(asOfAt - DAY);
  const benchmarkCostPolicy = syntheticOpportunityCostPolicy(10, costEvidenceAt);
  const row = {
    symbol, issuerId: `CIK-${securityId}`, asOf,
    dataRights: { researchUse: true, license: 'CC0-1.0', evidence: 'https://example.org/license-and-source', review: { status: 'approved', reviewer: 'Synthetic test reviewer', reviewedAt: '2020-01-01', scope: 'Synthetic fixture only', evidence: 'Synthetic test record' } },
    safety: { tradable: 'PASS', conflict: 'PASS', criticalData: 'PASS' },
    securityMaster: { securityId, issuerId: `CIK-${securityId}`, issuerMappingEvidence: { source: 'Synthetic fixture', availableAt: iso(asOfAt - DAY), recordSha256: 'a'.repeat(64) }, membershipEvidence: panelEvidence.membershipEvidence, listedAtAsOf: true, securityType: 'us-common-equity', statusAtOutcome: 'listed' },
    factors: Object.fromEntries(Object.keys(WEIGHTS).map(id => [id, { score: id==='catalysts'?0:5, sources: [{ id: `source-${id}`, availableAt: iso(asOfAt - 17 * DAY), periodEnd: iso(asOfAt - 93 * DAY) }],...(id==='catalysts'?{proxy:true,calculation:structuredClone(catalystsCalculation)}:{}),...(id==='technicalTiming'?{proxy:true,calculation:structuredClone(technicalTimingCalculation)}:{}),...(id==='financialStrength'?{proxy:true,calculation:structuredClone(financialStrengthCalculation)}:{}),...(id==='earningsQuality'?{proxy:true,calculation:structuredClone(earningsQualityCalculation)}:{}),...(id==='downsideRisk'?{proxy:true,calculation:structuredClone(downsideRiskCalculation)}:{}),...(id==='management'?{proxy:true,calculation:structuredClone(managementCalculation)}:{}) }])),
    coverage: panelEvidence.coverage,
    prices: { source: 'Public historical fixture source', adjustment: 'split-adjusted-entry-share-equivalent-close-separate-cash-dividends', dividendBasis: 'ex-date-cash-per-entry-share-equivalent', shareBasis: 'entry-share-equivalent', currency: 'USD', entry: { at: iso(entryAt), price: 10 }, bars, observedUntil: iso(exitAt) },
    costs: { roundTripBps: 100, policy: syntheticOpportunityCostPolicy(100, costEvidenceAt) },
    benchmark: { source: 'Public benchmark fixture source', currency: 'USD', entryAt: iso(entryAt), exitAt: iso(exitAt), availableAt: iso(exitAt), totalReturn: .08, roundTripBps: 10, sourceValues:{shareBasis:'entry-share-equivalent',entryPrice:100,observations:bars.map(bar=>({at:bar.at,close:bar.at===iso(exitAt)?108:100,dividend:0})),grossReturn:.08,roundTripBps:10,costPolicy:benchmarkCostPolicy,entryAt:iso(entryAt),exitAt:iso(exitAt),currency:'USD'} },
  };
  if (terminal) {
    row.prices.bars = bars.filter(bar => bar.at < '2020-03-01');
    row.prices.delisting = { at: '2020-03-01', proceedsPerEntryShare: 20, payoffEvidence: { source: 'Synthetic terminal record', evidenceRef: 'fixture://terminal', availableAt: '2020-03-01', recordSha256: 'b'.repeat(64), currency: 'USD', proceedsPerEntryShare: 20, shareBasis: 'entry-share-equivalent', settlementStatus: 'settled' } };
    row.prices.observedUntil = '2020-03-01';
    row.securityMaster.statusAtOutcome = 'acquired';
    row.coverage = syntheticOpportunityPanelEvidence({securityId,symbol,asOf,entryAt:row.prices.entry.at,observedUntil:row.prices.observedUntil}).coverage;
    row.benchmark.exitAt = row.benchmark.availableAt = '2020-03-01';
    row.benchmark.totalReturn = 1;
    const terminalBenchmarkBars=row.benchmark.sourceValues.observations.filter(item=>item.at<'2020-03-01');
    row.benchmark.sourceValues = {...row.benchmark.sourceValues,observations:[...terminalBenchmarkBars,{at:'2020-03-01',close:200,dividend:0}],grossReturn:1,exitAt:'2020-03-01'};
  }
  return attachSourceReviews(row);
}

test('builder emits only rights-cleared validated observations with net benchmark costs', () => {
  const valid = signal();
  const noRights = signal({ securityId: 'SEC-2', symbol: 'DEF' });
  noRights.dataRights.researchUse = false;
  const badBenchmark = signal({ securityId: 'SEC-3', symbol: 'GHI' });
  delete badBenchmark.benchmark.roundTripBps;
  const noLicense = signal({ securityId: 'SEC-4', symbol: 'JKL' });
  delete noLicense.dataRights.license;
  const wrongIssuer = signal({ securityId: 'SEC-5', symbol: 'MNO' });
  wrongIssuer.securityMaster.issuerId = 'CIK-WRONG';
  const noBenchmarkObservations = signal({securityId:'SEC-6',symbol:'PQR'});
  delete noBenchmarkObservations.benchmark.sourceValues;
  const inconsistentBenchmark = signal({securityId:'SEC-7',symbol:'STU'});
  inconsistentBenchmark.benchmark.sourceValues.observations.at(-1).close += 1;
  for (const bar of valid.prices.bars) bar.close = bar.at < '2020-01-03' ? 10 : 10.9;
  const built = buildOpportunityTrainingRows([valid, noRights, badBenchmark, noLicense, wrongIssuer, noBenchmarkObservations, inconsistentBenchmark]);

  assert.equal(built.rows.length, 1);
  assert.equal(built.rejected.length, 6);
  assert(built.rejected.some(item=>item.errors.some(error=>error.includes('replayable entry, exit, dividends'))));
  const [row] = built.rows;
  assert.equal(row.dataRights.license, 'CC0-1.0');
  assert.equal(row.dataRights.review.status, 'approved');
  assert.equal(row.features.valuation, .5);
  assert.equal(row.availableAt.valuation, '2019-12-15T00:00:00.000Z');
  assert.equal(row.outcome.label, 0);
  assert(Math.abs(row.outcome.netReturn - .08) < 1e-12);
  assert(Math.abs(row.outcome.grossReturn - .09) < 1e-12);
  assert.equal(row.outcome.costBps, 100);
  assert.equal(row.outcome.costPolicy.version, 'opportunity-round-trip-cost-v1');
  assert.equal(row.outcome.costPolicy.calibrationStatus, 'ASSUMPTION_ONLY_UNCALIBRATED');
  assert.equal(row.outcome.costPolicy.components.reduce((sum, component) => sum + component.roundTripBps, 0), 100);
  assert.deepEqual(row.outcome.returnCalculation, { shareBasis: 'entry-share-equivalent', entryPrice: 10, exitValuePerEntryShare: 10.9, cashDividendsPerEntryShare: 0 });
  assert(Math.abs(row.benchmark.netReturn - .079) < 1e-12);
  assert.equal(row.benchmark.entryAt, row.outcome.entryAt);
  assert.equal(row.benchmark.availableAt, '2020-07-03T00:00:00.000Z');
  assert.equal(row.securityMaster.statusAtOutcome, 'listed');
  assert.equal(row.securityMaster.securityType, 'us-common-equity');
  assert.equal(row.securityMaster.issuerId, row.firmId);
  assert.equal(row.securityMaster.issuerMappingEvidence.source, 'Synthetic fixture');
  assert.equal(row.securityMaster.issuerMappingEvidence.availableAt, '2019-12-31');
  assert.equal(row.outcome.currency, 'USD');
  assert.equal(row.benchmark.currency, 'USD');
  assert.equal(row.outcome.priceAdjustment, 'split-adjusted-entry-share-equivalent-close-separate-cash-dividends');
  assert.equal(row.outcome.dividendBasis, 'ex-date-cash-per-entry-share-equivalent');
  assert.equal(row.outcome.returnCalculation.shareBasis, 'entry-share-equivalent');
  assert.equal(row.outcome.sourcePriceBars, undefined);
  assert.equal(row.outcome.sourcePriceBarsRef.artifactId, 'opportunity-outcome-bars');
  assert.match(row.outcome.sourcePriceBarsRef.recordSha256, /^[a-f0-9]{64}$/);
  assert.equal(row.factorAudit.valuation.score,5);
  assert.equal(row.factorAudit.valuation.featureValue,.5);
  assert.equal(row.benchmark.sourceValues.grossReturn,.08);
  assert.equal(row.outcome.terminalPayoffApplicable,false);
  assert.equal(row.outcome.targetId, 'opportunity-net-total-return-50pct-183d-v2');
});

test('builder rejects missing, zero, or contradictory cost policies', () => {
  const missing = signal({securityId:'COST-1'});
  delete missing.costs.policy;
  const zero = signal({securityId:'COST-2'});
  zero.costs.roundTripBps = 0;
  zero.costs.policy.roundTripBps = 0;
  const mismatch = signal({securityId:'COST-3'});
  mismatch.costs.roundTripBps += 5;
  const benchmarkZero = signal({securityId:'COST-4'});
  benchmarkZero.benchmark.sourceValues.roundTripBps = 0;
  benchmarkZero.benchmark.roundTripBps = 0;
  const result = buildOpportunityTrainingRows([missing, zero, mismatch, benchmarkZero]);
  assert.equal(result.rows.length, 0);
  assert.equal(result.rejected.length, 4);
  assert(result.rejected.some(item => item.errors.some(error => /versioned execution cost policy/.test(error))));
  assert(result.rejected.some(item => item.errors.some(error => /positive and at most 10000 bps/.test(error))));
  assert(result.rejected.some(item => item.errors.some(error => /contradicts the row round-trip cost|do not sum/.test(error))));
  assert(result.rejected.some(item => item.errors.some(error => /Benchmark execution cost policy|roundTripBps contradicts/.test(error))));
});

test('builder excludes a row when any individual source lacks machine-learning permission', () => {
  const missing = signal();
  missing.dataRights.sourceReviews = missing.dataRights.sourceReviews.filter(review => review.source !== 'source-valuation');
  const noMlPermission = signal();
  noMlPermission.dataRights.sourceReviews.find(review => review.source === 'source-catalysts').machineLearningTraining = false;
  const built = buildOpportunityTrainingRows([missing, noMlPermission]);
  assert.equal(built.rows.length, 0);
  assert.equal(built.rejected.length, 2);
  assert(built.rejected.every(item => item.errors.some(error => error.includes('machine-learning'))));
});

test('file builder stops before publishing when a retained rights snapshot is missing', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rights-builder-gate-'));
  const input = path.join(root, 'input.jsonl');
  const output = path.join(root, 'panel.jsonl');
  await fs.writeFile(input, `${JSON.stringify(signal())}\n`);
  try {
    await assert.rejects(
      buildTrainingFile({input, output, cutoff:'2021-01-01', rightsSnapshotRoot:path.join(root, 'missing-rights')}),
      /retained source-rights evidence failed verification/,
    );
    await assert.rejects(fs.access(output));
  } finally {
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('builder preserves real terminal payoff and rejects duplicate permanent identity/date rows', () => {
  const terminal = signal({ terminal: true });
  const dupAlias = signal({ symbol: 'OLD-TICKER' });
  const built = buildOpportunityTrainingRows([terminal, dupAlias]);
  assert.equal(built.rows.length, 1);
  assert.equal(built.rows[0].securityMaster.statusAtOutcome, 'acquired');
  assert.equal(built.rows[0].securityMaster.terminalAt, '2020-03-01T00:00:00.000Z');
  assert.equal(built.rows[0].outcome.terminalPayoffIncluded, true);
  assert.equal(built.rows[0].outcome.terminalPayoffEvidence.evidenceRef, 'fixture://terminal');
  assert.equal(built.rows[0].outcome.terminalPayoffEvidence.proceedsPerEntryShare, 20);
  assert.equal(built.rows[0].outcome.terminalPayoffEvidence.settlementStatus, 'settled');
  assert.equal(built.rows[0].outcome.returnCalculation.exitValuePerEntryShare, 20);
  assert.equal(built.rows[0].outcome.returnCalculation.shareBasis, 'entry-share-equivalent');
  assert.equal(built.rows[0].outcome.label, 1);
  assert.equal(built.rejected.length, 1);
  assert.match(built.rejected[0].errors[0], /duplicate permanent-security/);
});

test('builder and learner preserve distinct common share classes for one issuer and signal date', async () => {
  const firstClass = signal({ securityId: 'CUSIP-CLASS-A', symbol: 'ABC' });
  const secondClass = signal({ securityId: 'CUSIP-CLASS-B', symbol: 'ABC.B' });
  for (const row of [firstClass, secondClass]) {
    row.issuerId = 'CIK-SHARED-ISSUER';
    row.securityMaster.issuerId = row.issuerId;
    attachSourceReviews(row);
  }
  const built = buildOpportunityTrainingRows([firstClass, secondClass]);
  assert.equal(built.rows.length, 2);
  assert.equal(built.rejected.length, 0);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-multi-class-builder-'));
  const input = path.join(dir, 'classes-raw.jsonl');
  await fs.writeFile(input, [firstClass,secondClass].map(JSON.stringify).join('\n') + '\n');
  const panel = await buildTrainingFile({input,output:path.join(dir,'classes-panel.jsonl'),cutoff:'2021-01-01'});
  const lab = await runLab({ strategy: 'opportunity', input:panel.output, cutoff: '2021-01-01' });
  assert.equal(lab.counts.validRows, 2, JSON.stringify({blockers:lab.blockers,outcomeBars:lab.outcomeBars}));
  assert.equal(lab.counts.firms, 1);
  assert.equal(lab.blockers.some(reason => reason.includes('duplicate firm/date')), false);
  assert.equal(lab.model, null);
  assert.deepEqual(lab.weights, []);
});

test('builder validates against the row observation horizon and requires an explicit valid cutoff', () => {
  const beforeLabelMaturity = buildOpportunityTrainingRows([signal()], { cutoff: Date.parse('2019-12-31') });
  assert.equal(beforeLabelMaturity.rows.length, 0);
  assert.deepEqual(beforeLabelMaturity.pending, ['SEC-1:2020-01-01']);
  assert.equal(beforeLabelMaturity.rejected.length, 0);
  const impossibleReviewDate = signal();
  impossibleReviewDate.dataRights.review.reviewedAt = '2020-02-31';
  const rejectedReviewDate = buildOpportunityTrainingRows([impossibleReviewDate]);
  assert.equal(rejectedReviewDate.rows.length, 0);
  assert(rejectedReviewDate.rejected[0].errors.some(error => error.includes('dated review')));
  assert.throws(() => buildOpportunityTrainingRows([signal()], { cutoff: Number.NaN }), /cutoff must be a valid timestamp/);
  assert.throws(() => buildOpportunityTrainingRows([signal()], { cutoff: '2020-02-30' }), /strict ISO date\/timestamp/);
});

test('file builder writes deterministic JSONL and a hash/count manifest with pending cutoff handling', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-opportunity-builder-'));
  const input = path.join(dir, 'raw.jsonl'), output = path.join(dir, 'panel', 'training.jsonl');
  const delayedBenchmark = signal({ securityId: 'SEC-3', symbol: 'LATE' });
  delayedBenchmark.benchmark.availableAt = '2020-08-15';
  refreshSyntheticOpportunityPanelEvidence(delayedBenchmark);
  const delayedRow = buildOpportunityTrainingRows([delayedBenchmark], { cutoff: Date.parse('2020-10-01') }).rows[0];
  assert.equal(delayedRow.outcome.observedAt, '2020-08-15T00:00:00.000Z');
  await fs.writeFile(input, [signal(), signal({ securityId: 'SEC-2', symbol: 'XYZ', terminal: true }), delayedBenchmark].map(JSON.stringify).join('\n') + '\n');
  const result = await buildTrainingFile({ input, output, cutoff: Date.parse('2020-04-15') });
  const content = await fs.readFile(output, 'utf8');
  assert.equal(content.trim().split('\n').length, 1);
  assert.equal(result.manifest.counts.inputSignals, 3);
  assert.equal(result.manifest.counts.matureRows, 1);
  assert.equal(result.manifest.counts.pendingRows, 2);
  assert.match(result.manifest.outputSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.manifest.outputBytes,Buffer.byteLength(content));
  assert.equal(result.manifest.outputSha256,createHash('sha256').update(content).digest('hex'));
  assert.equal(result.manifest.builderOutputBudget.version,'opportunity-builder-output-v1');
  const manifest = JSON.parse(await fs.readFile(result.manifestPath, 'utf8'));
  assert.equal(manifest.status, 'PANEL_ONLY_NOT_A_MODEL');
  assert.equal(manifest.protocolVersion, PROTOCOL.version);
  assert.equal(manifest.executionCostPolicy.version, 'opportunity-round-trip-cost-v1');
  assert.equal(manifest.executionCostPolicy.calibrationStatus, 'ASSUMPTION_ONLY_UNCALIBRATED');
  assert.equal(manifest.executionCostPolicy.empiricalCalibration, 'NOT_ESTABLISHED');
  assert.equal(manifest.modelMinimum.developmentHistoryFloorMonths, 60);
  assert.equal(manifest.modelMinimum.historyGateScope, 'DEVELOPMENT_FLOOR_DIAGNOSTIC_ONLY');
  assert.equal(manifest.finalTestWindow.minimumContiguousTestMonths, 48);
  assert.equal(manifest.finalTestWindow.approximateContinuousHistoryMonthsAt20PercentTestSplit, 240);
  assert.equal(manifest.outputSha256, result.manifest.outputSha256);
  assert.equal(manifest.outcomeBarsArtifact.schemaVersion,'opportunity-outcome-bars-v1');
  assert.equal(manifest.outcomeBarsArtifact.recordCount,1);
  assert.equal(manifest.rowTraceArtifact.schemaVersion,'opportunity-row-trace-v1');
  assert.equal(manifest.rowTraceArtifact.recordCount,1);
  const sidecar=await fs.readFile(result.outcomeBarsSidecar,'utf8');
  assert.equal(createHash('sha256').update(sidecar).digest('hex'),manifest.outcomeBarsArtifact.sha256);
  assert.equal(Buffer.byteLength(sidecar),manifest.outcomeBarsArtifact.bytes);
  const trace=await fs.readFile(result.rowTraceSidecar,'utf8');
  assert.equal(createHash('sha256').update(trace).digest('hex'),manifest.rowTraceArtifact.sha256);
  const sidecarRecord=JSON.parse(sidecar);
  const builtRow=JSON.parse(content);
  assert(sidecarRecord.fields.bars.length>1);
  assert.equal(Date.parse(sidecarRecord.fields.bars[0].at),Date.parse(builtRow.outcome.entryAt));
  assert(Date.parse(sidecarRecord.fields.bars.at(-1).at)<=Date.parse(builtRow.outcome.exitAt));
  if(builtRow.outcome.terminalPayoffIncluded) assert.equal(builtRow.outcome.terminalPayoffEvidence.proceedsPerEntryShare,builtRow.outcome.returnCalculation.exitValuePerEntryShare);
  else assert.equal(Date.parse(sidecarRecord.fields.bars.at(-1).at),Date.parse(builtRow.outcome.exitAt));
  assert.equal(builtRow.outcome.sourcePriceBars,undefined);
  assert.equal(builtRow.outcome.sourcePriceBarsRef.recordId,sidecarRecord.recordId);
  const lab = await runLab({ strategy: 'opportunity', input: output });
  assert.equal(lab.counts.validRows, 1, JSON.stringify(lab.blockers));
  assert.equal(lab.status, 'BLOCKED');
  assert.equal(lab.sourceEvidence.status, 'MISSING_TRUST_ANCHOR');
  assert(lab.preFit.blockers.some(reason => reason.includes('source evidence status MISSING_TRUST_ANCHOR')));
  assert.equal(lab.modelFitStatus, 'not-fit-insufficient-test-window', JSON.stringify(lab.blockers));
  assert.equal(lab.model, null);
  assert.deepEqual(lab.weights, []);
  assert.equal(lab.metrics.test, null);
  assert.equal(lab.metrics.firmHoldout, null);
  const unanchored = await runLab({
    strategy: 'opportunity', input: output, cutoff: '2021-01-01',
    sourceEvidenceRoot: path.join(dir, 'missing-source-evidence'),
    trustedSourceEvidenceManifestSha256: 'a'.repeat(64),
  });
  assert.equal(unanchored.sourceEvidence.status, 'INVALID');
  assert(unanchored.sourceEvidence.errors.some(error => /evidence root is unavailable/.test(error)));
  assert(unanchored.preFit.blockers.some(reason => reason.includes('source evidence status INVALID')));
  const evidenceRoot=path.join(dir,'empty-source-evidence');
  await fs.mkdir(evidenceRoot);
  const artifactBytes='';
  await fs.writeFile(path.join(evidenceRoot,'records.jsonl'),artifactBytes);
  const evidenceManifest={schemaVersion:'source-evidence-bundle-v1',artifacts:[{artifactId:'fixture',path:'records.jsonl',bytes:0,sha256:createHash('sha256').update(artifactBytes).digest('hex'),recordCount:0}]};
  const evidenceManifestBytes=`${canonicalEvidenceJson(evidenceManifest)}\n`;
  await fs.writeFile(path.join(evidenceRoot,'manifest.json'),evidenceManifestBytes);
  const missingBindings=await runLab({
    strategy:'opportunity',input:output,cutoff:'2021-01-01',sourceEvidenceRoot:evidenceRoot,
    trustedSourceEvidenceManifestSha256:createHash('sha256').update(evidenceManifestBytes).digest('hex'),
  });
  assert.equal(missingBindings.sourceEvidence.status,'INVALID');
  assert(missingBindings.sourceEvidence.errors.some(error=>/sourceEvidenceBindings|required evidence role is missing/.test(error)));
  assert(missingBindings.preFit.blockers.some(reason=>reason.includes('source evidence status INVALID')));
  const strictCutoffOutput = path.join(dir, 'panel', 'invalid-cutoff.jsonl');
  await assert.rejects(buildTrainingFile({ input, output: strictCutoffOutput, cutoff: '2024-02-30' }), /strict ISO date\/timestamp/);
  await assert.rejects(fs.access(strictCutoffOutput));
  await assert.rejects(fs.access(`${strictCutoffOutput}.manifest.json`));
  const cliOutput = path.join(dir, 'panel', 'invalid-cli-cutoff.jsonl');
  const cli = spawnSync(process.execPath, [new URL('../research/build-opportunity-training.mjs', import.meta.url).pathname, '--input', input, '--output', cliOutput, '--cutoff', '2024-02-30'], { encoding: 'utf8' });
  assert.notEqual(cli.status, 0);
  await assert.rejects(fs.access(cliOutput));
  await assert.rejects(fs.access(`${cliOutput}.manifest.json`));
});

test('training manifest reports calendar-month history span exactly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-opportunity-calendar-manifest-'));
  const input = path.join(dir, 'raw.jsonl'), output = path.join(dir, 'panel', 'five-years.jsonl');
  const rows = [
    signal({ securityId: 'SEC-2010', symbol: 'EARLY', asOf: '2010-01-01' }),
    signal({ securityId: 'SEC-2015', symbol: 'LATE', asOf: '2015-01-01' }),
  ];
  await fs.writeFile(input, rows.map(JSON.stringify).join('\n') + '\n');
  const built = await buildTrainingFile({ input, output, cutoff: '2016-01-01' });
  assert.equal(built.manifest.counts.matureRows, 2);
  assert.equal(built.manifest.dateRange.months, 60);
});

test('file builder refuses to overwrite an archived panel or leave a partial pair', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-opportunity-immutable-'));
  const input = path.join(dir, 'raw.jsonl'), output = path.join(dir, 'panel', 'training.jsonl');
  await fs.writeFile(input, JSON.stringify(signal()) + '\n');
  const first = await buildTrainingFile({ input, output, cutoff: Date.parse('2021-01-01') });
  const originalPanel = await fs.readFile(output, 'utf8');
  const originalManifest = await fs.readFile(first.manifestPath, 'utf8');
  for (const artifact of [output, first.manifestPath, first.outcomeBarsSidecar, first.rowTraceSidecar]) {
    assert.equal((await fs.stat(artifact)).mode & 0o777, 0o600, `licensed artifact must remain private: ${path.basename(artifact)}`);
  }

  await assert.rejects(buildTrainingFile({ input, output, cutoff: Date.parse('2022-01-01') }), /Refusing to overwrite immutable training artifact/);
  assert.equal(await fs.readFile(output, 'utf8'), originalPanel);
  assert.equal(await fs.readFile(first.manifestPath, 'utf8'), originalManifest);
  await fs.chmod(first.manifestPath, 0o644);
  await assert.rejects(buildTrainingFile({ input, output, cutoff: Date.parse('2021-01-01') }), /existing immutable training manifest must be a private regular file/);
  assert.deepEqual((await fs.readdir(path.dirname(output))).sort(), ['training.jsonl', 'training.jsonl.manifest.json', 'training.jsonl.outcome-bars.jsonl','training.jsonl.row-trace.jsonl']);
});

test('file builder recovers a matching manifest-and-sidecar interruption and refuses an unproven panel orphan', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-opportunity-recovery-'));
  const input = path.join(dir, 'raw.jsonl'), output = path.join(dir, 'panel', 'training.jsonl');
  await fs.writeFile(input, JSON.stringify(signal()) + '\n');
  const first = await buildTrainingFile({ input, output, cutoff: Date.parse('2021-01-01') });
  const expected = await fs.readFile(output, 'utf8');
  await fs.unlink(output);
  const recovered = await buildTrainingFile({ input, output, cutoff: Date.parse('2021-01-01') });
  assert.equal(await fs.readFile(output, 'utf8'), expected);
  assert.equal(recovered.manifest.outputSha256, first.manifest.outputSha256);

  const orphanOutput = path.join(dir, 'panel', 'unproven.jsonl');
  await fs.writeFile(orphanOutput, expected);
  await assert.rejects(buildTrainingFile({ input, output: orphanOutput, cutoff: Date.parse('2021-01-01') }), /orphaned immutable training artifacts without provenance/);
  assert.equal(await fs.readFile(orphanOutput, 'utf8'), expected);
});

test('concurrent builders use isolated staging files and publish one complete immutable pair', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-opportunity-concurrent-'));
  const input = path.join(dir, 'raw.jsonl'), output = path.join(dir, 'panel', 'training.jsonl');
  await fs.writeFile(input, JSON.stringify(signal()) + '\n');
  const cutoff = Date.parse('2021-01-01');
  const results = await Promise.allSettled([
    buildTrainingFile({ input, output, cutoff }),
    buildTrainingFile({ input, output, cutoff }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const panel = await fs.readFile(output, 'utf8');
  const manifest = JSON.parse(await fs.readFile(`${output}.manifest.json`, 'utf8'));
  assert.equal(manifest.outputSha256, (await import('node:crypto')).createHash('sha256').update(panel).digest('hex'));
  assert.deepEqual((await fs.readdir(path.dirname(output))).sort(), ['training.jsonl', 'training.jsonl.manifest.json', 'training.jsonl.outcome-bars.jsonl','training.jsonl.row-trace.jsonl']);
});
