import {parseResidentPackageRaw} from './resident-package.mjs';
import {emptyServiceStopRaw,parseServiceStopRaw} from './service-stop-private.mjs';
import {portableJson} from './portable-configuration-protocol.mjs';
import {digest, parseFirstConfigProducerReport, sameTarget} from './first-configuration-protocol.mjs';
import {strictJson} from './strict-json.mjs';
import { parseSavedConfigurationRequest, reduceSavedConfigurationResult } from './saved-configuration.mjs';
import { parseMemoryInspectionRequest, reduceMemoryInspectionResult } from './memory-inspection.mjs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parseMemoryRequest, parseMemoryResult } from './memory-query.mjs';
import { parseSavedModeRequest, reduceSavedModeResult } from './saved-mode.mjs';
import { parseRuntimeIdentity } from './runtime-identity.mjs';
import { parseOwnedReport } from './owned-report.mjs';
import { parsePersonalizationRequest, parsePersonalizationResult } from './personalization.mjs';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { result, validateResult } from './observation-protocol.mjs';
export { statuses, result, validateResult } from './observation-protocol.mjs';
const CAPACITIES_READY = Buffer.from('capacities-oauth-ready-v1\n');

const STOP_DIAGNOSTIC_MAX = 128;
const STOP_DIAGNOSTIC = /^STOP1 ([a-z-]+) ([a-z-]+)\r?\n$/;
const STOP_CAUSES = new Map([
  ['setup', ['error']], ['initial-inspection', ['error']], ['sample', ['error']],
  ['owner-preparation', ['error']], ['channel-open', ['error', 'phase-timeout']],
  ['channel-exec', ['error']], ['channel-shutdown', ['error']],
  ['reply-drain', ['error', 'phase-timeout', 'command-timeout', 'stdout-limit', 'stderr-limit']],
  ['exit-status', ['error', 'phase-timeout', 'command-timeout']], ['channel-close', ['error']],
  ['ack', ['error', 'accepted', 'missing-status', 'nonzero-exit', 'stderr', 'empty-reply', 'incomplete-reply', 'receipt-refused']],
  ['final-inspection', ['error']],
]);

// One host-controlled config/runtime; renderer calls never carry paths or commands.
export class WiredObserver {
  #stopDiagnosticRun;
  #stage = null;
  constructor({ config = process.env.MANAGER_WIRED_CONFIG, python = process.env.MANAGER_WIRED_PYTHON,
    script = fileURLToPath(new URL('./wired_observer.py', import.meta.url)), platform = process.platform,
    timeoutMs, provisioningTimeoutMs = 45000, firstConfigurationRegistry } = {}) {
    this.config = config; this.python = python; this.script = script; this.platform = platform;
    this.firstConfigurationRegistry = firstConfigurationRegistry;
    this.active = null; this.generation = 0; this.timeoutMs = timeoutMs ?? 13000;
    this.provisioningTimeoutMs = provisioningTimeoutMs;
    // Stop performs fresh custody checks and retains its own finite supervision cap.
    // Explicit shorter harness limits still apply; sibling operation budgets do not change.
    this.serviceStopTimeoutMs = Math.min(timeoutMs ?? 31000, 31000);
  }

