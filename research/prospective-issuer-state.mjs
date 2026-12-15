import {resolveSecPitIssuerStateFromEvent, SEC_PIT_METRIC_IDS} from './sec-pit-feature-state.mjs';

const DAY_MS = 86_400_000;
export const PROSPECTIVE_ISSUER_MAX_AGE_DAYS = Object.freeze(Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, 183])));

function utc(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) throw new TypeError(`${label} must be an explicit UTC timestamp`);
  const at = Date.parse(value);
  const fraction = value.match(/\.(\d{1,3})Z$/)?.[1];
  const normalized = fraction ? value.replace(/\.\d{1,3}Z$/, `.${fraction.padEnd(3, '0')}Z`) : value.replace(/Z$/, '.000Z');
  if (!Number.isFinite(at) || new Date(at).toISOString() !== normalized) throw new TypeError(`${label} must be a real UTC timestamp`);
  return at;
}

export function selectLatestIssuerEvents(events, decisionAsOf) {
  const cutoff = utc(decisionAsOf, 'decisionAsOf');
  const latest = new Map();
  let priorCik = 0, priorAt = -Infinity;
  for (const event of events) {
    if (event?.schemaVersion !== 'sec-pit-issuer-feature-state-v1' || !Number.isSafeInteger(event.cik) || event.cik <= 0) throw new Error('SEC issuer event has an invalid schema or CIK');
    const at = utc(event.asOf, 'event.asOf');
    if (event.cik < priorCik || (event.cik === priorCik && at <= priorAt)) throw new Error('SEC issuer events must be strictly ordered by CIK and event time');
    if (event.cik !== priorCik) priorCik = event.cik;
    priorAt = at;
    if (at <= cutoff) latest.set(event.cik, event);
  }
  return latest;
}

export function buildProspectiveIssuerState(listings, selectedEvents, {decisionAsOf, sourceHashes, rightsStatus = 'review_required_before_training_or_redistribution'} = {}) {
  utc(decisionAsOf, 'decisionAsOf');
  if (!Array.isArray(listings) || !(selectedEvents instanceof Map) || !sourceHashes || typeof sourceHashes.crosswalk !== 'string' || typeof sourceHashes.issuerEvents !== 'string') throw new TypeError('Verified listing rows, selected issuer events, and input hashes are required');
  const rows = listings.map(listing => {
    if (listing?.schemaVersion !== 'current-listing-crosswalk-v1' || typeof listing.symbol !== 'string' || !listing.symbol) throw new Error('Invalid current listing row');
    const reason = listing.testIssue ? 'test_issue' : listing.etf ? 'fund' : listing.securityType !== 'common' ? 'non_common_or_unclassified' : listing.matchStatus !== 'unique' ? `cik_${listing.matchStatus}` : listing.matchMethod !== 'exact_alias' ? 'manual_review_mapping' : !Number.isSafeInteger(listing.cik) || listing.cik <= 0 ? 'invalid_cik' : null;
    let issuerState = null;
    if (!reason) {
      const selected = selectedEvents.get(listing.cik) ?? null;
      const resolved = resolveSecPitIssuerStateFromEvent(selected, listing.cik, decisionAsOf, PROSPECTIVE_ISSUER_MAX_AGE_DAYS);
      issuerState = {
        issuerId: String(listing.cik),
        issuerScope: 'issuer_not_share_class',
        sourceStateAsOf: resolved.sourceStateAsOf,
        metrics: Object.fromEntries(Object.entries(resolved.metrics).map(([metric, value]) => [metric, {...value, freshnessStatus: value.freshnessStatus ?? value.status}])),
      };
    }
    return {
      schemaVersion: 'current-listing-prospective-issuer-state-v1',
      decisionAsOf,
      listing: {
        symbol: listing.symbol,
        exchange: listing.exchange,
        securityName: listing.securityName,
        securityType: listing.securityType,
        listingSource: listing.source,
        listingSourceRetrievedAt: listing.exchangeSourceRetrievedAt,
        listingSourceFileCreationTime: listing.exchangeFileCreationTime,
        secMappingRetrievedAt: listing.secMappingRetrievedAt,
        sourceRowHash: listing.sourceRowHash,
        matchStatus: listing.matchStatus,
        matchMethod: listing.matchMethod,
        cik: reason ? null : listing.cik,
      },
      issuerState,
      eligibility: reason ? `withheld_${reason}` : issuerState.sourceStateAsOf ? 'issuer_state_attached' : 'no_prior_sec_state',
      trainingEligible: false,
      trainingBlockers: ['prospective current-listing snapshot only', 'security identifier is not a verified permanent share-class ID', 'exchange-data rights review required', 'issuer facts are not share-class facts', 'no security-level prices, terminal proceeds, or labels'],
    };
  });
  const eligible = rows.filter(row => row.issuerState);
  const metrics = Object.fromEntries(SEC_PIT_METRIC_IDS.map(metric => [metric, Object.fromEntries(['current', 'stale', 'missing', 'conflict'].map(status => [status, eligible.filter(row => row.issuerState.metrics[metric].freshnessStatus === status).length]))]));
  return {
    schemaVersion: 'current-listing-prospective-issuer-state-v1',
    decisionAsOf,
    inputHashes: sourceHashes,
    rightsStatus,
    status: 'PROSPECTIVE_RESEARCH_ONLY_NOT_TRAINING_ELIGIBLE',
    trainingEligible: false,
    scope: 'Issuer CIK facts attached to a dated current listing snapshot only. This does not establish historical membership, permanent share-class identity, stock-level valuation, or return labels.',
    counts: {
      listings: rows.length,
      issuerRowsWithPriorState: rows.filter(row => row.issuerState?.sourceStateAsOf).length,
      exactCommonRows: rows.filter(row => row.eligibility === 'issuer_state_attached' || row.eligibility === 'no_prior_sec_state').length,
      noPriorSecState: rows.filter(row => row.eligibility === 'no_prior_sec_state').length,
      withheld: rows.filter(row => row.issuerState === null).length,
      multipleListingsPerCik: [...new Set(eligible.map(row => row.issuerState.issuerId))].filter(cik => eligible.filter(row => row.issuerState.issuerId === cik).length > 1).length,
    },
    freshnessCounts: metrics,
    rows,
  };
}

export {DAY_MS};
