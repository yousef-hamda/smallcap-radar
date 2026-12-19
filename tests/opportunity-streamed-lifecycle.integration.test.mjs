import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {claimFinalTestEvaluation} from '../research/evaluation-ledger.mjs';
import {runFinalTestReplayLifecycle} from '../research/final-test-replay-lifecycle.mjs';
import {createOpportunityPartitionAssignmentHasher,createOpportunityPanelStore} from '../research/opportunity-panel-store.mjs';
import {classifyOpportunityPanelRow,planOpportunityPanelSplits} from '../research/opportunity-panel-split-plan.mjs';
import {planOpportunityRollingFolds} from '../research/opportunity-rolling-fold-plan.mjs';
import {compactFinalMetricsFromReplay} from '../research/compact-final-metrics.mjs';
import {fitOpportunityPanelPartition,fitOpportunityPanelRollingFold} from '../research/opportunity-stream-fit-adapter.mjs';
import {chooseOpportunityThresholdFromReplay} from '../research/opportunity-stream-threshold.mjs';

const featureIds=['valuation','catalysts','financialStrength','earningsQuality','competitivePosition','downsideRisk','management','technicalTiming'];
const sha256=value=>createHash('sha256').update(value).digest('hex');
const score=(model,row)=>model.intercept+featureIds.reduce((total,id,index)=>total+model.coefficients[index]*(typeof row.features[id]==='number'?row.features[id]:model.medians[id]),0);

function makeSyntheticRows(){
  const rows=[],issuerCount=30,monthCount=24;
  for(let month=0;month<monthCount;month++){
    const asOf=new Date(Date.UTC(2000,month,1)).toISOString().slice(0,10);
    for(let issuer=0;issuer<issuerCount;issuer++){
      const label=issuer%2;
      rows.push({
        symbol:`S${issuer}`,firmId:`F${issuer}`,asOf,
        safety:{tradable:'PASS',conflict:'PASS',criticalData:'PASS'},
        features:Object.fromEntries(featureIds.map((id,index)=>[id,index===0?(label ? 0.85 : 0.15):0])),
        outcome:{label,observedAt:new Date(Date.parse(asOf)+7*86_400_000).toISOString().slice(0,10),netUtility:label ? 0.25 : -0.15},
        benchmark:{score:issuer/issuerCount,netReturn:label ? 0.05 : -0.03,availableAt:new Date(Date.parse(asOf)+10*86_400_000).toISOString().slice(0,10)},
      });
    }
  }
  return rows;
}

