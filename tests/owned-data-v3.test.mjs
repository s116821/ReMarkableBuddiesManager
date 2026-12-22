import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';
import {parseOwnedV3Raw} from '../host/owned-data-v3-private.mjs';
import {parseOwnedV3View,parseOwnedV3Request,parseOwnedV3Result} from '../host/owned-data-v3-protocol.mjs';
import {OwnedDataV3Host} from '../host/owned-data-v3.mjs';import {MaintenanceIO} from '../host/maintenance-io.mjs';import {validateResult} from '../host/observation-protocol.mjs';
import {tablet} from './fixtures/memory-inspection.mjs';import {localModeFixture} from './fixtures/local-mode-choice.mjs';
const vectors=JSON.parse(readFileSync(new URL('./fixtures/owned-data-v3-vectors.json',import.meta.url))).cases;
const raw=vectors[0].raw_utf8,q={connection_id:tablet.connection_id,boot_id:tablet.boot_id};
const defer=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function setup(options={}){const io=options.io??new MaintenanceIO(),state={calls:0,hooks:0,cancels:0,raw,onRun:null};const observer={lastObservation:structuredClone(tablet),cancel(){state.cancels++;},async run(action,input){assert.equal(action,'owned-data-v3');assert.deepEqual(Object.keys(input).sort(),['boot_id','budget_ms','connection_id']);assert.ok(input.budget_ms>0&&input.budget_ms<=12000);state.calls++;if(state.onRun)await state.onRun();return {contract_version:1,status:'observed',observation:structuredClone(this.lastObservation),owned_data_v3_raw:{status:'reported',stdout_base64:Buffer.from(state.raw).toString('base64')}};}};const host=new OwnedDataV3Host({observer,io,beforeIO:()=>{state.hooks++;options.beforeIO?.();},...options});return {io,state,observer,host};}
for(const v of vectors)test(`frozen literal vector: ${v.id} (synthetic admission, not filesystem evidence)`,()=>{const b=Buffer.from(v.raw_utf8);assert.equal(b.length,v.raw_bytes);assert.equal(createHash('sha256').update(b).digest('hex'),v.raw_sha256);if(!v.expected_valid)assert.throws(()=>parseOwnedV3Raw(b));else{const view=parseOwnedV3Raw(b);assert.equal(view.schema_version,1);assert.equal(Object.keys(view).length,21);for(const k of ['owner_actor','current_generation','report_version','lease_identity_check','byte_basis','excluded_scopes'])assert.equal(Object.hasOwn(view,k),false);assert.deepEqual(parseOwnedV3View(view),view);}});
test('raw framing, UTF8/BOM, canonical integer spelling, duplicate fields and inclusive 32KiB',()=>{
 for(const b of [Buffer.from([255,10]),Buffer.concat([Buffer.from([239,187,191]),Buffer.from(raw)]),Buffer.from(raw+raw),Buffer.from(raw.slice(0,-1)),Buffer.from(raw.replace('"report_version":3','"report_version":3,"report_version":3')),Buffer.from(raw.replace('"report_version":3','"report_version":-0')),Buffer.from(raw.replace('"report_version":3','"report_version":3.00000000000000001'))])assert.throws(()=>parseOwnedV3Raw(b));
 const padded=Buffer.from(raw.slice(0,-1)+' '.repeat(32768-Buffer.byteLength(raw))+'\n');assert.equal(padded.length,32768);parseOwnedV3Raw(padded);assert.throws(()=>parseOwnedV3Raw(Buffer.concat([Buffer.from(' '),padded])));
});
test('lossless maximum u64 survives private reduction and closed public revalidation',()=>{
 const row=vectors.find(v=>v.id==='maximum-u64-complete-total');const view=parseOwnedV3Raw(Buffer.from(row.raw_utf8));assert.equal(view.observed_apparent_bytes,'18446744073709551615');
 for(const edit of [v=>{v.owner_actor='PRIVATE';},v=>{v.observed_files='8\n';},v=>{v.shared_media_files='18446744073709551615';},v=>{v.observed_apparent_bytes='18446744073709551614';},v=>{v.storage.cache.files='4097';},v=>{v.observed_notebook_records['notebook-stage'].files='999';},v=>{v.schema_version=3;}]){const bad=structuredClone(view);edit(bad);assert.throws(()=>parseOwnedV3View(bad));}
});
test('generation 6 admission agrees in raw and public v3 reports',()=>{
 const report=JSON.parse(raw),view=parseOwnedV3Raw(Buffer.from(raw));
 const read=values=>parseOwnedV3Raw(Buffer.from(JSON.stringify({...report,...values})+'\n'));
 for(const formats of [
  {current_generation_format:6,retained_generation_formats:[]},
  {current_generation_format:3,retained_generation_formats:[6]},
  {current_generation_format:6,retained_generation_formats:[1,2,3,4,6]},
 ]){
  const expected={...view,...formats};
  assert.deepEqual(read(formats),expected);
  assert.deepEqual(parseOwnedV3View(expected),expected);
 }
 for(const values of [
  {current_generation_format:5},
  {retained_generation_formats:[5]},
  {current_generation_format:7},
  {retained_generation_formats:[7]},
  {retained_generation_formats:[6,6]},
  {retained_generation_formats:[6,4]},
  {current_generation_format:3,retained_generation_formats:[1,2]},
  {current_generation_format:6,observed_files:'08'},
  {current_generation_format:6,observed_notebook_records:{...view.observed_notebook_records,'notebook-plan':{files:'2',apparent_bytes:'20'}}},
 ]){
  assert.throws(()=>read(values));
  assert.throws(()=>parseOwnedV3View({...view,...values}));
 }
 assert.throws(()=>parseOwnedV3Raw(Buffer.from(raw.replace('"current_generation_format":4','"current_generation_format":6.0'))));
});
test('public request, identities, cap and response shape cannot carry authority or raw data',async()=>{
 const f=setup(),v=await f.host.request(q);assert.equal(v.owned_data_v3.status,'reported');parseOwnedV3Result(v,q,validateResult);
 for(const bad of [{...q,path:'/private'},{...q,budget_ms:1},{...q,boot_id:q.boot_id+'\n'},null,[]])assert.throws(()=>parseOwnedV3Request(bad));
 for(const edit of [v=>{v.raw='PRIVATE';},v=>{v.observation.connection_id='f'.repeat(64);},v=>{v.owned_data_v3.view.raw='PRIVATE';},v=>{v.owned_data_v3.status='busy';}]){const bad=structuredClone(v);edit(bad);assert.throws(()=>parseOwnedV3Result(bad,q,validateResult));}
 f.host.invalidate();assert.throws(()=>f.host.assertCurrent(v));
});
test('Busy preserves owner, hooks, cancellation and I/O; invalidated old result releases no new owner',async()=>{
 const f=setup(),entered=defer(),gate=defer();f.state.onRun=async()=>{entered.resolve();await gate.promise;};const pending=f.host.request(q);await entered.promise;const before=[f.state.calls,f.state.hooks,f.state.cancels];assert.equal((await f.host.request(q)).owned_data_v3.status,'busy');assert.deepEqual([f.state.calls,f.state.hooks,f.state.cancels],before);f.host.invalidate();const other=f.io.acquire('other','other','save');gate.resolve();assert.equal((await pending).owned_data_v3.status,'unavailable');assert.equal(f.io.owns(other),true);
});
test('13s bound and old timer/finally cannot cancel a newer invocation',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let now=0;const f=setup({now:()=>now});f.state.onRun=()=>new Promise(()=>{});const pending=f.host.request(q);f.host.invalidate();const other=f.io.acquire('other','other','save');now=13001;t.mock.timers.tick(13001);assert.equal((await pending).owned_data_v3.status,'unavailable');assert.equal(f.state.cancels,0);assert.equal(f.io.owns(other),true);
});
test('read alone expires at13s and can release only its original token',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let now=0;const f=setup({now:()=>now});f.state.onRun=()=>new Promise(()=>{});const p=f.host.request(q);now=13001;t.mock.timers.tick(13001);assert.equal((await p).owned_data_v3.status,'unavailable');assert.equal(f.state.cancels,1);assert.ok(f.io.acquire('new','new','save'));
});
test('real Local-only unknown record survives read admission without reconciliation or replay',async()=>{
 const local=localModeFixture({raw:'partial'}),identity={connection_id:local.observer.lastObservation.connection_id,boot_id:local.observer.lastObservation.boot_id};const ready=await local.begin();await local.request('choose',ready.local_mode_choice.reference);const before=await local.host.request({action:'retained'}),count=local.chooseCount;
 const f=setup({io:local.io,beforeIO:()=>local.host.invalidate()});local.host.beforeIO=()=>f.host.invalidate();await f.host.request(identity);assert.deepEqual(await local.host.request({action:'retained'}),before);assert.equal(local.chooseCount,count);
});
test('unsupported CLI differs from reported producer unsupported; no implicit retry or legacy call',async()=>{
 const f=setup();f.observer.run=async()=>({contract_version:1,status:'observed',observation:tablet,owned_data_v3_raw:{status:'unsupported',stdout_base64:null}});const v=await f.host.request(q);assert.equal(v.owned_data_v3.status,'unsupported');assert.equal(v.owned_data_v3.view,null);
});
test('valid producer refusals stay reported refusals rather than healthy empty storage',async()=>{for(const status of ['busy','unavailable','unsupported']){const f=setup(),r=JSON.parse(raw);Object.assign(r,{status,owner_actor:null,current_generation:null,current_generation_format:null,retained_generation_formats:[],observed_files:'0',observed_apparent_bytes:'0',complete_apparent_bytes:null,storage:{},observed_domains:{},observed_notebook_records:{},domain_accounting_complete:false,cache_inspected:false,shared_media_files:'0',shared_media_apparent_bytes:'0',issues:{'state-unverifiable':'1'},lease_identity_check:'unavailable'});f.state.raw=JSON.stringify(r)+'\n';const v=await f.host.request(q);assert.equal(v.owned_data_v3.status,'reported');assert.equal(v.owned_data_v3.view.status,status);assert.equal(v.owned_data_v3.view.complete_apparent_bytes,null);}});
test('connection or boot change while awaiting output refuses stale bytes',async()=>{for(const key of ['connection_id','boot_id']){const f=setup(),entered=defer(),gate=defer();f.state.onRun=async()=>{entered.resolve();await gate.promise;};const pending=f.host.request(q);await entered.promise;f.observer.lastObservation[key]=key==='boot_id'?'99999999-9999-4999-8999-999999999999':'f'.repeat(64);gate.resolve();assert.equal((await pending).owned_data_v3.status,'unavailable');}});
test('known notebook subset bytes cannot exceed parent even beside an unknown sibling',()=>{const r=JSON.parse(raw);r.status='partial';r.complete_apparent_bytes=null;r.domain_accounting_complete=false;r.issues={'byte-count-overflow':'1'};r.observed_notebook_records['notebook-stage'].apparent_bytes=null;r.observed_notebook_records['notebook-plan'].apparent_bytes='41';assert.throws(()=>parseOwnedV3Raw(Buffer.from(JSON.stringify(r)+'\n')));});
