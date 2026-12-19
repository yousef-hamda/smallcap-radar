const listingKey = (row) => {
  if (!row.source || !row.exchange || !row.symbol) throw new Error('Listing row lacks source, exchange, or exact symbol.');
  return [row.source, row.exchange, row.symbol].join('\0');
};

export function buildProspectiveListingHistory(captures) {
  if (!Array.isArray(captures) || captures.length === 0) throw new Error('At least one verified listing capture is required.');
  const ordered = [...captures].sort((a, b) => Date.parse(a.generatedAt) - Date.parse(b.generatedAt));
  for (let i = 0; i < ordered.length; i++) {
    if (!Number.isFinite(Date.parse(ordered[i].generatedAt))) throw new Error('Every capture requires a valid generatedAt timestamp.');
    if (i > 0 && Date.parse(ordered[i].generatedAt) <= Date.parse(ordered[i - 1].generatedAt)) throw new Error('Capture times must be unique and strictly increasing.');
  }
  const observations = [];
  const transitions = [];
  let previous = null;
  for (const capture of ordered) {
    if (!Array.isArray(capture.rows)) throw new Error('Every capture requires a rows array.');
    const currentByKey = new Map();
    for (const row of capture.rows) {
      const key = listingKey(row);
      if (!currentByKey.has(key)) currentByKey.set(key, []);
      currentByKey.get(key).push(row);
    }
    for (const [key, rows] of currentByKey) {
      for (const row of rows) {
        const priorRows = previous?.get(key) || [];
        let observedChange = previous ? 'newly_observed_since_previous_capture' : 'baseline_observation';
        if (rows.length > 1 || priorRows.length > 1) observedChange = 'listing_key_collision';
        else if (priorRows.length === 1) {
          const prior = priorRows[0];
          const priorMapped = Number.isInteger(prior.cik) && prior.cik > 0;
          const currentMapped = Number.isInteger(row.cik) && row.cik > 0;
          if (priorMapped && currentMapped && prior.cik !== row.cik) observedChange = 'issuer_mapping_changed';
          else if (priorMapped !== currentMapped) observedChange = 'issuer_mapping_availability_changed';
          else if (prior.matchStatus !== row.matchStatus || prior.matchMethod !== row.matchMethod) observedChange = 'issuer_mapping_status_changed';
          else if (prior.securityName !== row.securityName || prior.securityType !== row.securityType || JSON.stringify(prior.aliases) !== JSON.stringify(row.aliases)) observedChange = 'listing_description_or_alias_changed';
          else observedChange = 'same_listing_key_observed_again';
        }
        observations.push({
          captureId: capture.captureId,
          captureRetrievedAt: capture.generatedAt,
          sourceRetrievedAt: row.exchangeSourceRetrievedAt,
          exchangeFileCreationTime: row.exchangeFileCreationTime,
          source: row.source,
          exchange: row.exchange,
          symbol: row.symbol,
          aliases: row.aliases,
          securityName: row.securityName,
          securityType: row.securityType,
          cik: row.cik,
          matchStatus: row.matchStatus,
          matchMethod: row.matchMethod,
          sourceRowHash: row.sourceRowHash,
          observedChange,
          listingState: 'present_in_source_snapshot',
          securityIdentityStatus: 'issuer_cik_or_symbol_key_is_not_permanent_security_identity',
        });
      }
    }
    if (previous) for (const [key, priorRows] of previous) {
      if (currentByKey.has(key)) continue;
      for (const prior of priorRows) transitions.push({
        fromCaptureId: prior.__captureId,
        checkedByCaptureId: capture.captureId,
        priorSourceRetrievedAt: prior.exchangeSourceRetrievedAt,
        priorExchangeFileCreationTime: prior.exchangeFileCreationTime,
        checkedAt: capture.generatedAt,
        source: prior.source,
        exchange: prior.exchange,
        symbol: prior.symbol,
        priorCik: prior.cik,
        event: 'not_observed_in_following_capture',
        terminalStatus: 'unknown',
        note: 'Absence from a later directory snapshot is not proof of delisting, termination, or shareholder payoff.',
      });
    }
    previous = new Map([...currentByKey].map(([key, rows]) => [key, rows.map((row) => ({...row, __captureId: capture.captureId}))]));
  }
  return {
    schemaVersion: 'prospective-listing-observation-history-v1',
    captureCount: ordered.length,
    captureIds: ordered.map((capture) => capture.captureId),
    observations,
    transitions,
    counts: {
      observedRows: observations.length,
      firstCaptureBaselineRows: observations.filter((row) => row.observedChange === 'baseline_observation').length,
      newlyObservedRows: observations.filter((row) => row.observedChange === 'newly_observed_since_previous_capture').length,
      mappingChanges: observations.filter((row) => row.observedChange === 'issuer_mapping_changed').length,
      mappingAvailabilityChanges: observations.filter((row) => row.observedChange === 'issuer_mapping_availability_changed').length,
      mappingStatusChanges: observations.filter((row) => row.observedChange === 'issuer_mapping_status_changed').length,
      descriptionChanges: observations.filter((row) => row.observedChange === 'listing_description_or_alias_changed').length,
      listingKeyCollisions: observations.filter((row) => row.observedChange === 'listing_key_collision').length,
      notObservedTransitions: transitions.length,
      confirmedDelistings: 0,
      resolvedTerminalPayoffs: 0,
    },
    scope: 'Prospective observations only. No historical membership is reconstructed; absence from a later snapshot is not a delisting; ticker/exchange keys and issuer CIK are not permanent security identifiers.',
    rightsStatus: 'upstream exchange-data rights review is required before model training or redistribution',
  };
}
