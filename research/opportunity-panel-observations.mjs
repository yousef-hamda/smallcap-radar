/** Replay full Opportunity observations from the authenticated compact panel and
 * its separately verified row-trace sidecar stored in the panel database.
 *
 * This is an incremental migration seam: callers may retain a reference array
 * for split/diagnostic parity while source-evidence joins consume replayable
 * SQLite rows. It does not establish source authenticity or rights.
 */
export async function* replayOpportunityObservationsFromStore({store, expectedRowCount, batchRows = 256} = {}) {
  if (!store || typeof store.replayRows !== 'function' || typeof store.getRowSidecar !== 'function'
      || typeof store.aggregateCounts !== 'function') {
    throw new TypeError('a replayable Opportunity panel store with row-sidecar access is required');
  }
  if (!Number.isSafeInteger(expectedRowCount) || expectedRowCount < 0) {
    throw new TypeError('expectedRowCount must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(batchRows) || batchRows < 1 || batchRows > 4096) {
    throw new TypeError('batchRows must be from 1 to 4096');
  }
  const initial = store.aggregateCounts();
  if (initial.rows !== expectedRowCount) {
    throw new Error(`panel store contains ${initial.rows} rows; expected ${expectedRowCount}`);
  }
  const initialVersion = store.partitionMetadata?.version ?? null;
  let nextIndex = 0;
  for await (const entry of store.replayRows({batchRows})) {
    if (entry.index !== nextIndex) {
      throw new Error(`panel replay expected row ${nextIndex}; received ${entry.index}`);
    }
    const row = entry.row;
    const trace = store.getRowSidecar('row-trace', entry.index);
    const fields = trace?.fields;
    if (!row || !fields || typeof fields !== 'object'
        || !Array.isArray(fields.sourceEvidenceBindings)
        || !fields.dataRights || typeof fields.dataRights !== 'object'
        || !fields.factorAudit || typeof fields.factorAudit !== 'object'
        || fields.securityId !== row.securityMaster?.securityId
        || fields.issuerId !== row.securityMaster?.issuerId
        || fields.issuerId !== row.firmId
        || fields.asOf !== row.asOf) {
      throw new Error(`verified row-trace sidecar does not bind panel row ${entry.index}`);
    }
    yield {
      ...row,
      dataRights: fields.dataRights,
      factorAudit: fields.factorAudit,
      sourceEvidenceBindings: fields.sourceEvidenceBindings,
    };
    nextIndex += 1;
  }
  if (nextIndex !== expectedRowCount) {
    throw new Error(`panel replay returned ${nextIndex} rows; expected ${expectedRowCount}`);
  }
  if (store.partitionMetadata?.version !== initialVersion) {
    throw new Error('panel store changed during source-evidence observation replay');
  }
  const final = store.aggregateCounts();
  if (final.rows !== expectedRowCount || final.sha256 !== initial.sha256) {
    throw new Error('panel store identity changed during source-evidence observation replay');
  }
}

function createEvidenceAggregate() {
  return {
    rightsReviewsBySource: new Map(),
    rightsReviewConflicts: [],
    coverageByAsOf: new Map(),
    conflictingCoverageCohorts: new Set(),
    rows: 0,
  };
}

function aggregateEvidenceObservation(row, aggregate) {
  for (const attestation of row.coverage?.attestations ?? []) {
    const cohortKey = `${row.asOf}:${attestation.scope}`;
    const signature = JSON.stringify({
      source: attestation.source,
      sourceArtifactSha256: attestation.sourceArtifactSha256,
      auditReportSha256: attestation.auditReportSha256,
      coverageStart: attestation.coverageStart,
      coverageEnd: attestation.coverageEnd,
      expectedRecords: attestation.expectedRecords,
      verifiedRecords: attestation.verifiedRecords,
    });
    const prior = aggregate.coverageByAsOf.get(cohortKey);
    if (prior !== undefined && prior !== signature) aggregate.conflictingCoverageCohorts.add(cohortKey);
    else if (prior === undefined) aggregate.coverageByAsOf.set(cohortKey, signature);
  }
  for (const review of row.dataRights?.sourceReviews ?? []) {
    const source = typeof review?.source === 'string' ? review.source.trim() : '';
    if (!source) continue;
    const signature = JSON.stringify({
      license: review.license,
      url: review.licenseEvidence?.url,
      snapshotRef: review.licenseEvidence?.snapshotRef,
      snapshotSha256: review.licenseEvidence?.snapshotSha256,
      capturedAt: review.licenseEvidence?.capturedAt,
    });
    const existing = aggregate.rightsReviewsBySource.get(source);
    if (existing && existing.signature !== signature) {
      existing.conflicted = true;
      aggregate.rightsReviewConflicts.push(`source ${source}: license evidence differs across rows in the training panel`);
    } else if (!existing) aggregate.rightsReviewsBySource.set(source, {signature, review});
  }
  aggregate.rows += 1;
}

/** Aggregate cross-row evidence state from the same verified SQLite snapshot
 * used by pre-fit validation. Maps retain only distinct source/cohort keys;
 * no full observation collection is materialized.
 */
export async function aggregateOpportunityEvidenceFromStore({store, expectedRowCount, batchRows = 256} = {}) {
  const aggregate = createEvidenceAggregate();
  for await (const row of replayOpportunityObservationsFromStore({store, expectedRowCount, batchRows})) {
    aggregateEvidenceObservation(row, aggregate);
  }
  if (aggregate.rows !== expectedRowCount) {
    throw new Error(`evidence aggregation replay returned ${aggregate.rows} rows; expected ${expectedRowCount}`);
  }
  return aggregate;
}
