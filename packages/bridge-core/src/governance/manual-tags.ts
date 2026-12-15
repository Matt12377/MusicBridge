/** 随手修仅替换已确认的字段，保留原有图、歌词、曲序和未知块。格式无法证明时拒绝原件写回。 */
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('标签格式或容量超限，保留原件。请使用预检台单独检查');
}
const word = (n:number) => { const b=Buffer.alloc(4); b.writeUInt32LE(n); return b; };
function sync(n:number) { return Buffer.from([n>>>21&127,n>>>14&127,n>>>7&127,n&127]); }
const length = (b:Buffer, i:number) => {
  check(i+4<=b.length && b.subarray(i,i+4).every(v=>v<128));
  return b.subarray(i,i+4).reduce((n,v)=>n*128+v,0);
};
type Tags = Record<string,string>;
const hex = (b:Buffer,i:number,n:number)=>b.toString('latin1',i,i+n);
function id3(raw:Buffer, values:Tags) {
  const ver=raw.length?raw[3]:4;
  check(!raw.length || (hex(raw,0,3)==='ID3' && [3,4].includes(ver!) && raw[5]===0 && length(raw,6)+10<=raw.length));
  const frames:Buffer[]=[];
  for(let p=10;p<raw.length;) {
    if (!raw[p]) { check(raw.subarray(p).every(v=>!v)); break; }
    const id=hex(raw,p,4), size=ver===4?length(raw,p+4):raw.readUInt32BE(p+4);
    const next=p+10+size;
    check(/^[A-Z0-9]{4}$/u.test(id) && next<=raw.length && raw.readUInt16BE(p+8)===0);
    if (id==='APIC') check(size<=800*1024);
    if (!(id in values)) frames.push(raw.subarray(p,next));
    p=next;
  }
  for (const [id,s] of Object.entries(values)) {
    const value=id==='COMM'?'eng\0'+s:s;
    const payload=ver===4?Buffer.from('\x03'+value):
      Buffer.concat([Buffer.from(id==='COMM'?'\x01eng\xff\xfe\x00\x00':'\x01','latin1'),Buffer.from('\ufeff'+s,'utf16le')]);
    const l=word(payload.length);l.writeUInt32BE(payload.length);
    frames.push(Buffer.concat([Buffer.from(id),ver===4?sync(payload.length):l,Buffer.alloc(2),payload]));
  }
  const body=Buffer.concat(frames);
  check(body.length<1024*1024-10);
  return Buffer.concat([Buffer.from('ID3'),Buffer.from([ver!,0,0]),sync(body.length),body]);
}
function riff(key:string,payload:Buffer) {
  return Buffer.concat([Buffer.from(key),word(payload.length),payload,Buffer.alloc(payload.length%2)]);
}
function wave(raw:Buffer,tags:Tags) {
  check(hex(raw,0,4)==='RIFF' && hex(raw,8,4)==='WAVE' && raw.readUInt32LE(4)===raw.length-8);
  const parts:Buffer[]=[Buffer.from(raw.subarray(0,12))];
  const frames:Tags={},info:Tags={};
  for (const [field,a,b] of [['title','TIT2','INAM'],['artist','TPE1','IART'],['album','TALB','IPRD'],['year','TDRC','ICRD'],['primaryGenre','TCON','IGNR'],['editionLabel','COMM','ICMT']] as const) {
    if (tags[field]) frames[a]=info[b]=tags[field]!;
  }
  const prior:Buffer[]=[];
  let prev:Buffer|undefined, audio=0, infoSeen=false;
  for (let p=12;p<raw.length;) {
    const key=hex(raw,p,4),n=raw.readUInt32LE(p+4),end=p+8+n,next=end+n%2;
    check(next<=raw.length);
    if (key.toLowerCase()==='id3 ') {
      check(!prev);prev=raw.subarray(p+8,end);
    } else if(key==='LIST' && hex(raw,p+8,4)==='INFO'){
      check(!infoSeen);infoSeen=true;
      for(let j=p+12;j<end;) {
        const s=raw.readUInt32LE(j+4),e=j+8+s+s%2;check(e<=end);
        if (!(hex(raw,j,4) in info)) prior.push(raw.subarray(j,e));
        j=e;
      }
    } else {
      if(key==='data') audio+=n;
      parts.push(raw.subarray(p,next));
    }
    p=next;
  }
  if (prev?.[3]===3 && frames.TDRC) { frames.TYER=frames.TDRC;delete frames.TDRC; }
  for (const [k,v] of Object.entries(info)) prior.push(riff(k,Buffer.from(v+'\0')));
  parts.push(riff('LIST',Buffer.concat([Buffer.from('INFO'),...prior])),riff('id3 ',id3(prev??Buffer.alloc(0),frames)));
  const result=Buffer.concat(parts);
  check(audio && result.length-audio<=1536*1024);
  result.writeUInt32LE(result.length-8,4);
  return result;
}
function vorbis(raw:Buffer,tags:Tags) {
  const values:Tags={};
  const names:Tags={title:'TITLE',artist:'ARTIST',album:'ALBUM',year:'DATE',editionLabel:'EDITION',primaryGenre:'GENRE'};
  for (const [key,value] of Object.entries(tags)) if (names[key]) values[names[key]!]=value;
  const vendor=raw.length ? raw.subarray(4,4+raw.readUInt32LE(0)):Buffer.from('Mousa');
  let pos=vendor.length+4;
  const count=raw.length?raw.readUInt32LE(pos):0;
  check(count<65536);pos+=4;
  const fields:Buffer[]=[];
  for (let i=0;i<count;i++) {
    const n=raw.readUInt32LE(pos);pos+=4;
    check(pos+n<=raw.length);
    const field=raw.subarray(pos,pos+n);pos+=n;
    const k=field.toString('utf8').split('=',1)[0]!.toUpperCase();
    if (!(k in values) && !(k==='YEAR' && values.DATE)) fields.push(field);
  }
  check(!raw.length || pos===raw.length);
  for (const [k,v] of Object.entries(values)) fields.push(Buffer.from(k+'='+v));
  return Buffer.concat([word(vendor.length),vendor,word(fields.length),...fields.flatMap(f=>[word(f.length),f])]);
}
function flac(raw:Buffer,tags:Tags) {
  check(hex(raw,0,4)==='fLaC');
  const blocks:Buffer[]=[];
  let comment=false,p=4;
  for (;;) {
    const key=raw[p]!&127, size=raw.readUIntBE(p+1,3),next=p+4+size;
    check((p!==4 || (key===0 && size===34)) && next<raw.length && blocks.length<2047);
    if(key===6) check(size<=800*1024);
    if(key===4) {
      check(!comment);comment=true;
      const data=vorbis(raw.subarray(p+4,next),tags);
      const h=Buffer.alloc(4);h[0]=4;h.writeUIntBE(data.length,1,3);
      blocks.push(Buffer.concat([h,data]));
    } else if(key!==1) {
      const b=Buffer.from(raw.subarray(p,next));b[0]=key;blocks.push(b);
    }
    const last=raw[p]!&128;p=next;if(last) break;
  }
  if(!comment) {
    const data=vorbis(Buffer.alloc(0),tags),h=Buffer.alloc(4);h[0]=4;h.writeUIntBE(data.length,1,3);
    blocks.push(Buffer.concat([h,data]));
  }
  const last=blocks.at(-1)!;last[0]=last[0]!|128;
  const meta=Buffer.concat(blocks);check(meta.length<=1536*1024 && blocks.length<2048);
  return Buffer.concat([Buffer.from('fLaC'),meta,raw.subarray(p)]);
}
export function replaceConfirmedTags(raw:Buffer,ext:string,tags:Tags):Buffer {
  for (const value of Object.values(tags)) check(value && !/[\x00-\x1f\ufffd]|https?:\/\/|www\.|\?{3}/iu.test(value));
  if(ext==='.flac')return flac(raw,tags);
  if(ext==='.wav')return wave(raw,tags);
  throw new Error('仅支持为独立 WAV 或 FLAC 单曲写回标签，其他格式保留私有修改');
}
