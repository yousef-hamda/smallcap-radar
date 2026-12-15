import assert from 'node:assert/strict';
import test from 'node:test';
import {runFinalTestReplayLifecycle} from '../research/final-test-replay-lifecycle.mjs';

test('final-test lifecycle claims the ledger before scoring and cleans after scoring',async()=>{
  const order=[];
  const ledgerClaim={status:'CLAIMED',evaluationId:'a'.repeat(64),testStartMonth:'2020-01',testSignalEndMonth:'2020-06',testEndMonth:'2020-12'};
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>{order.push('claim');return ledgerClaim;},
    scoreFinalTest:async()=>{order.push('score');return {auc:.61};},
    cleanupStore:async()=>{order.push('cleanup');return {status:'CLEANED'};},
  });
  assert.deepEqual(order,['claim','score','cleanup']);
  assert.deepEqual(result,{ledgerAccess:ledgerClaim,metrics:{auc:.61},replayError:null,cleanup:{status:'CLEANED'}});
});

test('ledger denial skips final scoring but still cleans the private panel',async()=>{
  const order=[];
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>{order.push('claim');return {status:'BLOCKED_OVERLAPPING_FINAL_TEST'};},
    scoreFinalTest:async()=>{order.push('score');return {auc:1};},
    cleanupStore:async()=>{order.push('cleanup');return {status:'CLEANED'};},
  });
  assert.deepEqual(order,['claim','cleanup']);
  assert.equal(result.metrics,null);
});

test('replay failure consumes a claimed window and still cleans the private panel',async()=>{
  const order=[];
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>{order.push('claim');return {status:'CLAIMED',evaluationId:'d'.repeat(64),testStartMonth:'2020-01',testSignalEndMonth:'2020-06',testEndMonth:'2020-12'};},
    scoreFinalTest:async()=>{order.push('score');throw new Error('membership mismatch');},
    cleanupStore:async()=>{order.push('cleanup');return {status:'CLEANED'};},
  });
  assert.deepEqual(order,['claim','score','cleanup']);
  assert.equal(result.ledgerAccess.status,'CLAIMED');
  assert.equal(result.replayError,'membership mismatch');
  assert.equal(result.metrics,null);
});

test('cleanup failure after claim suppresses metrics without unclaiming the final test',async()=>{
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>({status:'CLAIMED',evaluationId:'b'.repeat(64),testStartMonth:'2020-01',testSignalEndMonth:'2020-06',testEndMonth:'2020-12'}),
    scoreFinalTest:async()=>({auc:.61}),
    cleanupStore:async()=>({status:'FAILED',cleanupError:'disk remains'}),
  });
  assert.equal(result.ledgerAccess.status,'CLAIMED');
  assert.equal(result.metrics,null);
  assert.equal(result.cleanup.status,'FAILED');
});

test('unexpected cleanup statuses fail closed and suppress successful replay metrics',async()=>{
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>({status:'CLAIMED',evaluationId:'c'.repeat(64),testStartMonth:'2020-01',testSignalEndMonth:'2020-06',testEndMonth:'2020-12'}),
    scoreFinalTest:async()=>({auc:.61}),
    cleanupStore:async()=>({status:'PENDING'}),
  });
  assert.equal(result.ledgerAccess.status,'CLAIMED');
  assert.equal(result.metrics,null);
  assert.equal(result.cleanup.status,'FAILED');
  assert.match(result.cleanup.cleanupError,/unexpected cleanup status PENDING/);
});

test('claim errors fail closed, skip scoring, and still attempt cleanup',async()=>{
  let cleanupCalls=0,scoreCalls=0;
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>{throw new Error('ledger corrupt');},
    scoreFinalTest:async()=>{scoreCalls++;return {auc:.61};},
    cleanupStore:async()=>{cleanupCalls++;return {status:'CLEANED'};},
  });
  assert.equal(result.ledgerAccess.status,'BLOCKED_LEDGER_ERROR');
  assert.equal(result.ledgerAccess.error,'ledger corrupt');
  assert.equal(result.metrics,null);
  assert.equal(scoreCalls,0);
  assert.equal(cleanupCalls,1);
});

test('malformed claimed ledger result cannot authorize final scoring',async()=>{
  let scoreCalls=0;
  const result=await runFinalTestReplayLifecycle({
    claimAccess:async()=>({status:'CLAIMED'}),
    scoreFinalTest:async()=>{scoreCalls++;return {auc:.61};},
    cleanupStore:async()=>({status:'CLEANED'}),
  });
  assert.equal(result.ledgerAccess.status,'BLOCKED_LEDGER_ERROR');
  assert.match(result.ledgerAccess.error,/valid evaluation ID/);
  assert.equal(result.metrics,null);
  assert.equal(scoreCalls,0);
});
