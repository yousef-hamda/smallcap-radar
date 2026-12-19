const figiPattern = /^[A-Z]{2}G[A-Z0-9]{8}\d$/;
const trimLegalSuffixes = (value) => String(value || '').toUpperCase().replaceAll('&', ' AND ').replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).filter((word) => !new Set(['INC', 'INCORPORATED', 'CORP', 'CORPORATION', 'LLC', 'LTD', 'LIMITED', 'PLC', 'LP', 'COMPANY', 'CO', 'SA', 'AG', 'NV']).has(word)).join(' ');

export function commonTickerJobs(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (row.securityType !== 'common') continue;
    if (!grouped.has(row.symbol)) grouped.set(row.symbol, []);
    grouped.get(row.symbol).push(row);
  }
  return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([ticker, candidates]) => {
      const ciks = [...new Set(candidates.map((row) => row.matchStatus === 'unique' && row.matchMethod === 'exact_alias' ? row.cik : null))];
      const issuerNames = [...new Set(candidates.map((row) => row.matchStatus === 'unique' && row.matchMethod === 'exact_alias' ? trimLegalSuffixes(row.issuerName) : '').filter(Boolean))];
      const sourceIdentityStatus = ciks.length === 1 && ciks[0] != null && issuerNames.length === 1 ? 'unique_exact_issuer' : 'source_identity_unresolved';
      return {ticker, rows: candidates, issuerNames, sourceIdentityStatus, request: {idType: 'TICKER', idValue: ticker, exchCode: 'US'}};
    });
}

export function resolveOpenFigiResult(job, result) {
  if (job.sourceIdentityStatus !== 'unique_exact_issuer') return {ticker: job.ticker, status: 'source_identity_unresolved', securityId: null, candidateIds: []};
  if (!result || result.error) return {ticker: job.ticker, status: 'provider_error', securityId: null, candidateIds: []};
  const data = Array.isArray(result.data) ? result.data : [];
  const common = data.filter((item) => item.marketSector === 'Equity' && item.securityType === 'Common Stock');
  const exactTicker = common.filter((item) => String(item.ticker || '').toUpperCase() === job.ticker.toUpperCase());
  const normalizedCandidateIds = [...new Set(exactTicker.map((item) => item.shareClassFIGI).filter((value) => figiPattern.test(String(value))))].sort();
  const base = {ticker: job.ticker, candidateIds: normalizedCandidateIds, exactCommonCandidateCount: exactTicker.length};
  if (!exactTicker.length) return {...base, status: data.length ? 'no_exact_common_stock_match' : 'no_provider_match', securityId: null};
  if (exactTicker.length !== 1 || normalizedCandidateIds.length !== 1) return {...base, status: 'multiple_figi_candidates', securityId: null};
  const candidate = exactTicker[0];
  if (trimLegalSuffixes(candidate.name) !== job.issuerNames[0]) return {...base, status: 'issuer_name_mismatch', securityId: null};
  const compositeFIGI = figiPattern.test(String(candidate.compositeFIGI)) ? candidate.compositeFIGI : null;
  const venueFIGI = figiPattern.test(String(candidate.figi)) ? candidate.figi : null;
  return {
    ...base,
    status: 'matched_exact_ticker_and_issuer_name',
    securityId: normalizedCandidateIds[0],
    securityIdScope: 'share-class-figi',
    compositeFIGI,
    venueFIGI,
  };
}

export function sanitizeOpenFigiBatch(jobs, results) {
  if (!Array.isArray(jobs) || !Array.isArray(results) || jobs.length !== results.length) throw new Error('OpenFIGI result count does not match request jobs.');
  return jobs.map((job, index) => resolveOpenFigiResult(job, results[index]));
}
