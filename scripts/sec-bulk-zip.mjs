import {createInflateRaw,crc32 as nativeCrc32} from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';

/** Read selected entries of a remote zip with byte ranges. The central directory
 * at the end is read first, so entry sizes are known even for data-descriptor
 * and zip64 entries, a cut-off archive is rejected at once, and only the parts
 * of the file that hold wanted entries are downloaded. Nothing is stored. */
const EOCD=0x06054b50,EOCD64_LOCATOR=0x07064b50,EOCD64=0x06064b50,CENTRAL=0x02014b50,LOCAL=0x04034b50;
const MAX_COMPRESSED=64*1024*1024,MAX_UNCOMPRESSED=256*1024*1024,LOCAL_SLACK=4096;
export class ArchiveChangedError extends Error{constructor(){super('SEC bulk archive changed during download');this.name='ArchiveChangedError';}}

let table;
function crc32(bytes){
 if(nativeCrc32)return nativeCrc32(bytes)>>>0;
 table??=Uint32Array.from({length:256},(_,n)=>{for(let bit=0;bit<8;bit++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
 let value=0xffffffff;for(const byte of bytes)value=table[(value^byte)&255]^(value>>>8);return (value^0xffffffff)>>>0;
}

/** Size and version of the remote file, without downloading it. */
export async function inspectArchive(url,{fetchImpl=fetch,headers={},timeoutMs=30_000}={}){
 const response=await fetchImpl(url,{method:'HEAD',headers,signal:AbortSignal.timeout(timeoutMs)});
 if(!response.ok)throw Error(`SEC bulk archive HTTP ${response.status}`);
 const size=Number(response.headers.get('content-length')),lastModified=response.headers.get('last-modified');
 if(!Number.isSafeInteger(size)||size<22||!lastModified||!Number.isFinite(Date.parse(lastModified)))throw Error('SEC bulk archive has no usable size or date');
 return {url,size,lastModified:new Date(lastModified).toISOString(),lastModifiedHeader:lastModified,etag:response.headers.get('etag')??null};
}

export class RangeReader{
 constructor(archive,{fetchImpl=fetch,headers={},pauseMs=1000,maxRetries=5,retryDelayMs=2000,idleTimeoutMs=60_000,signal}={}){
  Object.assign(this,{archive,fetchImpl,headers,pauseMs,maxRetries,retryDelayMs,idleTimeoutMs,signal,lastRequestAt:0,requests:0,downloaded:0});
 }
 /** Yields chunks of [start,end). After a dropped connection it continues from
  * the next missing byte; If-Range makes a replaced archive fail instead of
  * joining two versions. */
 async *stream(start,end){
  if(!(start>=0&&end<=this.archive.size&&start<end))throw Error('SEC bulk range is outside the archive');
  let position=start,failures=0;
  while(position<end){
   this.signal?.throwIfAborted();
   const pause=this.pauseMs-(Date.now()-this.lastRequestAt);if(pause>0)await delay(pause);
   this.lastRequestAt=Date.now();this.requests++;
   const controller=new AbortController(),abort=()=>controller.abort(this.signal.reason);this.signal?.addEventListener('abort',abort,{once:true});
   let timer;const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(Error('SEC bulk download stalled')),this.idleTimeoutMs);};
   const before=position;
   try{
    arm();
    // HTTP allows only a strong validator in If-Range.
    const validator=this.archive.etag&&!this.archive.etag.startsWith('W/')?this.archive.etag:this.archive.lastModifiedHeader;
    const response=await this.fetchImpl(this.archive.url,{headers:{...this.headers,'Accept-Encoding':'identity',Range:`bytes=${position}-${end-1}`,'If-Range':validator},signal:controller.signal});
    if(response.status===200||response.status===412||response.status===416){controller.abort();throw new ArchiveChangedError();}
    if(response.status!==206){const error=Error(`SEC bulk archive HTTP ${response.status}`);error.fatal=![408,425,429,500,502,503,504].includes(response.status);controller.abort();throw error;}
    const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range')??'');
    if(!range||Number(range[1])!==position||Number(range[3])!==this.archive.size){controller.abort();throw new ArchiveChangedError();}
    for await(const chunk of response.body){arm();const bytes=Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength).subarray(0,end-position);position+=bytes.length;this.downloaded+=bytes.length;yield bytes;if(position>=end)break;}
    if(position<end)throw Error('SEC bulk connection ended early');
   }catch(error){
    if(error instanceof ArchiveChangedError||error.fatal||this.signal?.aborted)throw error;
    failures=position>before?1:failures+1;
    if(failures>this.maxRetries)throw error;
    await delay(Math.min(60_000,this.retryDelayMs*2**(failures-1)));
   }finally{clearTimeout(timer);this.signal?.removeEventListener('abort',abort);controller.abort();}
  }
 }
 async bytes(start,end){const parts=[];for await(const chunk of this.stream(start,end))parts.push(chunk);return Buffer.concat(parts);}
}

