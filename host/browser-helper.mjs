import {FirstConfigurationHost} from './first-configuration.mjs';
import {FIRST_CONFIG_REQUEST_BYTES, parseFirstConfigRequest} from './first-configuration-protocol.mjs';
import {ResidentPackageHost} from './resident-package.mjs';
import {parseResidentPackageRequest,parseResidentPackageResult} from './resident-package-protocol.mjs';
import {SharedPreferencesHost} from './shared-preferences.mjs';
import {createIsolatedBackupComposition} from './isolated-backup-composition.mjs';
import {IsolatedBackupHost} from './isolated-backup-host.mjs';
import {TabletBackupReadPort} from './tablet-backup-read.mjs';
import {ISOLATED_BACKUP_REQUEST_BYTES, parseIsolatedBackupJson, parseIsolatedBackupBridgeRequest} from './isolated-backup-protocol.mjs';
import {IsolatedBackupPreferences} from './isolated-backup-preferences.mjs';
import {parseSharedPreferenceRequest, sharedPreferenceContext, parseSharedPreferenceResult, FRAME_LIMIT} from './shared-preferences-protocol.mjs';
import {PortableConfigurationHost} from './portable-configuration.mjs';
import {parsePortableRequest,portableContext,parsePortableResult,portableJson} from './portable-configuration-protocol.mjs';
import {NotebookArchiveHost} from './notebook-archive.mjs';
import {parseArchiveRequest as parseNotebookRequest,parseArchiveResult as parseNotebookResult} from './notebook-archive-protocol.mjs';
import {StorageInitializationHost} from './storage-initialization.mjs';
import {ServiceStopHost} from './service-stop.mjs';
import {parseServiceStopRequest,parseServiceStopResult} from './service-stop-protocol.mjs';
import {parseStorageInitializationRequest,parseStorageInitializationResult} from './storage-initialization-protocol.mjs';
import {OwnedDataV3Host} from './owned-data-v3.mjs';
import {parseOwnedV3Request,parseOwnedV3Result} from './owned-data-v3-protocol.mjs';
import {LocalModeChoiceHost} from './local-mode-choice.mjs';
import {IsolatedRootHost} from './isolated-root.mjs';
import {parseIsolatedRootRequest,parseIsolatedRootResult} from './isolated-root-protocol.mjs';
import {parseLocalModeRequest,parseLocalModeResult} from './local-mode-choice-protocol.mjs';
import {strictJson as strictLocalModeJson} from './strict-json.mjs';
import{HandwritingRecordsHost}from'./handwriting-records.mjs';
import{parseHandwritingRequest,parseHandwritingResult}from'./handwriting-records-protocol.mjs';
import {SelectedArchiveHost} from './selected-archive.mjs';
import {parseArchiveRequest,parseArchiveResult} from './selected-archive-protocol.mjs';
import {SourceCacheCleanupHost} from './source-cache-cleanup.mjs';
import {parseCleanupRequest,parseCleanupResult} from './source-cache-cleanup-protocol.mjs';
import {strictJson} from './strict-json.mjs';
import {SourceCacheInventoryHost} from './source-cache-inventory.mjs';
import {ConversationInventoryHost} from './conversation-inventory.mjs';
import {parseSourceCacheRequest,parseSourceCacheResult} from './source-cache-inventory-protocol.mjs';
import {parseConversationRequest,parseConversationResult} from './conversation-inventory-protocol.mjs';
import {ModelCredentialHost} from './model-credential.mjs';
import {parseModelCredentialRequest,parseModelCredentialResult,modelCredentialContext} from './model-credential-protocol.mjs';
import {CredentialReferenceHost} from './credential-reference.mjs';
import {parseCredentialReferenceRequest,parseCredentialReferenceResult,credentialResponseContext} from './credential-reference-protocol.mjs';
import {ResearchSettingsHost} from './research-settings.mjs';
import {parseResearchSettingsRequest,parseResearchSettingsResult,researchResponseContext} from './research-settings-protocol.mjs';
import {OrdinaryExportHost} from './ordinary-export.mjs';
import {parseExportRequest,parseExportResult,exportResponseContext} from './ordinary-export-protocol.mjs';
import { ModelSettingsHost } from './model-settings.mjs';
import { parseModelSettingsRequest,parseModelSettingsResult,modelResponseContext } from './model-settings-protocol.mjs';
import {MemorySettingsHost} from './memory-settings.mjs';
import {parseMemorySettingsRequest,parseMemorySettingsResult,memoryResponseContext} from './memory-settings-protocol.mjs';
import { ProductSettingsHost } from './product-settings.mjs';
import { BasicSettingsHost } from './basic-settings.mjs';
import { MaintenanceIO } from './maintenance-io.mjs';
import { parseProductSettingsRequest,parseProductSettingsResult } from './product-settings-protocol.mjs';
import { parseBasicSettingsRequest,parseBasicSettingsResult } from './basic-settings-protocol.mjs';
import { parseSavedConfigurationRequest, parseSavedConfigurationResult } from './saved-configuration.mjs';
import { MemoryForgetHost } from './memory-forget.mjs';
import { parseForgetRequest, parseForgetResult } from './memory-forget-protocol.mjs';
import { parseMemoryInspectionRequest, parseMemoryInspectionResult } from './memory-inspection.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WiredObserver } from './observer.mjs';
import { DriveStore } from './drive-store.mjs';
import { CapacitiesConsent } from './capacities-consent.mjs';
import { CapacitiesTablet } from './capacities-tablet.mjs';
import { CAPACITIES_CONNECTION_ACTIONS, parseCapacitiesAction, parseCapacitiesConnectionState, parseCapacitiesState, validCapacitiesConnectionRef } from './capacities-protocol.mjs';
import {TabletDriveSetupHost} from './tablet-drive-setup.mjs';
import {parseTabletDriveSetupRequest, parseTabletDriveSetupResult} from './tablet-drive-setup-protocol.mjs';
import { parsePersonalizationRequest } from './personalization.mjs';
import { ManagerDownloads } from './manager-downloads.mjs';
import { parseDownloadRequest } from './manager-download-protocol.mjs';
import { parseMemoryRequest } from './memory-query.mjs';
import { parseSavedModeRequest, parseSavedModeResult } from './saved-mode.mjs';
import { validateResult } from './observation-protocol.mjs';

