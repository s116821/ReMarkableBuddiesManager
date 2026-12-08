import {localModeDigest as digest, localModeUuid as uuid} from './local-mode-choice-protocol.mjs';
import {validateResult} from './observation-protocol.mjs';
import {parseDriveBegin, unavailableDrive} from './drive-protocol.mjs';

const keys = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : '';
const refuse = () => { throw Error('Tablet Drive setup refused'); };
const states = new Set(['none', 'authorizing', 'ready', 'verified', 'observed', 'unchanged', 'unknown',
  'unresolved', 'cancelled', 'unavailable', 'busy', 'refused', 'expired', 'capacity', 'unsupported', 'invalidated', 'recovery-required',
  'status-verified', 'status-observed', 'not-connected', 'authorization-required', 'finish-unconfirmed', 'mode-required']);
const same = (left, right) => left && right && left.connection_id === right.connection_id && left.boot_id === right.boot_id;
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;

export function parseTabletDriveSetupRequest(value) {
  if (!value || bytes(value) > 512) refuse();
  if (value.action === 'retained') {
    if (keys(value) !== 'action') refuse();
  } else if (value.action === 'cancel') {
    if (keys(value) !== 'action,reference' || !digest(value.reference)) refuse();
  } else {
    if (!['begin', 'poll', 'confirm', 'check', 'check-connection', 'verify-connection'].includes(value.action) || !digest(value.connection_id) || !uuid(value.boot_id)) refuse();
    if (['check-connection', 'verify-connection'].includes(value.action)) {
      if (keys(value) !== 'action,boot_id,connection_id') refuse();
    } else if (value.action === 'begin') {
      if (keys(value) !== 'action,boot_id,connection_id,intent' || !['connect', 'remove'].includes(value.intent)) refuse();
    } else if (keys(value) !== 'action,boot_id,connection_id,reference' || !digest(value.reference)) refuse();
  }
  return value;
}

export function parseTabletDriveSetupResult(value, request) {
  if (keys(value) !== 'contract_version,observation,status,tablet_drive' || bytes(value) > 8192) refuse();
  validateResult({contract_version: value.contract_version, status: value.status, observation: value.observation});
  if (value.status === 'observed' && !same(value.observation, request)) refuse();
  const setup = value.tablet_drive;
  const expected = 'account,authorizationUrl,' + (['status-verified', 'status-observed'].includes(setup?.state) ? 'connection,' : '') +
    'installed,intent,mode,reference,retained,state';
  if (keys(setup) !== expected || !states.has(setup.state) ||
      setup.reference !== null && !digest(setup.reference) || setup.intent !== null && !['connect', 'remove'].includes(setup.intent) ||
      setup.installed !== null && typeof setup.installed !== 'boolean' || setup.mode !== null && !['local-only', 'isolated-backup'].includes(setup.mode)) refuse();
  if (setup.account !== null && (keys(setup.account) !== 'label' || typeof setup.account.label !== 'string' ||
      !setup.account.label.length || setup.account.label.length > 320 || /[\x00-\x1f\x7f]/.test(setup.account.label))) refuse();
  if (['status-verified', 'status-observed'].includes(setup.state)) {
    const connection = setup.connection;
    const label = connection?.account_label;
    const backup = connection?.backup;
    const last = backup?.latest_verified;
    const reports = ['disabled', 'discovering', 'pending', 'current', 'recovery-required',
      'authorization-required', 'retry-later', 'unsupported-or-corrupt', 'joining', 'committed-not-applied', 'incomplete-media'];
    if (keys(connection) !== 'account_label,account_verified,backup' || connection.account_verified !== (setup.state === 'status-verified') || setup.installed !== true ||
        setup.state === 'status-observed' && label !== null ||
        (setup.account?.label ?? null) !== label || keys(backup) !== 'last_reported_age_seconds,last_reported_at_unix_seconds,last_reported_status,latest_verified,mode' ||
        backup.mode !== setup.mode || backup.last_reported_status !== null && !reports.includes(backup.last_reported_status) ||
        setup.mode === 'local-only' && (last !== null || backup.last_reported_status !== null)) refuse();
    const reportedAt = backup.last_reported_at_unix_seconds, age = backup.last_reported_age_seconds;
    if (backup.last_reported_status === null) {
      if (reportedAt !== null || age !== null || last !== null) refuse();
    } else if (!Number.isSafeInteger(reportedAt) || reportedAt < 0 || reportedAt > 8640000000000 ||
        age !== null && (!Number.isSafeInteger(age) || age < 0)) refuse();
    if (last !== null && (keys(last) !== 'complete_media,marker_sha256,verified_at_unix_seconds' ||
        typeof last.complete_media !== 'boolean' || !digest(last.marker_sha256) ||
        !Number.isSafeInteger(last.verified_at_unix_seconds) || last.verified_at_unix_seconds < 1 ||
        last.verified_at_unix_seconds > 8640000000000)) refuse();
  }
  if (setup.state === 'not-connected' && setup.installed !== false) refuse();
  if (setup.authorizationUrl !== null) {
    if (setup.state !== 'authorizing' || typeof setup.authorizationUrl !== 'string' || setup.authorizationUrl.length > 4096) refuse();
    parseDriveBegin({state: {...unavailableDrive(), status: 'connecting', error: null}, authorizationUrl: setup.authorizationUrl});
  }
  if (!Array.isArray(setup.retained) || setup.retained.length > 8) refuse();
  const references = new Set();
  for (const retained of setup.retained) {
    if (keys(retained) !== 'boot_id,connection_id,reference,status_available' || !digest(retained.reference) ||
        !digest(retained.connection_id) || !uuid(retained.boot_id) || typeof retained.status_available !== 'boolean' || references.has(retained.reference)) refuse();
    references.add(retained.reference);
  }
  if (['authorizing', 'ready', 'verified', 'observed', 'unchanged', 'status-verified', 'status-observed', 'not-connected'].includes(setup.state) &&
      (!setup.reference || !setup.intent || setup.installed === null || !setup.mode || value.status !== 'observed')) refuse();
  if (['unknown', 'unresolved'].includes(setup.state) && (!setup.reference || !references.has(setup.reference))) refuse();
  if (setup.state === 'ready' && references.has(setup.reference)) refuse();
  if (request.reference && setup.reference !== null && setup.reference !== request.reference) refuse();
  if (['status-verified', 'status-observed', 'not-connected'].includes(setup.state) &&
      (!['poll', 'check-connection', 'verify-connection'].includes(request.action) || setup.intent !== 'connect')) refuse();
  if (request.action === 'check-connection' && setup.state === 'status-verified' ||
      setup.state === 'mode-required' && request.action !== 'verify-connection') refuse();
  if (request.action === 'retained' && (setup.state !== 'none' || setup.reference !== null || value.status !== 'unconfigured')) refuse();
  return value;
}
