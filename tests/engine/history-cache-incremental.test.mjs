import test from 'node:test';
import assert from 'node:assert/strict';
import {incrementalHistoryDays,mergeRecentHistory} from '../../.test-build/history-cache.mjs';
const DAY=864e5,now='2026-12-17T14:00:00.000Z',date=days=>new Date(Date.parse(now)-days*DAY).toISOString().slice(0,10);
const source='Yahoo Finance chart API · split-adjusted daily history and split events';
const url=from=>`https://query1.finance.yahoo.com/v8/finance/chart/X?period1=${from}&period2=9&events=div%2Csplits`;
const bars=(from,to,close=10)=>{const out=[];for(let days=from;days>=to;days--){const weekday=new Date(Date.parse(now)-days*DAY).getUTCDay();if(weekday%6)out.push({date:date(days),close,volume:1});}return out;};
const cached=(extra={})=>({history:bars(550,7),splits:[],source,url:url(1),retrievedAt:new Date(Date.parse(now)-6*DAY).toISOString(),availableAt:now,...extra});
const recent=(extra={})=>({history:bars(20,1),splits:[],source,url:url(5),retrievedAt:now,availableAt:now,...extra});

test('missing days are joined to agreeing cached bars',()=>{
 const days=incrementalHistoryDays(cached(),now,550);assert(days>=20&&days<=23);
 const merged=mergeRecentHistory(cached(),recent(),now);
 assert.deepEqual(merged.history.map(bar=>bar.date),bars(550,1).map(bar=>bar.date));assert.equal(merged.retrievedAt,now);assert.equal(merged.fullFetchedAt,cached().retrievedAt);
 assert.equal(merged.url,url(1).replace('%2C','%2C'));assert.equal(merged.splitReviewCoverageStart,cached().history[0].date);assert.deepEqual(merged.splits,[]);
});
test('a price mismatch, split event, short overlap, missing bar or other source forces a full request',()=>{
 const rejected=(a,b)=>assert.equal(mergeRecentHistory(a,b,now),null);
 rejected(cached(),recent({history:bars(20,1,5)}));
 rejected(cached(),recent({history:bars(20,1).map((bar,index)=>index===2?{...bar,close:10.03}:bar)}));
 rejected(cached(),recent({splits:[{date:date(3),factor:2}]}));
 rejected(cached(),recent({splits:null}));
 rejected(cached(),recent({history:bars(10,1)}));
 rejected(cached(),recent({history:bars(20,1).filter((_,index)=>index!==3)}));
 rejected(cached(),recent({source:'Cboe delayed historical API · independent no-key fallback'}));
});
test('the cache is extended only when its source, split coverage, range and age allow it',()=>{
 assert.equal(incrementalHistoryDays(cached({splits:null}),now,550),null);
 assert.equal(incrementalHistoryDays(cached({source:'Nasdaq historical API'}),now,550),null);
 assert.equal(incrementalHistoryDays(cached(),now,900),null,'a longer share review needs older bars');
 assert(incrementalHistoryDays(cached({requestedLookbackDays:900}),now,900));
 assert.equal(incrementalHistoryDays(cached({fullFetchedAt:new Date(Date.parse(now)-31*DAY).toISOString()}),now,550),null,'a full copy is renewed monthly');
});
