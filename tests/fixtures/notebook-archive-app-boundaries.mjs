import {showPanel} from './navigation.mjs';
import {expect} from '@playwright/test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {conversation} from './conversation-management.mjs';
import {ids} from './handwriting-records.mjs';
const reference=JSON.parse(await readFile(new URL('./conversation-inventory-reference-vectors.json',import.meta.url),'utf8'));
export async function verifyNotebookArchiveAppBoundaries(page){
 await showPanel(page,'notebook');
 if(!await page.evaluate(()=>!!window.ng?.getComponent))return;
 const review=page.getByRole('button',{name:'Preview notebook export',exact:true});
 const ready=async()=>{await expect.poll(()=>page.evaluate(()=>{const a=window.ng.getComponent(document.querySelector('app-root'));return a.sourceCachePeerBusy()||a.notebookArchive().busy;})).toBe(false);await page.evaluate(()=>window.ng.getComponent(document.querySelector('app-root')).notebookController.clear());await page.locator('#notebook-archive-path').fill('/home/root/backups/preview');await review.click();await expect(page.getByTestId('notebook-archive-status')).toContainText('Review what will be copied');};
 const outgoing=[...reference.outgoing_idle_controllers,'conversationController','managementController','restoreController','selectedController','handwritingController','productController','localModeController','ownedV3Controller','storageInitializationController','savedConfigurationController'];assert.equal(outgoing.length,20);
 await page.evaluate(names=>{const a=window.ng.getComponent(document.querySelector('app-root'));a.notebookClears={};for(const name of names){const c=a[name],old=c.clear.bind(c);c.clear=(...args)=>{a.notebookClears[name]=(a.notebookClears[name]??0)+1;return old(...args);};}},outgoing);
 await ready();const counts=await page.evaluate(()=>window.ng.getComponent(document.querySelector('app-root')).notebookClears);assert.equal(Object.keys(counts).length,20);assert.ok(Object.values(counts).every(x=>x===1),JSON.stringify(counts));
 const boundaries=[...reference.incoming_boundaries.map(x=>[x.method,x.argument]),[reference.separate_forget_receipt.method,reference.separate_forget_receipt.argument],['inspectConversations',null],...['inspect','prepare','confirm'].map(x=>['manageConversation',x]),['checkManagement',null],['prepareRestore',null],['confirmRestore',null],['checkRestore',null],['inspectArchive',null],['previewArchive',null],['confirmArchive',null],['checkArchive',null],['queryHandwriting',null],['inspectHandwriting',null],['prepareHandwriting',null],['confirmHandwriting',null],['checkHandwriting',null],['beginProduct',null],['saveProduct',null],['checkProduct',null],['inspectOwnedV3',null],['beginLocalMode',null],['chooseLocalMode',null],['refreshLocalMode',null],['beginStorageInitialization',null],['confirmStorageInitialization',null],['checkStorageInitialization',null]];
 for(const busy of [true,false])for(const [method,action]of boundaries){await ready();const result=await page.evaluate(async({method,action,conversation,ids,busy})=>{const a=window.ng.getComponent(document.querySelector('app-root')),t=a.connection().observation,r={document:conversation,conversation,reference:'0'.repeat(64),connection_id:t.connection_id,boot_id:t.boot_id,state:'unknown',status_available:true};
   if(method==='prepareForget')a.forgetHead=()=>({fact:{key:{profile:'11111111-1111-4111-8111-111111111111',scope:{kind:'global'},fact:conversation}}});if(method==='confirmCleanup')a.cacheCleanup.set({...a.cacheCleanup(),view:{state:'ready',reference:r.reference}});if(method==='checkCleanup')a.cleanupController.state.retained.push(r);if(method==='forgetAction')a.forget.set({...a.forget(),reference:r.reference});if(method==='prepareCleanup')a.cleanupController.select(r.document);
   if(method==='manageConversation'){if(action==='inspect'){a.conversationInventory.set({...a.conversationInventory(),view:{complete:true,candidates:[conversation]}});a.managementController.select(conversation);}else{const s={...a.managementController.state,view:{state:action==='prepare'?'inspected':'ready',reference:r.reference,preview:{conversation,turns:0,source_records:0,export_associations:0}}};a.managementController.state=s;a.conversationManagement.set(s);}}
   if(method==='prepareRestore')a.restoreController.setDraft('/home/root/backups/ordinary');if(method==='confirmRestore')a.ordinaryRestore.set({...a.ordinaryRestore(),view:{state:'ready',reference:r.reference}});
   if(method==='inspectArchive'||method==='previewArchive')a.selectedController.setDraft('/home/root/backups/history-new');if(method==='confirmArchive')a.selectedArchive.set({...a.selectedArchive(),view:{state:'ready',reference:r.reference}});if(method==='checkArchive'){r.original_outcome='unknown';r.expired=false;}
   if(method==='queryHandwriting'||method==='inspectHandwriting'){const state={...a.handwritingController.state,profile:ids.profile,correction:ids.correction};a.handwritingController.state=state;a.handwritingRecords.set(state);}
   if(method==='prepareHandwriting'){const state={...a.handwritingController.state,result:{state:'inspected',view:{profile:ids.profile,correction:ids.correction,heads:[{state:'value',sample_availability:'available'}]}}};a.handwritingController.state=state;a.handwritingRecords.set(state);}
   if(method==='confirmHandwriting')a.handwritingRecords.set({...a.handwritingRecords(),result:{state:'prepared'}});
   if(method==='chooseLocalMode')a.localModeChoice.set({...a.localModeChoice(),backupSetup:false,view:{state:'ready'},retained:[]});
   if(method==='confirmStorageInitialization')a.storageInitialization.set({...a.storageInitialization(),view:{state:'ready',reference:r.reference}});
   const c=a.notebookController,old=c.clear;let calls=0,pending;c.clear=function(...args){calls++;return old.apply(this,args);};if(busy)a.notebookArchive.set({...c.state,busy:true});
   try{
    if(method==='beginLocalMode'||method==='chooseLocalMode')pending=a[method]();
    else pending=a[method](['prepareRestore','confirmRestore'].includes(method)?'legacy':method==='forgetAction'||method==='manageConversation'?action:method==='inspectHandwriting'?{profile:ids.profile,correction:ids.correction}:r);
   }finally{c.clear=old;}
   const result={calls,cleared:a.notebookArchive().view===null};if(busy)a.notebookArchive.set(c.state);await pending;return result;
  },{method,action,conversation,ids,busy});assert.deepEqual(result,{calls:busy?0:1,cleared:!busy},method+' '+action+' busy='+busy);}
 console.log('Actual development App:'+boundaries.length+' notebook peer Busy guards/incoming invalidations and'+outgoing.length+' outgoing clears pass');
}
