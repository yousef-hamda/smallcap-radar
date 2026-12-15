import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {canonicalEvidenceJson, sourceEvidenceRecordSha256, verifySourceEvidenceBundle, verifySourceEvidenceBundleBatch} from '../research/source-evidence-bundle.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const record = (recordId, role, source, fields) => {
  const value = {recordId, role, source, fields};
  return {...value, recordSha256: sourceEvidenceRecordSha256(value)};
};

function fixture() {
  const records = [
    record('factor-valuation-1', 'feature:valuation', 'fixture:facts', {score: 5, availableAt: '2026-01-01', periodEnd: '2025-12-31'}),
    record('entry-1', 'market:entry', 'fixture:prices', {price: 10, at: '2026-01-02'}),
    record('bar-1', 'market:bar:2026-01-03', 'fixture:prices', {close: 11, dividend: 0.2, at: '2026-01-03'}),
    record('benchmark-1', 'benchmark', 'fixture:benchmark', {totalReturn: 0.1, roundTripBps: 10, entryAt: '2026-01-02', exitAt: '2026-07-04'}),
    record('payout-1', 'terminal_payoff', 'fixture:transfer-agent', {proceedsPerEntryShare: 7, settlementStatus: 'settled', currency: 'USD'}),
  ];
  const bindings = records.map(item => ({
    role: item.role,
    recordId: item.recordId,
    source: item.source,
    recordSha256: item.recordSha256,
    fieldBindings: [],
  }));
  bindings[0].fieldBindings.push(
    {observationPath: '/factors/valuation/score', recordPath: '/fields/score'},
    {observationPath: '/factors/valuation/availableAt', recordPath: '/fields/availableAt'},
    {observationPath: '/factors/valuation/periodEnd', recordPath: '/fields/periodEnd'},
  );
  bindings[1].fieldBindings.push(
    {observationPath: '/prices/entry/price', recordPath: '/fields/price'},
    {observationPath: '/prices/entry/at', recordPath: '/fields/at'},
  );
  bindings[2].fieldBindings.push(
    {observationPath: '/prices/bars/0/close', recordPath: '/fields/close'},
    {observationPath: '/prices/bars/0/dividend', recordPath: '/fields/dividend'},
    {observationPath: '/prices/bars/0/at', recordPath: '/fields/at'},
  );
  bindings[3].fieldBindings.push(
    {observationPath: '/benchmark/totalReturn', recordPath: '/fields/totalReturn'},
    {observationPath: '/benchmark/roundTripBps', recordPath: '/fields/roundTripBps'},
    {observationPath: '/benchmark/entryAt', recordPath: '/fields/entryAt'},
    {observationPath: '/benchmark/exitAt', recordPath: '/fields/exitAt'},
  );
  bindings[4].fieldBindings.push(
    {observationPath: '/prices/delisting/proceedsPerEntryShare', recordPath: '/fields/proceedsPerEntryShare'},
    {observationPath: '/prices/delisting/settlementStatus', recordPath: '/fields/settlementStatus'},
    {observationPath: '/prices/delisting/currency', recordPath: '/fields/currency'},
  );
  const observation = {
    factors: {valuation: {score: 5, availableAt: '2026-01-01', periodEnd: '2025-12-31'}},
    prices: {
      entry: {price: 10, at: '2026-01-02'},
      bars: [{close: 11, dividend: 0.2, at: '2026-01-03'}],
      delisting: {proceedsPerEntryShare: 7, settlementStatus: 'settled', currency: 'USD'},
    },
    benchmark: {totalReturn: 0.1, roundTripBps: 10, entryAt: '2026-01-02', exitAt: '2026-07-04'},
    sourceEvidenceBindings: bindings,
  };
  return {records, observation};
}

async function writeBundle(root, {records, artifactPath = 'records.jsonl', manifestPath = 'manifest.json'} = {}) {
  const artifactBytes = Buffer.from(records.map(canonicalEvidenceJson).join('\n') + '\n');
  const artifactAbs = path.join(root, artifactPath);
  await fs.mkdir(path.dirname(artifactAbs), {recursive: true});
  await fs.writeFile(artifactAbs, artifactBytes);
  const manifest = {
    schemaVersion: 'source-evidence-bundle-v1',
    artifact: {path: artifactPath, bytes: artifactBytes.length, sha256: sha256(artifactBytes), recordCount: records.length},
  };
  const manifestBytes = Buffer.from(`${canonicalEvidenceJson(manifest)}\n`);
  const manifestAbs = path.join(root, manifestPath);
  await fs.mkdir(path.dirname(manifestAbs), {recursive: true});
  await fs.writeFile(manifestAbs, manifestBytes);
  return {manifest, manifestPath, manifestSha256: sha256(manifestBytes), artifactPath, artifactBytes};
}

