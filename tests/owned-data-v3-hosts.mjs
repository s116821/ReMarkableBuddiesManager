import {showPanel,readTabletFor,disconnectFor} from './fixtures/navigation.mjs';
import {verifyOwnedV3Quiescence} from './fixtures/owned-v3-quiescence.mjs';
import {verifyOwnedV3AppBoundaries} from './fixtures/owned-v3-app-boundaries.mjs';
import {chromium,_electron as electron,expect} from '@playwright/test';
import {mkdtemp,mkdir,rm,readFile,writeFile} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {startHelper} from '../host/browser-helper.mjs';
import {generation4Fixture,tablet,identity,vectors} from './fixtures/owned-data-v3.mjs';
import {lanes as sixteen} from './fixtures/maintenance-sixteen-lanes.mjs';
const generation6Report={
 ...JSON.parse(vectors.find(v=>v.id==='maximum-u64-complete-total').raw_utf8),
 current_generation_format:6,
 retained_generation_formats:[1,2,3,4,6],
};
const reports=new Map(vectors.map(v=>[v.id,v.raw_utf8]));
reports.set('complete-generation6',JSON.stringify(generation6Report)+'\n');
reports.set('malformed-generation6-count',JSON.stringify({...generation6Report,observed_files:'08'})+'\n');
const lanes={...sixteen,localModeChoice:{key:'local_mode_choice',begin:()=>({action:'begin',...identity})}};
const routes={localModeChoice:'local-mode-choice',inspectOwnedV3:'owned-data-v3',productSettings:'product-settings',handwritingRecords:'handwriting-records',selectedArchive:'selected-archive',ordinaryRestore:'ordinary-restore',conversationManagement:'conversation-management',sourceCacheCleanup:'source-cache-cleanup',inspectSourceCache:'source-cache-inventory',inspectConversations:'conversation-inventory',modelSettings:'model-settings',basicSettings:'basic-settings',memoryForget:'memory-forget',ordinaryExport:'ordinary-export',researchSettings:'research-settings',memorySettings:'memory-settings',credentialReference:'credential-reference',modelCredential:'model-credential'};
const packaged=process.argv.includes('--packaged');await mkdir('test-results',{recursive:true});
async function isolate(context,origin){await context.route('**/*',r=>{const u=r.request().url();if(u.startsWith('https://api.github.com/repos/s116821/'))return r.fulfill({status:404,headers:{'Access-Control-Allow-Origin':'*'},body:'{}'});if(u.startsWith('file:')||origin&&new URL(u).origin===origin)return r.continue();return r.abort();});}
async function matrix(request,control){
 let exclusions=0,invalidations=0;
 for(const [name,a]of Object.entries(lanes)){
  const ready=(await request(name,a.begin()))[a.key];assert.ok(name.startsWith('inspect')?ready.status==='reported':ready.reference,name);
  const v=(await request('inspectOwnedV3',identity)).owned_data_v3;assert.equal(v.status,'reported');
  if(!name.startsWith('inspect')){const q=a.change?{action:'save',...identity,reference:ready.reference,change:a.change}:a.changes?{action:'save',...identity,reference:ready.reference,changes:a.changes}:name==='memoryForget'?{action:'confirm',reference:ready.reference}:name==='localModeChoice'?{action:'choose',...identity,reference:ready.reference}:{action:name==='conversationManagement'?'prepare':name==='handwritingRecords'?'confirm-remove':name==='selectedArchive'?'confirm-export':'confirm',...identity,reference:ready.reference,invocation:randomUUID()};
   if(!['conversationManagement','handwritingRecords','selectedArchive','ordinaryRestore','sourceCacheCleanup'].includes(name))delete q.invocation;
   const r=(await request(name,q))[a.key];assert.ok(['invalidated','unavailable','not-dispatched'].includes(r.state),name+':'+r.state);invalidations++;}
  await control.hold();const pending=request('inspectOwnedV3',identity);await control.entered();try{const before=await control.snapshot(),r=(await request(name,a.begin()))[a.key];assert.equal(name.startsWith('inspect')?r.status:r.state,'busy',name);assert.deepEqual(await control.snapshot(),before);exclusions++;}finally{await control.release();}await pending;
  await control.hold();const q=a.begin();if(['handwritingRecords','selectedArchive'].includes(name))q.action='inspect';const peer=request(name,q);await control.entered();try{const before=await control.snapshot();assert.equal((await request('inspectOwnedV3',identity)).owned_data_v3.status,'busy');assert.deepEqual(await control.snapshot(),before);exclusions++;}finally{await control.release();}await peer;
 }
 console.log(JSON.stringify({actual_factory_peers:Object.keys(lanes).length,busy_directions:exclusions,preview_invalidations:invalidations}));
}
async function preserveUnknown(request){const r=(await request('localModeChoice',{action:'begin',...identity})).local_mode_choice;const lost=(await request('localModeChoice',{action:'choose',...identity,reference:r.reference})).local_mode_choice;assert.equal(lost.state,'unknown');const before=await request('localModeChoice',{action:'retained'});await request('inspectOwnedV3',identity);assert.deepEqual(await request('localModeChoice',{action:'retained'}),before);}
async function ui(page,control,capture){
 await showPanel(page,'storage');
 const inspect=page.getByRole('button',{name:'Inspect stored data including notebooks',exact:true}),status=page.getByTestId('owned-v3-status'),view=page.getByTestId('owned-v3-view');
 await readTabletFor(page,'storage');await expect(inspect).toBeEnabled();assert.equal((await control.snapshot()).reads,0);
 await inspect.click();await expect(status).toHaveText('Complete');await expect(view).toContainText('Notebook metadata (included above)');for(const width of [390,1280]){await page.setViewportSize({width,height:1100});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await capture(width);}
 await control.mode('complete-generation6');
 await inspect.click();
 await expect(status).toHaveText('Complete');
 await expect(view).toContainText('Complete apparent bytes: 18,446,744,073,709,551,615');
 const archivedSource=view.getByRole('row').filter({hasText:'Archived source metadata'});
 await expect(archivedSource.getByRole('cell')).toHaveText(['Archived source metadata','1','20']);
 await view.getByText('Inspection details',{exact:true}).click();
 await expect(view.getByText('Observed current format: 6; retained formats: 1, 2, 3, 4, 6.',{exact:true})).toBeVisible();
 for(const mode of ['format-enum-one-over','malformed-generation6-count']){
  await control.mode(mode);
  const before=await control.snapshot();
  await inspect.click();
  await expect(status).toHaveText('Stored data inspection unavailable');
  await expect(view).toHaveCount(0);
  const after=await control.snapshot();
  assert.equal(after.reads,before.reads+1);
  assert.equal(after.calls,before.calls+1);
 }
 for(const mode of ['maximum-u64-complete-total','overflow-unknown-not-saturated','partial-notebook-not-inspected']){await control.mode(mode);await inspect.click();await expect(status).toHaveText(mode==='maximum-u64-complete-total'?'Complete':'Some data could not be checked');await expect(view).toContainText(mode==='maximum-u64-complete-total'?'18,446,744,073,709,551,615':mode==='overflow-unknown-not-saturated'?'Unknown':'Not checked');}
 for(const event of ['stop','pagehide','hidden','refresh']){
  await control.mode('complete-generation4');await control.hold();await inspect.click();await control.entered();
  if(event==='stop')await page.getByRole('button',{name:'Stop waiting',exact:true}).click();
  else if(event==='pagehide')await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  else if(event==='hidden')await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));delete document.visibilityState;});
  else await readTabletFor(page,'storage');
  await expect(view).toHaveCount(0);await control.release();await control.idle();await expect(status).not.toHaveText('Complete');await expect(view).toHaveCount(0);
 }
 await control.mode('complete-generation4');await inspect.click();await expect(status).toHaveText('Complete');const html=await page.content();for(const secret of ['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','stdout_base64','owner_actor','lease_identity_check'])assert.equal(html.includes(secret),false);
}
const f=generation4Fixture();const helper=await startHelper({root:path.resolve(packaged?'dist/manager/browser':'test-results/development/browser'),observer:f.observer,downloads:{dispose(){}}});const browser=await chromium.launch();
try{
 const context=await browser.newContext();await isolate(context,helper.origin);const page=await context.newPage();await page.goto(helper.origin+'/preview/');
 const request=async(name,q)=>{const r=await context.request.post(helper.origin+'/manager-'+routes[name],{headers:{Origin:helper.origin,'Content-Type':'application/json'},data:q});assert.equal(r.status(),200,name);return r.json();};
 const control={hold:async()=>{let resolve;const promise=new Promise(r=>{resolve=r;});f.v3.gate={resolve,promise,entered:false};},entered:()=>expect.poll(()=>f.v3.gate?.entered).toBe(true),snapshot:async()=>({calls:f.v3.calls,reads:f.v3.reads,cancels:f.observer.cancels}),release:async()=>{const g=f.v3.gate;f.v3.gate=null;g.resolve();},idle:()=>expect.poll(()=>f.v3.active).toBe(0),mode:async id=>{f.v3.raw=reports.get(id);}};
 await request('inspectOwnedV3',identity);await matrix(request,control);await preserveUnknown(request);f.v3.reads=0;
 for(const [origin,q,code]of [['https://invalid.example',identity,403],[helper.origin,{...identity,path:'PRIVATE'},400]]){const r=await context.request.post(helper.origin+'/manager-owned-data-v3',{headers:{Origin:origin,'Content-Type':'application/json'},data:q});assert.equal(r.status(),code);}
 await ui(page,control,width=>page.locator('section[aria-labelledby="owned-v3-title"]').screenshot({path:`test-results/owned-v3-browser-${packaged?'production':'development'}-${width}.png`}));
 await verifyOwnedV3AppBoundaries(page);
 await verifyOwnedV3Quiescence(page,{holdPoll:async mode=>{let enter,release;const entered=new Promise(r=>{enter=r;}),wait=new Promise(r=>{release=r;});const handler=async route=>{if(route.request().postDataJSON().action!=='observe')return route.continue();let response;if(mode==='late-reply')response=await route.fetch();enter();await wait;if(response)await route.fulfill({response});else await route.continue();};await page.route('**/manager-host',handler);return {entered:()=>entered,release:async()=>release(),cleanup:()=>page.unroute('**/manager-host',handler)};},snapshot:async()=>[f.v3.calls,f.observer.cancels]});
 console.log('Actual browser guarded route, complete/exact/unknown/uninspected, Stop/lifecycle/late fences and responsive UI pass; synthetic transport');
}finally{f.v3.gate?.resolve();await browser.close();await helper.close();}
const folder=await mkdtemp(path.join(os.tmpdir(),'manager-owned-v3-')),env={...process.env};for(const name of Object.keys(env))if(name.startsWith('MANAGER_'))delete env[name];Object.assign(env,{MANAGER_TEST:'1',MANAGER_TEST_DEFER_LOAD:'1',MANAGER_TEST_PROFILE:folder});
const app=await electron.launch({executablePath:packaged?path.resolve(`out/packages/ReMarkableBuddiesManager-${process.platform}-x64/${process.platform==='win32'?'ReMarkableBuddiesManager.exe':'ReMarkableBuddiesManager'}`):undefined,args:[...(packaged?[]:['.']),...(process.platform==='linux'?['--disable-gpu']:[])],env});
try{
 const page=await app.firstWindow();await page.waitForLoadState('domcontentloaded');await isolate(app.context());
 await app.evaluate(async({app},fixture)=>{const require=process.mainModule.require.bind(process.mainModule),path=require('node:path'),root=app.isPackaged?path.join(process.resourcesPath,'host'):path.join(app.getAppPath(),'host'),{WiredObserver}=require(path.join(root,'observer.mjs')),{generation4Fixture}=require(path.join(fixture.root,'tests/fixtures/owned-data-v3.mjs'));globalThis.v3Harness=generation4Fixture();WiredObserver.prototype.observe=async function(){globalThis.v3Observer=this;this.lastObservation=structuredClone(fixture.tablet);return {contract_version:1,status:'observed',observation:this.lastObservation};};WiredObserver.prototype.run=async function(...args){return globalThis.v3Harness.observer.run.apply(this,args);};},{root:path.resolve('.'),tablet});
 await app.evaluate(async({app,BrowserWindow})=>{await BrowserWindow.getAllWindows()[0].loadFile(`${app.getAppPath()}/dist/manager/browser/index.html`);BrowserWindow.getAllWindows()[0].show();});
 // Run every frozen raw vector on this actual Electron runtime, including its packaged copy.
 const verdicts=await app.evaluate(({app},rows)=>{const require=process.mainModule.require.bind(process.mainModule),path=require('node:path'),root=app.isPackaged?path.join(process.resourcesPath,'host'):path.join(app.getAppPath(),'host'),{parseOwnedV3Raw}=require(path.join(root,'owned-data-v3-private.mjs'));return rows.map(row=>{try{parseOwnedV3Raw(Buffer.from(row.raw_utf8));return true;}catch{return false;}});},vectors);assert.deepEqual(verdicts,vectors.map(v=>v.expected_valid));
 for(const code of ['window.managerHost.inspectOwnedV3()','window.managerHost.inspectOwnedV3({}, {})','window.managerHost.inspectOwnedV3({path:"PRIVATE"})'])assert.equal(await page.evaluate(code+'.then(()=>false,()=>true)'),true);
 assert.equal(await app.evaluate(async({ipcMain,BrowserWindow})=>{const h=ipcMain._invokeHandlers.get('manager:inspectOwnedV3'),c=BrowserWindow.getAllWindows()[0].webContents;let refused=0;for(const e of [{},{sender:c,senderFrame:{url:c.getURL()}}])try{await h(e,{});}catch{refused++;}return refused;}),2);
 await readTabletFor(page,'tablet');
 await disconnectFor(page,'storage');const request=(name,q)=>page.evaluate(({name,q})=>window.managerHost[name](q),{name,q});
 const control={
  hold:()=>app.evaluate(()=>{let resolve;const promise=new Promise(r=>{resolve=r;});globalThis.v3Harness.v3.gate={resolve,promise,entered:false};}),
  entered:()=>expect.poll(()=>app.evaluate(()=>globalThis.v3Harness.v3.gate?.entered)).toBe(true),
  snapshot:()=>app.evaluate(()=>({calls:globalThis.v3Harness.v3.calls,reads:globalThis.v3Harness.v3.reads,cancels:globalThis.v3Observer.generation})),
  release:()=>app.evaluate(()=>{const s=globalThis.v3Harness.v3,g=s.gate;s.gate=null;g.resolve();}),
  idle:()=>expect.poll(()=>app.evaluate(()=>globalThis.v3Harness.v3.active)).toBe(0),
  mode:id=>app.evaluate((_e,raw)=>{globalThis.v3Harness.v3.raw=raw;},reports.get(id)),
 };
 await matrix(request,control);await preserveUnknown(request);await app.evaluate(()=>{globalThis.v3Harness.v3.reads=0;});await page.reload();
 await ui(page,control,async width=>{
  const section=page.locator('section[aria-labelledby="owned-v3-title"]'),desiredHeight=Math.ceil(await section.evaluate(el=>el.getBoundingClientRect().height))+80;
  const content=await app.evaluate(({BrowserWindow},{width,height})=>{const w=BrowserWindow.getAllWindows()[0];w.setContentSize(width,height);return w.getContentSize();},{width,height:desiredHeight});
  const capture=async suffix=>{const png=await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG().toString('base64'));await writeFile(`test-results/owned-v3-electron-${packaged?'packaged':'source'}-${width}${suffix}.png`,Buffer.from(png,'base64'));};
  const probe=Buffer.from(await app.evaluate(async({BrowserWindow})=>(await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64')),'base64'),scale=probe.readUInt32BE(16)/width,viewportHeight=Math.min(desiredHeight,content[1],Math.floor(probe.readUInt32BE(20)/scale));
  await page.setViewportSize({width,height:viewportHeight});await section.evaluate(el=>el.scrollIntoView({block:'start'}));await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await capture('');
  if((await section.boundingBox()).height>viewportHeight){await section.evaluate(el=>el.scrollIntoView({block:'end'}));await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await capture('-bottom');}
 });
 if(packaged){const resources=await app.evaluate(()=>process.resourcesPath);for(const name of ['owned-data-v3.mjs','owned-data-v3-private.mjs','owned-data-v3-protocol.mjs','owned_data_v3_transport.py'])assert.deepEqual(await readFile(path.join(resources,'host',name)),await readFile(path.join('host',name)));}
 console.log('Actual Electron guarded IPC and all43 numeric/vector admissions, UI and lifetime controls pass; synthetic transport');
}finally{await app.evaluate(()=>globalThis.v3Harness.v3.gate?.resolve()).catch(()=>{});await app.close();await rm(folder,{recursive:true,force:true});}