async function centralDirectory(reader){
 const size=reader.archive.size,tailStart=Math.max(0,size-65_557),tail=await reader.bytes(tailStart,size);
 let at=-1;for(let index=tail.length-22;index>=0;index--)if(tail.readUInt32LE(index)===EOCD&&index+22+tail.readUInt16LE(index+20)===tail.length){at=index;break;}
 if(at<0)throw Error('SEC bulk archive is truncated or not a zip file');
 let entries=tail.readUInt16LE(at+10),bytes=tail.readUInt32LE(at+12),offset=tail.readUInt32LE(at+16),limit=tailStart+at;
 if(at>=20&&tail.readUInt32LE(at-20)===EOCD64_LOCATOR){
  const recordAt=Number(tail.readBigUInt64LE(at-12));
  if(!(recordAt>=0&&recordAt+56<=size))throw Error('SEC bulk zip64 directory is invalid');
  const record=recordAt>=tailStart?tail.subarray(recordAt-tailStart,recordAt-tailStart+56):await reader.bytes(recordAt,recordAt+56);
  if(record.readUInt32LE(0)!==EOCD64)throw Error('SEC bulk zip64 directory is invalid');
  entries=Number(record.readBigUInt64LE(32));bytes=Number(record.readBigUInt64LE(40));offset=Number(record.readBigUInt64LE(48));limit=recordAt;
 }
 if(!(offset>=0&&bytes>=0&&offset+bytes<=limit))throw Error('SEC bulk central directory is invalid');
 return {entries,bytes,offset};
}

/** Stream the central directory (about a million entries) and keep wanted ones. */
export async function listEntries(reader,wanted){
 const directory=await centralDirectory(reader),selected=[];let pending=Buffer.alloc(0),seen=0;
 if(directory.bytes)for await(const chunk of reader.stream(directory.offset,directory.offset+directory.bytes)){
  pending=pending.length?Buffer.concat([pending,chunk]):chunk;let at=0;
  while(pending.length-at>=46){
   if(pending.readUInt32LE(at)!==CENTRAL)throw Error('SEC bulk central directory entry is invalid');
   const nameLength=pending.readUInt16LE(at+28),extraLength=pending.readUInt16LE(at+30),length=46+nameLength+extraLength+pending.readUInt16LE(at+32);
   if(pending.length-at<length)break;
   const name=pending.toString('utf8',at+46,at+46+nameLength);seen++;
   if(wanted(name)){
    const entry={name,flags:pending.readUInt16LE(at+8),method:pending.readUInt16LE(at+10),crc:pending.readUInt32LE(at+16),compressed:pending.readUInt32LE(at+20),size:pending.readUInt32LE(at+24),offset:pending.readUInt32LE(at+42)};
    let extra=at+46+nameLength;const extraEnd=extra+extraLength;
    while(extra+4<=extraEnd){
     const id=pending.readUInt16LE(extra),fieldLength=pending.readUInt16LE(extra+2);let value=extra+4;const fieldEnd=value+fieldLength;
     if(id===1&&fieldEnd<=extraEnd)for(const key of ['size','compressed','offset'])if(entry[key]===0xffffffff){if(value+8>fieldEnd)throw Error('SEC bulk zip64 entry is invalid');entry[key]=Number(pending.readBigUInt64LE(value));value+=8;}
     extra=fieldEnd;
    }
    if(entry.flags&1||![0,8].includes(entry.method)||entry.compressed>MAX_COMPRESSED||entry.size>MAX_UNCOMPRESSED||!(entry.offset+30+entry.compressed<=directory.offset))throw Error(`SEC bulk entry ${name} is not readable`);
    selected.push(entry);
   }
   at+=length;
  }
  pending=pending.subarray(at);
 }
 if(pending.length||seen!==directory.entries)throw Error('SEC bulk central directory is incomplete');
 return {entries:selected.sort((a,b)=>a.offset-b.offset),directoryOffset:directory.offset,total:seen};
}