async function writeMultiBundle(root, artifactRecords, manifestPath = 'manifest.json') {
  const artifacts = [];
  for (const {artifactId, path: artifactPath, records} of artifactRecords) {
    const bytes = Buffer.from(records.map(canonicalEvidenceJson).join('\n') + '\n');
    const abs = path.join(root, artifactPath);
    await fs.mkdir(path.dirname(abs), {recursive: true});
    await fs.writeFile(abs, bytes);
    artifacts.push({artifactId, path: artifactPath, bytes: bytes.length, sha256: sha256(bytes), recordCount: records.length});
  }
  const manifest = {schemaVersion: 'source-evidence-bundle-v1', artifacts};
  const manifestBytes = Buffer.from(`${canonicalEvidenceJson(manifest)}\n`);
  const abs = path.join(root, manifestPath);
  await fs.mkdir(path.dirname(abs), {recursive: true});
  await fs.writeFile(abs, manifestBytes);
  return {manifest, manifestSha256: sha256(manifestBytes)};
}

async function withTempRoot(callback) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'source-evidence-bundle-'));
  try { await callback(root); }
  finally { await fs.rm(root, {recursive: true, force: true}); }
}

const roles = ['feature:valuation', 'market:entry', 'market:bar:2026-01-03', 'benchmark', 'terminal_payoff'];
const requiredFieldBindingsByRole = {
  'feature:valuation': [
    {observationPath: '/factors/valuation/score', recordPath: '/fields/score'},
    {observationPath: '/factors/valuation/availableAt', recordPath: '/fields/availableAt'},
    {observationPath: '/factors/valuation/periodEnd', recordPath: '/fields/periodEnd'},
  ],
  'market:entry': [
    {observationPath: '/prices/entry/price', recordPath: '/fields/price'},
    {observationPath: '/prices/entry/at', recordPath: '/fields/at'},
  ],
  'market:bar:2026-01-03': [
    {observationPath: '/prices/bars/0/close', recordPath: '/fields/close'},
    {observationPath: '/prices/bars/0/dividend', recordPath: '/fields/dividend'},
    {observationPath: '/prices/bars/0/at', recordPath: '/fields/at'},
  ],
  benchmark: [
    {observationPath: '/benchmark/totalReturn', recordPath: '/fields/totalReturn'},
    {observationPath: '/benchmark/roundTripBps', recordPath: '/fields/roundTripBps'},
    {observationPath: '/benchmark/entryAt', recordPath: '/fields/entryAt'},
    {observationPath: '/benchmark/exitAt', recordPath: '/fields/exitAt'},
  ],
  terminal_payoff: [
    {observationPath: '/prices/delisting/proceedsPerEntryShare', recordPath: '/fields/proceedsPerEntryShare'},
    {observationPath: '/prices/delisting/settlementStatus', recordPath: '/fields/settlementStatus'},
    {observationPath: '/prices/delisting/currency', recordPath: '/fields/currency'},
  ],
};

const verifyOptions = extra => ({requiredRoles: roles, requiredFieldBindingsByRole, ...extra});

test('verifies a trusted source bundle and labels the result integrity-only', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    const result = await verifySourceEvidenceBundle(observation, {
      evidenceRoot,
      trustedManifestSha256: bundle.manifestSha256,
      ...verifyOptions(),
    });
    assert.equal(result.status, 'VERIFIED_INTEGRITY_ONLY');
    assert.equal(result.integrity, 'VERIFIED');
    assert.equal(result.authenticity, 'NOT_ESTABLISHED');
    assert.equal(result.rights, 'NOT_ASSESSED');
    assert.equal(result.verifiedRecords, 5);
    assert.equal(result.verifiedBindings, 5);
    assert.deepEqual(result.errors, []);
  });
});

