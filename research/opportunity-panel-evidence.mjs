import {createHash} from 'node:crypto';

export const OPPORTUNITY_COVERAGE_SCOPES = Object.freeze([
  'historical-universe',
  'delisted-outcomes',
  'corporate-actions',
  'outcome-completeness',
]);

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

export function strictEvidenceTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`), result = Date.parse(value);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === value.slice(0, 10) ? result : NaN;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function sha256EvidenceRecord(record) {
  return createHash('sha256').update(canonical(record)).digest('hex');
}

export function opportunityCoverageSourceLineage(row) {
  return [
    {role: 'historical_membership', source: row?.securityMaster?.membershipEvidence?.source},
    ...(Array.isArray(row?.coverage?.attestations) ? row.coverage.attestations.map(attestation => ({role: `coverage:${attestation?.scope ?? 'unknown'}`, source: attestation?.source})) : []),
  ];
}

export function validateOpportunityPanelEvidence(row, {cutoff = Date.now()} = {}) {
  const errors = [];
  const asOf = strictEvidenceTimestamp(row?.asOf);
  // Raw signal rows carry the price record; immutable training rows carry the
  // already-validated entry and observation dates under outcome.
  const entryAt = strictEvidenceTimestamp(row?.prices?.entry?.at ?? row?.outcome?.entryAt);
  const priceObservedThrough = strictEvidenceTimestamp(row?.prices?.observedUntil ?? row?.outcome?.observedAt);
  const benchmarkAvailableAt = strictEvidenceTimestamp(row?.benchmark?.availableAt);
  const observedThrough = Math.max(priceObservedThrough, benchmarkAvailableAt);
  const cutoffAt = typeof cutoff === 'number' ? cutoff : strictEvidenceTimestamp(cutoff);
  const security = row?.securityMaster;
  const membership = security?.membershipEvidence;
  const record = membership?.record;
  const membershipAvailableAt = strictEvidenceTimestamp(membership?.availableAt);

  if (!nonempty(membership?.source) || !nonempty(membership?.evidenceRef)
    || !Number.isFinite(membershipAvailableAt) || membershipAvailableAt > asOf) {
    errors.push('A dated historical-membership source record available by asOf is required');
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || !validHash(membership?.recordSha256) || sha256EvidenceRecord(record) !== membership.recordSha256.toLowerCase()) {
    errors.push('Historical-membership record must have a matching canonical SHA-256');
  }
  if (record && (record.asOf !== row?.asOf
    || record.securityId !== security?.securityId
    || record.shareClassId !== security?.securityId
    || record.symbol !== row?.symbol
    || record.securityType !== security?.securityType
    || record.securityType !== 'us-common-equity'
    || record.status !== 'listed'
    || !nonempty(record.exchange)
    || !Number.isFinite(strictEvidenceTimestamp(record.validFrom))
    || strictEvidenceTimestamp(record.validFrom) > asOf
    || (record.validTo !== null && (!Number.isFinite(strictEvidenceTimestamp(record.validTo)) || strictEvidenceTimestamp(record.validTo) <= asOf)))) {
    errors.push('Historical-membership record must prove this U.S. common share class was listed at the exact signal date');
  }
  if (security?.listedAtAsOf !== true || security?.securityType !== 'us-common-equity') errors.push('A verified listed U.S. common share class is required');

  const attestations = row?.coverage?.attestations;
  if (!Array.isArray(attestations)) {
    errors.push('Artifact-linked historical universe and outcome completeness attestations are required');
    return errors;
  }
  const byScope = new Map();
  for (const attestation of attestations) {
    const scope = attestation?.scope;
    byScope.set(scope, [...(byScope.get(scope) ?? []), attestation]);
  }
  for (const scope of OPPORTUNITY_COVERAGE_SCOPES) {
    const matches = byScope.get(scope) ?? [];
    if (matches.length !== 1) {
      errors.push(`Exactly one audited ${scope} coverage attestation is required`);
      continue;
    }
    const attestation = matches[0];
    const coverageStart = strictEvidenceTimestamp(attestation.coverageStart);
    const coverageEnd = strictEvidenceTimestamp(attestation.coverageEnd);
    const artifactAvailableAt = strictEvidenceTimestamp(attestation.sourceArtifactAvailableAt);
    const reviewAt = strictEvidenceTimestamp(attestation.review?.reviewedAt);
    const expected = attestation.expectedRecords, verified = attestation.verifiedRecords;
    const universeScope = scope === 'historical-universe';
    const evidenceValid = nonempty(attestation.source) && nonempty(attestation.evidenceRef)
      && validHash(attestation.sourceArtifactSha256) && validHash(attestation.auditReportSha256)
      && Number.isFinite(artifactAvailableAt) && artifactAvailableAt <= cutoffAt
      && Number.isInteger(expected) && expected > 0 && Number.isInteger(verified) && verified === expected
      && Number.isFinite(coverageStart) && Number.isFinite(coverageEnd) && coverageStart <= coverageEnd
      && attestation.review?.status === 'approved' && nonempty(attestation.review.reviewer)
      && nonempty(attestation.review.evidence) && Number.isFinite(reviewAt) && reviewAt <= cutoffAt;
    if (!evidenceValid) errors.push(`${scope} coverage requires pinned source/audit hashes, complete counts, and a dated approved review`);
    if (universeScope) {
      if (attestation.coverageAsOf !== row?.asOf || coverageStart !== asOf || coverageEnd !== asOf
        || attestation.includesLaterDelisted !== true || artifactAvailableAt > asOf) {
        errors.push('Historical-universe evidence must be a complete as-of listing snapshot available by the signal date and include later-delisted securities');
      }
      if (membership?.sourceArtifactSha256 !== attestation.sourceArtifactSha256
        || membership?.auditReportSha256 !== attestation.auditReportSha256) {
        errors.push('Share-class membership record is not bound to the audited historical-universe artifact');
      }
    } else if (!Number.isFinite(entryAt) || !Number.isFinite(observedThrough)
      || coverageStart > entryAt || coverageEnd < observedThrough || artifactAvailableAt < coverageEnd
      || artifactAvailableAt > cutoffAt || reviewAt < Math.max(coverageEnd, artifactAvailableAt)) {
      errors.push(`${scope} coverage must span the executable outcome window and be audited after its end`);
    }
  }
  for (const scope of byScope.keys()) if (!OPPORTUNITY_COVERAGE_SCOPES.includes(scope)) errors.push(`Unsupported coverage attestation scope: ${String(scope)}`);
  return errors;
}
