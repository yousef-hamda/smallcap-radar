import path from 'node:path';
import {createHash} from 'node:crypto';
import {createOpportunityPanelStore,createOpportunityPartitionAssignmentHasher} from './opportunity-panel-store.mjs';
import {classifyOpportunityPanelRow,planOpportunityPanelSplits} from './opportunity-panel-split-plan.mjs';
import {
  OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID,
  OPPORTUNITY_OUTCOME_BARS_SCHEMA,
  verifyOpportunityOutcomeBarsSidecar,
} from './opportunity-outcome-bars.mjs';
import {
  OPPORTUNITY_ROW_TRACE_ARTIFACT_ID,
  OPPORTUNITY_ROW_TRACE_SCHEMA,
  verifyOpportunityRowTraceSidecar,
} from './opportunity-row-trace.mjs';

const verifiedAudit=audit=>audit?.status==='VERIFIED_INTEGRITY_ONLY'&&audit.integrity==='VERIFIED';
const SAFETY_KEYS=['tradable','conflict','criticalData'];

function strictTimestamp(value){
  if(typeof value!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2}))?$/.test(value))return NaN;
  const day=Date.parse(`${value.slice(0,10)}T00:00:00Z`),instant=Date.parse(value);
  return Number.isFinite(day)&&new Date(day).toISOString().slice(0,10)===value.slice(0,10)?instant:NaN;
}

function projectOpportunityRow(row,featureIds){
  const id=value=>typeof value==='string'&&value.trim()&&value.length<=256&&!value.includes('\0')?value:null;
  const outcomeAt=strictTimestamp(row.outcome?.observedAt),benchmarkAt=row.benchmark?.availableAt==null?NaN:strictTimestamp(row.benchmark.availableAt);
  const observedAtMs=Number.isFinite(outcomeAt)?(Number.isFinite(benchmarkAt)?Math.max(outcomeAt,benchmarkAt):outcomeAt):null;
  const asOfMs=strictTimestamp(row.asOf);
  const safety=SAFETY_KEYS.every(key=>['PASS','FAIL','UNKNOWN'].includes(row.safety?.[key]))
    ?SAFETY_KEYS.every(key=>row.safety[key]==='PASS'):null;
  return {
    securityId:id(row.securityMaster?.securityId)??id(row.symbol),
    firmId:id(row.firmId)??id(row.firm)??id(row.cik)??id(row.companyId)??id(row.symbol),
    asOfMs:Number.isFinite(asOfMs)?asOfMs:null,
    asOfMonth:Number.isFinite(asOfMs)?new Date(asOfMs).toISOString().slice(0,7):null,
    observedAtMs,
    label:row.outcome?.label===0||row.outcome?.label===1?row.outcome.label:null,
    benchmarkScore:typeof row.benchmark?.score==='number'&&Number.isFinite(row.benchmark.score)?row.benchmark.score:null,
    safetyPass:safety,
    features:featureIds.map(id=>typeof row.features?.[id]==='number'&&Number.isFinite(row.features[id])?row.features[id]:null),
  };
}

function validateManifest(manifest,ingestion,{targetId,outcomeMethod}){
  const errors=[];
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest))return ['Opportunity panel manifest is required'];
  if(manifest.status!=='PANEL_ONLY_NOT_A_MODEL'||manifest.strategy!=='opportunity'
    ||manifest.targetId!==targetId||manifest.outcomeMethod!==outcomeMethod
    ||manifest.trainingEligible!==false||manifest.admissionStatus!=='SOURCE_EVIDENCE_AND_CALCULATION_REPLAY_REQUIRED'){
    errors.push('Opportunity panel manifest identity or training-ineligible admission state is invalid');
  }
  if(typeof manifest.outputSha256!=='string'||manifest.outputSha256.toLowerCase()!==ingestion.sha256){
    errors.push('Opportunity panel manifest outputSha256 does not match ingested panel bytes');
  }
  if(!Number.isSafeInteger(manifest.counts?.matureRows)||manifest.counts.matureRows!==ingestion.rows){
    errors.push('Opportunity panel manifest matureRows does not match ingested panel rows');
  }
  for(const [name,artifact,schema,artifactId] of [
    ['outcomeBarsArtifact',manifest.outcomeBarsArtifact,OPPORTUNITY_OUTCOME_BARS_SCHEMA,OPPORTUNITY_OUTCOME_BARS_ARTIFACT_ID],
    ['rowTraceArtifact',manifest.rowTraceArtifact,OPPORTUNITY_ROW_TRACE_SCHEMA,OPPORTUNITY_ROW_TRACE_ARTIFACT_ID],
  ]){
    if(!artifact||artifact.schemaVersion!==schema||artifact.artifactId!==artifactId||artifact.recordCount!==ingestion.rows){
      errors.push(`Opportunity panel manifest ${name} does not identify exactly ${ingestion.rows} supported records`);
    }
  }
  return errors;
}

