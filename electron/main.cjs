const { app, BrowserWindow, session, shell, ipcMain } = require('electron');
const { stat } = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const GUIDE = 'https://github.com/s116821/RemarkableBuddiesDocs';
const browserHelperMode = app.isPackaged && process.argv.slice(1).includes('--browser-helper');

async function runBrowserHelper(hostRoot) {
  let helper, quitting = false, stopped = false, stopping;
  const stop = (code = 0) => stopping ??= Promise.resolve().then(async () => {
    let cleanupPending;
    try {
      const result = await helper?.close();
      cleanupPending = result?.cleanupPending;
    } catch (error) {
      cleanupPending = error?.cleanupPending;
      code = 1;
    }
    finally {
      if (cleanupPending) console.error('Manager could not confirm backup staging cleanup');
      if (code) console.error('Manager browser helper unavailable');
      stopped = true;
      if (code) app.exit(code);
      else app.quit();
    }
  });
  // Wait for startup to settle before allowing quit to complete.
  const startup = (async () => {
    const { startHelper } = await import(pathToFileURL(path.join(hostRoot, 'browser-helper.mjs')).href);
    const root = path.join(app.getAppPath(), 'dist', 'manager', 'browser');
    if (!(await stat(path.join(root, 'index.html'))).isFile()) throw Error('Missing browser UI');
    helper = await startHelper({root, installedBackup: {hostRoot, stagingParent: path.join(app.getPath('userData'), 'backup-staging')}});
  })();
  const quit = () => { void startup.then(() => stop(), () => stop(1)); };
  app.on('before-quit', event => {
    if (stopped) return;
    event.preventDefault();
    quitting = true;
    quit();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    quitting = true;
    quit();
  });
  try {
    await startup;
    if (quitting) return;
    const origin = new URL(helper.origin);
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port || origin.origin !== helper.origin) {
      throw Error('Invalid helper origin');
    }
    const url = new URL('/preview/', origin).href;
    if (process.env.MANAGER_TEST !== '1') await shell.openExternal(url);
    if (quitting) return;
    if (process.env.MANAGER_TEST === '1') globalThis.managerBrowserHelperOrigin = origin.origin;
    console.log('Open the local Manager: ' + url);
  } catch { await stop(1); }
}

