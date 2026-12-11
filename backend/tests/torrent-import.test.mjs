import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const ts = createRequire(new URL('../../frontend/package.json', import.meta.url))('typescript');
function load(relative, dependencies) {
  const module = {exports:{}};
  const code = ts.transpileModule(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'), {compilerOptions:{target:7,module:1,esModuleInterop:true}}).outputText;
  vm.runInNewContext(code, {module,exports:module.exports,Buffer,require(name) {if (!(name in dependencies)) throw new Error('Unexpected dependency'); return dependencies[name];}});
  return module.exports;
}
const service = load('../src/services/TorrentImportService.ts', {'node:crypto':crypto});
const {importTorrent, TorrentImportError, MAX_TORRENT_BYTES} = service;
function encode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length+':'),value]);
  if (typeof value === 'string') return encode(Buffer.from(value));
  if (typeof value === 'number') return Buffer.from('i'+value+'e');
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'),...value.map(encode),Buffer.from('e')]);
  return Buffer.concat([Buffer.from('d'),...Object.keys(value).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))).flatMap(key=>[encode(key),encode(value[key])]),Buffer.from('e')]);
}
const piece = crypto.createHash('sha1').update('x').digest();
const info = patch => ({length:1,name:'CloudSaver-test.txt','piece length':16384,pieces:piece,...patch});
const torrent = patch => encode({announce:'https://tracker.invalid/never-requested',info:info(patch)});
const fails = (input, code='TORRENT_INVALID', filename='fixture.torrent') => assert.throws(()=>importTorrent(input,filename),error=>error instanceof TorrentImportError && error.code===code);

test('valid binary v1 fixture derives hash from exact original info bytes without tracker fetches', () => {
  const source=fs.readFileSync(new URL('./fixtures/torrent-import-v1.torrent',import.meta.url));
  const expected=crypto.createHash('sha1').update(encode(info())).digest('hex');
  const result=importTorrent(source,encodeURIComponent('测试种子.TORRENT'));
  assert.equal(result.magnet,'magnet:?xt=urn:btih:'+expected);
  assert.equal(result.name,'CloudSaver-test.txt');
  assert.equal(result.fileCount,1); assert.equal(result.totalSize,1);
  assert.deepEqual(Object.keys(result).sort(),['fileCount','magnet','name','totalSize']);
  const originalInfo=encode(info({'unknown-binary-field':Buffer.from([0,255,1,128])}));
  const withBinary=Buffer.concat([Buffer.from('d4:info'),originalInfo,Buffer.from('e')]);
  assert.equal(importTorrent(withBinary,'a.torrent').magnet,'magnet:?xt=urn:btih:'+crypto.createHash('sha1').update(originalInfo).digest('hex'));
});

test('multifile and v1-compatible hybrid imports count paths and total bytes',()=>{
  const data={name:'Series','piece length':16384,pieces:piece,files:[{length:1,path:['Season 1','a.mkv']},{length:2,path:['Season 1','b.mkv']}]};
  for (const value of [data,{...data,'meta version':2,'file tree':{}}]) {
    const result=importTorrent(encode({info:value}),'series.torrent');
    assert.equal(result.fileCount,2); assert.equal(result.totalSize,3);
  }
});

test('only real torrent extension and bounded non-empty binary bodies are accepted',()=>{
  for(const filename of ['a.js','a.torrent.js','../a.torrent','a%00.torrent','bad%ZZ.torrent','a%2fb.torrent','x'.repeat(3073)+'.torrent']) fails(torrent(),'TORRENT_EXTENSION_REQUIRED',filename);
  assert.throws(()=>importTorrent(torrent(),undefined),error=>error instanceof TorrentImportError && error.code==='TORRENT_EXTENSION_REQUIRED');
  for(const body of [undefined,{},'d4:info',Buffer.alloc(0)]) fails(body,'TORRENT_REQUIRED');
  fails(Buffer.alloc(MAX_TORRENT_BYTES+1),'TORRENT_TOO_LARGE');
  fails(Buffer.from('<script>globalThis.hacked=true</script>'));
  assert.equal(globalThis.hacked,undefined);
});

test('bencode rejects duplicate or unsorted keys, trailing data, broken framing and numeric disguises',()=>{
  for(const source of ['','d4:infoi1ee','d4:infoee','d4:info0:e','d4:infoi01ee','d4:infoi-0ee','d4:infoi9007199254740992ee','d4:infod1:bi1e1:ai2eee','d4:infod1:ai1e1:ai2eee']) {
    if(source) fails(Buffer.from(source));
  }
  fails(Buffer.concat([torrent(),Buffer.from('garbage')]));
  fails(Buffer.concat([Buffer.from('d4:info'),encode(info()),Buffer.from('4:info'),encode(info()),Buffer.from('e')]));
  for(const buffer of [Buffer.from([100,52,58,105,110,102,111,105,0xb1,101,101]),Buffer.from([100,52,58,105,110,102,111,49,0xb0,58,...Buffer.alloc(10,97),101])]) fails(buffer);
  for(let cut=1;cut<20;cut++) fails(torrent().subarray(0,cut));
});

test('reader limits recursive structures, excessive nodes, byte lengths and files',()=>{
  fails(Buffer.from('d4:info'+'l'.repeat(40)+'e'.repeat(40)+'e'),'TORRENT_LIMIT_EXCEEDED');
  fails(Buffer.from('d4:info'+'l'+'0:'.repeat(50001)+'ee'),'TORRENT_LIMIT_EXCEEDED');
  fails(Buffer.from('d4:info999999999999999999999:aee'));
  const entries=Array.from({length:10001},(_,i)=>({length:1,path:[String(i)]}));
  fails(encode({info:{name:'files',files:entries,'piece length':16384,pieces:piece}}),'TORRENT_LIMIT_EXCEEDED');
});

