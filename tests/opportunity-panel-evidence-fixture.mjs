import {sha256EvidenceRecord} from '../research/opportunity-panel-evidence.mjs';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const hash = value => sha256EvidenceRecord(value);
export async function ensureSyntheticRightsSnapshot() {
  const fixturePath = path.resolve('tests/fixtures/source-rights/synthetic-terms.txt');
  const targetRoot = path.resolve('.local-data/research/source-rights');
  const testRoot = path.join(targetRoot, 'test-fixtures');
  const targetPath = path.join(testRoot, 'synthetic-terms.txt');
  const bytes = await fs.readFile(fixturePath);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== '20be0914c5832b7ed77326b61a4056a390db3fd2f4152ff97876b72d9e847ac0') throw new Error('Synthetic rights snapshot fixture hash mismatch');
  await fs.mkdir(testRoot, {recursive:true,mode:0o700});
  try { await fs.writeFile(targetPath, bytes, {flag:'wx',mode:0o600}); }
  catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const existing = await fs.readFile(targetPath);
    if (!existing.equals(bytes)) throw new Error('Existing synthetic rights snapshot does not match its pinned fixture bytes');
  }
  await fs.chmod(targetPath, 0o600);
  return targetRoot;
}
export const PANEL_EVIDENCE_SOURCES = Object.freeze({
  membership: 'Synthetic historical membership source',
  universeAudit: 'Synthetic historical universe coverage audit',
  delistedAudit: 'Synthetic delisted outcome coverage audit',
  actionsAudit: 'Synthetic corporate-action coverage audit',
  outcomeAudit: 'Synthetic outcome coverage audit',
});

export function syntheticOpportunityPanelEvidence({securityId, symbol, asOf, entryAt, observedUntil}) {
  const universe = {asOf, universe: 'synthetic-us-common-universe'};
  const sourceArtifactSha256 = hash(universe);
  const auditReportSha256 = hash({sourceArtifactSha256, scope: 'historical-universe-audit'});
  const record = {
    asOf,
    securityId,
    shareClassId: securityId,
    symbol,
    exchange: 'NYSE',
    securityType: 'us-common-equity',
    status: 'listed',
    validFrom: '1900-01-01',
    validTo: null,
  };
  const membershipEvidence = {
    source: PANEL_EVIDENCE_SOURCES.membership,
    evidenceRef: `fixture://membership/${securityId}/${asOf}`,
    availableAt: asOf,
    record,
    recordSha256: hash(record),
    sourceArtifactSha256,
    auditReportSha256,
  };
  const scopes = [
    ['historical-universe', PANEL_EVIDENCE_SOURCES.universeAudit, asOf, asOf, asOf, true],
    ['delisted-outcomes', PANEL_EVIDENCE_SOURCES.delistedAudit, entryAt, observedUntil, observedUntil],
    ['corporate-actions', PANEL_EVIDENCE_SOURCES.actionsAudit, entryAt, observedUntil, observedUntil],
    ['outcome-completeness', PANEL_EVIDENCE_SOURCES.outcomeAudit, entryAt, observedUntil, observedUntil],
  ];
  const attestations = scopes.map(([scope, source, coverageStart, coverageEnd, availableAt, includesLaterDelisted]) => {
    const sourceHash = scope === 'historical-universe' ? sourceArtifactSha256 : hash({scope, coverageStart, coverageEnd});
    const auditHash = scope === 'historical-universe' ? auditReportSha256 : hash({scope, sourceHash, audit: true});
    return {
      scope,
      source,
      evidenceRef: `fixture://coverage/${scope}/${asOf}`,
      sourceArtifactSha256: sourceHash,
      auditReportSha256: auditHash,
      sourceArtifactAvailableAt: availableAt,
      coverageStart,
      coverageEnd,
      ...(scope === 'historical-universe' ? {coverageAsOf: asOf, includesLaterDelisted} : {}),
      expectedRecords: 1,
      verifiedRecords: 1,
      review: {
        status: 'approved',
        reviewer: 'Synthetic test reviewer',
        reviewedAt: availableAt,
        evidence: 'Synthetic fixture only; not external source validation',
      },
    };
  });
  return {
    membershipEvidence,
    coverage: {
      membershipAsOf: asOf,
      delistedIncluded: true,
      corporateActionsComplete: true,
      outcomesComplete: true,
      attestations,
    },
  };
}

export function refreshSyntheticOpportunityPanelEvidence(row) {
  const priceObserved = Date.parse(row.prices.observedUntil);
  const benchmarkObserved = Date.parse(row.benchmark.availableAt);
  const evidence = syntheticOpportunityPanelEvidence({
    securityId: row.securityMaster.securityId,
    symbol: row.symbol,
    asOf: row.asOf,
    entryAt: row.prices.entry.at,
    observedUntil: new Date(Math.max(priceObserved, benchmarkObserved)).toISOString().slice(0, 10),
  });
  row.securityMaster.membershipEvidence = evidence.membershipEvidence;
  row.coverage = evidence.coverage;
  return row;
}