function rowsFromStore(store,batchRows){
  return (async function*(){for await(const entry of store.replayRows({batchRows}))yield entry.row;})();
}

async function rollbackSink(sink){
  if(!sink)return;
  try{await sink.rollback();}catch{}
}

/**
 * Stream a panel through its authenticated outcome and trace sidecars, then
 * through the existing Opportunity row validator. Outcome-bar callbacks must
 * perform the repository's calculation-replay checks and return string errors;
 * this module deliberately does not duplicate the return-replay formula.
 * Source-evidence authenticity/trust-anchor verification remains a separate
 * required gate and is explicitly not run here.
 *
 * On success, callers own `store` and must call `store.cleanup()`. On any
 * blocked audit, this helper rolls back its active sinks and deletes the
 * private store, so partially verified sidecars or diagnostics are not exposed.
 */
export async function admitOpportunityPanelStream({
  inputPath,
  panelManifest,
  rootPath=typeof inputPath==='string'?path.dirname(path.resolve(inputPath)):undefined,
  tempRoot,
  limits,
  cutoff,
  replayOutcome,
  featureIds,
  targetId,
  outcomeMethod,
  validateStream,
  splitMinimums={minimumLabelsPerSplit:20,minimumIssuersPerClassPerSplit:20,minimumFeatureCoveragePerPartition:.8,blockLengthMonths:6,minimumIndependentTestBlocks:8},
  batchRows=256,
  maxErrorSamples=100,
}={}){
  if(typeof inputPath!=='string'||!inputPath.trim())throw new TypeError('inputPath must be a non-empty JSONL path');
  if(typeof rootPath!=='string'||!rootPath.trim())throw new TypeError('rootPath must identify the sidecar directory');
  if(typeof replayOutcome!=='function')throw new TypeError('replayOutcome callback is required to check outcome calculations');
  if(typeof validateStream!=='function')throw new TypeError('validateStream callback is required');
  if(!Array.isArray(featureIds)||featureIds.length<1)throw new TypeError('featureIds are required');
  if(typeof targetId!=='string'||!targetId||typeof outcomeMethod!=='string'||!outcomeMethod)throw new TypeError('targetId and outcomeMethod are required');
  if(!Number.isSafeInteger(batchRows)||batchRows<1||batchRows>4096)throw new TypeError('batchRows must be from 1 to 4096');

  const store=await createOpportunityPanelStore({tempRoot,limits,projectRow:row=>projectOpportunityRow(row,featureIds),featureNames:featureIds});
  let outcomeSink=null,traceSink=null,diagnosticSink=null;
  let outcomeActive=false,traceActive=false;
  const audits={outcomeBars:null,rowTrace:null};
  try{
    const ingestion=await store.ingestJsonl(inputPath);
    const manifestErrors=validateManifest(panelManifest,ingestion,{targetId,outcomeMethod});
    if(manifestErrors.length){await store.cleanup();return {status:'BLOCKED',stage:'MANIFEST',trainingEligible:false,fitEnabled:false,manifestErrors,ingestion:{sha256:ingestion.sha256,bytes:ingestion.bytes,rows:ingestion.rows},audits,validation:null,sourceEvidence:{status:'NOT_CHECKED_SEPARATE_TRUSTED_BUNDLE_REQUIRED'}};}
    const expectedRowCount=ingestion.rows;

    outcomeSink=store.createRowSidecarSink({artifactId:'outcome-bars',expectedRowCount});
    await outcomeSink.begin();outcomeActive=true;
    audits.outcomeBars=await verifyOpportunityOutcomeBarsSidecar({
      streamRows:()=>rowsFromStore(store,batchRows),
      expectedRowCount,
      rootPath,
      artifact:panelManifest.outcomeBarsArtifact,
      onRecord:async(row,bars,index,benchmarkObservations)=>{
        const errors=await replayOutcome(row,bars,benchmarkObservations,index);
        if(!Array.isArray(errors)||errors.some(error=>typeof error!=='string'))throw new TypeError(`outcome replay callback for row ${index} must return an array of error strings`);
        await outcomeSink.writeRecord(index,{verified:errors.length===0,errors});
        return errors;
      },
    });
    if(!verifiedAudit(audits.outcomeBars)){
      await rollbackSink(outcomeSink);outcomeActive=false;
      await store.cleanup();
      return {status:'BLOCKED',stage:'OUTCOME_BARS',trainingEligible:false,fitEnabled:false,manifestErrors:[],ingestion:{sha256:ingestion.sha256,bytes:ingestion.bytes,rows:ingestion.rows},audits,validation:null,sourceEvidence:{status:'NOT_CHECKED_SEPARATE_TRUSTED_BUNDLE_REQUIRED'}};
    }
    await outcomeSink.commit();outcomeActive=false;

    traceSink=store.createRowSidecarSink({artifactId:'row-trace',expectedRowCount});
    await traceSink.begin();traceActive=true;
    audits.rowTrace=await verifyOpportunityRowTraceSidecar({
      streamRows:()=>rowsFromStore(store,batchRows),
      expectedRowCount,
      rootPath,
      artifact:panelManifest.rowTraceArtifact,
      onRecord:async(_row,fields,index)=>{
        const outcomeStatus=store.getRowSidecar('outcome-bars',index);
        if(!outcomeStatus?.verified||!Array.isArray(outcomeStatus.errors)||outcomeStatus.errors.length){
          throw new Error(`outcome replay status for row ${index} is missing or failed`);
        }
        await traceSink.writeRecord(index,{outcomeReplay:outcomeStatus,fields});
        return [];
      },
    });
    if(!verifiedAudit(audits.rowTrace)){
      await rollbackSink(traceSink);traceActive=false;
      await store.cleanup();
      return {status:'BLOCKED',stage:'ROW_TRACE',trainingEligible:false,fitEnabled:false,manifestErrors:[],ingestion:{sha256:ingestion.sha256,bytes:ingestion.bytes,rows:ingestion.rows},audits,validation:null,sourceEvidence:{status:'NOT_CHECKED_SEPARATE_TRUSTED_BUNDLE_REQUIRED'}};
    }
    await traceSink.commit();traceActive=false;

    diagnosticSink=store.createDiagnosticSink();
    const validation=await validateStream({
      streamRows:()=>rowsFromStore(store,batchRows),
      expectedRowCount,
      cutoff,
      featureIds,
      maxObservations:Math.min(50_000,store.limits.maxRows),
      batchSize:batchRows,
      maxErrorSamples,
      sink:diagnosticSink,
      outcomeReplayStatus:async(_row,index)=>{
        const status=store.getRowSidecar('outcome-bars',index);
        if(!status?.verified||!Array.isArray(status.errors))throw new Error(`verified outcome replay status for row ${index} is missing`);
        return status;
      },
      expandTrace:async(row,index)=>{
        const trace=store.getRowSidecar('row-trace',index);
        if(!trace?.outcomeReplay?.verified||!trace.fields)throw new Error(`verified row-trace fields for row ${index} are missing`);
        return {...row,dataRights:trace.fields.dataRights,factorAudit:trace.fields.factorAudit,sourceEvidenceBindings:trace.fields.sourceEvidenceBindings};
      },
    });
    const splitPlan=await planOpportunityPanelSplits({
      streamRows:()=>store.replayRows({batchRows}),
      expectedRowCount,
      featureIds,
      maxObservations:Math.min(50_000,store.limits.maxRows),
      ...splitMinimums,
    });
    const partitionDigests=Object.fromEntries(['train','validation','test','firmTrain','firmValidation','firmTest'].map(name=>[name,createHash('sha256')]));
    const partitionCounts=Object.fromEntries(Object.keys(partitionDigests).map(name=>[name,0]));
    const classify=entry=>{
      const assignment=classifyOpportunityPanelRow(entry,featureIds,splitPlan.cutoffs);
      const value={index:entry.index,...assignment};
      const hashIndex=name=>{partitionDigests[name].update(`${entry.index}\n`);partitionCounts[name]++;};
      if(assignment.chronology==='TRAIN'){hashIndex('train');if(!assignment.isIssuerHoldout)hashIndex('firmTrain');}
      if(assignment.chronology==='VALIDATION'){hashIndex('validation');if(!assignment.isIssuerHoldout)hashIndex('firmValidation');}
      if(assignment.chronology==='TEST'){hashIndex('test');if(assignment.isIssuerHoldout)hashIndex('firmTest');}
      return value;
    };
    const assignmentHasher=createOpportunityPartitionAssignmentHasher();
    for await(const entry of store.replayRows({batchRows}))assignmentHasher.update(classify(entry));
    const assignmentDigest=assignmentHasher.finish();
    const expectedPartitionCounts={
      train:splitPlan.splitReadiness.train.rows,validation:splitPlan.splitReadiness.validation.rows,test:splitPlan.splitReadiness.test.rows,
      firmTrain:splitPlan.splitReadiness.firmTrain.rows,firmValidation:splitPlan.splitReadiness.firmValidation.rows,firmTest:splitPlan.splitReadiness.firmTest.rows,
    };
    const assignmentParityErrors=Object.keys(expectedPartitionCounts).flatMap(name=>{
      const actual=partitionDigests[name].digest('hex');
      return partitionCounts[name]===expectedPartitionCounts[name]&&actual===splitPlan.partitionIndexDigests[name]?[]:[`${name} partition assignments differ from streamed split-plan membership`];
    });
    if(assignmentParityErrors.length)throw new Error(`panel partition assignment parity failed: ${assignmentParityErrors.join('; ')}`);
    const partitionSink=store.createPartitionSink();
    await partitionSink.begin({expectedRowCount,expectedSha256:assignmentDigest.sha256});
    try{
      let batch=[];
      for await(const entry of store.replayRows({batchRows})){
        batch.push({index:entry.index,...classifyOpportunityPanelRow(entry,featureIds,splitPlan.cutoffs)});
        if(batch.length>=batchRows){await partitionSink.writeBatch(batch);batch=[];}
      }
      if(batch.length)await partitionSink.writeBatch(batch);
      const published=await partitionSink.commit();
      if(published.sha256!==assignmentDigest.sha256||published.committed!==expectedRowCount)throw new Error('published partition assignments do not match the verified digest/count');
    }catch(error){await rollbackSink(partitionSink);throw error;}
    return {
      status:'SIDECARS_VERIFIED_VALIDATED',
      trainingEligible:false,
      fitEnabled:false,
      manifestErrors:[],
      ingestion:{sha256:ingestion.sha256,bytes:ingestion.bytes,rows:ingestion.rows},
      audits,
      validation,
      splitPlan,
      partitions:{status:'VERIFIED',rows:assignmentDigest.rows,sha256:assignmentDigest.sha256,counts:partitionCounts},
      sourceEvidence:{status:'NOT_CHECKED_SEPARATE_TRUSTED_BUNDLE_REQUIRED'},
      executionCosts:{status:'NOT_CALIBRATED_SEPARATE_EMPIRICAL_COST_GATE_REQUIRED'},
      store,
    };
  }catch(error){
    if(outcomeActive)await rollbackSink(outcomeSink);
    if(traceActive)await rollbackSink(traceSink);
    if(diagnosticSink)await rollbackSink(diagnosticSink);
    await store.cleanup();
    throw error;
  }
}