test('invalid v1 structures and unsupported pure-v2 files return clear fixed errors',()=>{
  const {pieces,...withoutPieces}=info();
  fails(encode({info:{...withoutPieces,'meta version':2,'file tree':{}}}),'TORRENT_V2_UNSUPPORTED');
  fails(torrent({'meta version':3}),'TORRENT_VERSION_UNSUPPORTED');
  for(const patch of [{pieces:Buffer.alloc(19)},{pieces:Buffer.alloc(0)},{'piece length':0},{'piece length':2**32},{length:-1},{length:0},{length:32768},{name:Buffer.from([0xff])},{name:'../evil'},{name:'..'},{'name.utf-8':'..'},{files:[]}]) fails(torrent(patch));
});

test('file path traversal, absolute paths, hidden unsafe alternatives, duplicates and symlinks fail closed',()=>{
  const multi=files=>encode({info:{name:'files','piece length':16384,pieces:piece,files}});
  for(const path of [['..','x'],['.','x'],['/root'],['a\\b'],['C:'],['a\u0000b'],[],[Buffer.from([0xff])]]) fails(multi([{length:1,path}]));
  fails(multi([{length:1,path:['safe'],'path.utf-8':['..']}]));
  fails(multi([{length:1,path:['..'],'path.utf-8':['safe']}]));
  fails(multi([{length:1,path:['x']},{length:1,path:['x']}]));
  fails(multi([{length:1,path:['x']},{length:1,path:['x','nested']}]));
  fails(multi([{length:1,path:['x']},{length:1,path:['x-other']},{length:1,path:['x','nested']}]));
  fails(multi([{length:1,path:['x'],'symlink path':['outside']}]));
  fails(multi([{length:1,path:['x'],attr:'l'}]));
});

function response(){return {statusCode:200,headers:{},body:null,setHeader(k,v){this.headers[k]=v;return this;},status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};}
function middlewareHarness(error){
  let called=0; let options;
  const exports=load('../src/middleware/torrentUpload.ts',{express:{raw(value){options=value;return (_req,_res,callback)=>{called++;callback(error);};}},'../services/TorrentImportService':service});
  return {...exports,get called(){return called;},get options(){return options;}};
}
test('upload middleware enforces authentication, exact type, no compression and 4MiB parser bound',()=>{
  const h=middlewareHarness(); let next=0;
  assert.equal(h.options.limit,MAX_TORRENT_BYTES);assert.equal(h.options.inflate,false);
  for(const [req,status,code] of [[{headers:{}},401,'AUTH_REQUIRED'],[{user:{userId:'alice'},headers:{'content-type':'application/json'}},415,'TORRENT_UNSUPPORTED_TYPE'],[{user:{userId:'alice'},headers:{'content-type':'application/x-bittorrent','content-encoding':'gzip'}},415,'TORRENT_UNSUPPORTED_ENCODING']]) {
    const res=response();h.torrentUpload(req,res,()=>next++);assert.equal(res.statusCode,status);assert.equal(res.body.code,code);
  }
  assert.equal(h.called,0);assert.equal(next,0);
  h.torrentUpload({user:{userId:'alice'},headers:{'content-type':'application/x-bittorrent'}},response(),()=>next++);
  assert.equal(h.called,1);assert.equal(next,1);
});
test('body-parser failures are sanitized JSON and never forward raw errors',()=>{
  for(const [error,status,code] of [[{type:'entity.too.large',message:'Cookie=secret'},413,'TORRENT_TOO_LARGE'],[{type:'request.aborted',stack:'private'},400,'TORRENT_INVALID']]){
    const h=middlewareHarness(error),res=response();
    h.torrentUpload({user:{userId:'alice'},headers:{'content-type':'application/x-bittorrent'}},res,()=>{throw new Error('must not continue');});
    assert.equal(res.statusCode,status);assert.equal(res.body.code,code);assert.equal(res.headers['Cache-Control'],'no-store');assert.doesNotMatch(JSON.stringify(res.body),/secret|Cookie|private|stack/);
  }
});
test('controller returns safe import metadata only; invalid data never becomes executable or reaches Quark',()=>{
  const h=middlewareHarness();
  const {importTorrentFile}=load('../src/controllers/torrentImport.ts',{'../services/TorrentImportService':service,'../middleware/torrentUpload':h});
  const res=response();importTorrentFile({body:torrent(),headers:{'x-torrent-filename':'a.torrent'}},res);
  assert.equal(res.statusCode,200);assert.match(res.body.data.magnet,/^magnet:\?xt=urn:btih:[0-9a-f]{40}$/);assert.equal(res.headers['Cache-Control'],'no-store');
  const bad=response();importTorrentFile({body:Buffer.from('malicious script'),headers:{'x-torrent-filename':'a.torrent'}},bad);
  assert.equal(bad.statusCode,400);assert.equal(bad.body.code,'TORRENT_INVALID');
  const unknown=response();h.writeTorrentImportError(unknown,new Error('JWT_SECRET=never'));
  assert.equal(unknown.statusCode,500);assert.doesNotMatch(JSON.stringify(unknown.body),/JWT|never/);
});