test('rejects changed feature, entry, price/dividend, benchmark, and payout values against unchanged source records', async t => {
  const mutations = [
    ['feature grade', value => { value.factors.valuation.score = 6; }],
    ['feature availability', value => { value.factors.valuation.availableAt = '2026-01-04'; }],
    ['entry price', value => { value.prices.entry.price = 12; }],
    ['bar close', value => { value.prices.bars[0].close = 12; }],
    ['cash dividend', value => { value.prices.bars[0].dividend = 0.5; }],
    ['benchmark return', value => { value.benchmark.totalReturn = 0.4; }],
    ['benchmark cost', value => { value.benchmark.roundTripBps = 90; }],
    ['terminal proceeds', value => { value.prices.delisting.proceedsPerEntryShare = 0; }],
    ['terminal settlement status', value => { value.prices.delisting.settlementStatus = 'resolved_worthless'; }],
  ];
  for (const [name, mutate] of mutations) {
    await t.test(name, async () => withTempRoot(async evidenceRoot => {
      const {records, observation} = fixture();
      const bundle = await writeBundle(evidenceRoot, {records});
      mutate(observation);
      const result = await verifySourceEvidenceBundle(observation, {
        evidenceRoot,
        trustedManifestSha256: bundle.manifestSha256,
        ...verifyOptions(),
      });
      assert.equal(result.status, 'INVALID');
      assert.equal(result.authenticity, 'NOT_ESTABLISHED');
      assert(result.errors.some(error => /observation value does not match source record/.test(error)), result.errors.join('\n'));
    }));
  }
});

test('rejects altered raw artifact bytes without changing the anchored manifest', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    await fs.appendFile(path.join(evidenceRoot, bundle.artifactPath), '{}\n');
    const result = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256}));
    assert.equal(result.status, 'INVALID');
    assert(result.errors.some(error => /artifact bytes or SHA-256/.test(error)));
  });
});

test('rejects a caller trusted-manifest hash mismatch', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    await writeBundle(evidenceRoot, {records});
    const result = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: 'f'.repeat(64)}));
    assert.equal(result.status, 'INVALID');
    assert(result.errors.some(error => /independently trusted SHA-256/.test(error)));
  });
});

test('rejects absent trusted manifest hash and absent required roles', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    await writeBundle(evidenceRoot, {records});
    const noAnchor = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot}));
    assert.equal(noAnchor.status, 'INVALID');
    assert(noAnchor.errors.some(error => /independently supplied trusted manifest/.test(error)));
    const bundle = await writeBundle(evidenceRoot, {records, manifestPath: 'second-manifest.json'});
    const noRole = await verifySourceEvidenceBundle(observation, {evidenceRoot, trustedManifestSha256: bundle.manifestSha256, requiredRoles: [...roles, 'corporate-actions'], requiredFieldBindingsByRole: {...requiredFieldBindingsByRole, 'corporate-actions': [{observationPath: '/corporateAction', recordPath: '/fields/action'}]}});
    assert.equal(noRole.status, 'INVALID');
    assert(noRole.errors.some(error => /required evidence role is missing: corporate-actions/.test(error)));
  });
});

test('rejects an observation binding that omits a caller-required grade field', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    observation.sourceEvidenceBindings[0].fieldBindings = observation.sourceEvidenceBindings[0].fieldBindings.filter(field => field.observationPath !== '/factors/valuation/score');
    const result = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256}));
    assert.equal(result.status, 'INVALID');
    assert(result.errors.some(error => /required observation-to-record field binding is missing.*score/.test(error)));
  });
});

test('rejects unsafe artifact and manifest paths', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    const manifestPath = path.join(evidenceRoot, bundle.manifestPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.artifact.path = '../outside.jsonl';
    const unsafeManifestBytes = Buffer.from(`${canonicalEvidenceJson(manifest)}\n`);
    await fs.writeFile(manifestPath, unsafeManifestBytes);
    const unsafeArtifact = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: sha256(unsafeManifestBytes)}));
    assert.equal(unsafeArtifact.status, 'INVALID');
    assert(unsafeArtifact.errors.some(error => /artifact metadata is invalid|unsafe evidence path/.test(error)));
    const unsafeManifest = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, manifestPath: '../manifest.json', trustedManifestSha256: bundle.manifestSha256}));
    assert.equal(unsafeManifest.status, 'INVALID');
    assert(unsafeManifest.errors.some(error => /unsafe evidence path/.test(error)));
  });
});