  #childEnvironment() {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: 'C.UTF-8', MANAGER_WIRED_CONFIG: this.config };
    // Windows COM adapter inventory needs the host user's temp directory.
    if (this.platform === 'win32' && process.env.TEMP) env.TEMP = process.env.TEMP;
    return env;
  }
  cancel() {
    this.generation++;
    if (this.#stage) this.#stage.stop();
    else this.active?.kill('SIGKILL');
    return result('cancelled');
  }

  firstConfigurationAdmission(sample) {
    return this.firstConfigurationRegistry?.(sample) ?? null;
  }

  async runFirstConfiguration(request, ownership) {
    const child = await this.#runJoinedChild('first_configuration_transport.py', request, ownership);
    const refusal = {dispatch: child.dispatch, observation: null, report: null, executable_sha256: null};
    const raw = child.stdout;
    if (raw === null) return refusal;
    try {
      if (!raw.length || raw.length > 8192 || raw[0] !== 123 ||
          raw.at(-1) !== 10 || raw.indexOf(10) !== raw.length - 1 || raw.includes(13)) return refusal;
      const value = strictJson(raw);
      if (Object.keys(value ?? {}).sort().join() !== 'dispatch,executable_sha256,observation,report') return refusal;
      if (value.dispatch === 'not-dispatched' && value.observation === null &&
          value.report === null && value.executable_sha256 === null) return value;
      if (value.dispatch !== 'possible' || !value.observation || !value.report ||
          !sameTarget(value.observation, request) ||
          (request.selector.endsWith('existing-default') ? !digest(value.executable_sha256) : value.executable_sha256 !== null) ||
          (request.expected_executable_sha256 && value.executable_sha256 !== request.expected_executable_sha256)) return refusal;
      validateResult(result('observed', value.observation));
      parseFirstConfigProducerReport(value.report, request.selector);
      return value;
    } catch { return refusal; }
    finally { raw.fill(0); }
  }

  runIsolatedStage(request, ownership, writeBody) {
    return this.#runJoinedChild('isolated_stage_transport.py', request, ownership, writeBody);
  }

  async streamIsolatedBackup(request, ownership, receive) {
    return this.#runJoinedChild('isolated_backup_transfer.py', request, ownership, null, receive);
  }

  // A joined operation keeps the observer slot until the captured child closes.
  async #runJoinedChild(script, request, {signal, current, remainingMs}, writeBody, receive) {
    const refusal = dispatch => ({dispatch, stdout: null, wrote: false});
    const allowance = receive ? Math.min(60000, remainingMs()) : Math.min(this.timeoutMs, 12000, remainingMs());
    if (this.active || !current() || signal.aborted || allowance < 1 ||
        !['linux', 'win32'].includes(this.platform) || !this.config || !this.python ||
        !path.isAbsolute(this.config) || !path.isAbsolute(this.python)) return refusal('not-dispatched');
    const deadline = performance.now() + allowance;
    const generation = ++this.generation;
    const remaining = () => Math.floor(Math.min(remainingMs(), deadline - performance.now()));
    const writer = new AbortController();
    const ready = Promise.withResolvers(), joined = Promise.withResolvers();
    const readiness = Buffer.from('READY\n');
    const chunks = [];
    let child, launched = false, stopped = false, wrote = false, size = 0;
    try {
      child = spawn(this.python, [path.join(path.dirname(this.script), script)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.#childEnvironment(),
      });
    } catch { return refusal('not-dispatched'); }
    const stop = () => {
      if (stopped) return;
      stopped = true;
      writer.abort();
      ready.resolve(false);
      child.stdin.destroy();
      child.kill('SIGKILL');
    };
    this.active = child;
    const stage = this.#stage = {script, stop, joined: joined.promise};
    const firstSave = script === 'first_configuration_transport.py';
    const stdoutLimit = firstSave ? 8192 : 24576;
    const timer = setTimeout(stop, allowance);
    const closed = new Promise(resolve => child.once('close', resolve));
    child.once('spawn', () => { launched = true; });
    child.on('error', stop);
    child.stdin.on('error', () => {});
    signal.addEventListener('abort', stop, {once: true});
    if (signal.aborted) stop();
    let prefix = Buffer.alloc(0), diagnostics = 0;
    if (!receive) child.stdout.on('data', chunk => {
      size += chunk.length;
      if (stopped || size > stdoutLimit + readiness.length) { chunk.fill(0); stop(); return; }
      chunks.push(chunk);
      if (prefix.length === readiness.length) return;
      prefix = Buffer.concat([prefix, chunk.subarray(0, readiness.length - prefix.length)]);
      if (!prefix.equals(readiness.subarray(0, prefix.length))) { stop(); return; }
      if (prefix.length === readiness.length) ready.resolve(true);
    });
    child.stderr.on('data', chunk => {
      diagnostics += chunk.length;
      chunk.fill(0);
      if (diagnostics > 8192) stop();
    });
    const requireLive = () => {
      writer.signal.throwIfAborted();
      if (generation !== this.generation || !current() || remaining() < 1) throw Error('Isolated stage expired');
    };
    const write = chunk => {
      requireLive();
      // Hold the only outstanding write until Node hands it to the OS pipe.
      return new Promise((resolve, reject) => {
        const aborted = () => finish(Error('Isolated stage writer stopped'));
        const finish = error => {
          writer.signal.removeEventListener('abort', aborted);
          if (error) reject(error);
          else resolve();
        };
        writer.signal.addEventListener('abort', aborted, {once: true});
        child.stdin.write(chunk, finish);
      });
    };
    const input = async function* () {
      let seen = 0;
      for await (const chunk of child.stdout) {
        requireLive();
        seen += chunk.length;
        if (seen > readiness.length + 16384 + 512 * 1024 * 1024 + 40 * 4099) throw Error('Backup transfer exceeds bound');
        const missing = readiness.length - prefix.length;
        if (missing) {
          prefix = Buffer.concat([prefix, chunk.subarray(0, missing)]);
          if (!prefix.equals(readiness.subarray(0, prefix.length))) throw Error('Backup transfer is not ready');
          if (prefix.length === readiness.length) ready.resolve(true);
        }
        if (chunk.length > missing) yield chunk.subarray(missing);
      }
      ready.resolve(false);
    };
    let receiveError;
    const receiver = receive ? Promise.resolve().then(() => receive(input())).catch(error => {
      receiveError = error;
      stop();
    }) : null;
    const pump = (async () => {
      if (!await ready.promise) return;
      try {
        requireLive();
        const control = Buffer.from(JSON.stringify({...request, budget_ms: remaining()}) + '\n');
        if (control.length > 24576) throw Error('Isolated stage control exceeds bound');
        await write(control);
        if (writeBody) await writeBody(write, writer.signal, remaining);
        requireLive();
        child.stdin.end();
        wrote = true;
      } catch {
        // Closing the local pipe lets an authenticated early refusal finish.
        // An independent cancellation or deadline still kills the captured child.
        child.stdin.destroy();
      }
    })();
    try {
      const code = await closed;
      ready.resolve(false);
      writer.abort();
      await pump;
      await receiver;
      if (receiveError) throw receiveError;
      if (!launched) return refusal('not-dispatched');
      if (stopped || generation !== this.generation || !current() || remaining() < 1 ||
          code !== 0 || prefix.length !== readiness.length) return refusal('possible');
      if (receive) return {dispatch: 'possible', stdout: null, wrote, streamed: true};
      const buffer = Buffer.concat(chunks);
      return {dispatch: 'possible', stdout: buffer.subarray(readiness.length), wrote};
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      for (const chunk of chunks) chunk.fill(0);
      if (this.active === child) this.active = null;
      if (this.#stage === stage) this.#stage = null;
      joined.resolve();
    }
  }
  async observe() {
    if (this.#stage?.script === 'first_configuration_transport.py') return result('observation-unavailable');
    const value = await this.run('observe');
    this.lastObservation = value.status === 'observed' ? value.observation : null;
    return value;
  }
  async inspectOwned() {
    const expected = this.lastObservation;
    if (!expected) return { ...result('observation-unavailable'), inspection: null };
    const value = await this.run('inspect-owned');
    if (value.observation && (value.observation.boot_id !== expected.boot_id || value.observation.connection_id !== expected.connection_id)) {
      this.lastObservation = null;
      return { ...result('cable-lost'), inspection: null };
    }
    return value;
  }
  async inspectRuntime() {
    const expected = this.lastObservation;
    const refusal = status => ({ ...result(status), runtime_identity: null });
    if (!expected) return refusal('observation-unavailable');
    const value = await this.run('runtime-identity', { connection_id: expected.connection_id, boot_id: expected.boot_id });
    if (!value.observation || value.observation.connection_id !== expected.connection_id || value.observation.boot_id !== expected.boot_id) return refusal(value.status === 'observed' ? 'cable-lost' : value.status);
    return value;
  }
  async personalization(request) {
    parsePersonalizationRequest(request);
    const expected = this.lastObservation;
    const refusal = outcome => ({ ...result('observation-unavailable'), personalization: { status: 'unavailable', report: null, outcome } });
    if (!expected || expected.connection_id !== request.connection_id || expected.boot_id !== request.boot_id) return refusal('not-dispatched');
    const prior = this.personalizationSnapshot;
    if (request.operation !== 'inspect' && (!prior || prior.connection_id !== request.connection_id || prior.boot_id !== request.boot_id || prior.report.config_sha256 !== request.expected_config_sha256)) return refusal('not-dispatched');
    this.personalizationSnapshot = null;
    const value = await this.run('personalization', request);
    if (!value.observation || value.observation.boot_id !== expected.boot_id || value.observation.connection_id !== expected.connection_id) return refusal(request.operation === 'inspect' ? 'read-only' : value.personalization.outcome === 'not-dispatched' ? 'not-dispatched' : 'unknown');
    const report = value.personalization.report;
    if (report?.status === 'ok') {
      const observed = report.personalization;
      if ((request.operation === 'set' && (observed.text !== request.text || observed.enabled !== request.enabled)) ||
          (request.operation === 'disable' && (observed.enabled || observed.text !== prior.report.personalization.text)) ||
          (request.operation === 'clear' && (observed.enabled || observed.text !== ''))) return refusal('unknown');
      this.personalizationSnapshot = { connection_id: request.connection_id, boot_id: request.boot_id, report };
    }
    return value;
  }
  async memoryQuery(request) {
    parseMemoryRequest(request);
    const expected = this.lastObservation;
    if (!expected || expected.connection_id !== request.connection_id || expected.boot_id !== request.boot_id) return { ...result('observation-unavailable'), memory_query: { status: 'unavailable', report: null } };
    return this.run('memory-query', request);
  }
  async inspectMemory(request) {
    parseMemoryInspectionRequest(request);
    const expected = this.lastObservation;
    if (!expected || expected.connection_id !== request.connection_id || expected.boot_id !== request.boot_id) return { ...result('observation-unavailable'), memory_inspection: { status: 'unavailable', view: null } };
    return this.run('memory-inspection', request);
  }
  async inspectSavedConfiguration(request) {
    parseSavedConfigurationRequest(request);
    const expected=this.lastObservation;
    const refusal=status=>({...result(status),saved_configuration:{status:'unavailable',view:null}});
    if(!expected||expected.connection_id!==request.connection_id||expected.boot_id!==request.boot_id)return refusal('observation-unavailable');
    const pending=this.run('saved-configuration',request),generation=this.generation;
    const value=await pending;
    return generation===this.generation?value:refusal('cancelled');
  }
  async inspectSavedMode(request) {
    parseSavedModeRequest(request);
    const expected = this.lastObservation;
    if (!expected || expected.connection_id !== request.connection_id || expected.boot_id !== request.boot_id) return { ...result('observation-unavailable'), saved_mode: { status: 'unavailable', view: null } };
    return this.run('saved-mode', request);
  }
  async runCapacities(request, { signal, deadline } = {}) {
    const disconnect = request?.selector === 'disconnect';
    const mutation = disconnect || request?.selector === 'exchange';
    const dispositionField = disconnect ? 'operation_disposition' : 'secret_disposition';
    const refusal = (status, unstarted = false) => ({...result(status), capacities_oauth: null, executable_sha256: null,
      [dispositionField]: mutation ? (unstarted ? 'not-sent' : 'possibly-sent') : null});
    const ceiling = mutation ? 60000 : 12000;
    if (signal?.aborted) return refusal('cancelled', true);
    if (this.#stage) return refusal('observation-unavailable', true);
    if (!['capture', 'capture-connection', 'begin', 'exchange', 'status', 'grant-status', 'disconnect'].includes(request?.selector) ||
        !Number.isSafeInteger(request.budget_ms) || request.budget_ms < 1 ||
        request.budget_ms > ceiling) return refusal('observation-unavailable', true);
    if (!['linux', 'win32'].includes(this.platform)) return refusal('unsupported-host', true);
    if (!this.config || !this.python || !path.isAbsolute(this.config) || !path.isAbsolute(this.python)) return refusal('unconfigured', true);
    const stop = Math.min(deadline - (mutation ? 1000 : 0), performance.now() + request.budget_ms + 1000);
    if (!Number.isFinite(stop) || stop <= performance.now()) return refusal('timeout', true);
    this.cancel();
    const generation = this.generation;
    const script = path.join(path.dirname(this.script), 'capacities_oauth_transport.py');
    let child;
    try {
      child = spawn(this.python, [script], { stdio: ['pipe', 'pipe', 'ignore'],
        env: this.#childEnvironment() });
    } catch {
      return refusal('observation-unavailable', true);
    }
    this.active = child;
    return new Promise(resolve => {
      const chunks = [];
      let size = 0;
      let expired = false;
      let oversized = false;
      let readySize = 0;
      let ready = false;
      let body;
      const abort = () => {
        if (this.active === child && this.generation === generation) this.cancel();
      };
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => {
        expired = true;
        if (this.active === child && this.generation === generation) child.kill('SIGKILL');
      }, Math.max(1, stop - performance.now()));
      child.stdout.on('data', chunk => {
        if (!ready) {
          if (readySize + chunk.length > CAPACITIES_READY.length ||
              !chunk.equals(CAPACITIES_READY.subarray(readySize, readySize + chunk.length))) {
            child.kill('SIGKILL');
            return;
          }
          readySize += chunk.length;
          if (readySize !== CAPACITIES_READY.length) return;
          if (signal?.aborted || this.generation !== generation) {
            abort();
            return;
          }
          const budget_ms = Math.min(request.budget_ms, Math.floor(stop - performance.now()) - 1000);
          if (budget_ms < (mutation ? 34000 : 1)) {
            expired = true;
            child.kill('SIGKILL');
            return;
          }
          body = Buffer.from(JSON.stringify({...request, budget_ms}), 'utf8');
          if (body.length > 32768) {
            oversized = true;
            child.kill('SIGKILL');
            return;
          }
          ready = true;
          child.stdin.end(body, () => body.fill(0));
          return;
        }
        size += chunk.length;
        if (size > 8192) {
          oversized = true;
          chunk.fill(0);
          child.kill('SIGKILL');
        } else {
          chunks.push(chunk);
        }
      });
      child.stdin.on('error', () => {});
      child.on('error', () => {});
      child.once('close', code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (this.active === child) this.active = null;
        let raw;
        try {
          if (generation !== this.generation || signal?.aborted) return resolve(refusal('cancelled'));
          if (expired) return resolve(refusal('timeout'));
          if (code !== 0 || oversized || !ready) return resolve(refusal('observation-unavailable'));
          raw = Buffer.concat(chunks);
          if (raw[raw.length - 1] !== 10 || raw.indexOf(10) !== raw.length - 1) throw Error('Private response refused');
          const value = strictJson(raw);
          if (Object.keys(value).sort().join() !== `capacities_oauth,contract_version,executable_sha256,observation,${dispositionField},status`) throw Error('Private response refused');
          validateResult({contract_version: value.contract_version, status: value.status, observation: value.observation});
          const disposition = value[dispositionField];
          if (mutation ? disposition !== 'possibly-sent' && (disposition !== 'not-sent' || value.status === 'observed')
              : disposition !== null) throw Error('Private dispatch identity refused');
          const executableObserved = value.status === 'observed' && request.selector === 'begin' ||
            ['capture', 'capture-connection'].includes(request.selector) && value.capacities_oauth?.status === 'captured';
          if (executableObserved ? typeof value.executable_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.executable_sha256)
              : value.executable_sha256 !== null) throw Error('Private executable identity refused');
          if (value.status === 'observed') {
            if (value.observation.connection_id !== request.binding.connection_id ||
                value.observation.boot_id !== request.binding.boot_id || !value.capacities_oauth) throw Error('Private identity refused');
          } else if (value.capacities_oauth !== null) throw Error('Private response refused');
          return resolve(value);
        } catch {
          return resolve(refusal('observation-unavailable'));
        } finally {
          raw?.fill(0);
          for (const chunk of chunks) chunk.fill(0);
          body?.fill(0);
        }
      });
      if (signal?.aborted) {
        abort();
      }
    });
  }
  async run(action, request) {
    const stage = this.#stage;
    const firstConfigurationBusy = stage?.script === 'first_configuration_transport.py';
    if (!firstConfigurationBusy) this.cancel();
    const generation = this.generation;
    const sharedPreferences=action==='shared-preferences';
    const portable=action==='portable-configuration'||sharedPreferences;
    const research=action==='research-settings';
    const management=action==='conversation-management';
    const restore=action==='ordinary-restore';
    const handwriting=action==='handwriting-records';
    const selected=action==='selected-archive';
    const notebook=action==='notebook-archive';
    const cacheCleanup=action==='source-cache-cleanup';
    const conversation=action==='conversation-inventory';
    const residentPackage=action==='resident-package';
    const serviceStop=action==='service-stop';
    const typedStop = serviceStop && request?.selector === 'stop' &&
      request.expected?.profile === 'ordinary-manual' && typeof request.expected.invocation === 'string';
    const stopRun = typedStop ? Symbol('typed stop diagnostic') : null;
    if (typedStop) {
      this.#stopDiagnosticRun = stopRun;
      this.serviceStopDiagnostic = null;
    }
    const storageInitialization=action==='storage-initialization';
    const ownedV3=action==='owned-data-v3';
    const cachePrivate=residentPackage||serviceStop||portable||storageInitialization||ownedV3||cacheCleanup||action==='source-cache-inventory'||conversation||management||restore||selected||notebook||handwriting;
    const modelCredential=action==='model-credential';
    const credential=action==='credential-reference';
    const memorySettings=action==='memory-settings';
    const archive=action==='ordinary-export';
    const model = action === 'model-settings';
    const localMode = action === 'local-mode-choice';
    const provisioning = localMode && request?.selector === 'provision-isolated-backup';
    const backupRead = localMode && request?.selector === 'read-isolated-backup';
    const product = action === 'product-settings';
    const basic = action === 'basic-settings';
    const configuration = action === 'saved-configuration';
    const forget = action === 'memory-forget', detail = action === 'memory-inspection', saved = action === 'saved-mode', memory = action === 'memory-query', personal = action === 'personalization', runtime = action === 'runtime-identity';
    let launched = false;
    const refusal = status => residentPackage ? {...result(status),resident_package_raw:{state:'unknown',current:null,context:null,retained:[]}} : serviceStop ? {...result(status),service_stop_raw:emptyServiceStopRaw(request.selector)} : cachePrivate ? {...result(status),[portable?'portable_configuration_raw':storageInitialization?'storage_initialization_raw':ownedV3?'owned_data_v3_raw':handwriting?'handwriting_raw':(selected||notebook)?'archive_raw':restore?'ordinary_restore_raw':management?'conversation_management_raw':conversation?'conversation_inventory_raw':cacheCleanup?'source_cache_cleanup_raw':'source_cache_inventory_raw']:{status:'unavailable',stdout_base64:null}} : modelCredential ? {...result(status),model_credential_raw:{status:'unavailable',stdout_base64:null}} : credential ? {...result(status),credential_reference_raw:{status:'unavailable',stdout_base64:null}} : memorySettings ? {...result(status),memory_settings_raw:{status:'unavailable',stdout_base64:null}} : research ? {...result(status),research_settings_raw:{status:'unavailable',stdout_base64:null}} : archive ? {...result(status),export_raw:{status:'unavailable',stdout_base64:null}} : model ? {...result(status),model_raw:{status:'unavailable',stdout_base64:null}} : localMode ? {...result(status),local_mode_raw:{status:'unavailable',stdout_base64:null}} : product ? {...result(status),product_settings_raw:{status:'unavailable',stdout_base64:null}} : basic ? {...result(status),basic_raw:{status:'unavailable',stdout_base64:null}} : configuration ? {...result(status),saved_configuration:{status:'unavailable',view:null}} : forget ? { ...result(status), forget_raw: { status:'unavailable', stdout_base64:null } } : detail ? { ...result(status), memory_inspection: { status: 'unavailable', view: null } } : saved ? { ...result(status), saved_mode: { status: 'unavailable', view: null } } : memory ? { ...result(status), memory_query: { status: 'unavailable', report: null } } : runtime ? { ...result(status), runtime_identity: null } : personal ? { ...result(status), personalization: { status: 'unavailable', report: null, outcome: request.operation === 'inspect' ? 'read-only' : launched ? 'unknown' : 'not-dispatched' } } : action === 'observe' ? result(status) : { ...result(status), inspection: null };
    if (firstConfigurationBusy) return refusal('observation-unavailable');
    const budgeted = localMode||product||basic||model||archive||research||memorySettings||credential||modelCredential||cachePrivate;
    const maxBudget = serviceStop ? 30000 : provisioning || backupRead ? 45000 : 12000;
    if(budgeted&&(!Number.isSafeInteger(request?.budget_ms)||request.budget_ms<1||request.budget_ms>maxBudget))return refusal('observation-unavailable');
    if(residentPackage&&Buffer.byteLength(JSON.stringify(request))>4096)return refusal('observation-unavailable');
    const observerTimeout = provisioning || backupRead ? this.provisioningTimeoutMs : this.timeoutMs;
    const waitMs = serviceStop ? Math.min(this.serviceStopTimeoutMs, request.budget_ms + 1000)
      : budgeted ? Math.min(observerTimeout, request.budget_ms) : observerTimeout;
    if (!['linux', 'win32'].includes(this.platform)) return refusal('unsupported-host');
    if (!this.config || !this.python || !path.isAbsolute(this.config) || !path.isAbsolute(this.python)) return refusal('unconfigured');
    if (stage) await stage.joined;
    if (generation !== this.generation) return refusal('cancelled');
    return new Promise(resolve => {
      const script = residentPackage ? path.join(path.dirname(this.script),'resident_package_transport.py') : serviceStop ? path.join(path.dirname(this.script),'service_stop_transport.py') : cachePrivate ? path.join(path.dirname(this.script),portable?(sharedPreferences?'shared_preferences_transport.py':'portable_configuration_transport.py'):storageInitialization?'storage_initialization_transport.py':ownedV3?'owned_data_v3_transport.py':handwriting?'handwriting_records_transport.py':notebook?'notebook_archive_transport.py':selected?'selected_archive_transport.py':restore?'ordinary_restore_transport.py':management?'conversation_management_transport.py':conversation?'conversation_inventory_transport.py':cacheCleanup?'source_cache_cleanup_transport.py':'source_cache_inventory_transport.py') : modelCredential ? path.join(path.dirname(this.script),'model_credential_transport.py') : credential ? path.join(path.dirname(this.script),'credential_reference_transport.py') : memorySettings ? path.join(path.dirname(this.script),'memory_settings_transport.py') : research ? path.join(path.dirname(this.script),'research_settings_transport.py') : archive ? path.join(path.dirname(this.script), 'ordinary_export_transport.py') : model ? path.join(path.dirname(this.script), 'model_settings_transport.py') : localMode ? path.join(path.dirname(this.script), 'local_mode_choice_transport.py') : product ? path.join(path.dirname(this.script), 'product_settings_transport.py') : basic ? path.join(path.dirname(this.script), 'basic_settings_transport.py') : configuration ? path.join(path.dirname(this.script), 'saved_configuration_transport.py') : forget ? path.join(path.dirname(this.script), 'memory_forget_transport.py') : detail ? path.join(path.dirname(this.script), 'memory_inspection_transport.py') : saved ? path.join(path.dirname(this.script), 'saved_mode_transport.py') : memory ? path.join(path.dirname(this.script), 'memory_query_transport.py') : runtime ? path.join(path.dirname(this.script), 'runtime_identity_transport.py') : personal ? path.join(path.dirname(this.script), 'personalization_transport.py') : this.script;
      const child = spawn(this.python, [script, ...(personal || runtime || memory || saved || detail || forget || configuration || localMode || product || basic || model || archive || research || memorySettings || credential || modelCredential || cachePrivate || action === 'observe' ? [] : [action])], { stdio: [personal || runtime || memory || saved || detail || forget || configuration || localMode || product || basic || model || archive || research || memorySettings || credential || modelCredential || cachePrivate ? 'pipe' : 'ignore', 'pipe', typedStop ? 'pipe' : 'ignore'], env: this.#childEnvironment() });
      this.active = child;
      child.once('spawn', () => { launched = true; });
      if (personal || runtime || memory || saved || detail || forget || configuration || localMode || product || basic || model || archive || research || memorySettings || credential || modelCredential || cachePrivate) { child.stdin.on('error', () => {}); child.stdin.end(JSON.stringify(request)); }
      const stopBytes = typedStop ? Buffer.alloc(STOP_DIAGNOSTIC_MAX) : null;
      let stopLength = 0, discardStopMarker = false, childError = false;
      if (typedStop) {
        const discard = () => { discardStopMarker = true; stopBytes.fill(0); };
        child.stderr.on('error', discard);
        child.stderr.on('data', data => {
          try {
            if (discardStopMarker || stopLength + data.length > stopBytes.length) discard();
            else {
              data.copy(stopBytes, stopLength);
              stopLength += data.length;
            }
          } finally { data.fill(0); }
        });
      }
      const chunks = []; let outputBytes = 0, expired = false, oversized = false;
      const outputLimit = residentPackage || serviceStop ? 262144 : portable ? 196608
        : storageInitialization ? 24576 : ownedV3 ? 49152 : handwriting ? 360448
        : management ? 49152 : restore || selected || notebook ? 24576
        : cachePrivate && !cacheCleanup ? 16384 : backupRead ? 49152 : budgeted ? 24576
        : configuration ? 139264 : forget ? 360448 : detail ? 278528 : saved ? 32768
        : personal || memory ? 139264 : runtime || action === 'observe' ? 8192 : 49152;
      const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); }, waitMs);
      child.stdout.on('data', data => {
        if ((modelCredential || cachePrivate || localMode) &&
            (oversized || expired || generation !== this.generation || outputBytes + data.length > outputLimit)) {
          data.fill(0);
          oversized = true;
          child.kill('SIGKILL');
          return;
        }
        chunks.push(data);
        outputBytes += data.length;
        if (outputBytes > outputLimit) { oversized = true; child.kill('SIGKILL'); }
      });
      const finish = async (code, closed = false) => {
        clearTimeout(timer);
        if (this.active === child) this.active = null;
        const recordStop = (boundary, childStatus = null) => {
          if (!typedStop || !closed) return;
          try {
            if (this.#stopDiagnosticRun !== stopRun) return;
            const bytes = stopBytes.subarray(0, stopLength);
            const marker = !discardStopMarker && bytes.every(byte => byte <= 0x7f)
              ? STOP_DIAGNOSTIC.exec(bytes.toString('ascii')) : null;
            const valid = marker?.[0].length === stopLength && STOP_CAUSES.get(marker[1])?.includes(marker[2]);
            this.serviceStopDiagnostic = Object.freeze({
              boundary, childStatus, stage: valid ? marker[1] : null, cause: valid ? marker[2] : null,
            });
          } catch {
            // Private evidence cannot change the child's validated result.
          } finally { stopBytes.fill(0); }
        };
        try {
        if (generation !== this.generation) { recordStop('cancelled'); return resolve(refusal('cancelled')); }
        if (expired) { recordStop('timeout'); return resolve(refusal('timeout')); }
        if (code !== 0 || oversized || childError) {
          recordStop(oversized ? 'stdout-limit' : childError ? 'child-error' : 'child-exit');
          return resolve(refusal('observation-unavailable'));
        }
          const input=Buffer.concat(chunks);let value;try{if(portable)portableJson(input,196608);if(storageInitialization||ownedV3||product||localMode){const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);if(text.charCodeAt(0)===0xfeff)throw Error('Private response refused');strictJson(input);}if(modelCredential||cachePrivate||localMode)strictJson(input);value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(input));}finally{if(modelCredential||cachePrivate||localMode)input.fill(0);}
          if (action === 'observe') return resolve(validateResult(value));
          if(residentPackage){if(Object.keys(value).sort().join()!=='contract_version,observation,resident_package_raw,status')throw Error('Package envelope refused');validateResult({contract_version:value.contract_version,status:value.status,observation:value.observation});parseResidentPackageRaw(value.resident_package_raw);if(value.status==='observed'&&(value.observation.connection_id!==request.connection_id||value.observation.boot_id!==request.boot_id))throw Error('Package identity refused');return resolve(value);}
          if(serviceStop){if(Object.keys(value).sort().join()!=='contract_version,observation,service_stop_raw,status')throw Error('Service stop envelope refused');validateResult({contract_version:value.contract_version,status:value.status,observation:value.observation});parseServiceStopRaw(value.service_stop_raw,request.selector);if(value.status==='observed'&&(value.observation.connection_id!==request.connection_id||value.observation.boot_id!==request.boot_id))throw Error('Service stop identity refused');recordStop('reported', value.status);return resolve(value);}
          if (configuration) {
            const reduced=reduceSavedConfigurationResult(value,request,validateResult);
            return resolve(generation===this.generation?reduced:refusal('cancelled'));
          }
          if (localMode || product || basic || model || archive || research || memorySettings || credential || modelCredential || cachePrivate) {
            const rawKey=cachePrivate?(portable?'portable_configuration_raw':storageInitialization?'storage_initialization_raw':ownedV3?'owned_data_v3_raw':handwriting?'handwriting_raw':(selected||notebook)?'archive_raw':restore?'ordinary_restore_raw':management?'conversation_management_raw':conversation?'conversation_inventory_raw':cacheCleanup?'source_cache_cleanup_raw':'source_cache_inventory_raw'):modelCredential?'model_credential_raw':credential?'credential_reference_raw':memorySettings?'memory_settings_raw':research?'research_settings_raw':archive?'export_raw':model?'model_raw':localMode?'local_mode_raw':product?'product_settings_raw':'basic_raw',wanted=cachePrivate?(portable?'contract_version,observation,portable_configuration_raw,status':storageInitialization?'contract_version,observation,status,storage_initialization_raw':ownedV3?'contract_version,observation,owned_data_v3_raw,status':handwriting?'contract_version,handwriting_raw,observation,status':(selected||notebook)?'archive_raw,contract_version,observation,status':restore?'contract_version,observation,ordinary_restore_raw,status':management?'contract_version,conversation_management_raw,observation,status':conversation?'contract_version,conversation_inventory_raw,observation,status':cacheCleanup?'contract_version,observation,source_cache_cleanup_raw,status':'contract_version,observation,source_cache_inventory_raw,status'):modelCredential?'contract_version,model_credential_raw,observation,status':credential?'contract_version,credential_reference_raw,observation,status':memorySettings?'contract_version,memory_settings_raw,observation,status':research?'contract_version,observation,research_settings_raw,status':archive?'contract_version,export_raw,observation,status':model?'contract_version,model_raw,observation,status':localMode?'contract_version,local_mode_raw,observation,status':product?'contract_version,observation,product_settings_raw,status':'basic_raw,contract_version,observation,status';
            if(Object.keys(value).sort().join()!==wanted)throw Error('Private response refused');
            validateResult({contract_version:value.contract_version,status:value.status,observation:value.observation});
            const q=value[rawKey];if(!q||Object.keys(q).sort().join()!=='status,stdout_base64'||!['reported','unsupported','unavailable'].includes(q.status)||(q.status==='reported'?value.status!=='observed'||typeof q.stdout_base64!=='string':q.stdout_base64!==null))throw Error('Private response refused');
            if (provisioning && q.status === 'reported') {
              const encoded = q.stdout_base64;
              if (encoded.length > Math.ceil(16384 / 3) * 4) throw Error('Private response refused');
              const report = Buffer.from(encoded, 'base64');
              try {
                if (!report.length || report.length > 16384 || report.toString('base64') !== encoded ||
                    report.at(-1) !== 10 || report.indexOf(10) !== report.length - 1) throw Error('Private response refused');
              } finally { report.fill(0); }
            }
            if(value.status==='observed'&&(value.observation.connection_id!==request.connection_id||value.observation.boot_id!==request.boot_id))throw Error('Private identity refused');
            return resolve(value);
          }
          if (forget) {
            if (Object.keys(value).sort().join() !== 'contract_version,forget_raw,observation,status') throw Error('Private response refused');
            validateResult({ contract_version:value.contract_version,status:value.status,observation:value.observation });
            const q=value.forget_raw;
            if (!q || Object.keys(q).sort().join() !== 'status,stdout_base64' || !['reported','unsupported','unavailable'].includes(q.status) || (q.status==='reported' ? value.status!=='observed' || typeof q.stdout_base64!=='string' : q.stdout_base64!==null)) throw Error('Private response refused');
            if (value.status==='observed' && (value.observation.connection_id!==request.connection_id || value.observation.boot_id!==request.boot_id)) throw Error('Private identity refused');
            return resolve(value);
          }
          if (detail) {
            const reduced = await reduceMemoryInspectionResult(value, request, validateResult);
            return resolve(generation === this.generation ? reduced : refusal('cancelled'));
          }
          if (saved) return resolve(reduceSavedModeResult(value, request, validateResult));
          if (memory) {
            try { return resolve(parseMemoryResult(value, request, validateResult)); }
            catch (error) {
              if (error.message === 'Memory query report version unsupported' && value.status === 'observed') {
                value.memory_query = { status: 'unsupported', report: null };
                return resolve(parseMemoryResult(value, request, validateResult));
              }
              throw error;
            }
          }
          if (personal) return resolve(parsePersonalizationResult(value, request, validateResult));
          if (runtime) {
            if (Object.keys(value).sort().join() !== 'contract_version,observation,runtime_identity,status') throw new Error('Invalid runtime identity');
            validateResult({ contract_version: value.contract_version, status: value.status, observation: value.observation });
            if (value.status === 'observed') parseRuntimeIdentity(value.runtime_identity);
            else if (value.runtime_identity !== null) throw new Error('Invalid runtime identity');
            return resolve(value);
          }
          if (!value || Object.keys(value).sort().join() !== 'contract_version,inspection,observation,status') throw new Error('Invalid inspection');
          validateResult({ contract_version: value.contract_version, status: value.status, observation: value.observation });
          if (value.status !== 'observed') {
            if (value.inspection !== null) throw new Error('Invalid inspection');
          } else {
            const i = value.inspection;
            if (!i || Object.keys(i).sort().join() !== 'report,status' || !['reported', 'unsupported', 'unavailable'].includes(i.status)) throw new Error('Invalid inspection');
            if (i.status === 'reported') {
              try { i.report = parseOwnedReport(i.report); }
              catch (error) { i.status = error.message === 'Unsupported owned-data report' ? 'unsupported' : 'unavailable'; i.report = null; }
            } else if (i.report !== null) throw new Error('Invalid inspection');
          }
          resolve(value);
        } catch { recordStop('parse-refused'); resolve(refusal('observation-unavailable')); }finally{if(modelCredential||cachePrivate||localMode){for(const chunk of chunks)chunk.fill(0);chunks.length=0;}}
      };
      child.once('error', () => { childError = true; finish(-1); });
      child.once('close', code => finish(code, true));
    });
  }
}