const inflate=(data,size)=>new Promise((resolve,reject)=>{
 const stream=createInflateRaw(),parts=[];let length=0;
 stream.on('data',part=>{length+=part.length;if(length>size)stream.destroy(Error('size'));else parts.push(part);}).on('end',()=>resolve(Buffer.concat(parts))).on('error',reject);stream.end(data);
});

/** Yield {name, body} for each entry. Wanted entries closer than `maxGap` share
 * one request: skipping a megabyte costs less than another round trip. */
export async function *readEntries(reader,entries,directoryOffset,{maxGap=1024*1024,onInvalid=()=>{}}={}){
 const groups=[];
 for(const entry of entries){
  const end=Math.min(directoryOffset,entry.offset+30+Buffer.byteLength(entry.name)+LOCAL_SLACK+entry.compressed),last=groups.at(-1);
  if(last&&entry.offset-last.end<=maxGap){last.entries.push(entry);last.end=Math.max(last.end,end);}else groups.push({start:entry.offset,end,entries:[entry]});
 }
 for(const group of groups){
  const iterator=reader.stream(group.start,group.end)[Symbol.asyncIterator]();let buffered=Buffer.alloc(0),base=group.start;
  const fill=async until=>{ // Make [base,until) available.
   const parts=[buffered];let length=buffered.length;
   while(base+length<until){const next=await iterator.next();if(next.done)throw Error('SEC bulk archive is truncated');parts.push(next.value);length+=next.value.length;}
   if(parts.length>1)buffered=Buffer.concat(parts);
  };
  const skip=async to=>{
   while(base+buffered.length<to){base+=buffered.length;const next=await iterator.next();if(next.done)throw Error('SEC bulk archive is truncated');buffered=next.value;}
   buffered=buffered.subarray(to-base);base=to;
  };
  try{
   for(const entry of group.entries){
    if(entry.offset<base)throw Error('SEC bulk entries overlap');
    await skip(entry.offset);await fill(entry.offset+30);
    const nameLength=buffered.readUInt16LE(26),dataStart=30+nameLength+buffered.readUInt16LE(28);
    if(buffered.readUInt32LE(0)!==LOCAL||dataStart>30+nameLength+65_535)throw Error(`SEC bulk entry ${entry.name} has no valid header`);
    await fill(entry.offset+dataStart+entry.compressed);
    if(buffered.toString('utf8',30,30+nameLength)!==entry.name)throw Error(`SEC bulk entry ${entry.name} has another name`);
    const data=buffered.subarray(dataStart,dataStart+entry.compressed);
    let body=null;try{body=entry.method===8?await inflate(data,entry.size):Buffer.from(data);}catch{/* reported below */}
    // One damaged company falls back to a live request; the rest stay usable.
    if(!body||body.length!==entry.size||crc32(body)!==entry.crc){onInvalid(entry.name);continue;}
    yield {name:entry.name,body};
   }
  }finally{await iterator.return?.();}
 }
}
