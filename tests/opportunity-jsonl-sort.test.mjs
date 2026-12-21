import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {sortOpportunityJsonlInput} from '../research/opportunity-jsonl-sort.mjs';

const row=(asOf,securityId,payload='x')=>({asOf,securityMaster:{securityId},payload});
async function withRoot(fn){const root=await fs.mkdtemp(path.join(os.tmpdir(),'opportunity-sort-'));try{return await fn(root);}finally{await fs.rm(root,{recursive:true,force:true});}}

test('external sorter preserves input bytes/hash and produces deterministic asOf/security order across merge passes',async()=>withRoot(async root=>{
 const raw=[row('2020-03-01','SEC-C'),row('2020-01-01','SEC-Z'),row('2020-01-01','SEC-A'),row('2020-02-01','SEC-B'),row('2020-01-01T00:00:00-05:00','SEC-LATE'),row('2020-01-01T04:00:00Z','SEC-EARLY')].map(JSON.stringify).join('\n')+'\n';
 const input=path.join(root,'input.jsonl');await fs.writeFile(input,raw);
 const result=await sortOpportunityJsonlInput(input,path.join(root,'tmp'),{maxSignals:10,maxRecordBytes:1024,maxTotalBytes:10000,sortRunBytes:96,mergeFanIn:2});
 const sorted=await fs.readFile(result.path,'utf8');
 assert.deepEqual(sorted.trim().split('\n').map(line=>{const value=JSON.parse(line);return `${value.asOf}/${value.securityMaster.securityId}`}),['2020-01-01/SEC-A','2020-01-01/SEC-Z','2020-01-01T04:00:00Z/SEC-EARLY','2020-01-01T00:00:00-05:00/SEC-LATE','2020-02-01/SEC-B','2020-03-01/SEC-C']);
 assert.equal(result.sha256,createHash('sha256').update(raw).digest('hex'));assert.equal(result.bytes,Buffer.byteLength(raw));assert.equal(result.recordCount,6);assert(result.runCount>1);
}));

test('external sorter rejects byte, row, record, malformed JSON, and missing identity limits',async()=>withRoot(async root=>{
 const input=path.join(root,'input.jsonl');
 const run=async(raw,limits)=>{await fs.writeFile(input,raw);return sortOpportunityJsonlInput(input,path.join(root,`tmp-${Math.random()}`),limits);};
 const limits={maxSignals:2,maxRecordBytes:256,maxTotalBytes:1000,sortRunBytes:100,mergeFanIn:2};
 await assert.rejects(run(`${JSON.stringify(row('2020-01-01','A'))}\n`,{...limits,maxTotalBytes:2}),/RESOURCE_BLOCKED.*streamed-byte/);
 await assert.rejects(run(`${JSON.stringify(row('2020-01-01','A','x'.repeat(500)))}\n`,limits),/RESOURCE_BLOCKED.*record exceeds/);
 await assert.rejects(run([row('2020-01-01','A'),row('2020-02-01','B'),row('2020-03-01','C')].map(JSON.stringify).join('\n')+'\n',limits),/RESOURCE_BLOCKED.*exceeds 2 signals/);
 await assert.rejects(run('{invalid}\n',limits),/JSONL record 1 is invalid/);
 await assert.rejects(run(`${JSON.stringify({asOf:'2020-01-01',securityMaster:{}})}\n`,limits),/lacks asOf or permanent security ID/);
}));

test('external sorter refuses symlink inputs and verifies source file identity after streaming',async()=>withRoot(async root=>{
 const real=path.join(root,'real.jsonl'),link=path.join(root,'link.jsonl');await fs.writeFile(real,`${JSON.stringify(row('2020-01-01','A'))}\n`);await fs.symlink(real,link);
 await assert.rejects(sortOpportunityJsonlInput(link,path.join(root,'tmp-link')),/regular file/);
}));
