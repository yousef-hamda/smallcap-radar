import test from 'node:test';
import assert from 'node:assert/strict';
import {historicalMarketData,HistoricalSessionsUnavailableError} from '../../.test-build/providers.mjs';

test('out-of-range bundled history with three no-data providers is terminal',async()=>{
 const original=globalThis.fetch;
 globalThis.fetch=async()=>new Response('',{status:404});
 try{
  await assert.rejects(historicalMarketData('MRVI','2035-01-02T00:00:00Z',3),error=>error instanceof HistoricalSessionsUnavailableError&&error.retryable===false);
 }finally{globalThis.fetch=original;}
});

test('mixed timeout and no-data responses stay retryable',async()=>{
 const original=globalThis.fetch;
 globalThis.fetch=async url=>String(url).includes('query1.finance.yahoo.com')
  ?Promise.reject(new Error('upstream timeout'))
  :String(url).includes('query2.finance.yahoo.com')||String(url).includes('cdn.cboe.com')
   ?new Response('',{status:404})
   :new Response(JSON.stringify({data:{tradesTable:{rows:[]}}}),{status:200,headers:{'content-type':'application/json'}});
 try{
  await assert.rejects(historicalMarketData('NOT-A-QUICK-SYMBOL','2035-01-02T00:00:00Z',3),error=>!(error instanceof HistoricalSessionsUnavailableError));
 }finally{globalThis.fetch=original;}
});

test('three successful empty provider responses stay retryable',async()=>{
 const original=globalThis.fetch;
 globalThis.fetch=async url=>new Response(JSON.stringify(
  String(url).includes('finance.yahoo.com')?{chart:{result:[],error:null}}:
  String(url).includes('cdn.cboe.com')?{data:[]}:{data:{tradesTable:{rows:[]}}}
 ),{status:200,headers:{'content-type':'application/json'}});
 try{
  await assert.rejects(historicalMarketData('NOT-A-QUICK-SYMBOL','2035-01-02T00:00:00Z',3),error=>!(error instanceof HistoricalSessionsUnavailableError));
 }finally{globalThis.fetch=original;}
});

test('a symbol unknown to Yahoo with an empty Nasdaq answer is not retried',async()=>{
 const original=globalThis.fetch;
 globalThis.fetch=async url=>String(url).includes('finance.yahoo.com')?new Response('',{status:404})
  :String(url).includes('cdn.cboe.com')?new Response('',{status:403})
  :new Response(JSON.stringify({data:{tradesTable:{rows:[]}}}),{status:200,headers:{'content-type':'application/json'}});
 try{await assert.rejects(historicalMarketData('NO-SUCH-LISTING','2035-01-02T00:00:00Z',3),error=>error instanceof HistoricalSessionsUnavailableError);}
 finally{globalThis.fetch=original;}
});

test('a failed Nasdaq description pauses later description requests instead of adding a wait to every profile',async()=>{
 const {observedNasdaqCompanyDescription,resetNasdaqProfilePause}=await import('../../.test-build/providers.mjs');
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async url=>{calls++;if(String(url).includes('/AAA/'))throw new Error('The operation was aborted due to timeout');return new Response(JSON.stringify({data:{CompanyDescription:{value:'Synthetic Company designs and sells industrial pumps worldwide.'}}}),{status:200,headers:{'content-type':'application/json'}});};
 try{
  resetNasdaqProfilePause();
  assert.equal(await observedNasdaqCompanyDescription('AAA'),null);assert.equal(calls,1);
  assert.equal(await observedNasdaqCompanyDescription('BBB'),null,'paused: no request, no wait');assert.equal(calls,1);
  resetNasdaqProfilePause();
  const found=await observedNasdaqCompanyDescription('BBB');assert.equal(calls,2);assert.equal(found?.description,'Synthetic Company designs and sells industrial pumps worldwide.');
 }finally{globalThis.fetch=original;resetNasdaqProfilePause();}
});
