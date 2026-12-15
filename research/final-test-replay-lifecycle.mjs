/** Enforce ledger-before-score and cleanup-after-score for a claimed final-test window. */
export async function runFinalTestReplayLifecycle({claimAccess,scoreFinalTest,cleanupStore}={}){
  if(typeof claimAccess!=='function'||typeof scoreFinalTest!=='function'||typeof cleanupStore!=='function'){
    throw new TypeError('claimAccess, scoreFinalTest, and cleanupStore callbacks are required');
  }
  let ledgerAccess={status:'BLOCKED_LEDGER_ERROR',error:'ledger claim did not run'},metrics=null,replayError=null;
  let cleanup={status:'FAILED',cleanupError:'store cleanup did not run'};
  try{
    const result=await claimAccess();
    if(!result||typeof result!=='object'||typeof result.status!=='string')throw new TypeError('ledger claim must return a status object');
    if(result.status==='CLAIMED'&&(!/^[a-f0-9]{64}$/i.test(result.evaluationId??'')
      ||!/^\d{4}-(0[1-9]|1[0-2])$/.test(result.testStartMonth??'')
      ||!/^\d{4}-(0[1-9]|1[0-2])$/.test(result.testSignalEndMonth??'')
      ||!/^\d{4}-(0[1-9]|1[0-2])$/.test(result.testEndMonth??'')
      ||result.testStartMonth>result.testSignalEndMonth||result.testSignalEndMonth>result.testEndMonth)){
      throw new TypeError('claimed final-test ledger result must include a valid evaluation ID and ordered signal/outcome window');
    }
    ledgerAccess=result;
  }catch(error){
    ledgerAccess={status:'BLOCKED_LEDGER_ERROR',error:error instanceof Error?error.message:String(error)};
  }
  if(ledgerAccess.status==='CLAIMED'){
    try{metrics=await scoreFinalTest();}
    catch(error){replayError=error instanceof Error?error.message:String(error);}
  }
  try{
    const result=await cleanupStore();
    if(!result||typeof result!=='object'||typeof result.status!=='string')throw new TypeError('cleanup must return a status object');
    cleanup=result;
  }catch(error){
    cleanup={status:'FAILED',cleanupError:error instanceof Error?error.message:String(error)};
  }
  if(!['CLEANED','CLEANED_AFTER_RETRY'].includes(cleanup.status)){
    cleanup={...cleanup,status:'FAILED',cleanupError:cleanup.cleanupError??`unexpected cleanup status ${cleanup.status}`};
    metrics=null;
  }
  return {ledgerAccess,metrics,replayError,cleanup};
}