test('rejects symlink artifacts and symlink parents', async t => {
  if (process.platform === 'win32') return t.skip('symlink creation is not consistently available on Windows');
  await withTempRoot(async root => {
    const {records, observation} = fixture();
    const evidenceRoot = path.join(root, 'root');
    await fs.mkdir(evidenceRoot);
    const bundle = await writeBundle(evidenceRoot, {records});
    const originalArtifact = path.join(evidenceRoot, bundle.artifactPath);
    const movedArtifact = path.join(evidenceRoot, 'real-records.jsonl');
    await fs.rename(originalArtifact, movedArtifact);
    await fs.symlink(movedArtifact, originalArtifact);
    const symlinkFile = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256}));
    assert.equal(symlinkFile.status, 'INVALID');
    assert(symlinkFile.errors.some(error => /symlink|not a regular file/.test(error)));

    const anotherRoot = path.join(root, 'root-two');
    await fs.mkdir(anotherRoot);
    const parent = path.join(anotherRoot, 'linked');
    await fs.symlink(evidenceRoot, parent);
    const manifest = {...bundle.manifest, artifact: {...bundle.manifest.artifact, path: 'linked/real-records.jsonl'}};
    const manifestBytes = Buffer.from(`${canonicalEvidenceJson(manifest)}\n`);
    await fs.writeFile(path.join(anotherRoot, 'manifest.json'), manifestBytes);
    const symlinkParent = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot: anotherRoot, trustedManifestSha256: sha256(manifestBytes)}));
    assert.equal(symlinkParent.status, 'INVALID');
    assert(symlinkParent.errors.some(error => /symlink|parent/.test(error)));
  });
});

test('rejects files beyond configured byte limits', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    const tooSmallArtifact = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256, maxArtifactBytes: 10}));
    assert.equal(tooSmallArtifact.status, 'INVALID');
    assert(tooSmallArtifact.errors.some(error => /exceeds 10 bytes/.test(error)));
    const tooSmallManifest = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256, maxManifestBytes: 10}));
    assert.equal(tooSmallManifest.status, 'INVALID');
    assert(tooSmallManifest.errors.some(error => /exceeds 10 bytes/.test(error)));
    const invalidLimit = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256, maxArtifactBytes: Infinity}));
    assert.equal(invalidLimit.status, 'INVALID');
    assert(invalidLimit.errors.some(error => /positive safe integers/.test(error)));
  });
});

test('requires canonical manifest and JSONL record encoding', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    const manifestPath = path.join(evidenceRoot, bundle.manifestPath);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const prettyManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    await fs.writeFile(manifestPath, prettyManifest);
    const nonCanonicalManifest = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: sha256(prettyManifest)}));
    assert.equal(nonCanonicalManifest.status, 'INVALID');
    assert(nonCanonicalManifest.errors.some(error => /manifest must use canonical JSON/.test(error)));

    const artifactBytes = Buffer.from(records.map(item => JSON.stringify(item)).join('\n') + '\n');
    await fs.writeFile(path.join(evidenceRoot, bundle.artifactPath), artifactBytes);
    manifest.artifact.bytes = artifactBytes.length;
    manifest.artifact.sha256 = sha256(artifactBytes);
    const canonicalManifest = Buffer.from(`${canonicalEvidenceJson(manifest)}\n`);
    await fs.writeFile(manifestPath, canonicalManifest);
    const nonCanonicalRecord = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: sha256(canonicalManifest)}));
    assert.equal(nonCanonicalRecord.status, 'INVALID');
    assert(nonCanonicalRecord.errors.some(error => /source artifact line 1 must use canonical JSON/.test(error)));
  });
});

test('rejects duplicate record IDs and source role/source mismatches', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const duplicateRecords = [{...records[0], recordSha256: '0'.repeat(64)}, ...records];
    const bundle = await writeBundle(evidenceRoot, {records: duplicateRecords});
    const duplicate = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256}));
    assert.equal(duplicate.status, 'INVALID');
    assert(duplicate.errors.some(error => /duplicate source record ID/.test(error)));
  });
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const bundle = await writeBundle(evidenceRoot, {records});
    observation.sourceEvidenceBindings[0].source = 'wrong-source';
    const result = await verifySourceEvidenceBundle(observation, verifyOptions({evidenceRoot, trustedManifestSha256: bundle.manifestSha256}));
    assert.equal(result.status, 'INVALID');
    assert(result.errors.some(error => /role or source name/.test(error)));
  });
});

test('canonical source-record digest ignores object key order', () => {
  const left = {recordId: 'r', role: 'benchmark', source: 'fixture', fields: {a: 1, b: 2}};
  const right = {fields: {b: 2, a: 1}, source: 'fixture', role: 'benchmark', recordId: 'r'};
  assert.equal(sourceEvidenceRecordSha256(left), sourceEvidenceRecordSha256(right));
  assert.equal(sha256(Buffer.from(canonicalEvidenceJson(left))), sha256(Buffer.from(canonicalEvidenceJson(right))));
});

