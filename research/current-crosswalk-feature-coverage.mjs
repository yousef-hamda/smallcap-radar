const metricNames = ['revenue', 'netIncome', 'operatingCashFlow', 'operatingCashFlowContinuingOperations', 'capitalExpenditure', 'capitalExpenditureContinuingOperations', 'cash', 'currentBorrowingComponent', 'noncurrentBorrowingComponent', 'sharesOutstanding'];

export function summarizeCurrentCrosswalk(rows, {listingAsOf, fundamentalsAsOf} = {}) {
  const commonListings = rows.filter((row) => row.securityType === 'common');
  const uniqueMatches = commonListings.filter((row) => row.matchStatus === 'unique');
  const exactMatches = uniqueMatches.filter((row) => row.matchMethod === 'exact_alias');
  const normalizedMatches = uniqueMatches.filter((row) => row.matchMethod === 'normalized_punctuation');
  if (exactMatches.length + normalizedMatches.length !== uniqueMatches.length) throw new Error('A unique CIK match has an unknown join method.');
  if (normalizedMatches.some((row) => row.issuerMetrics != null)) throw new Error('A punctuation-normalized match cannot count as confirmed issuer coverage.');
  const exactCiks = new Set(exactMatches.map((row) => row.cik));
  const normalizedCiks = new Set(normalizedMatches.filter((row) => Number.isInteger(row.cik) && row.cik > 0).map((row) => row.cik));
  const issuers = new Map();
  for (const row of exactMatches) {
    if (!Number.isInteger(row.cik) || row.cik <= 0) throw new Error('Exact common listing match is missing a positive CIK.');
    const profile = row.issuerMetrics == null ? null : {asOf: row.issuerProfileAsOf, metrics: row.issuerMetrics};
    if (row.issuerMetrics != null && row.issuerProfileAsOf !== fundamentalsAsOf) throw new Error(`Unexpected profile cutoff for CIK ${row.cik}.`);
    const previous = issuers.get(row.cik);
    if (previous && JSON.stringify(previous.profile) !== JSON.stringify(profile) && previous.profile !== null && profile !== null) throw new Error(`Conflicting issuer profile attachments for CIK ${row.cik}.`);
    issuers.set(row.cik, {profile: previous?.profile ?? profile, listingRows: (previous?.listingRows || 0) + 1});
  }
  const withProfiles = [...issuers.values()].filter((issuer) => issuer.profile !== null);
  const metrics = Object.fromEntries(metricNames.map((name) => {
    const statuses = withProfiles.map((issuer) => issuer.profile.metrics?.[name]?.status || 'missing');
    return [name, {
      available: statuses.filter((status) => status === 'available').length,
      conflict: statuses.filter((status) => status === 'conflict').length,
      missing: statuses.filter((status) => status !== 'available' && status !== 'conflict').length,
      denominatorWithProfile: withProfiles.length,
      denominatorAllExactMappedCommonIssuers: issuers.size,
    }];
  }));
  return {
    schemaVersion: 'current-crosswalk-feature-coverage-v1',
    listingAsOf,
    fundamentalsAsOf,
    counts: {
      commonListingRows: commonListings.length,
      commonRowsWithExactCik: exactMatches.length,
      commonRowsWithNormalizedMatchUnderReview: normalizedMatches.length,
      uniqueNormalizedCikCandidatesUnderReview: normalizedCiks.size,
      normalizedOnlyCikCandidatesUnderReview: [...normalizedCiks].filter((cik) => !exactCiks.has(cik)).length,
      commonRowsWithAmbiguousCik: commonListings.filter((row) => row.matchStatus === 'ambiguous').length,
      commonRowsUnmapped: commonListings.filter((row) => row.matchStatus === 'unmapped').length,
      commonRowsWithoutExactCik: commonListings.length - exactMatches.length,
      uniqueExactMappedCommonIssuers: issuers.size,
      uniqueExactMappedCommonIssuersWithProfile: withProfiles.length,
      uniqueExactMappedCommonIssuersWithoutProfile: issuers.size - withProfiles.length,
      exactIssuersWithMultipleCommonClasses: [...issuers.values()].filter((issuer) => issuer.listingRows > 1).length,
    },
    metricCoverage: metrics,
    interpretation: 'Issuer-level SEC tag coverage among current common listings with exact alias-to-CIK matches only. Punctuation-normalized candidates are separately counted as manual review and excluded from confirmed coverage. Each confirmed CIK counts once. This is not share-class valuation, predictive feature coverage, or return evidence.',
  };
}