app.setName('ReMarkableBuddies Manager');
if (process.env.MANAGER_TEST === '1' && process.env.MANAGER_TEST_PROFILE) app.setPath('userData', process.env.MANAGER_TEST_PROFILE);
app.whenReady().then(async () => {
  const hostRoot = app.isPackaged ? path.join(process.resourcesPath, 'host') : path.join(__dirname, '../host');
  if (browserHelperMode) return runBrowserHelper(hostRoot);
  const {createIsolatedBackupComposition} =
    await import(pathToFileURL(path.join(hostRoot, 'isolated-backup-composition.mjs')).href);
  const {TabletBackupReadPort} = await import(pathToFileURL(path.join(hostRoot, 'tablet-backup-read.mjs')).href);
  const { WiredObserver, validateResult } = await import(pathToFileURL(path.join(hostRoot, 'observer.mjs')).href);
  const { parseMemoryInspectionRequest, parseMemoryInspectionResult } = await import(pathToFileURL(path.join(hostRoot, 'memory-inspection.mjs')).href);
  const { parseSavedConfigurationRequest, parseSavedConfigurationResult } = await import(pathToFileURL(path.join(hostRoot, 'saved-configuration.mjs')).href);
  const { parseSavedModeRequest, parseSavedModeResult } = await import(pathToFileURL(path.join(hostRoot, 'saved-mode.mjs')).href);
  const { MemoryForgetHost } = await import(pathToFileURL(path.join(hostRoot, 'memory-forget.mjs')).href);
  const { parseForgetRequest, parseForgetResult } = await import(pathToFileURL(path.join(hostRoot, 'memory-forget-protocol.mjs')).href);
  const {OrdinaryExportHost}=await import(pathToFileURL(path.join(hostRoot,'ordinary-export.mjs')).href);
  const {parseExportRequest,parseExportResult,exportResponseContext}=await import(pathToFileURL(path.join(hostRoot,'ordinary-export-protocol.mjs')).href);
  const { ModelSettingsHost }=await import(pathToFileURL(path.join(hostRoot,'model-settings.mjs')).href);
  const { parseModelSettingsRequest,parseModelSettingsResult,modelResponseContext }=await import(pathToFileURL(path.join(hostRoot,'model-settings-protocol.mjs')).href);
  const {ResearchSettingsHost}=await import(pathToFileURL(path.join(hostRoot,'research-settings.mjs')).href);
  const {parseResearchSettingsRequest,parseResearchSettingsResult,researchResponseContext}=await import(pathToFileURL(path.join(hostRoot,'research-settings-protocol.mjs')).href);
  const {CredentialReferenceHost}=await import(pathToFileURL(path.join(hostRoot,'credential-reference.mjs')).href);
  const {parseCredentialReferenceRequest,parseCredentialReferenceResult,credentialResponseContext}=await import(pathToFileURL(path.join(hostRoot,'credential-reference-protocol.mjs')).href);
  const {MemorySettingsHost}=await import(pathToFileURL(path.join(hostRoot,'memory-settings.mjs')).href);
  const {parseMemorySettingsRequest,parseMemorySettingsResult,memoryResponseContext}=await import(pathToFileURL(path.join(hostRoot,'memory-settings-protocol.mjs')).href);
  const { ProductSettingsHost }=await import(pathToFileURL(path.join(hostRoot,'product-settings.mjs')).href);
  const { BasicSettingsHost }=await import(pathToFileURL(path.join(hostRoot,'basic-settings.mjs')).href);
  const {LocalModeChoiceHost}=await import(pathToFileURL(path.join(hostRoot,'local-mode-choice.mjs')).href);
  const {IsolatedRootHost}=await import(pathToFileURL(path.join(hostRoot,'isolated-root.mjs')).href);
  const {parseIsolatedRootRequest,parseIsolatedRootResult}=await import(pathToFileURL(path.join(hostRoot,'isolated-root-protocol.mjs')).href);
  const {parseLocalModeRequest,parseLocalModeResult}=await import(pathToFileURL(path.join(hostRoot,'local-mode-choice-protocol.mjs')).href);
  const { MaintenanceIO }=await import(pathToFileURL(path.join(hostRoot,'maintenance-io.mjs')).href);
  const { parseProductSettingsRequest,parseProductSettingsResult }=await import(pathToFileURL(path.join(hostRoot,'product-settings-protocol.mjs')).href);
  const { parseBasicSettingsRequest,parseBasicSettingsResult }=await import(pathToFileURL(path.join(hostRoot,'basic-settings-protocol.mjs')).href);
  const rawObserver = new WiredObserver({ script: path.join(hostRoot, 'wired_observer.py') });
  const {ModelCredentialHost}=await import(pathToFileURL(path.join(hostRoot,'model-credential.mjs')).href);
  const {parseModelCredentialRequest,parseModelCredentialResult,modelCredentialContext}=await import(pathToFileURL(path.join(hostRoot,'model-credential-protocol.mjs')).href);
  const {StorageInitializationHost}=await import(pathToFileURL(path.join(hostRoot,'storage-initialization.mjs')).href);
  const {NotebookArchiveHost}=await import(pathToFileURL(path.join(hostRoot,'notebook-archive.mjs')).href);
  const {parseArchiveRequest:parseNotebookRequest,parseArchiveResult:parseNotebookResult}=await import(pathToFileURL(path.join(hostRoot,'notebook-archive-protocol.mjs')).href);
  const {ServiceStopHost}=await import(pathToFileURL(path.join(hostRoot,'service-stop.mjs')).href);
  const {ResidentPackageHost}=await import(pathToFileURL(path.join(hostRoot,'resident-package.mjs')).href);
  const {parseResidentPackageRequest,parseResidentPackageResult}=await import(pathToFileURL(path.join(hostRoot,'resident-package-protocol.mjs')).href);
  const {parseServiceStopRequest,parseServiceStopResult}=await import(pathToFileURL(path.join(hostRoot,'service-stop-protocol.mjs')).href);
  const {FirstConfigurationHost}=await import(pathToFileURL(path.join(hostRoot,'first-configuration.mjs')).href);
  const {parseFirstConfigRequest}=await import(pathToFileURL(path.join(hostRoot,'first-configuration-protocol.mjs')).href);
  const {parseStorageInitializationRequest,parseStorageInitializationResult}=await import(pathToFileURL(path.join(hostRoot,'storage-initialization-protocol.mjs')).href);
  const {OwnedDataV3Host}=await import(pathToFileURL(path.join(hostRoot,'owned-data-v3.mjs')).href);
  const {parseOwnedV3Request,parseOwnedV3Result}=await import(pathToFileURL(path.join(hostRoot,'owned-data-v3-protocol.mjs')).href);
  const {SourceCacheInventoryHost}=await import(pathToFileURL(path.join(hostRoot,'source-cache-inventory.mjs')).href);
  const {ConversationInventoryHost}=await import(pathToFileURL(path.join(hostRoot,'conversation-inventory.mjs')).href);
  const {parseSourceCacheRequest,parseSourceCacheResult}=await import(pathToFileURL(path.join(hostRoot,'source-cache-inventory-protocol.mjs')).href);
  const {parseConversationRequest,parseConversationResult}=await import(pathToFileURL(path.join(hostRoot,'conversation-inventory-protocol.mjs')).href);
  const {SourceCacheCleanupHost}=await import(pathToFileURL(path.join(hostRoot,'source-cache-cleanup.mjs')).href);
  const {parseCleanupRequest,parseCleanupResult}=await import(pathToFileURL(path.join(hostRoot,'source-cache-cleanup-protocol.mjs')).href);
  const {HandwritingRecordsHost}=await import(pathToFileURL(path.join(hostRoot,'handwriting-records.mjs')).href);
  const {parseHandwritingRequest,parseHandwritingResult}=await import(pathToFileURL(path.join(hostRoot,'handwriting-records-protocol.mjs')).href);
  const {SelectedArchiveHost}=await import(pathToFileURL(path.join(hostRoot,'selected-archive.mjs')).href);
  const {parseArchiveRequest,parseArchiveResult}=await import(pathToFileURL(path.join(hostRoot,'selected-archive-protocol.mjs')).href);
  const {OrdinaryRestoreHost}=await import(pathToFileURL(path.join(hostRoot,'ordinary-restore.mjs')).href);
  const {parseRestoreRequest,parseRestoreResult,parseNotebookRestoreResult,restoreResponseContext}=await import(pathToFileURL(path.join(hostRoot,'ordinary-restore-protocol.mjs')).href);
  const {ConversationManagementHost}=await import(pathToFileURL(path.join(hostRoot,'conversation-management.mjs')).href);
  const {parseManagementRequest,parseManagementResult}=await import(pathToFileURL(path.join(hostRoot,'conversation-management-protocol.mjs')).href);
  const {PortableConfigurationHost}=await import(pathToFileURL(path.join(hostRoot,'portable-configuration.mjs')).href);
  const {SharedPreferencesHost, registerSharedPreferenceHandler} = await import(pathToFileURL(path.join(hostRoot, 'shared-preferences.mjs')).href);
  const {TabletDriveSetupHost} = await import(pathToFileURL(path.join(hostRoot, 'tablet-drive-setup.mjs')).href);
  const {parseTabletDriveSetupRequest, parseTabletDriveSetupResult} = await import(pathToFileURL(path.join(hostRoot, 'tablet-drive-setup-protocol.mjs')).href);
  const io = new MaintenanceIO();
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
  const forget = new MemoryForgetHost({ observer: rawObserver,io,beforeIO:()=>invalidatePeers(forget) });
  portable=new PortableConfigurationHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(portable)});
  basic=new BasicSettingsHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(basic)});
  product=new ProductSettingsHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(product)});
  model=new ModelSettingsHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(model)});
  archive=new OrdinaryExportHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(archive)});
  research=new ResearchSettingsHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(research)});
  memorySettings=new MemorySettingsHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(memorySettings)});
  credential=new CredentialReferenceHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(credential)});
  modelCredential=new ModelCredentialHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(modelCredential)});
  sourceCache=new SourceCacheInventoryHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(sourceCache)});
  ownedV3=new OwnedDataV3Host({observer:rawObserver,io,beforeIO:()=>invalidatePeers(ownedV3)});
  storageInitialization=new StorageInitializationHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(storageInitialization)});
  residentPackage=new ResidentPackageHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(residentPackage)});
  serviceStop=new ServiceStopHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(serviceStop)});
  firstConfiguration = new FirstConfigurationHost({observer: rawObserver, io, beforeIO: () => invalidatePeers(firstConfiguration)});
  cacheCleanup=new SourceCacheCleanupHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(cacheCleanup)});
  conversations=new ConversationInventoryHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(conversations)});
  management=new ConversationManagementHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(management)});
  restore=new OrdinaryRestoreHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(restore)});
  notebookRestore=new OrdinaryRestoreHost({family:'notebook',observer:rawObserver,io,beforeIO:()=>invalidatePeers(notebookRestore)});
  sharedPreferences = new SharedPreferencesHost({observer: rawObserver, io, beforeIO: () => invalidatePeers(sharedPreferences)});
  const observer = forget.wrap();
  selected=new SelectedArchiveHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(selected)});
  notebook=new NotebookArchiveHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(notebook)});
  handwriting=new HandwritingRecordsHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(handwriting)});
  localMode=new LocalModeChoiceHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(localMode)});
  isolatedRoot=new IsolatedRootHost({observer:rawObserver,io,beforeIO:()=>invalidatePeers(isolatedRoot),
    hasUnconfirmedBackup:connectionId=>localMode.hasUnconfirmedBackup(connectionId)});
  const tabletBackup = new TabletBackupReadPort({observer: rawObserver, io});
  const backupComposition = createIsolatedBackupComposition({hostRoot, openTabletRead: signal => tabletBackup.open(signal),
    stagingParent: app.isPackaged ? path.join(app.getPath('userData'), 'backup-staging') : null});
  const {store, isolatedBackup} = backupComposition;
  tabletDrive = new TabletDriveSetupHost({observer: rawObserver, store, io, beforeIO: () => invalidatePeers(tabletDrive)});
  const {IsolatedBackupPreferences, isManagerMainFrame, watchBackupDocument,
    registerIsolatedBackupHandler, registerPortableConfigurationHandler} =
    await import(pathToFileURL(path.join(hostRoot, 'isolated-backup-preferences.mjs')).href);
  const backupPreferences = new IsolatedBackupPreferences({
    composition: backupComposition, isolatedBackup, portable, observer: rawObserver, restore, notebookRestore,
    replacementRestore: app.isPackaged,
  });
  const { CapacitiesConsent } = await import(pathToFileURL(path.join(hostRoot, 'capacities-consent.mjs')).href);
  const { CapacitiesTablet } = await import(pathToFileURL(path.join(hostRoot, 'capacities-tablet.mjs')).href);
  const { CAPACITIES_ACTIONS, parseCapacitiesConnectionState, parseCapacitiesState, validCapacitiesConnectionRef } = await import(pathToFileURL(path.join(hostRoot, 'capacities-protocol.mjs')).href);
  const capacities = new CapacitiesConsent({
    tablet: new CapacitiesTablet({observer: rawObserver, io, beforeIO: () => invalidatePeers(null)}),
    openAuthorization: async url => {
      const target = new URL(url);
      if (target.origin !== 'https://api.capacities.io' || target.pathname !== '/oauth/authorize'
          || target.username || target.password) throw Error('Capacities sign-in refused');
      await shell.openExternal(target.href);
    },
  });
  const { ManagerDownloads } = await import(pathToFileURL(path.join(hostRoot, 'manager-downloads.mjs')).href);
  const downloads = new ManagerDownloads();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const window = new BrowserWindow({
    width: 1200, height: 950, minWidth: 360, minHeight: 600,
    show: process.env.MANAGER_TEST !== '1', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true },
  });
  const ui = path.join(__dirname, '../dist/manager/browser/index.html');
  let quitting = false, drained = false, closing;
  const uiUrl = pathToFileURL(ui).href;
  const authorized = (event, args) => args.length === 0 && isManagerMainFrame(event, window, uiUrl, closing);
  const backupDocument = watchBackupDocument(window, original => {
    void backupPreferences.invalidate(original);
    void firstConfiguration.invalidate(original);
    tabletBackup.disconnect();
    isolatedBackup.invalidate();
    observer.cancel();
  });
  for (const action of ['observe', 'cancel', 'inspectOwned', 'inspectRuntime']) ipcMain.handle(`manager:${action}`, async (event, ...args) => {
    if (!authorized(event, args)) throw new Error('Observation caller refused');
    if (action === 'cancel') {
      tabletBackup.disconnect();
      isolatedBackup.invalidate();
    }
    return action === 'observe' ? tabletBackup.observe(() => observer.observe()) : observer[action]();
  });
  ipcMain.handle('manager:download', (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw new Error('Download caller refused');
    return downloads.request(args[0]);
  });
  ipcMain.handle('manager:memoryQuery', (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw new Error('Memory query caller refused');
    return observer.memoryQuery(args[0]);
  });
  registerSharedPreferenceHandler(ipcMain, authorized, sharedPreferences);
  registerPortableConfigurationHandler(ipcMain, authorized, portable);
  ipcMain.handle('manager:ordinaryExport',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Ordinary export caller refused');
    let request=parseExportRequest(args[0]);args.length=0;
    try{const context=exportResponseContext(request),pending=archive.request(request);request=null;const value=parseExportResult(await pending,context,validateResult);return archive.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:researchSettings',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Research settings caller refused');
    let request=parseResearchSettingsRequest(args[0]);args.length=0;
    try{const context=researchResponseContext(request),pending=research.request(request);request=null;const value=parseResearchSettingsResult(await pending,context,validateResult);return research.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:memorySettings',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Memory settings caller refused');
    let request=parseMemorySettingsRequest(args[0]);args.length=0;
    try{const context=memoryResponseContext(request),pending=memorySettings.request(request);request=null;const value=parseMemorySettingsResult(await pending,context,validateResult);return memorySettings.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:handwritingRecords',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Archive caller refused');
    let request=parseHandwritingRequest(args[0]);args.length=0;
    try{const context=handwriting.context(request),pending=handwriting.request(request);request=null;const value=await parseHandwritingResult(await pending,context,validateResult);return handwriting.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:selectedArchive',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Archive caller refused');
    let request=parseArchiveRequest(args[0]);args.length=0;
    try{const context=selected.context(request),pending=selected.request(request);request=null;const value=parseArchiveResult(await pending,context,validateResult);return selected.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:notebookArchive',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Archive caller refused');
    let request=parseNotebookRequest(args[0]);args.length=0;
    try{const context=notebook.context(request),pending=notebook.request(request);request=null;const value=parseNotebookResult(await pending,context,validateResult);return notebook.assertCurrent(value);}finally{request=null;}
  });
  for(const [channel,host,parseResult] of [['manager:ordinaryRestore',restore,parseRestoreResult],['manager:notebookRestore',notebookRestore,parseNotebookRestoreResult]])ipcMain.handle(channel,async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Ordinary restore caller refused');
    let request=parseRestoreRequest(args[0]);args.length=0;
    try{const context=restoreResponseContext(request),pending=host.request(request);request=null;const value=parseResult(await pending,context,validateResult);return host.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:conversationManagement',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Conversation management caller refused');
    let request=parseManagementRequest(args[0]);args.length=0;
    try{const context=request,pending=management.request(request);request=null;const value=parseManagementResult(await pending,context,validateResult);return management.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:sourceCacheCleanup',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Cache cleanup caller refused');
    let request=parseCleanupRequest(args[0]);args.length=0;
    try{const context=request,pending=cacheCleanup.request(request);request=null;const value=parseCleanupResult(await pending,context,validateResult);return cacheCleanup.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:inspectConversations',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Conversation inventory caller refused');
    let request=parseConversationRequest(args[0]);args.length=0;
    try{const context=request,pending=conversations.request(request);request=null;const value=parseConversationResult(await pending,context,validateResult);return conversations.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:storageInitialization',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Storage setup caller refused');
    let request=parseStorageInitializationRequest(args[0]);args.length=0;
    try{const context=request,pending=storageInitialization.request(request);request=null;const value=parseStorageInitializationResult(await pending,context,validateResult);return storageInitialization.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:serviceStop',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Service stop caller refused');
    let request=parseServiceStopRequest(args[0]);args.length=0;
    try{const context=request,pending=serviceStop.request(request);request=null;const value=parseServiceStopResult(await pending,context,validateResult);return serviceStop.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:residentPackage',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Service stop caller refused');
    let request=parseResidentPackageRequest(args[0]);args.length=0;
    try{const context=request,pending=residentPackage.request(request);request=null;const value=parseResidentPackageResult(await pending,context,validateResult);return residentPackage.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:inspectOwnedV3',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Stored data inspection caller refused');
    let request=parseOwnedV3Request(args[0]);args.length=0;
    try{const context=request,pending=ownedV3.request(request);request=null;const value=parseOwnedV3Result(await pending,context,validateResult);return ownedV3.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:inspectSourceCache',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Source cache inventory caller refused');
    let request=parseSourceCacheRequest(args[0]);args.length=0;
    try{const context=request,pending=sourceCache.request(request);request=null;const value=parseSourceCacheResult(await pending,context,validateResult);return sourceCache.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:modelCredential',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Model credential caller refused');
    let request=parseModelCredentialRequest(args[0]);args.length=0;
    try{const context=modelCredentialContext(request),pending=modelCredential.request(request);request=null;const value=parseModelCredentialResult(await pending,context,validateResult);return modelCredential.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:credentialReference',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Credential reference caller refused');
    let request=parseCredentialReferenceRequest(args[0]);args.length=0;
    try{const context=credentialResponseContext(request),pending=credential.request(request);request=null;const value=parseCredentialReferenceResult(await pending,context,validateResult);return credential.assertCurrent(value);}finally{request=null;}
  });
  ipcMain.handle('manager:modelSettings',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Model settings caller refused');
    let request=parseModelSettingsRequest(args[0]);args.length=0;
    try{const context=modelResponseContext(request),pending=model.request(request);request=null;const value=parseModelSettingsResult(await pending,context,validateResult);return model.assertCurrent(value);}finally{request=null;}
  });
  registerIsolatedBackupHandler(ipcMain, authorized, backupDocument, backupPreferences);
  ipcMain.handle('manager:firstConfiguration', async (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw Error('Configuration caller refused');
    const request = parseFirstConfigRequest(args[0]);
    const document = backupDocument();
    const callerCurrent = () => document === backupDocument() && authorized(event, []);
    const value = await firstConfiguration.request(request, {document, callerCurrent});
    return firstConfiguration.deliver(value, request, callerCurrent);
  });
  ipcMain.handle('manager:isolatedRoot',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Isolated backup caller refused');
    const request=parseIsolatedRootRequest(args[0]);const value=parseIsolatedRootResult(await isolatedRoot.request(request),request,validateResult);return isolatedRoot.assertCurrent(value);
  });
  ipcMain.handle('manager:localModeChoice',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Local-only choice caller refused');
    const request=parseLocalModeRequest(args[0]);const value=parseLocalModeResult(await localMode.request(request),request,validateResult);return localMode.assertCurrent(value);
  });
  ipcMain.handle('manager:productSettings',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Product settings caller refused');
    const request=parseProductSettingsRequest(args[0]);const value=parseProductSettingsResult(await product.request(request),request,validateResult);return product.assertCurrent(value);
  });
  ipcMain.handle('manager:basicSettings',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Basic settings caller refused');
    const request=parseBasicSettingsRequest(args[0]);const value=parseBasicSettingsResult(await basic.request(request),request,validateResult);return basic.assertCurrent(value);
  });
  ipcMain.handle('manager:memoryForget', async (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw Error('Memory forget caller refused');
    const request = parseForgetRequest(args[0]);
    const value = await parseForgetResult(await forget.request(request), validateResult);
    return forget.assertCurrent(value);
  });
  ipcMain.handle('manager:inspectMemory', async (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw new Error('Memory inspection caller refused');
    const request = parseMemoryInspectionRequest(args[0]);
    return parseMemoryInspectionResult(await observer.inspectMemory(request), request, validateResult);
  });
  ipcMain.handle('manager:inspectSavedConfiguration',async(event,...args)=>{
    if(!authorized(event,[])||args.length!==1)throw Error('Saved configuration caller refused');
    const request=parseSavedConfigurationRequest(args[0]);
    const pending=observer.inspectSavedConfiguration(request),generation=observer.generation;
    const value=parseSavedConfigurationResult(await pending,request,validateResult);
    if(generation!==observer.generation)throw Error('Inspection invalidated');
    return value;
  });
  ipcMain.handle('manager:inspectSavedMode', async (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw new Error('Saved mode caller refused');
    const request = parseSavedModeRequest(args[0]);
    return parseSavedModeResult(await observer.inspectSavedMode(request), request, validateResult);
  });
  ipcMain.handle('manager:personalization', (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw new Error('Personalization caller refused');
    return observer.personalization(args[0]);
  });
  ipcMain.handle('manager:tabletDriveSetup', async (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1) throw Error('Tablet Drive caller refused');
    const request = parseTabletDriveSetupRequest(args[0]);
    const value = await tabletDrive.request(request);
    if (!authorized(event, [])) { tabletDrive.invalidate(); throw Error('Tablet Drive caller changed'); }
    const result = parseTabletDriveSetupResult(tabletDrive.assertCurrent(value), request);
    const url = result.tablet_drive.authorizationUrl;
    if (request.action === 'begin' && url && tabletDrive.ownsAuthorizationUrl(url) && process.env.MANAGER_TEST !== '1') {
      try { await shell.openExternal(url); }
      catch {
        await tabletDrive.request({action: 'cancel', reference: result.tablet_drive.reference});
        throw Error('Google sign-in could not be opened');
      }
      if (!authorized(event, [])) { tabletDrive.invalidate(); throw Error('Tablet Drive caller changed'); }
    }
    return tabletDrive.assertCurrent(result);
  });
  for (const action of CAPACITIES_ACTIONS) ipcMain.handle(`manager:capacities:${action}`, async (event, ...args) => {
    if (!authorized(event, args)) throw Error('Capacities caller refused');
    return parseCapacitiesState(await capacities[action]());
  });
  ipcMain.handle('manager:capacities:inspect-connection', async (event, ...args) => {
    if (!authorized(event, args)) throw Error('Capacities caller refused');
    return parseCapacitiesConnectionState(await capacities.inspectConnection());
  });
  ipcMain.handle('manager:capacities:disconnect', async (event, ...args) => {
    if (!authorized(event, []) || args.length !== 1 || !validCapacitiesConnectionRef(args[0])) throw Error('Capacities caller refused');
    return parseCapacitiesConnectionState(await capacities.disconnectConnection(args[0]));
  });
  const close = () => closing ??= Promise.resolve().then(async () => {
    const download = downloads.active?.promise;
    const results = await Promise.allSettled([
      () => restore.dispose(),
      () => notebookRestore.dispose(),
      () => backupComposition.dispose(),
      () => downloads.dispose(),
      () => sharedPreferences.dispose(),
      () => portable.dispose(),
      () => observer.cancel(),
      () => localMode.dispose(),
      () => isolatedRoot.dispose(),
      () => tabletDrive.dispose(),
      () => download,
      () => firstConfiguration.dispose(),
      () => capacities.dispose(),
      () => backupPreferences.dispose(),
    ].map(stop => Promise.resolve().then(stop)));
    const [ordinary, notebook, backup] = results;
    const preferences = results.at(-1);
    if (ordinary.value === true || notebook.value === true || backup.value?.cleanupPending === true ||
        preferences.value?.cleanupPending === true || [ordinary, notebook, backup, preferences].some(result => result.reason?.cleanupPending === true)) {
      console.error('Manager could not confirm backup staging cleanup');
    }
    if (results.some(result => result.status === 'rejected')) {
      throw Error('Manager shutdown failed');
    }
  });
  app.on('before-quit', event => {
    if (drained) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void close().then(() => {
      drained = true;
      app.quit();
    }, () => {
      console.error('Manager shutdown failed');
      app.exit(1);
    });
  });
  window.on('closed', () => { void close().catch(() => {}); });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url === GUIDE) void shell.openExternal(GUIDE);
    return { action: 'deny' };
  });
  // Match the reviewed host-fixture seam: no Angular load until interception is ready.
  if (process.env.MANAGER_TEST === '1' && process.env.MANAGER_TEST_DEFER_LOAD === '1') {
    void window.loadURL('about:blank');
  } else {
    void window.loadFile(ui);
  }
});
if (!browserHelperMode) app.on('window-all-closed', () => app.quit());