import {OrdinaryRestoreHost} from './ordinary-restore.mjs';
import {parseRestoreRequest,parseRestoreResult,parseNotebookRestoreResult,restoreResponseContext} from './ordinary-restore-protocol.mjs';
import {ConversationManagementHost} from './conversation-management.mjs';
import {parseManagementRequest,parseManagementResult} from './conversation-management-protocol.mjs';
// The host starts this helper explicitly; it serves the built UI on one loopback origin.
export async function startHelper({ root, observer = new WiredObserver(), downloads = new ManagerDownloads(),
  isolatedRootStore, backupComposition, backupRestoreDestination, installedBackup,
  capacitiesFactory = options => new CapacitiesConsent(options) }) {
  const store = backupComposition?.store ?? new DriveStore();
  const io = new MaintenanceIO();
  const tabletBackup = !backupComposition ? new TabletBackupReadPort({observer, io}) : null;
  const openTabletRead = tabletBackup ? signal => tabletBackup.open(signal) : undefined;
  if (openTabletRead && installedBackup) {
    backupComposition = createIsolatedBackupComposition({...installedBackup, store, openTabletRead});
  }
  const isolatedBackup = backupComposition?.isolatedBackup ?? new IsolatedBackupHost({openTabletRead});
  let backupDocument = Symbol();
  let tabletDrive, sharedPreferences, residentPackage, serviceStop, portable, notebook, storageInitialization,
    firstConfiguration, ownedV3, localMode, isolatedRoot, product, basic, model, archive, research,
    memorySettings, credential, modelCredential, sourceCache, cacheCleanup, conversations, management,
    restore, notebookRestore, selected, handwriting;
  const invalidatePeers = owner => {
    for (const peer of [tabletDrive, sharedPreferences, residentPackage, serviceStop, portable, notebookRestore,
      notebook, storageInitialization, firstConfiguration, ownedV3, localMode, isolatedRoot, product, basic,
      model, archive, research, memorySettings, credential, modelCredential, sourceCache, cacheCleanup,
      conversations, management, restore, selected, handwriting, forget]) {
      if (peer && peer !== owner) peer.invalidate();
    }
  };
  const forget = new MemoryForgetHost({ observer,io,beforeIO:()=>invalidatePeers(forget) });
  portable=new PortableConfigurationHost({observer,io,beforeIO:()=>invalidatePeers(portable)});
  basic=new BasicSettingsHost({observer,io,beforeIO:()=>invalidatePeers(basic)});
  product=new ProductSettingsHost({observer,io,beforeIO:()=>invalidatePeers(product)});
  model=new ModelSettingsHost({observer,io,beforeIO:()=>invalidatePeers(model)});
  archive=new OrdinaryExportHost({observer,io,beforeIO:()=>invalidatePeers(archive)});
  research=new ResearchSettingsHost({observer:observer,io,beforeIO:()=>invalidatePeers(research)});
  memorySettings=new MemorySettingsHost({observer:observer,io,beforeIO:()=>invalidatePeers(memorySettings)});
  credential=new CredentialReferenceHost({observer:observer,io,beforeIO:()=>invalidatePeers(credential)});
  modelCredential=new ModelCredentialHost({observer:observer,io,beforeIO:()=>invalidatePeers(modelCredential)});
  sourceCache=new SourceCacheInventoryHost({observer:observer,io,beforeIO:()=>invalidatePeers(sourceCache)});
  ownedV3=new OwnedDataV3Host({observer:observer,io,beforeIO:()=>invalidatePeers(ownedV3)});
  storageInitialization=new StorageInitializationHost({observer:observer,io,beforeIO:()=>invalidatePeers(storageInitialization)});
  residentPackage=new ResidentPackageHost({observer,io,beforeIO:()=>invalidatePeers(residentPackage)});
  serviceStop=new ServiceStopHost({observer:observer,io,beforeIO:()=>invalidatePeers(serviceStop)});
  firstConfiguration = new FirstConfigurationHost({observer, io, beforeIO: () => invalidatePeers(firstConfiguration)});
  cacheCleanup=new SourceCacheCleanupHost({observer:observer,io,beforeIO:()=>invalidatePeers(cacheCleanup)});
  conversations=new ConversationInventoryHost({observer:observer,io,beforeIO:()=>invalidatePeers(conversations)});
  management=new ConversationManagementHost({observer:observer,io,beforeIO:()=>invalidatePeers(management)});
  restore=new OrdinaryRestoreHost({observer:observer,io,beforeIO:()=>invalidatePeers(restore)});
  notebookRestore=new OrdinaryRestoreHost({family:'notebook',observer:observer,io,beforeIO:()=>invalidatePeers(notebookRestore)});
  selected=new SelectedArchiveHost({observer:observer,io,beforeIO:()=>invalidatePeers(selected)});
  notebook=new NotebookArchiveHost({observer:observer,io,beforeIO:()=>invalidatePeers(notebook)});
  handwriting=new HandwritingRecordsHost({observer:observer,io,beforeIO:()=>invalidatePeers(handwriting)});
  localMode=new LocalModeChoiceHost({observer:observer,io,beforeIO:()=>invalidatePeers(localMode)});
  isolatedRoot=new IsolatedRootHost({observer,store:isolatedRootStore,io,beforeIO:()=>invalidatePeers(isolatedRoot),
    hasUnconfirmedBackup:connectionId=>localMode.hasUnconfirmedBackup(connectionId)});
  sharedPreferences = new SharedPreferencesHost({observer, io, beforeIO: () => invalidatePeers(sharedPreferences)});
  const backupPreferences = new IsolatedBackupPreferences({composition: backupComposition, isolatedBackup, portable, observer,
    restore, notebookRestore, restoreDestination: backupRestoreDestination, replacementRestore: !!(openTabletRead && installedBackup)});
  tabletDrive = new TabletDriveSetupHost({observer, store, io, beforeIO: () => invalidatePeers(tabletDrive)});
  const capacitiesTablet = new CapacitiesTablet({observer, io, beforeIO: () => invalidatePeers(null)});
  let capacitiesLaunch = null;
  let capacitiesBeginResponse = null;
  const capacities = capacitiesFactory({tablet: capacitiesTablet, openAuthorization: async url => {
    const target = new URL(url);
    if (target.origin !== 'https://api.capacities.io' || target.pathname !== '/oauth/authorize'
        || target.username || target.password || capacitiesLaunch || !capacitiesBeginResponse
        || capacitiesBeginResponse.destroyed || capacitiesBeginResponse.writableEnded) {
      throw Error('Capacities sign-in unavailable');
    }
    // The renderer receives only a closed state DTO. A same-origin navigation
    // consumes this URL once; OAuth parameters never cross its JSON boundary.
    capacitiesLaunch = {id: randomBytes(16).toString('hex'), url: target.href};
  }});
  observer = forget.wrap();
  const token = randomBytes(32).toString('hex');
  let origin;
  let closing;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const refuse = code => { res.writeHead(code).end(); };
    if (!origin || closing) return refuse(503);
    if (req.headers.host !== new URL(origin).host) return refuse(403);
    const url = new URL(req.url, origin);
    if (url.pathname === '/manager-capacities-open') {
      if (!/^\?launch=[a-f0-9]{32}$/.test(url.search) || req.method !== 'GET' || req.headers.cookie !== `manager_session=${token}`
          || req.headers['sec-fetch-site'] !== 'same-origin'
          || req.headers['sec-fetch-mode'] !== 'navigate'
          || req.headers['sec-fetch-dest'] !== 'document') return refuse(403);
      if (!capacitiesLaunch?.url || capacitiesLaunch.id !== url.searchParams.get('launch')) return refuse(409);
      if (capacities.status().status !== 'awaiting-consent') {
        capacitiesLaunch.url = null;
        return refuse(409);
      }
      const target = capacitiesLaunch.url;
      capacitiesLaunch.url = null;
      res.writeHead(303, {Location: target, 'Referrer-Policy': 'no-referrer'}).end();
      return;
    }
    if (url.pathname === '/manager-capacities') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin
          || req.headers['content-type'] !== 'application/json'
          || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      let body = '', bytes = 0;
      try { for await (const chunk of req) { bytes += chunk.length; if (bytes > 128) return refuse(413); body += chunk; } }
      catch { return refuse(400); }
      let action, launchId, connectionRef;
      try {
        const request = JSON.parse(body);
        if (body !== JSON.stringify(request)) throw Error('Input refused');
        action = CAPACITIES_CONNECTION_ACTIONS.includes(request.action) ? request.action : parseCapacitiesAction(request.action);
        const keys = Object.keys(request).sort().join();
        if (action === 'disconnect') {
          if (keys !== 'action,connectionRef' || !validCapacitiesConnectionRef(request.connectionRef)) throw Error('Input refused');
          connectionRef = request.connectionRef;
        } else if (action === 'cancel' || (['status', 'reconcile'].includes(action) && keys === 'action,launchId')) {
          if (keys !== 'action,launchId' || typeof request.launchId !== 'string'
              || !/^[a-f0-9]{32}$/.test(request.launchId)) throw Error('Input refused');
          launchId = request.launchId;
        } else if (keys !== 'action') throw Error('Input refused');
      } catch { return refuse(400); }
      if (res.destroyed) return;
      if (CAPACITIES_CONNECTION_ACTIONS.includes(action)) {
        try {
          const reply = action === 'disconnect' ? await capacities.disconnectConnection(connectionRef) : await capacities.inspectConnection();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(parseCapacitiesConnectionState(reply)));
        } catch { refuse(503); }
        return;
      }
      if (launchId && (!capacitiesLaunch || capacitiesLaunch.id !== launchId)) {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({contract_version: 1, status: 'selection-changed'}));
      }
      if (action === 'begin' && ['starting', 'awaiting-consent', 'handing-off', 'staged', 'reconcile-required'].includes(capacities.status().status)) {
        return refuse(409);
      }
      const interrupted = () => {
        if (capacitiesBeginResponse === res) {
          capacitiesBeginResponse = null;
          capacitiesLaunch = null;
          capacities.cancel();
        }
        res.removeListener('finish', finished);
      };
      const finished = () => {
        if (capacitiesBeginResponse === res) capacitiesBeginResponse = null;
        res.removeListener('close', interrupted);
      };
      if (action === 'begin') {
        capacitiesLaunch = null;
        capacitiesBeginResponse = res;
        res.once('close', interrupted);
        res.once('finish', finished);
      }
      try {
        const output = parseCapacitiesState(await capacities[action]());
        if (capacitiesLaunch && output.status !== 'awaiting-consent') capacitiesLaunch.url = null;
        const response = action === 'begin' ? {state: output, launchId: capacitiesLaunch?.id ?? null} : output;
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(response));
      } catch { refuse(503); }
      return;
    }
    if (url.pathname === '/manager-download') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      let body = '', bytes = 0;
      try { for await (const chunk of req) { bytes += chunk.length; if (bytes > 192) return refuse(413); body += chunk; } } catch { return refuse(400); }
      let q; try { q = JSON.parse(body); if (body !== JSON.stringify(q)) throw new Error('Input'); parseDownloadRequest(q); } catch { return refuse(400); }
      if (closing) return refuse(503);
      try { const output = await downloads.request(q); res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(output)); } catch { refuse(409); }
      return;
    }
    if (req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document' && req.headers['sec-fetch-mode'] === 'navigate' &&
        ['/', '/preview/', '/preview/index.html'].includes(url.pathname)) {
      const original = backupDocument;
      backupDocument = Symbol();
      void backupPreferences.invalidate(original);
      void firstConfiguration.invalidate(original);
      tabletBackup?.disconnect();
      isolatedBackup.invalidate();
      observer.cancel();
    }
    if (url.pathname === '/manager-shared-preferences') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json' ||
          req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks = [];
      let length = 0, request;
      try {
        for await (const chunk of req) {
          length += chunk.length;
          chunks.push(chunk);
          if (length > FRAME_LIMIT) return refuse(413);
        }
        const bytes = Buffer.concat(chunks);
        try { request = parseSharedPreferenceRequest(portableJson(bytes, FRAME_LIMIT)); }
        finally { bytes.fill(0); }
      } catch { return refuse(400); }
      finally { for (const chunk of chunks) chunk.fill(0); }
      try {
        const context = sharedPreferenceContext(request);
        const pending = sharedPreferences.request(request);
        request = null;
        const value = parseSharedPreferenceResult(await pending, context);
        if (req.aborted || res.destroyed) return;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(sharedPreferences.deliver(value)));
      } catch { refuse(503); }
      return;
    }
    if(url.pathname==='/manager-portable-configuration'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let length=0,q;
      try{for await(const chunk of req){length+=chunk.length;if(length>196608){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const raw=Buffer.concat(chunks);try{q=parsePortableRequest(portableJson(raw,196608));}finally{raw.fill(0);}}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=portableContext(q),pending=portable.request(q);q=null;const v=parsePortableResult(await pending,context,validateResult);portable.assertCurrent(v);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(v));}catch{refuse(503);}finally{q=null;}return;
    }
    if(url.pathname==='/manager-ordinary-export'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384)return refuse(413);chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseExportRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=exportResponseContext(request),pending=archive.request(request);request=null;const value=parseExportResult(await pending,context,validateResult);archive.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-research-settings'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384)return refuse(413);chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseResearchSettingsRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=researchResponseContext(request),pending=research.request(request);request=null;const value=parseResearchSettingsResult(await pending,context,validateResult);research.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-memory-settings'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384)return refuse(413);chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseMemorySettingsRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=memoryResponseContext(request),pending=memorySettings.request(request);request=null;const value=parseMemorySettingsResult(await pending,context,validateResult);memorySettings.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-handwriting-records'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}if(raw.charCodeAt(0)===0xfeff)throw Error('Input');request=strictJson(new TextEncoder().encode(raw));parseHandwritingRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=handwriting.context(request),pending=handwriting.request(request);request=null;const value=await parseHandwritingResult(await pending,context,validateResult);handwriting.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-selected-archive'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}if(raw.charCodeAt(0)===0xfeff)throw Error('Input');request=strictJson(new TextEncoder().encode(raw));parseArchiveRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=selected.context(request),pending=selected.request(request);request=null;const value=parseArchiveResult(await pending,context,validateResult);selected.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-notebook-archive'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}if(raw.charCodeAt(0)===0xfeff)throw Error('Input');request=strictJson(new TextEncoder().encode(raw));parseNotebookRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=notebook.context(request),pending=notebook.request(request);request=null;const value=parseNotebookResult(await pending,context,validateResult);notebook.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-ordinary-restore'||url.pathname==='/manager-notebook-restore'){
      const host=url.pathname==='/manager-notebook-restore'?notebookRestore:restore,parseResult=url.pathname==='/manager-notebook-restore'?parseNotebookRestoreResult:parseRestoreResult;
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}if(raw.charCodeAt(0)===0xfeff)throw Error('Input');request=strictJson(new TextEncoder().encode(raw));parseRestoreRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      if (closing) return refuse(503);
      try{const context=restoreResponseContext(request),pending=host.request(request);request=null;const value=parseResult(await pending,context,validateResult);host.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-conversation-management'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}if(raw.charCodeAt(0)===0xfeff)throw Error('Input');request=strictJson(new TextEncoder().encode(raw));parseManagementRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=management.request(request);request=null;const value=parseManagementResult(await pending,context,validateResult);management.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-source-cache-cleanup'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}if(raw.charCodeAt(0)===0xfeff)throw Error('Input');request=strictJson(new TextEncoder().encode(raw));parseCleanupRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=cacheCleanup.request(request);request=null;const value=parseCleanupResult(await pending,context,validateResult);cacheCleanup.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-conversation-inventory'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>256){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseConversationRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=conversations.request(request);request=null;const value=parseConversationResult(await pending,context,validateResult);conversations.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-storage-initialization'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>512){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseStorageInitializationRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=storageInitialization.request(request);request=null;const value=parseStorageInitializationResult(await pending,context,validateResult);storageInitialization.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-service-stop'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>512){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseServiceStopRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=serviceStop.request(request);request=null;const value=parseServiceStopResult(await pending,context,validateResult);serviceStop.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-resident-package'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>512){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseResidentPackageRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=residentPackage.request(request);request=null;const value=parseResidentPackageResult(await pending,context,validateResult);residentPackage.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-owned-data-v3'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>256){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseOwnedV3Request(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=ownedV3.request(request);request=null;const value=parseOwnedV3Result(await pending,context,validateResult);ownedV3.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-source-cache-inventory'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>256){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseSourceCacheRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=request,pending=sourceCache.request(request);request=null;const value=parseSourceCacheResult(await pending,context,validateResult);sourceCache.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-model-credential'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384){chunk.fill(0);return refuse(413);}chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseModelCredentialRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=modelCredentialContext(request),pending=modelCredential.request(request);request=null;const value=parseModelCredentialResult(await pending,context,validateResult);modelCredential.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-credential-reference'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384)return refuse(413);chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseCredentialReferenceRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=credentialResponseContext(request),pending=credential.request(request);request=null;const value=parseCredentialReferenceResult(await pending,context,validateResult);credential.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-model-settings'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>16384)return refuse(413);chunks.push(chunk);}const input=Buffer.concat(chunks);let raw;try{raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);}finally{input.fill(0);}request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseModelSettingsRequest(request);}catch{return refuse(400);}finally{for(const chunk of chunks)chunk.fill(0);chunks.length=0;}
      try{const context=modelResponseContext(request),pending=model.request(request);request=null;const value=parseModelSettingsResult(await pending,context,validateResult);model.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}finally{request=null;}return;
    }
    if(url.pathname==='/manager-product-settings'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>1024)return refuse(413);chunks.push(chunk);}const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks));request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseProductSettingsRequest(request);}catch{return refuse(400);}
      try{const value=parseProductSettingsResult(await product.request(request),request,validateResult);product.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}return;
    }
    if(url.pathname==='/manager-basic-settings'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>1024)return refuse(413);chunks.push(chunk);}const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseBasicSettingsRequest(request);}catch{return refuse(400);}
      try{const value=parseBasicSettingsResult(await basic.request(request),request,validateResult);basic.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}return;
    }
    if (url.pathname === '/manager-memory-forget') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks = []; let bytes = 0, request;
      try {
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 2048) return refuse(413); chunks.push(chunk); }
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        request = JSON.parse(raw); if (raw !== JSON.stringify(request)) throw new Error('Input'); parseForgetRequest(request);
      } catch { return refuse(400); }
      try {
        const value = await parseForgetResult(await forget.request(request), validateResult);
        forget.assertCurrent(value);
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value));
      } catch { refuse(503); }
      return;
    }
    if (url.pathname === '/manager-memory-inspection') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks = []; let bytes = 0, request;
      try {
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 1024) return refuse(413); chunks.push(chunk); }
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        request = JSON.parse(raw); if (raw !== JSON.stringify(request)) throw new Error('Input'); parseMemoryInspectionRequest(request);
      } catch { return refuse(400); }
      try {
        const value = await parseMemoryInspectionResult(await observer.inspectMemory(request), request, validateResult);
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value));
      } catch { refuse(503); }
      return;
    }
    if (url.pathname === '/manager-saved-configuration') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks=[];let bytes=0,request;
      try {
        for await(const chunk of req){bytes+=chunk.length;if(bytes>256)return refuse(413);chunks.push(chunk);}
        const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
        request=JSON.parse(raw);if(raw!==JSON.stringify(request))throw Error('Input');parseSavedConfigurationRequest(request);
      }catch{return refuse(400);}
      try {
        const pending=observer.inspectSavedConfiguration(request),generation=observer.generation;
        const value=parseSavedConfigurationResult(await pending,request,validateResult);
        if(generation!==observer.generation)throw Error('Inspection invalidated');
        res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));
      }catch{refuse(503);}
      return;
    }
    if (url.pathname === '/manager-isolated-backup' || url.pathname === '/manager-first-configuration') {
      const first = url.pathname === '/manager-first-configuration';
      const flow = first ? firstConfiguration : backupPreferences;
      const limit = first ? FIRST_CONFIG_REQUEST_BYTES : ISOLATED_BACKUP_REQUEST_BYTES;
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const admittedDocument = backupDocument;
      const chunks = []; let bytes = 0, request;
      try {
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > limit) return refuse(413);
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        request = first ? parseFirstConfigRequest(portableJson(raw, limit)) :
          parseIsolatedBackupBridgeRequest(parseIsolatedBackupJson(raw, limit));
      } catch { return refuse(400); }
      const callerCurrent = () => !closing && admittedDocument === backupDocument;
      if (!callerCurrent() || res.destroyed) return refuse(409);
      let abandon;
      const onAbandon = cancel => {
        abandon = cancel;
        const abandoned = () => { if (!res.writableFinished) cancel(); };
        res.once('close', abandoned);
        res.once('finish', () => res.removeListener('close', abandoned));
      };
      try {
        const value = await flow.request(request, {document: admittedDocument, callerCurrent, onAbandon});
        if (res.destroyed) { abandon?.(); return; }
        if (!callerCurrent()) {
          abandon?.();
          return refuse(409);
        }
        const result = flow.deliver(value, request, callerCurrent);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
      } catch {
        abandon?.();
        if (!res.destroyed) refuse(503);
      }
      return;
    }
    if(url.pathname==='/manager-isolated-root'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>512)return refuse(413);chunks.push(chunk);}request=parseIsolatedRootRequest(strictLocalModeJson(Buffer.concat(chunks)));}catch{return refuse(400);}
      try{const value=parseIsolatedRootResult(await isolatedRoot.request(request),request,validateResult);isolatedRoot.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}return;
    }
    if(url.pathname==='/manager-local-mode-choice'){
      if(url.search||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json'||req.headers.cookie!==`manager_session=${token}`)return refuse(403);
      const chunks=[];let bytes=0,request;
      try{for await(const chunk of req){bytes+=chunk.length;if(bytes>512)return refuse(413);chunks.push(chunk);}request=parseLocalModeRequest(strictLocalModeJson(Buffer.concat(chunks)));}catch{return refuse(400);}
      try{const value=parseLocalModeResult(await localMode.request(request),request,validateResult);localMode.assertCurrent(value);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));}catch{refuse(503);}return;
    }
    if (url.pathname === '/manager-saved-mode') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks = []; let bytes = 0, request;
      try {
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 256) return refuse(413); chunks.push(chunk); }
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        request = JSON.parse(raw); if (raw !== JSON.stringify(request)) throw new Error('Input'); parseSavedModeRequest(request);
      } catch { return refuse(400); }
      try {
        const value = parseSavedModeResult(await observer.inspectSavedMode(request), request, validateResult);
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value));
      } catch { refuse(503); }
      return;
    }
    if (url.pathname === '/manager-memory-query') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks = []; let bytes = 0, request;
      try {
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 16384) return refuse(413); chunks.push(chunk); }
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        request = JSON.parse(raw); if (raw !== JSON.stringify(request)) throw new Error('Input'); parseMemoryRequest(request);
      } catch { return refuse(400); }
      try { const value = await observer.memoryQuery(request); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); }
      catch { refuse(503); }
      return;
    }
    if (url.pathname === '/manager-personalization') {
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      let body, bytes = 0; const chunks = [];
      try { for await (const chunk of req) { bytes += chunk.length; if (bytes > 131072) return refuse(413); chunks.push(chunk); } body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); } catch { return refuse(400); }
      let request;
      try { request = JSON.parse(body); if (body !== JSON.stringify(request)) throw new Error('Noncanonical input'); parsePersonalizationRequest(request); } catch { return refuse(400); }
      try { const value = await observer.personalization(request); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); }
      catch { refuse(503); }
      return;
    }
    if (url.pathname === '/manager-tablet-drive') {
      if (url.search || req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' ||
          req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      const chunks = []; let bytes = 0, request;
      try {
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 512) return refuse(413); chunks.push(chunk); }
        request = parseTabletDriveSetupRequest(strictJson(Buffer.concat(chunks)));
      } catch { return refuse(400); }
      if (closing) return refuse(503);
      try {
        const value = await tabletDrive.request(request);
        if (closing || req.aborted) return refuse(409);
        parseTabletDriveSetupResult(tabletDrive.assertCurrent(value), request);
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value));
      } catch { return refuse(409); }
      return;
    }
    if (url.pathname === '/manager-host') {
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' ||
          req.headers.cookie !== `manager_session=${token}`) return refuse(403);
      let body = '', bytes = 0;
      try {
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 64) return refuse(413); body += chunk; }
      } catch { return refuse(400); }
      let value;
      try { value = JSON.parse(body); } catch { return refuse(400); }
      if (!value || typeof value !== 'object' || Object.keys(value).join() !== 'action' || !['identity', 'observe', 'cancel', 'inspect-owned', 'inspect-runtime'].includes(value.action)) return refuse(400);
      try {
        if (value.action === 'cancel' && tabletBackup) {
          tabletBackup.disconnect();
          isolatedBackup.invalidate();
        }
        const output = value.action === 'identity' ? { contract_version: 1, kind: 'browser', transport: 'wired-maintenance' } :
          value.action === 'cancel' ? observer.cancel() : value.action === 'inspect-runtime' ? await observer.inspectRuntime() : value.action === 'inspect-owned' ? await observer.inspectOwned() :
          await (tabletBackup ? tabletBackup.observe(() => observer.observe()) : observer.observe());
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(output));
      } catch { return refuse(409); }
      return;
    }
    if (req.method !== 'GET' || !url.pathname.startsWith('/preview/')) return refuse(404);
    try {
      const relative = decodeURIComponent(url.pathname.slice('/preview/'.length)) || 'index.html';
      const file = path.resolve(root, relative);
      if (!file.startsWith(path.resolve(root) + path.sep) || !['.html', '.js', '.css', '.ico'].includes(path.extname(file))) return refuse(404);
      res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ico': 'image/x-icon' })[path.extname(file)]);
      if (relative === 'index.html') res.setHeader('Set-Cookie', `manager_session=${token}; HttpOnly; SameSite=Strict; Path=/`);
      res.end(await readFile(file));
    } catch { refuse(404); }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  const close = () => closing ??= Promise.resolve().then(async () => {
    backupDocument = Symbol();
    capacitiesLaunch = null;
    capacitiesBeginResponse = null;
    const stopped = new Promise((resolve, reject) => server.close(error => {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    }));
    const download = downloads.active?.promise;
    const stopBackup = backupComposition ? [() => backupComposition.dispose()] :
      [() => isolatedBackup.dispose()];
    const results = await Promise.allSettled([
      () => restore.dispose(),
      () => notebookRestore.dispose(),
      ...stopBackup,
      () => downloads.dispose(),
      () => server.closeAllConnections(),
      () => sharedPreferences.dispose(),
      () => portable.dispose(),
      () => observer.cancel(),
      () => localMode.dispose(),
      () => isolatedRoot.dispose(),
      () => tabletDrive.dispose(),
      () => download,
      () => stopped,
      () => firstConfiguration.dispose(),
      () => capacities.dispose(),
      () => backupPreferences.dispose(),
    ].map(stop => Promise.resolve().then(stop)));
    const [ordinary, notebook, backup] = results;
    const preferences = results.at(-1);
    const cleanupPending = ordinary.value === true || notebook.value === true || backup.value?.cleanupPending === true ||
      preferences.value?.cleanupPending === true || [ordinary, notebook, backup, preferences].some(result => result.reason?.cleanupPending === true);
    if (results.some(result => result.status === 'rejected')) {
      throw Object.assign(Error('Manager browser helper shutdown failed'), {cleanupPending});
    }
    return {cleanupPending};
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    origin = `http://127.0.0.1:${server.address().port}`;
  } catch (error) {
    await close();
    throw error;
  }
  return { origin, server, close };
}