test('verifies multiple artifacts once and checks a batch of observations against stable artifact IDs', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const groups = [
      {artifactId: 'fundamentals-v1', path: 'raw/fundamentals.jsonl', records: records.slice(0, 1)},
      {artifactId: 'market-v1', path: 'raw/market.jsonl', records: records.slice(1)},
    ];
    const idByRecord = new Map(groups.flatMap(group => group.records.map(item => [item.recordId, group.artifactId])));
    for (const binding of observation.sourceEvidenceBindings) binding.artifactId = idByRecord.get(binding.recordId);
    const second = structuredClone(observation);
    const bundle = await writeMultiBundle(evidenceRoot, groups);
    const options = {evidenceRoot, trustedManifestSha256: bundle.manifestSha256, ...verifyOptions()};
    const result = await verifySourceEvidenceBundleBatch([observation, second], options);
    assert.equal(result.status, 'VERIFIED_INTEGRITY_ONLY');
    assert.equal(result.integrity, 'VERIFIED');
    assert.equal(result.authenticity, 'NOT_ESTABLISHED');
    assert.equal(result.observationCount, 2);
    assert.equal(result.verifiedObservations, 2);
    assert.equal(result.verifiedBindings, 10);
    assert.equal(result.verifiedRecords, records.length);
    assert.deepEqual(result.artifacts.map(item => item.artifactId), ['fundamentals-v1', 'market-v1']);
    assert.deepEqual(result.observationResults.map(item => item.status), ['VERIFIED_INTEGRITY_ONLY', 'VERIFIED_INTEGRITY_ONLY']);

    second.factors.valuation.score = 500;
    const changed = await verifySourceEvidenceBundleBatch([observation, second], options);
    assert.equal(changed.status, 'INVALID');
    assert.deepEqual(changed.observationResults.map(item => item.status), ['VERIFIED_INTEGRITY_ONLY', 'INVALID']);
    assert.equal(changed.verifiedObservations, 1);
  });
});

test('external merge join matches in-memory verification when bindings exceed the configured index threshold',async()=>{
 await withTempRoot(async evidenceRoot=>{
  const {records,observation}=fixture();
  const repeated=structuredClone(observation);
  const bundle=await writeBundle(evidenceRoot,{records});
  const normal=await verifySourceEvidenceBundleBatch([observation,repeated],{
   evidenceRoot,trustedManifestSha256:bundle.manifestSha256,...verifyOptions({maxIndexedRecords:100}),
  });
  const scratch=path.join(evidenceRoot,'scratch');await fs.mkdir(scratch);
  const externalOptions={
   evidenceRoot,trustedManifestSha256:bundle.manifestSha256,...verifyOptions({maxIndexedRecords:2}),
   streamObservations:async visit=>{await visit(observation);await visit(repeated);},expectedObservationCount:2,
   externalJoin:true,externalJoinTempRoot:scratch,
   externalJoinLimits:{maxRows:10,maxRecords:100,maxRecordBytes:1024*1024,maxTempBytes:4*1024*1024,sortRunBytes:512,mergeFanIn:2,maxErrors:20},
  };
  const external=await verifySourceEvidenceBundleBatch(undefined,externalOptions);
  assert.equal(normal.status,'VERIFIED_INTEGRITY_ONLY');
  assert.equal(external.status,normal.status);
  assert.equal(external.verifiedRecords,normal.verifiedRecords);
  assert.equal(external.verifiedBindings,normal.verifiedBindings);
  assert.equal(external.verifiedObservations,normal.verifiedObservations);
  assert.deepEqual(external.errors,normal.errors);
  assert.deepEqual(external.observationResults,[]);
  assert.deepEqual(await fs.readdir(scratch),[],'temporary merge files are removed after verification');
 });
});

test('external join preserves source records split across the bounded artifact read buffer',async()=>{
 await withTempRoot(async evidenceRoot=>{
  const count=1000;
  const records=Array.from({length:count},(_,index)=>record(`boundary-${String(index).padStart(4,'0')}`,'boundary-field','fixture:boundary',{value:index,padding:'x'.repeat(96)}));
  const bundle=await writeBundle(evidenceRoot,{records});
  assert(bundle.artifactBytes.length>64*1024);
  const roles=['boundary-field'];
  const fieldBindingsByRole={'boundary-field':[{observationPath:'/value',recordPath:'/fields/value'}]};
  const result=await verifySourceEvidenceBundleBatch(undefined,{
   evidenceRoot,trustedManifestSha256:bundle.manifestSha256,requiredRoles:roles,requiredFieldBindingsByRole:fieldBindingsByRole,
   expectedObservationCount:count,
   streamObservations:async visit=>{for(let index=0;index<count;index++)await visit({value:index,sourceEvidenceBindings:[{role:'boundary-field',recordId:`boundary-${String(index).padStart(4,'0')}`,source:'fixture:boundary',recordSha256:records[index].recordSha256,fieldBindings:fieldBindingsByRole['boundary-field']}]});},
   externalJoin:true,externalJoinLimits:{maxRows:count,maxRecords:count*2,maxRecordBytes:1024*1024,maxTempBytes:16*1024*1024,sortRunBytes:4096,mergeFanIn:4,maxErrors:20},
  });
  assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY');
  assert.equal(result.verifiedObservations,count);
  assert.equal(result.verifiedBindings,count);
  assert.equal(result.verifiedRecords,count);
 });
});