test('synthetic streamed components compose through fit, ledger, final replay, and cleanup without publishing a candidate',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-stream-lifecycle-probe-'));
  const input=path.join(root,'synthetic-panel.jsonl'),registryPath=path.join(root,'synthetic-ledger.jsonl');
  const rows=makeSyntheticRows();
  await fs.writeFile(input,`${rows.map(row=>JSON.stringify(row)).join('\n')}\n`);
  const store=await createOpportunityPanelStore({tempRoot:root,featureNames:featureIds,projectRow:row=>({
    securityId:row.symbol,firmId:row.firmId,asOfMs:Date.parse(row.asOf),asOfMonth:row.asOf.slice(0,7),
    observedAtMs:Math.max(Date.parse(row.outcome.observedAt),Date.parse(row.benchmark.availableAt)),
    label:row.outcome.label,benchmarkScore:row.benchmark.score,safetyPass:true,
    features:featureIds.map(id=>row.features[id]??null),
  })});
  try{
    const ingestion=await store.ingestJsonl(input);
    for(let start=0;start<rows.length;start+=256){
      const diagnostics=rows.slice(start,start+256).map((_row,offset)=>({index:start+offset,status:'VALID',errors:[]}));
      await store.setRowDiagnosticsBatch(diagnostics);
    }
    const splitPlan=await planOpportunityPanelSplits({
      streamRows:()=>store.replayRows({batchRows:128}),expectedRowCount:rows.length,featureIds,
      minimumLabelsPerSplit:3,minimumIssuersPerClassPerSplit:2,minimumFeatureCoveragePerPartition:.8,
      blockLengthMonths:1,minimumIndependentTestBlocks:2,
    });
    assert.deepEqual(splitPlan.splitBlockers,[]);
    const assignmentHasher=createOpportunityPartitionAssignmentHasher(),partitionCounts={train:0,validation:0,test:0,firmTrain:0,firmValidation:0,firmTest:0};
    const assignments=[];
    for(let index=0;index<rows.length;index++){
      const assignment=classifyOpportunityPanelRow({row:rows[index],status:'VALID',index},featureIds,splitPlan.cutoffs);
      assignments.push({index,...assignment});
      if(assignment.chronology==='TRAIN'){partitionCounts.train++;if(!assignment.isIssuerHoldout)partitionCounts.firmTrain++;}
      if(assignment.chronology==='VALIDATION'){partitionCounts.validation++;if(!assignment.isIssuerHoldout)partitionCounts.firmValidation++;}
      if(assignment.chronology==='TEST'){partitionCounts.test++;if(assignment.isIssuerHoldout)partitionCounts.firmTest++;}
      assignmentHasher.update({index,...assignment});
    }
    for(const name of Object.keys(partitionCounts))assert.equal(partitionCounts[name],splitPlan.splitReadiness[name].rows,name);
    const assignmentDigest=assignmentHasher.finish();
    const partitionSink=store.createPartitionSink();
    await partitionSink.begin({expectedRowCount:rows.length,expectedSha256:assignmentDigest.sha256});
    for(let start=0;start<assignments.length;start+=128)await partitionSink.writeBatch(assignments.slice(start,start+128));
    const committed=await partitionSink.commit();
    assert.equal(committed.sha256,assignmentDigest.sha256);
    const partitionVersion=store.partitionMetadata.version;
    const fit=async partition=>fitOpportunityPanelPartition({store,featureIds,partition,maximumIterations:1800,
      expectedRowCount:splitPlan.splitReadiness[partition].rows,
      expectedIndexSha256:splitPlan.partitionIndexDigests[partition],expectedPartitionVersion:partitionVersion,
      l2Lambda:.2,learningRate:.04,gradientTolerance:.0002});
    const trainModel=await fit('train'),firmTrainModel=await fit('firmTrain');
    assert.equal(trainModel.converged,true,JSON.stringify({iterations:trainModel.iterations,gradientNorm:trainModel.gradientNorm}));
    assert.equal(firmTrainModel.converged,true,JSON.stringify({iterations:firmTrainModel.iterations,gradientNorm:firmTrainModel.gradientNorm}));
    const threshold=await chooseOpportunityThresholdFromReplay({model:trainModel,featureIds,
      streamRows:()=>store.replayRows({partition:'validation',batchRows:128}),
      expectedRowCount:splitPlan.splitReadiness.validation.rows,expectedIndexSha256:splitPlan.partitionIndexDigests.validation});
    const firmThreshold=await chooseOpportunityThresholdFromReplay({model:firmTrainModel,featureIds,
      streamRows:()=>store.replayRows({partition:'firmValidation',batchRows:128}),
      expectedRowCount:splitPlan.splitReadiness.firmValidation.rows,expectedIndexSha256:splitPlan.partitionIndexDigests.firmValidation});
    assert(Number.isFinite(threshold));assert(Number.isFinite(firmThreshold));

    const foldPlan=await planOpportunityRollingFolds({streamRows:()=>store.replayRows({batchRows:128}),expectedRowCount:rows.length});
    assert.equal(foldPlan.length,3);
    for(const fold of foldPlan){
      const foldModel=await fitOpportunityPanelRollingFold({store,featureIds,asOfCutoffMs:fold.cutoff,observedAtCutoffMs:fold.cutoff,
        expectedRowCount:fold.expectedRowCount,expectedIndexSha256:fold.expectedIndexSha256,expectedPartitionVersion:partitionVersion,
        maximumIterations:1800,l2Lambda:.2,learningRate:.04,gradientTolerance:.0002});
      assert.equal(foldModel.converged,true);
    }

    const testRows=[];
    for await(const entry of store.replayRows({partition:'test',batchRows:128}))testRows.push(entry);
    const testMonths=testRows.map(entry=>entry.row.asOf.slice(0,7)).sort();
    const endMonths=testRows.map(entry=>[entry.row.outcome.observedAt,entry.row.benchmark.availableAt].sort().at(-1).slice(0,7)).sort();
    const window={testStartMonth:testMonths[0],testSignalEndMonth:testMonths.at(-1),testEndMonth:endMonths.at(-1)};
    const replay=await runFinalTestReplayLifecycle({
      claimAccess:()=>claimFinalTestEvaluation({registryPath,strategy:'opportunity',datasetHash:ingestion.sha256,
        protocolHash:sha256('synthetic-plumbing-probe-v1'),...window}),
      scoreFinalTest:async()=>{
        const test=await compactFinalMetricsFromReplay({streamRows:()=>store.replayRows({partition:'test',batchRows:128}),
          expectedRowCount:splitPlan.splitReadiness.test.rows,expectedIndexSha256:splitPlan.partitionIndexDigests.test,
          scoreForRow:row=>score(trainModel,row),threshold});
        const holdout=await compactFinalMetricsFromReplay({streamRows:()=>store.replayRows({partition:'firmTest',batchRows:128}),
          expectedRowCount:splitPlan.splitReadiness.firmTest.rows,expectedIndexSha256:splitPlan.partitionIndexDigests.firmTest,
          scoreForRow:row=>score(firmTrainModel,row),threshold:firmThreshold});
        assert.equal(test.metrics.rows,splitPlan.splitReadiness.test.rows);
        assert.equal(holdout.metrics.rows,splitPlan.splitReadiness.firmTest.rows);
        return {completed:true};
      },
      cleanupStore:async()=>{await store.cleanup();return {status:'CLEANED'};},
    });
    assert.equal(replay.ledgerAccess.status,'CLAIMED');
    assert.deepEqual(replay.metrics,{completed:true});
    assert.equal(replay.replayError,null);assert.equal(replay.cleanup.status,'CLEANED');
    assert.equal(await fs.stat(registryPath).then(()=>true),true);
    // This probe deliberately returns no scores, model parameters, weights, or candidate report.
  }finally{
    if(store.ingested){try{await store.cleanup();}catch{}}
    await fs.rm(root,{recursive:true,force:true});
  }
  assert.equal(await fs.access(registryPath).then(()=>true,()=>false),false);
});
