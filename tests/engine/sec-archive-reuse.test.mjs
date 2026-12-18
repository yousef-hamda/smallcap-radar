import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchSec8KItemIndex,fetchInsiderPurchases} from '../../.test-build/providers.mjs';
process.env.SEC_USER_AGENT??='SmallCapRadar/2.2 (contact: tests@example.com)';

test('archived 8-K and Form 4 documents are read again instead of downloaded again',async()=>{
 const cik=9999981,asOf='2026-09-30T12:00:00.000Z',original=globalThis.fetch;let requests=0;
 const payload={cik,filings:{recent:{form:['8-K','4'],accessionNumber:['0009999981-26-000001','0009999981-26-000002'],primaryDocument:['event.htm','f4.xml'],filingDate:['2026-09-20','2026-09-21']}}};
 const html='<html><body><p>Item 2.02 Results of Operations and Financial Condition.</p></body></html>';
 const xml=`<ownershipDocument><issuer><issuerCik>${cik}</issuerCik></issuer><reportingOwner><rptOwnerName>Officer</rptOwnerName></reportingOwner><nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionCoding><transactionCode>P</transactionCode></transactionCoding><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode><transactionDate><value>2026-09-19</value></transactionDate><transactionShares><value>10</value></transactionShares><transactionPricePerShare><value>2</value></transactionPricePerShare></nonDerivativeTransaction></ownershipDocument>`;
 globalThis.fetch=async url=>{requests++;return new Response(String(url).endsWith('.xml')?xml:html);};
 try{
  const first8K=await fetchSec8KItemIndex(payload,cik,asOf,asOf),firstForm4=await fetchInsiderPurchases(cik,asOf,payload);
  assert.equal(requests,2);
  const again8K=await fetchSec8KItemIndex(payload,cik,asOf,asOf),againForm4=await fetchInsiderPurchases(cik,asOf,payload);
  assert.equal(requests,2,'no second download of a filed accession');
  assert.deepEqual(again8K.items,first8K.items);assert.equal(againForm4.observedPurchaseValue,firstForm4.observedPurchaseValue);assert.equal(againForm4.coverage.state,firstForm4.coverage.state);
  assert(Date.parse(againForm4.observedPurchaseSources[0].retrievedAt)<=Date.parse(firstForm4.observedPurchaseSources[0].retrievedAt),'the archived copy keeps its own download time');
 }finally{globalThis.fetch=original;}
});
