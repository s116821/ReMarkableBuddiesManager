import {createHash} from 'node:crypto';
import {strictJson} from './strict-json.mjs';

const MAX_DATA_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_PREFERENCES_BYTES = 128 * 1024;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const keys = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : '';
function fail(status) { throw new Error(status); }

function json(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) fail('invalid');
  try { return strictJson(bytes); } catch { fail('invalid'); }
}

export function markerComponents(raw, expected) {
  if (raw.length !== expected.bytes || createHash('sha256').update(raw).digest('hex') !== expected.sha256) fail('invalid');
  const marker = json(raw);
  if (keys(marker) !== 'data_backup,isolated_backup_version,portable_configuration') fail('invalid');

  // JSON.parse turns 1.0, 1e0 and rounded decimals into integers. Buddy's
  // unsigned fields require integer tokens. Ignore string contents here.
  const tokens = new TextDecoder().decode(raw).match(/"(?:[^"\\]|\\[\s\S])*"|-?[0-9][0-9.eE+-]*/g);
  const numbers = tokens.filter(token => token[0] !== '"');
  if (numbers.length !== 3 || numbers.some(token => !/^[1-9][0-9]*$/.test(token))) fail('invalid');
  if (!Number.isInteger(marker.isolated_backup_version) || marker.isolated_backup_version < 1 ||
      marker.isolated_backup_version > 0xffffffff) fail('invalid');
  if (marker.isolated_backup_version !== 1) fail('unsupported');

  for (const [reference, limit] of [[marker.data_backup, MAX_DATA_MANIFEST_BYTES],
    [marker.portable_configuration, MAX_PREFERENCES_BYTES]]) {
    if (keys(reference) !== 'bytes,sha256' || !Number.isSafeInteger(reference.bytes) ||
        reference.bytes < 1 || reference.bytes > limit || !digest(reference.sha256)) fail('invalid');
  }
  return {data: marker.data_backup, preferences: marker.portable_configuration};
}