test('external merge join rejects trusted artifact tampering and duplicate IDs across artifact files',async()=>{
 await withTempRoot(async evidenceRoot=>{
  const {records,observation}=fixture();
  const scratch=path.join(evidenceRoot,'join-scratch');await fs.mkdir(scratch);
  const bundle=await writeBundle(evidenceRoot,{records});
  const streamed=()=>verifySourceEvidenceBundleBatch(undefined,{
   evidenceRoot,trustedManifestSha256:bundle.manifestSha256,...verifyOptions({maxIndexedRecords:1}),
   streamObservations:async visit=>visit(observation),expectedObservationCount:1,
   externalJoin:true,externalJoinTempRoot:scratch,
   externalJoinLimits:{maxRows:4,maxRecords:20,maxRecordBytes:1024*1024,maxTempBytes:2*1024*1024,sortRunBytes:512,mergeFanIn:2,maxErrors:10},
  });
  const changed=structuredClone(records[0]);changed.fields.score=6;
  const tampered=[changed,...records.slice(1)];
  await fs.writeFile(path.join(evidenceRoot,'records.jsonl'),tampered.map(canonicalEvidenceJson).join('\n')+'\n');
  const tamperResult=await streamed();
  assert.equal(tamperResult.status,'INVALID');
  assert(tamperResult.errors.some(error=>/hash mismatch|bytes or SHA-256/.test(error)));
  assert.deepEqual(await fs.readdir(scratch),[]);

  const duplicate=record(records[0].recordId,records[0].role,records[0].source,records[0].fields);
  const multi=await writeMultiBundle(evidenceRoot,[
   {artifactId:'one',path:'one.jsonl',records:[records[0],...records.slice(1,3)]},
   {artifactId:'two',path:'two.jsonl',records:[duplicate,...records.slice(3)]},
  ]);
  for(const binding of observation.sourceEvidenceBindings)binding.artifactId=binding.recordId===records[0].recordId?'one':binding.recordId==='benchmark-1'||binding.recordId==='payout-1'?'two':'one';
  const duplicateResult=await verifySourceEvidenceBundleBatch(undefined,{
   evidenceRoot,trustedManifestSha256:multi.manifestSha256,...verifyOptions({maxIndexedRecords:1}),
   streamObservations:async visit=>visit(observation),expectedObservationCount:1,
   externalJoin:true,externalJoinTempRoot:scratch,
   externalJoinLimits:{maxRows:4,maxRecords:20,maxRecordBytes:1024*1024,maxTempBytes:2*1024*1024,sortRunBytes:512,mergeFanIn:2,maxErrors:10},
  });
  assert.equal(duplicateResult.status,'INVALID');
  assert(duplicateResult.errors.some(error=>/duplicate source record ID across evidence bundle/.test(error)));
  assert.deepEqual(await fs.readdir(scratch),[]);
 });
});

test('external merge join rejects missing and malformed requested source bindings and cleans temporary files',async()=>{
 await withTempRoot(async evidenceRoot=>{
  const {records,observation}=fixture();
  const bundle=await writeBundle(evidenceRoot,{records});
  const scratch=path.join(evidenceRoot,'scratch');await fs.mkdir(scratch);
  const run=async candidate=>verifySourceEvidenceBundleBatch(undefined,{
   evidenceRoot,trustedManifestSha256:bundle.manifestSha256,...verifyOptions({maxIndexedRecords:1}),
   streamObservations:async visit=>visit(candidate),expectedObservationCount:1,
   externalJoin:true,externalJoinTempRoot:scratch,
   externalJoinLimits:{maxRows:4,maxRecords:20,maxRecordBytes:1024*1024,maxTempBytes:2*1024*1024,sortRunBytes:512,mergeFanIn:2,maxErrors:10},
  });
  const missing=structuredClone(observation);missing.sourceEvidenceBindings[0].recordId='missing-record';
  const missingResult=await run(missing);
  assert.equal(missingResult.status,'INVALID');
  assert(missingResult.errors.some(error=>/source record is not present/.test(error)));
  assert.deepEqual(await fs.readdir(scratch),[]);
  const malformed=structuredClone(observation);malformed.sourceEvidenceBindings[0].fieldBindings=[];
  const malformedResult=await run(malformed);
  assert.equal(malformedResult.status,'INVALID');
  assert(malformedResult.errors.some(error=>/invalid schema/.test(error)));
  assert.deepEqual(await fs.readdir(scratch),[]);
 });
});

