import assert from 'node:assert/strict';
import {fixture, hash, id} from './tablet-drive-setup.mjs';
import {original as rootReport, setup as rootFixture} from './isolated-root.mjs';

// Synthetic peers below the real HTTP/Electron handlers. The first Apply
// changes the fixture's slot and loses its reply, so only Readback can settle it.
export function tabletDriveHostFixture() {
  const f = fixture({lostReply: true, delayApply: true});
  const begin = f.auth.beginTabletAuthorization;
  const cancel = f.observer.cancel.bind(f.observer);
  const run = f.observer.run.bind(f.observer);
  const rootStore = rootFixture().store;
  const modeWrites = [];
  const rootWrites = [];
  let initialized = false, loseChoice = false, modeEpoch = 100;
  const snapshotMode = () => ({
    device: initialized ? f.original.device : null,
    epoch: initialized ? f.original.epoch : null,
    mode: initialized ? f.original.mode : null,
    token: f.original.mode_token
  });
  const frame = (operation, data) => ({
    contract_version: 1, status: 'observed', observation: structuredClone(f.observer.lastObservation),
    local_mode_raw: {status: 'reported', stdout_base64: Buffer.from(JSON.stringify({
      report_version: 1, operation, status: 'ok', incomplete: false, activation_performed: false, data
    })+'\n').toString('base64')}
  });
  const moveMode = mode => {
    f.original.mode = mode;
    f.original.epoch = id(++modeEpoch);
    f.original.mode_token.sha256 = hash(f.original.epoch);
  };
  const replies = [];
  let hold = false, release, starts = 0, finishes = 0, wiredCalls = 0;
  f.auth.beginTabletAuthorization = async () => {
    starts++;
    const value = await begin();
    if (hold) {
      hold = false;
      await new Promise(resolve => { release = resolve; });
      release = null;
    }
    finishes++;
    return value;
  };
  f.observer.observe = async () => ({contract_version: 1, status: 'observed', observation: structuredClone(f.observer.lastObservation)});
  f.observer.cancel = () => {
    cancel();
    return {contract_version: 1, status: 'cancelled', observation: null};
  };
  f.observer.run = (action, envelope) => {
    wiredCalls++;
    assert.equal(action, 'local-mode-choice');
    const {selector, input_base64} = envelope;
    if (selector === 'inspect' && !initialized) {
      return frame(selector, {current_snapshot: snapshotMode(), receipt: null, receipt_status: null});
    }
    if (selector === 'choose') {
      const input = JSON.parse(Buffer.from(input_base64, 'base64'));
      assert.deepEqual(input.expected, f.original.mode_token);
      modeWrites.push(structuredClone(input));
      let mode;
      if (input.choice.kind === 'local-only') {
        assert.equal(initialized, false);
        mode = {kind: 'local-only'};
        initialized = true;
      } else {
        assert.equal(f.original.mode.kind, 'local-only');
        assert.equal(f.original.slot.kind, 'present');
        assert.deepEqual(input.choice, {kind: 'isolated-backup', binding_sha256: f.original.slot.binding_sha256});
        mode = {...input.choice, backup: id(80)};
      }
      moveMode(mode);
      if (loseChoice) throw Error('Synthetic lost isolated-choice reply');
      const receipt = {operation: input.operation, expected: input.expected.sha256, epoch: f.original.epoch,
        mode, request_sha256: hash(JSON.stringify([input.expected.actor, input.expected.sha256, input.choice]))};
      return frame(selector, {current_snapshot: snapshotMode(), receipt, receipt_status: 'current'});
    }
    if (selector === 'provision-isolated-backup') {
      const input = JSON.parse(Buffer.from(input_base64, 'base64'));
      assert.deepEqual(input.expected, f.original.mode_token);
      assert.equal(f.original.mode.kind, 'isolated-backup');
      assert.ok(rootStore.value.originals.some(record => record.input_base64 === input_base64));
      rootWrites.push(input);
      return frame(selector, {current_snapshot: snapshotMode(), receipt: null, receipt_status: null,
        isolated_root: {...rootReport.data.isolated_root, operation: input.operation,
          device: f.original.device, epoch: f.original.epoch, backup: f.original.mode.backup}});
    }
    return run(action, envelope);
  };
  return {
    auth: f.auth, observer: f.observer, store: f.store, rootStore, replies,
    loseNextChoice() { moveMode({kind: 'local-only'}); loseChoice = true; },
    changeBinding(value) { f.original.slot.binding_sha256 = value; },
    completeConsent: f.setAuthReady,
    holdBegin() { assert.ok(!hold && !release); hold = true; },
    releaseBegin() { assert.ok(release); release(); },
    releaseApply: f.release,
    snapshot: () => ({
      starts, finishes, held: typeof release === 'function', cancels: f.auth.cancels, takes: f.auth.takes,
      wiredCalls, wiredCancels: f.observer.cancels,
      applies: f.applyCount, readbacks: f.calls.filter(call => call.request?.action === 'readback').map(call => call.request),
      originals: structuredClone(f.store.value?.originals ?? []),
      modeWrites: structuredClone(modeWrites), rootWrites: structuredClone(rootWrites)
    })
  };
}
