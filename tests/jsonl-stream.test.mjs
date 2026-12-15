import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {parseJsonlFileVerified,preflightJsonlFile} from '../research/jsonl-stream.mjs';

test('streamed JSONL preflight and parse preserve exact UTF-8 bytes, CRLF, empty lines, and final records',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'jsonl-stream-'));
 try{
  const input=path.join(directory,'panel.jsonl'),bytes=Buffer.from('{"a":1}\r\n\r\n{"b":"é"}');
  await fs.writeFile(input,bytes);
  const preflight=await preflightJsonlFile(input,{maxBytes:bytes.length,maxObservations:2});
  assert.deepEqual(preflight,{status:'ACCEPTED',observedBytes:bytes.length,observedObservations:2,sha256:createHash('sha256').update(bytes).digest('hex')});
  assert.deepEqual(await parseJsonlFileVerified(input,preflight),[{a:1},{b:'é'}]);
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test('streamed JSONL preflight reports byte and observation overages before parsing',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'jsonl-stream-limits-'));
 try{
  const input=path.join(directory,'panel.jsonl');await fs.writeFile(input,'{}\n{}\n{}\n');
  const rowBlocked=await preflightJsonlFile(input,{maxBytes:64,maxObservations:1});
  assert.deepEqual(rowBlocked,{status:'BLOCKED_OBSERVATION_LIMIT',observedBytes:9,observedObservations:2,sha256:null});
  await assert.rejects(()=>parseJsonlFileVerified(input,rowBlocked),/accepted byte\/count\/hash preflight/);
  const byteBlocked=await preflightJsonlFile(input,{maxBytes:8,maxObservations:10});
  assert.deepEqual(byteBlocked,{status:'BLOCKED_BYTE_LIMIT',observedBytes:9,observedObservations:null,sha256:null});
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test('streamed JSONL parser rejects invalid UTF-8 and mutations between its two passes',async()=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'jsonl-stream-drift-'));
 try{
  const input=path.join(directory,'panel.jsonl');await fs.writeFile(input,Buffer.from([0x7b,0x22,0x61,0x22,0x3a,0xff,0x7d,0x0a]));
  const invalidUtf8=await preflightJsonlFile(input,{maxBytes:64,maxObservations:5});
  await assert.rejects(()=>parseJsonlFileVerified(input,invalidUtf8),/encoded data|encoding/i);
  await fs.writeFile(input,'{"a":1}\n');const preflight=await preflightJsonlFile(input,{maxBytes:64,maxObservations:5});
  await fs.writeFile(input,'{"a":2}\n');
  await assert.rejects(()=>parseJsonlFileVerified(input,preflight),/changed between preflight and parse/);
 }finally{await fs.rm(directory,{recursive:true,force:true});}
});