test('streamed trusted artifacts verify exact bytes/count and do not materialize record maps',async()=>{
 await withTempRoot(async evidenceRoot=>{
  const role='outcome_price_bars';
  const sourceRecord=record('bars-1',role,'fixture:prices',{reference:{recordId:'bars-1'},bars:[{at:'2026-01-01',close:10,dividend:0}]});
  const observation={reference:{recordId:'bars-1'},sourceEvidenceBindings:[{role,artifactId:'bars-v1',recordId:'bars-1',source:'fixture:prices',recordSha256:sourceRecord.recordSha256,fieldBindings:[{observationPath:'/reference/recordId',recordPath:'/fields/reference/recordId'}]}]};
  const bundle=await writeMultiBundle(evidenceRoot,[{artifactId:'bars-v1',path:'bars.jsonl',records:[sourceRecord]}]);
  const options={evidenceRoot,trustedManifestSha256:bundle.manifestSha256,requiredRoles:[role],requiredFieldBindingsByRole:{[role]:[{observationPath:'/reference/recordId',recordPath:'/fields/reference/recordId'}]},streamedArtifactIds:['bars-v1'],externallyVerifiedRoles:[role]};
  const result=await verifySourceEvidenceBundleBatch([observation],options);
  assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY');
  assert.equal(result.artifacts[0].sha256,bundle.manifest.artifacts[0].sha256);
  assert.equal(result.verifiedRecords,1);
  const changedRecord=record('bars-1',role,'fixture:prices',{reference:{recordId:'bars-1'},bars:[{at:'2026-01-01',close:11,dividend:0}]});
  await fs.writeFile(path.join(evidenceRoot,'bars.jsonl'),`${canonicalEvidenceJson(changedRecord)}\n`);
  const tampered=await verifySourceEvidenceBundleBatch([observation],options);
  assert.equal(tampered.status,'INVALID');
  assert(tampered.errors.some(error=>/bytes or SHA-256/.test(error)));
 });
});

test('replayable observation streams keep aggregate results without retaining one diagnostic object per row',async()=>{
 await withTempRoot(async evidenceRoot=>{
  const {records,observation}=fixture();
  const bundle=await writeBundle(evidenceRoot,{records});
  const result=await verifySourceEvidenceBundleBatch(undefined,{
   evidenceRoot,trustedManifestSha256:bundle.manifestSha256,...verifyOptions(),expectedObservationCount:1,
   streamObservations:async visit=>visit(observation),
  });
  assert.equal(result.status,'VERIFIED_INTEGRITY_ONLY');
  assert.equal(result.observationCount,1);
  assert.equal(result.verifiedObservations,1);
  assert.equal(result.verifiedBindings,5);
  assert.deepEqual(result.observationResults,[]);
 });
});

test('rejects an oversized trusted record-count declaration before reading artifact records', async () => {
  await withTempRoot(async evidenceRoot => {
    const role='outcome_price_bars';
    const sourceRecord=record('bars-1',role,'fixture:prices',{reference:{recordId:'bars-1'},bars:[{at:'2026-01-01',close:10,dividend:0}]});
    const observation={reference:{recordId:'bars-1'},sourceEvidenceBindings:[{role,artifactId:'bars-v1',recordId:'bars-1',source:'fixture:prices',recordSha256:sourceRecord.recordSha256,fieldBindings:[{observationPath:'/reference/recordId',recordPath:'/fields/reference/recordId'}]}]};
    const bundle=await writeMultiBundle(evidenceRoot,[{artifactId:'bars-v1',path:'bars.jsonl',records:[sourceRecord]}]);
    bundle.manifest.artifacts[0].recordCount=2;
    const manifestBytes=`${canonicalEvidenceJson(bundle.manifest)}\n`;
    await fs.writeFile(path.join(evidenceRoot,'manifest.json'),manifestBytes);
    const result=await verifySourceEvidenceBundleBatch([observation],{
      evidenceRoot,trustedManifestSha256:sha256(manifestBytes),maxIndexedRecords:1,requiredRoles:[role],
      requiredFieldBindingsByRole:{[role]:[{observationPath:'/reference/recordId',recordPath:'/fields/reference/recordId'}]},
      streamedArtifactIds:['bars-v1'],externallyVerifiedRoles:[role],
    });
    assert.equal(result.status,'RESOURCE_LIMIT');
    assert.equal(result.verifiedRecords,0);
    assert(result.errors.some(error=>/record count .* exceeds bounded/.test(error)));
  });
});

