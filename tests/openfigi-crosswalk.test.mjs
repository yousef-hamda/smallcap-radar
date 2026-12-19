import test from 'node:test';
import assert from 'node:assert/strict';
import {commonTickerJobs, sanitizeOpenFigiBatch} from '../research/openfigi-crosswalk.mjs';

const row = (symbol, extra = {}) => ({symbol, exchange: 'Nasdaq', source: 'nasdaqlisted.txt', securityType: 'common', matchStatus: 'unique', matchMethod: 'exact_alias', cik: 100, issuerName: 'Example Inc.', ...extra});
const result = (extra = {}) => ({data: [{figi: 'BBG000B9XRY4', compositeFIGI: 'BBG000B9XRY4', shareClassFIGI: 'BBG001S5N8V8', ticker: 'AAA', name: 'EXAMPLE INC', exchCode: 'US', securityType: 'Common Stock', marketSector: 'Equity', ...extra}]});

test('OpenFIGI jobs deduplicate by exact symbol and fail closed on conflicting source issuer identity', () => {
  const jobs = commonTickerJobs([row('AAA'), row('AAA', {source: 'otherlisted.txt'}), row('BBB', {matchMethod: 'normalized_punctuation'})]);
  assert.equal(jobs.length, 2);
  assert.equal(jobs.find((job) => job.ticker === 'AAA').sourceIdentityStatus, 'unique_exact_issuer');
  assert.equal(jobs.find((job) => job.ticker === 'BBB').sourceIdentityStatus, 'source_identity_unresolved');
});

test('OpenFIGI attaches only one exact-ticker common-equity FIGI with matching issuer name', () => {
  const job = commonTickerJobs([row('AAA')])[0];
  assert.deepEqual(sanitizeOpenFigiBatch([job], [result()]), [{ticker: 'AAA', candidateIds: ['BBG001S5N8V8'], exactCommonCandidateCount: 1, status: 'matched_exact_ticker_and_issuer_name', securityId: 'BBG001S5N8V8', securityIdScope: 'share-class-figi', compositeFIGI: 'BBG000B9XRY4', venueFIGI: 'BBG000B9XRY4'}]);
});

test('OpenFIGI leaves unmatched, wrong-name and multiple candidate identifiers unresolved', () => {
  const job = commonTickerJobs([row('AAA')])[0];
  assert.equal(sanitizeOpenFigiBatch([job], [{warning: 'No identifier found.'}])[0].status, 'no_provider_match');
  assert.equal(sanitizeOpenFigiBatch([job], [result({name: 'OTHER COMPANY'})])[0].status, 'issuer_name_mismatch');
  const duplicated = result(); duplicated.data.push({...duplicated.data[0], shareClassFIGI: 'BBG001S5N8V9'});
  assert.equal(sanitizeOpenFigiBatch([job], [duplicated])[0].status, 'multiple_figi_candidates');
  assert.equal(sanitizeOpenFigiBatch([job], [result({securityType: 'Preferred Stock'})])[0].status, 'no_exact_common_stock_match');
});

test('OpenFIGI sanitizer preserves the number and ordering of submitted mapping jobs', () => {
  const jobs = commonTickerJobs([row('AAA'), row('BBB')]);
  assert.throws(() => sanitizeOpenFigiBatch(jobs, [result()]), /count does not match/);
});