test('rejects record IDs duplicated across artifacts in a multi-artifact bundle', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const duplicate = record(records[0].recordId, 'feature:other', records[0].source, records[0].fields);
    const bundle = await writeMultiBundle(evidenceRoot, [
      {artifactId: 'one', path: 'one.jsonl', records: [records[0]]},
      {artifactId: 'two', path: 'two.jsonl', records: [duplicate]},
      {artifactId: 'rest', path: 'rest.jsonl', records: records.slice(1)},
    ]);
    for (const binding of observation.sourceEvidenceBindings) binding.artifactId = 'one';
    const result = await verifySourceEvidenceBundleBatch([observation], {
      evidenceRoot, trustedManifestSha256: bundle.manifestSha256, ...verifyOptions(),
    });
    assert.equal(result.status, 'INVALID');
    assert.ok(result.errors.some(error => error.includes('duplicate source record ID across evidence bundle')));
  });
});

test('rejects multi-artifact bindings assigned to the wrong artifact', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const groups = [
      {artifactId: 'facts', path: 'facts.jsonl', records: records.slice(0, 1)},
      {artifactId: 'prices', path: 'prices.jsonl', records: records.slice(1)},
    ];
    for (const binding of observation.sourceEvidenceBindings) binding.artifactId = binding.recordId.startsWith('factor-') ? 'facts' : 'prices';
    observation.sourceEvidenceBindings[0].artifactId = 'prices';
    const bundle = await writeMultiBundle(evidenceRoot, groups);
    const result = await verifySourceEvidenceBundleBatch([observation], {
      evidenceRoot, trustedManifestSha256: bundle.manifestSha256, ...verifyOptions(),
    });
    assert.equal(result.status, 'INVALID');
    assert.ok(result.errors.some(error => error.includes('assigned to the wrong artifact')));
  });
});

test('checks each multi-artifact file digest, byte size, and record count', async () => {
  await withTempRoot(async evidenceRoot => {
    const {records, observation} = fixture();
    const groups = [
      {artifactId: 'facts', path: 'facts.jsonl', records: records.slice(0, 1)},
      {artifactId: 'market', path: 'market.jsonl', records: records.slice(1)},
    ];
    for (const binding of observation.sourceEvidenceBindings) binding.artifactId = binding.recordId.startsWith('factor-') ? 'facts' : 'market';
    const bundle = await writeMultiBundle(evidenceRoot, groups);
    const options = {evidenceRoot, trustedManifestSha256: bundle.manifestSha256, ...verifyOptions()};

    await fs.appendFile(path.join(evidenceRoot, 'market.jsonl'), ' ');
    const changedBytes = await verifySourceEvidenceBundleBatch([observation], options);
    assert.equal(changedBytes.status, 'INVALID');
    assert.ok(changedBytes.errors.some(error => /bytes or SHA-256/.test(error)));

    const market = groups[1].records;
    await fs.writeFile(path.join(evidenceRoot, 'market.jsonl'), Buffer.from(market.map(canonicalEvidenceJson).join('\n') + '\n'));
    const malformedCountManifest = structuredClone(bundle.manifest);
    malformedCountManifest.artifacts[1].recordCount += 1;
    const manifestBytes = Buffer.from(`${canonicalEvidenceJson(malformedCountManifest)}\n`);
    await fs.writeFile(path.join(evidenceRoot, 'manifest.json'), manifestBytes);
    const changedCount = await verifySourceEvidenceBundleBatch([observation], {
      ...options, trustedManifestSha256: sha256(manifestBytes),
    });
    assert.equal(changedCount.status, 'INVALID');
    assert.ok(changedCount.errors.some(error => /record count does not match/.test(error)));
    assert.equal(market.length, malformedCountManifest.artifacts[1].recordCount - 1);
  });
});
