"""Synthetic channel controls; no SSH/device/provider contact."""
import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import stat
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'host'))
sys.path.insert(0, str(ROOT / 'tests/wired'))
from test_observer import BUDDY_LAUNCHER_QUERY, RESIDENT_BUDDY, STANDALONE_BUDDY, command_sessions, launcher_observation
import local_mode_choice_transport as q
import isolated_backup_transfer as transfer

BOOT = '11111111-1111-4111-8111-111111111111'
PREFIX = f'{q.COMMAND_PREFIX} {STANDALONE_BUDDY} --sync-mode-operation '
ORIGINAL = {'operation': BOOT, 'expected': {'actor': BOOT, 'sha256': 'a'*64}, 'choice': {'kind': 'local-only'}}
REQUEST = {'connection_id': 'b'*64, 'boot_id': BOOT, 'selector': 'inspect', 'input_base64': None, 'budget_ms': 12000}
REPORT = {'report_version': 1, 'operation': 'inspect', 'status': 'unavailable', 'incomplete': True, 'activation_performed': False, 'data': None}


def choose(body=ORIGINAL):
    return dict(REQUEST, selector='choose', input_base64=base64.b64encode(json.dumps(body).encode()).decode())


PROVISION_ORIGINAL = {'control_version': 1, 'operation': BOOT, 'expected': ORIGINAL['expected']}

COLLECTION = '44444444-4444-4444-8444-444444444444'
DRIVE_BINDING = hashlib.sha256(
    b'["synthetic-desktop-client","fixture-account","44444444-4444-4444-8444-444444444444"]').hexdigest()
DRIVE_ORIGINAL = {'config_sha256': 'b' * 64, 'credential_path_sha256': 'c' * 64, 'parent_identity_sha256': 'd' * 64,
                  'device': BOOT, 'epoch': COLLECTION, 'mode': {'kind': 'local-only'}, 'mode_token': ORIGINAL['expected'],
                  'slot': {'kind': 'absent'}}
DRIVE_INSPECT = {'control_version': 1, 'action': 'inspect', 'expected_mode': ORIGINAL['expected']}

DRIVE_PRESENT = dict(DRIVE_ORIGINAL, slot={'kind': 'present', 'sha256': 'f' * 64,
                     'metadata_sha256': 'e' * 64, 'binding_sha256': DRIVE_BINDING, 'collection': COLLECTION})
DRIVE_REMOVE = {'control_version': 1, 'action': 'apply', 'operation': BOOT, 'original': DRIVE_PRESENT,
                'change': {'kind': 'remove', 'collection': COLLECTION, 'binding_sha256': DRIVE_BINDING}}


def drive_input(body):
    if isinstance(body, dict):
        body = json.dumps(body).encode()
    return dict(REQUEST, selector=q.DRIVE, input_base64=base64.b64encode(body).decode('ascii'))


def drive_credential():
    return {'credential_version': 1, 'client_id': 'synthetic-desktop-client', 'client_secret': None,
            'access_token': 'synthetic-access', 'refresh_token': 'synthetic-refresh',
            'expires_at': int(time.time()) + 3600, 'scopes': [q.DRIVE_SCOPE],
            'account_permission_id': 'fixture-account', 'collection': COLLECTION}


def drive_apply(credential):
    if isinstance(credential, dict):
        credential = json.dumps(credential).encode()
    return {'control_version': 1, 'action': 'apply', 'operation': BOOT, 'original': DRIVE_ORIGINAL,
            'change': {'kind': 'create', 'collection': COLLECTION, 'binding_sha256': DRIVE_BINDING,
                       'credential_b64': base64.b64encode(credential).decode('ascii')}}


def drive_report(action, outcome, current=None):
    return {'report_version': 1, 'action': action, 'operation': None if action in ('inspect', None) else BOOT,
            'outcome': outcome, 'current': current, 'disk_readback_verified': current is not None}


def provision(body=None, budget_ms=45000):
    if body is None:
        body = json.dumps(PROVISION_ORIGINAL).encode()
    return dict(REQUEST, selector='provision-isolated-backup', budget_ms=budget_ms,
                input_base64=base64.b64encode(body).decode())


class Transport(unittest.TestCase):
    def channel(self, raw=None, code=0):
        channel = Mock()
        channel.recv_ready.side_effect = [True, False, False]
        channel.recv.return_value = json.dumps(REPORT).encode()+b'\n' if raw is None else raw
        channel.recv_stderr_ready.return_value = False
        channel.exit_status_ready.return_value = True
        channel.recv_exit_status.return_value = code
        transport = Mock()
        command_sessions(transport, channel)
        return transport, channel

    def test_connected_backup_commands_bind_both_launcher_layouts_and_refuse_switches(self):
        for executable in (STANDALONE_BUDDY, RESIDENT_BUDDY):
            declared = executable if executable == RESIDENT_BUDDY else None
            sample = launcher_observation(BOOT, declared)
            for selector, payload in [
                (q.DRIVE, {'control_version': 1, 'action': 'check-connection'}),
                (q.BACKUP_READ, {'control_version': 1, 'operation': BOOT, 'action': 'discover',
                                 'expected_mode': ORIGINAL['expected'], 'budget_ms': 5000, 'recovery': {}}),
                (q.PROVISION, PROVISION_ORIGINAL),
            ]:
                with self.subTest(executable=executable, selector=selector):
                    packet = dict(REQUEST, selector=selector,
                                  input_base64=base64.b64encode(json.dumps(payload).encode()).decode())
                    if selector == q.DRIVE:
                        report = dict(drive_report('check-connection', 'not-connected', DRIVE_ORIGINAL), operation=None)
                    elif selector == q.BACKUP_READ:
                        source = {'reference': 'e' * 64, 'device': BOOT, 'backup': COLLECTION}
                        receipt = {'action': 'discover', 'operation': BOOT, 'outcome': 'recovery-sources',
                                   'sources': [source], 'next_cursor': None}
                        report = dict(REPORT, operation=selector, status='ok', incomplete=False, isolated_backup_read=receipt)
                    else:
                        report = dict(REPORT, operation=selector)
                    wire = json.dumps(report).encode() + b'\n'
                    transport, channel = self.channel(wire)
                    channel.eof_received, channel.closed = True, False
                    first, last = command_sessions(transport, channel, declared)
                    with patch.object(q.shared, 'inspect', return_value=dict(sample)):
                        result = q.execute(transport, q.request(json.dumps(packet).encode()))
                    self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), wire)
                    channel.exec_command.assert_called_once_with(
                        f'{q.COMMAND_PREFIX} {executable} --sync-mode-operation {selector} --sync-mode-input -')
                    first.exec_command.assert_called_once_with(BUDDY_LAUNCHER_QUERY)
                    last.exec_command.assert_called_once_with(BUDDY_LAUNCHER_QUERY)

        packet = drive_input(dict(DRIVE_INSPECT, action='check-connection'))
        wire = json.dumps(dict(drive_report('check-connection', 'not-connected', DRIVE_ORIGINAL), operation=None)).encode() + b'\n'
        sample = launcher_observation(BOOT, RESIDENT_BUDDY)
        for executable, after in [('/unapproved/reader-buddy', None), (RESIDENT_BUDDY, STANDALONE_BUDDY)]:
            transport, channel = self.channel(wire)
            channel.eof_received, channel.closed = True, False
            command_sessions(transport, channel, executable, after=after)
            with patch.object(q.shared, 'inspect', return_value=dict(sample)), self.assertRaises(q.shared.Refusal):
                q.execute(transport, q.request(json.dumps(packet).encode()))
            self.assertEqual(channel.exec_command.call_count, int(after is not None))

    def test_replacement_download_uses_resident_launcher_and_preserves_wire_bytes(self):
        body = {'control_version': 1, 'operation': BOOT, 'action': 'download',
                'expected_mode': ORIGINAL['expected'], 'revision': 'a' * 64, 'marker_sha256': 'd' * 64,
                'recovery': {'source_reference': 'e' * 64}}
        value = transfer.controls(json.dumps({'connection_id': REQUEST['connection_id'], 'boot_id': BOOT,
                                              'budget_ms': 30000, 'body': body}).encode())
        data = b'{"status":"streaming"}\n\x01\x02'
        transport, channel = self.channel(data)
        channel.send.side_effect = len
        channel.eof_received, channel.closed = True, False
        command_sessions(transport, channel, RESIDENT_BUDDY)
        output = []
        sample = launcher_observation(BOOT, RESIDENT_BUDDY)
        with patch.object(q.shared, 'inspect', return_value=sample):
            transfer.execute(transport, value, time.monotonic() + 30, output.append)
        self.assertEqual(b''.join(output), data)
        channel.exec_command.assert_called_once_with(
            f'{q.COMMAND_PREFIX} {RESIDENT_BUDDY} --sync-mode-operation download-isolated-backup --sync-mode-input -')
        sent = json.loads(channel.send.call_args.args[0])
        self.assertGreater(sent.pop('budget_ms'), 0)
        self.assertEqual(sent, body)

    def test_isolated_choice_keeps_fixed_command_and_exact_conditional_input(self):
        body = dict(ORIGINAL, choice={'kind': 'isolated-backup', 'binding_sha256': DRIVE_BINDING})
        packet = choose(body)
        v = q.request(json.dumps(packet).encode())
        transport, channel = self.channel(json.dumps(dict(REPORT, operation='choose')).encode() + b'\n')
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            q.execute(transport, v)
        channel.exec_command.assert_called_once_with(PREFIX + 'choose --sync-mode-input -')
        channel.sendall.assert_called_once_with(base64.b64decode(packet['input_base64']))
        for invalid in ({'kind': 'isolated-backup'}, {'kind': 'isolated-backup', 'binding_sha256': 'wrong'},
                        {**body['choice'], 'credential': 'unexpected'}, {'kind': 'shared-group'}):
            with self.assertRaises(ValueError):
                q.request(json.dumps(choose(dict(body, choice=invalid))).encode())

    def test_backup_read_uses_fixed_stdin_and_larger_bounded_receipt(self):
        expected = {'action': 'select', 'revision': 'd' * 64, 'control_version': 1, 'operation': BOOT,
                    'expected_mode': ORIGINAL['expected'], 'budget_ms': 28000}
        body = json.dumps(expected).encode()
        packet = dict(REQUEST, selector=q.BACKUP_READ, budget_ms=30000,
                      input_base64=base64.b64encode(body).decode())
        v = q.request(json.dumps(packet).encode())
        receipt = {'action': 'select', 'operation': BOOT, 'outcome': 'selected', 'device': BOOT, 'backup': COLLECTION,
                   'epoch': BOOT, 'revision': {'reference': expected['revision'], 'marker_sha256': 'c' * 64},
                   'marker_b64': base64.b64encode(b'x' * 16384).decode(),
                   'data_backup': {'bytes': 1, 'sha256': 'b' * 64},
                   'portable_configuration': {'bytes': 2, 'sha256': 'a' * 64}}
        report = dict(REPORT, operation=q.BACKUP_READ, status='ok', incomplete=False, isolated_backup_read=receipt)
        raw = json.dumps(report).encode() + b'\n'
        self.assertGreater(len(raw), q.MAX_RESPONSE)
        transport, channel = self.channel(raw)
        channel.eof_received = True
        channel.closed = False
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            result = q.execute(transport, v)
        channel.exec_command.assert_called_once_with(PREFIX + 'read-isolated-backup --sync-mode-input -')
        channel.sendall.assert_called_once_with(body)
        self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), raw)

        for change in ({'budget_ms': 30001}, {'cursor': 'd' * 64}, {'action': 'write'}, {'revision': 'unlisted text'}):
            bad = json.dumps({**expected, **change}).encode()
            with self.assertRaises(ValueError):
                q.request(json.dumps(dict(packet, input_base64=base64.b64encode(bad).decode())).encode())

        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            old, channel = self.channel(b'', code=2)
            channel.eof_received = True
            self.assertEqual(q.execute(old, v)['_local_mode_raw'], {'status': 'unsupported', 'stdout_base64': None})
            receipt['operation'] = COLLECTION
            wrong, channel = self.channel(json.dumps(report).encode() + b'\n')
            channel.eof_received = True
            with self.assertRaises(ValueError):
                q.execute(wrong, v)

    def test_replacement_catalogue_and_stream_keep_the_original_read_selectors(self):
        source = {'device': BOOT, 'backup': COLLECTION, 'reference': 'd' * 64}
        revision = {'reference': 'e' * 64, 'marker_sha256': 'f' * 64}
        expected = {'control_version': 1, 'operation': BOOT, 'expected_mode': ORIGINAL['expected'], 'budget_ms': 28000}
        cases = [
            ('discover', {}, {'outcome': 'recovery-sources', 'sources': [source], 'next_cursor': None}),
            ('list', {'source_reference': source['reference']},
             {'outcome': 'recovery-listed', 'source': source, 'revisions': [revision], 'next_cursor': None}),
            ('select', {'source_reference': source['reference']},
             {'outcome': 'recovery-selected', 'source': source, 'revision': revision, 'marker_b64': 'eA==',
              'origin': {'actor': COLLECTION, 'generation': BOOT}, 'data_backup': {}, 'portable_configuration': {}}),
        ]
        for action, recovery, receipt in cases:
            with self.subTest(action=action):
                data = dict(expected, action=action, recovery=recovery)
                if action == 'select':
                    data['revision'] = revision['reference']
                body = json.dumps(data).encode()
                packet = dict(REQUEST, selector=q.BACKUP_READ, budget_ms=30000,
                              input_base64=base64.b64encode(body).decode())
                raw = json.dumps(dict(REPORT, operation=q.BACKUP_READ, status='ok', incomplete=False,
                                      isolated_backup_read=dict(receipt, action=action, operation=BOOT))).encode() + b'\n'
                transport, channel = self.channel(raw)
                channel.eof_received = True
                channel.closed = False
                with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
                    result = q.execute(transport, q.request(json.dumps(packet).encode()))
                channel.exec_command.assert_called_once_with(PREFIX + 'read-isolated-backup --sync-mode-input -')
                channel.sendall.assert_called_once_with(body)
                self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), raw)
                with self.assertRaises(ValueError):
                    q.backup_read_request(json.dumps(dict(data, recovery={'provider_id': 'arbitrary'})).encode(), 30000)

        body = {key: value for key, value in expected.items() if key != 'budget_ms'}
        body.update(action='download', recovery={'source_reference': source['reference']},
                    revision=revision['reference'], marker_sha256=revision['marker_sha256'])
        value = {'connection_id': REQUEST['connection_id'], 'boot_id': BOOT, 'budget_ms': 30000, 'body': body}
        self.assertEqual(transfer.controls(json.dumps(value).encode()), value)
        body['recovery']['source_reference'] = 'arbitrary'
        with self.assertRaises(ValueError):
            transfer.controls(json.dumps(value).encode())

    def test_isolated_transfer_fixed_command_streams_only_the_bound_request(self):
        body = {'control_version': 1, 'operation': BOOT, 'action': 'download',
                'expected_mode': ORIGINAL['expected'], 'revision': 'a' * 64, 'marker_sha256': 'd' * 64}
        value = {**REQUEST, 'budget_ms': 30000, 'body': body}
        del value['selector'], value['input_base64']
        admitted = transfer.controls(json.dumps(value).encode())
        with self.assertRaises(ValueError):
            transfer.controls(json.dumps({**value, 'body': {**body, 'marker_sha256': 'arbitrary'}}).encode())
        with self.assertRaises(ValueError):
            transfer.controls(json.dumps({**value, 'body': {**body, 'expected_path': '/synthetic'}}).encode())

        remote = b'{"status":"streaming"}\n' + b'\x00\xff\n' * 12000
        transport, channel = self.channel(remote)
        channel.send.side_effect = lambda data: len(data)
        channel.eof_received = True
        channel.closed = False
        received = []
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)) as observed:
            transfer.execute(transport, admitted, time.monotonic() + 30, received.append)
        self.assertEqual(observed.call_count, 2)
        self.assertEqual(b''.join(received), remote)
        channel.exec_command.assert_called_once_with(PREFIX + 'download-isolated-backup --sync-mode-input -')
        sent = json.loads(channel.send.call_args.args[0])
        self.assertGreater(sent.pop('budget_ms'), 0)
        self.assertEqual(sent, body)
        channel.shutdown_write.assert_called_once()
        channel.close.assert_called_once()

        for code, eof, change in [(1, True, False), (0, False, False), (0, True, True)]:
            transport, channel = self.channel(remote, code=code)
            channel.send.side_effect = lambda data: len(data)
            channel.eof_received = eof
            channel.closed = not eof
            with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT),
                                                               {'boot_id': COLLECTION if change else BOOT}]):
                with self.assertRaises((ValueError, q.shared.Refusal)):
                    transfer.execute(transport, admitted, time.monotonic() + 30, lambda _: None)

    def test_drive_opens_only_the_existing_fixed_selector_and_preserves_exact_bytes(self):
        raw_request = json.dumps(DRIVE_REMOVE, indent=2).encode().ljust(q.MAX_DRIVE_INPUT, b' ')
        outbound = json.dumps(drive_input(raw_request)).encode()
        v = q.request(outbound)
        self.assertGreater(len(outbound), q.MAX_REQUEST)
        self.assertLessEqual(len(outbound), q.MAX_DRIVE_REQUEST)
        reply = json.dumps(drive_report('apply', 'verified', DRIVE_ORIGINAL)).encode().ljust(q.MAX_RESPONSE-1, b' ') + b'\n'
        transport, channel = self.channel(reply)
        channel.eof_received = True
        channel.closed = False
        with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT), launcher_observation(BOOT)]) as inspect:
            result = q.execute(transport, v)
        self.assertEqual(inspect.call_count, 2)
        channel.exec_command.assert_called_once_with(PREFIX + 'drive-credential --sync-mode-input -')
        channel.sendall.assert_called_once_with(raw_request)
        channel.shutdown_write.assert_called_once()
        channel.close.assert_called_once()
        self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), reply)
        envelope = dict(contract_version=1, status='observed',
                        observation={'boot_id': BOOT, 'connection_id': 'b'*64},
                        local_mode_raw=result['_local_mode_raw'])
        self.assertLess(len(json.dumps(envelope).encode()) + 1, q.MAX_REQUEST)
        self.assertNotIn('synthetic-refresh', json.dumps(envelope))

    def test_connected_drive_consent_and_check_use_fixed_stdin_and_bound_reports(self):
        from urllib.parse import urlencode
        port = 41351
        authorization = 'https://accounts.google.com/o/oauth2/v2/auth?' + urlencode({
            'client_id': 'synthetic-fixture.apps.googleusercontent.com',
            'redirect_uri': f'http://127.0.0.1:{port}/oauth/callback',
            'response_type': 'code', 'scope': q.DRIVE_SCOPE, 'access_type': 'offline',
            'prompt': 'consent', 'state': 'a' * 64, 'code_challenge': 'b' * 43, 'code_challenge_method': 'S256',
        })
        begin = dict(DRIVE_INSPECT, action='begin-consent', operation=BOOT, redirect_port=port)
        ready = dict(drive_report('begin-consent', 'consent-required', DRIVE_ORIGINAL),
                     consent={'authorization_url': authorization, 'expires_at_unix_seconds': 1800000000})
        finish = {'control_version': 1, 'action': 'finish-consent', 'operation': BOOT,
                  'state': 'a' * 64, 'code': 'fixture-code'}
        current = dict(DRIVE_ORIGINAL, slot={'kind': 'present', 'sha256': 'e' * 64, 'metadata_sha256': 'f' * 64,
                    'binding_sha256': DRIVE_BINDING, 'collection': COLLECTION})
        connection = {'account_verified': True, 'account_label': 'Fixture account',
                      'backup': {'mode': 'local-only', 'last_reported_status': None,
                                 'last_reported_at_unix_seconds': None, 'last_reported_age_seconds': None,
                                 'latest_verified': None}}
        verified = dict(drive_report('finish-consent', 'verified', current), connection=connection)
        check = {'control_version': 1, 'action': 'check-connection'}
        status = dict(verified, action='check-connection', operation=None, outcome='observed',
                      connection=dict(connection, account_verified=False, account_label=None))
        scoped_check = dict(check, expected_mode=ORIGINAL['expected'])
        scoped_reply = dict(verified, action='check-connection', operation=None)
        missing = drive_report('check-connection', 'not-connected', DRIVE_ORIGINAL)
        missing['operation'] = None
        for body, report in [(begin, ready), (finish, verified), (check, status), (scoped_check, scoped_reply),
                             (scoped_check, status), (scoped_check, missing)]:
            raw = json.dumps(body).encode()
            reply = json.dumps(report).encode() + b'\n'
            transport, channel = self.channel(reply)
            channel.eof_received, channel.closed = True, False
            with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)) as observe:
                result = q.execute(transport, q.request(json.dumps(drive_input(raw)).encode()))
            self.assertEqual(observe.call_count, 2)
            channel.exec_command.assert_called_once_with(PREFIX + 'drive-credential --sync-mode-input -')
            channel.sendall.assert_called_once_with(raw)
            self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), reply)
        with self.assertRaises(ValueError):
            q.drive_report(dict(ready, consent=dict(ready['consent'],
                           authorization_url=authorization.replace('41351', '41352'))),
                           q.drive_request(json.dumps(begin).encode()))
        with self.assertRaises(ValueError):
            q.drive_report(dict(verified, connection=dict(connection, access_token='unapproved')),
                           q.drive_request(json.dumps(finish).encode()))
        with self.assertRaises(ValueError):
            q.drive_request(json.dumps(dict(finish, verifier='unapproved')).encode())
        with self.assertRaises(ValueError):
            q.drive_report(scoped_reply, q.drive_request(json.dumps(check).encode()))
        with self.assertRaises(ValueError):
            q.drive_report(dict(scoped_reply, current=dict(current, mode_token={'actor': BOOT, 'sha256': 'b' * 64})),
                           q.drive_request(json.dumps(scoped_check).encode()))
        with self.assertRaises(ValueError):
            q.drive_report(dict(status, connection=connection), q.drive_request(json.dumps(check).encode()))

    def test_drive_check_distinguishes_an_unavailable_command_from_an_unsupported_cli(self):
        packet = drive_input({'control_version': 1, 'action': 'check-connection'})
        for code, expected in [(126, 'unavailable'), (127, 'unavailable'), (2, 'unsupported')]:
            with self.subTest(code=code):
                transport, channel = self.channel(b'', code=code)
                channel.eof_received, channel.closed = True, False
                with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
                    result = q.execute(transport, q.request(json.dumps(packet).encode()))
                self.assertEqual(result['_local_mode_raw'], {'status': expected, 'stdout_base64': None})

    def test_drive_begin_round_trips_recovery_required_without_consent(self):
        begin = dict(DRIVE_INSPECT, action='begin-consent', operation=BOOT, redirect_port=41351)
        report = drive_report('begin-consent', 'recovery-required')
        reply = json.dumps(report).encode() + b'\n'
        transport, channel = self.channel(reply)
        channel.eof_received, channel.closed = True, False
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            received = q.execute(transport, q.request(json.dumps(drive_input(begin)).encode()))
        self.assertEqual(base64.b64decode(received['_local_mode_raw']['stdout_base64']), reply)
        expected = q.drive_request(json.dumps(begin).encode())
        for bad in (dict(report, operation=None), dict(report, current=DRIVE_ORIGINAL),
                    dict(report, disk_readback_verified=True), dict(report, consent={})):
            with self.assertRaises(ValueError):
                q.drive_consent_report(bad, expected)
        finish = {'control_version': 1, 'action': 'finish-consent', 'operation': BOOT,
                  'state': 'a' * 64, 'code': 'fixture-code'}
        with self.assertRaises(ValueError):
            q.drive_consent_report(dict(report, action='finish-consent'),
                                   q.drive_request(json.dumps(finish).encode()))

    def test_rm1_drive_begin_uses_only_the_matching_vellum_owned_binary(self):
        shared = q.shared
        observed = {'boot_id': BOOT, 'model': 'reMarkable 1', 'architecture': 'armv7l',
                    'firmware': '3.29.1.0', 'firmware_conflict': False,
                    'service': {'LoadState': 'not-found'}}
        record = (b'P:remarkable-buddies\nV:0.80.0-r0\nA:armv7\nD:rm1 remarkable-os=3.29.1.0-r0\n'
                  b'F:home/root/.local/lib/remarkable-buddies\nR:reader-buddy\n')
        selector = dict(DRIVE_INSPECT, action='begin-consent', operation=BOOT, redirect_port=41351)
        request = q.request(json.dumps(drive_input(selector)).encode())
        reply = json.dumps(drive_report('begin-consent', 'recovery-required')).encode() + b'\n'
        cases = {
            'matches': (observed, record, stat.S_IFREG | 0o755),
            'changed-during-command': (observed, record, stat.S_IFREG | 0o755),
            'other-firmware': (dict(observed, firmware='3.29.2.1'), record, stat.S_IFREG | 0o755),
            'ambiguous-firmware': (dict(observed, firmware_conflict=True), record, stat.S_IFREG | 0o755),
            'wrong-architecture': (observed, record.replace(b'A:armv7', b'A:aarch64'), stat.S_IFREG | 0o755),
            'different-owner': (observed, record + b'\n' + record.replace(b'P:remarkable-buddies', b'P:other'), stat.S_IFREG | 0o755),
            'path-unowned': (observed, record.replace(b'R:reader-buddy', b'R:other'), stat.S_IFREG | 0o755),
            'symlink': (observed, record, stat.S_IFLNK | 0o777),
        }
        for case, (before, database, executable_mode) in cases.items():
            with self.subTest(case=case):
                transport, channel = self.channel(reply)
                channel.eof_received, channel.closed = True, False
                sftp = Mock()
                sftp.normalize.return_value = shared.VELLUM_DATABASE
                snapshots = [database, database.replace(b'V:0.80.0-r0', b'V:0.80.1-r0')
                             if case == 'changed-during-command' else database]
                sftp.open.side_effect = [io.BytesIO(snapshot) for snapshot in snapshots]
                def lstat(path):
                    if path == shared.VELLUM_EXTRA_LAYER:
                        raise FileNotFoundError(path)
                    mode = executable_mode if path == shared.RM1_MAINTENANCE else (
                        stat.S_IFREG | 0o644 if path == shared.VELLUM_DATABASE else stat.S_IFDIR | 0o755)
                    return Mock(st_mode=mode, st_size=len(database), st_mtime=1, st_uid=0, st_gid=0)
                sftp.lstat.side_effect = lstat
                with patch.object(shared, 'inspect', return_value=before.copy()), \
                     patch('paramiko.SFTPClient.from_transport', return_value=sftp):
                    if case == 'matches':
                        result = q.execute(transport, request)
                        self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), reply)
                        command = channel.exec_command.call_args.args[0]
                        self.assertIn(shared.RM1_MAINTENANCE + ' --sync-mode-operation drive-credential', command)
                        channel.sendall.assert_called_once_with(base64.b64decode(request['input_base64']))
                    elif case == 'changed-during-command':
                        with self.assertRaisesRegex(shared.Refusal, 'cable-lost'):
                            q.execute(transport, request)
                        channel.exec_command.assert_called_once()
                    else:
                        with self.assertRaises(shared.Refusal):
                            q.execute(transport, request)
                        channel.exec_command.assert_not_called()

    def test_drive_request_bounds_and_rejected_shape_precede_inspection(self):
        create = drive_apply(drive_credential())
        replace = dict(create, original=DRIVE_PRESENT, change=dict(create['change'], kind='replace'))
        remove_with_credential = dict(DRIVE_REMOVE, change=dict(DRIVE_REMOVE['change'],
                                      credential_b64=create['change']['credential_b64']))
        inspect = json.dumps(DRIVE_INSPECT).encode()
        invalid = (
            drive_input(inspect.ljust(q.MAX_DRIVE_INPUT + 1, b' ')),
            drive_input(create),
            drive_input(replace),
            drive_input(remove_with_credential),
            drive_input(dict(DRIVE_REMOVE, original=DRIVE_ORIGINAL)),
            drive_input(dict(DRIVE_REMOVE, change=dict(DRIVE_REMOVE['change'], binding_sha256='f' * 64))),
            drive_input(dict(DRIVE_INSPECT, control_version=1.0)),
            drive_input(dict(DRIVE_INSPECT, config_path='unexpected')),
            drive_input(b'{"control_version":1,"action":"inspect","action":"apply"}'),
            dict(drive_input(DRIVE_INSPECT), budget_ms=12001),
            dict(drive_input(DRIVE_INSPECT), input_base64='Zh=='),
        )
        for v in invalid:
            with self.assertRaises(ValueError):
                q.request(json.dumps(v).encode())
        for v in (REQUEST, choose(), provision()):
            raw_old = json.dumps(v).encode().ljust(q.MAX_REQUEST + 1, b' ')
            with self.assertRaises(ValueError):
                q.request(raw_old)
        with patch.object(q.shared, 'inspect') as inspect_call:
            for packet in invalid[:4]:
                transport = Mock()
                with self.assertRaises(ValueError):
                    q.execute(transport, packet)
                transport.open_session.assert_not_called()
        inspect_call.assert_not_called()

    def test_drive_receipts_require_eof_exit_and_same_mode_context(self):
        v = drive_input(DRIVE_INSPECT)
        good = json.dumps(drive_report('inspect', 'observed', DRIVE_ORIGINAL)).encode() + b'\n'
        for raw, eof, closed in [
            (good, False, True),
            (good + b' ', True, False),
            (good[:-1].ljust(q.MAX_RESPONSE, b' ') + b'\n', True, False),
            (json.dumps(drive_report('inspect', 'observed', dict(DRIVE_ORIGINAL,
                        mode_token={'actor': BOOT, 'sha256': 'e'*64}))).encode() + b'\n', True, False),
            (json.dumps(dict(drive_report('inspect', 'observed', DRIVE_ORIGINAL),
                             refresh_token='PRIVATE_CANARY')).encode() + b'\n', True, False),
        ]:
            transport, channel = self.channel(raw)
            channel.eof_received, channel.closed = eof, closed
            with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
                try:
                    result = q.execute(transport, v)
                except ValueError as error:
                    self.assertNotIn('PRIVATE_CANARY', str(error))
                else:
                    self.assertEqual(result['_local_mode_raw'], {'status': 'unavailable', 'stdout_base64': None})
            channel.sendall.assert_called_once()
            channel.close.assert_called_once()
        transport, channel = self.channel(good)
        channel.eof_received, channel.closed = True, False
        with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT), {'boot_id': COLLECTION}]):
            with self.assertRaises(q.shared.Refusal) as error:
                q.execute(transport, v)
        self.assertEqual(error.exception.status, 'cable-lost')
        channel.sendall.assert_called_once()
        channel.close.assert_called_once()

    def test_provision_accepts_only_the_exact_v1_input_with_its_own_budget(self):
        raw = json.dumps(PROVISION_ORIGINAL, indent=2).encode() + b' \n'
        exact_limit = raw + b' ' * (16384 - len(raw))
        self.assertEqual(q.request(json.dumps(provision(exact_limit)).encode()), provision(exact_limit))
        for v in [
                provision(exact_limit + b' '), provision(b'\xff'),
                provision(b'{"control_version":1,"control_version":1}'),
                provision(b'{}'), provision(b'\xef\xbb\xbf' + raw),
                provision(raw + b'{}'), provision(budget_ms=45001), provision(budget_ms=True),
                dict(provision(), input_base64=None), dict(provision(), input_base64='Zh=='),
                dict(provision(), selector=q.PROVISION + ' --anything'),
                dict(provision(), selector=['inspect']), dict(choose(), budget_ms=12001),
                dict(REQUEST, budget_ms=12001),
        ]:
            with self.subTest(v=str(v)[:110]), self.assertRaises((ValueError, UnicodeError)):
                q.request(json.dumps(v).encode())
        for body in [
                dict(PROVISION_ORIGINAL, control_version=True),
                dict(PROVISION_ORIGINAL, control_version=1.0),
                dict(PROVISION_ORIGINAL, control_version=2),
                dict(PROVISION_ORIGINAL, endpoint='refused'),
                dict(PROVISION_ORIGINAL, expected=dict(ORIGINAL['expected'], extra=True)),
                ORIGINAL,
        ]:
            with self.assertRaises(ValueError):
                q.request(json.dumps(provision(json.dumps(body).encode())).encode())

    def test_provision_sends_original_bytes_once_and_preserves_report_frame(self):
        original_bytes = b'  ' + json.dumps(PROVISION_ORIGINAL, indent=2).encode() + b'\n '
        report = json.dumps(dict(REPORT, operation=q.PROVISION)).encode() + b'\n'
        transport, channel = self.channel(report)
        with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT), launcher_observation(BOOT)]) as inspect:
            result = q.execute(transport, q.request(json.dumps(provision(original_bytes)).encode()))
        self.assertEqual(inspect.call_count, 2)
        channel.exec_command.assert_called_once_with(PREFIX + q.PROVISION + ' --sync-mode-input -')
        channel.sendall.assert_called_once_with(original_bytes)
        channel.shutdown_write.assert_called_once()
        channel.close.assert_called_once()
        self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']), report)

    def test_provision_deadline_closes_the_channel_even_during_exec_ack(self):
        transport, channel = self.channel()
        closed = threading.Event()
        channel.close.side_effect = closed.set
        def blocked_exec(_):
            self.assertTrue(closed.wait(2), 'exec wait was not interrupted')
            raise OSError('ignored diagnostic')
        channel.exec_command.side_effect = blocked_exec
        real_timer = threading.Timer
        def accelerated(delay, callback):
            self.assertAlmostEqual(delay, 35, delta=.2)
            return real_timer(.02, callback)
        with (patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)),
              patch.object(q.threading, 'Timer', side_effect=accelerated)):
            with self.assertRaises(q.shared.Refusal) as error:
                q.execute(transport, provision())
        self.assertEqual(error.exception.status, 'timeout')
        channel.exec_command.assert_called_once()
        channel.sendall.assert_not_called()
        channel.close.assert_called_once()

    def test_ordinary_command_still_expires_after_eight_seconds(self):
        transport, channel = self.channel()
        channel.recv_ready.side_effect = None
        channel.recv_ready.return_value = False
        channel.exit_status_ready.return_value = False
        clock = [0]
        def advance(_):
            clock[0] = 8.01
        with (patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)),
              patch.object(q.time, 'monotonic', side_effect=lambda: clock[0]),
              patch.object(q.time, 'sleep', side_effect=advance)):
            with self.assertRaises(q.shared.Refusal) as error:
                q.execute(transport, REQUEST)
        self.assertEqual(error.exception.status, 'timeout')
        channel.close.assert_called_once()

    def test_provision_keeps_post_send_failures_unacknowledged(self):
        valid = json.dumps(dict(REPORT, operation=q.PROVISION)).encode() + b'\n'
        transport, channel = self.channel(valid)
        with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT), {'boot_id': 'changed'}]):
            with self.assertRaises(q.shared.Refusal) as error:
                q.execute(transport, provision())
        self.assertEqual(error.exception.status, 'cable-lost')
        channel.sendall.assert_called_once()
        channel.close.assert_called_once()
        transport, channel = self.channel(valid)
        channel.shutdown_write.side_effect = OSError('synthetic EOF failure')
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            with self.assertRaises(OSError):
                q.execute(transport, provision())
        channel.sendall.assert_called_once()
        channel.recv_exit_status.assert_not_called()
        for raw, code in [(valid[:-1], 0), (valid + valid, 0), (b'PRIVATE_CANARY', 1)]:
            transport, channel = self.channel(raw, code)
            with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
                result = q.execute(transport, provision())
            self.assertEqual(result['_local_mode_raw'], {'status': 'unavailable', 'stdout_base64': None})
            channel.sendall.assert_called_once()

    def test_private_request_exactness_and_inclusive_bounds(self):
        for v in [REQUEST, choose()]:
            raw = json.dumps(v).encode()
            self.assertEqual(q.request(raw), v)
            self.assertEqual(q.request(raw+b' '*(q.MAX_REQUEST-len(raw))), v)
        for v in [dict(REQUEST, selector='initialize'), dict(REQUEST, selector='status'), dict(REQUEST, command='whoami'), dict(REQUEST, path='/tmp/file'), dict(REQUEST, budget_ms=True), dict(REQUEST, budget_ms=12001), dict(REQUEST, input_base64='e30='), dict(choose(), input_base64='e30='), dict(REQUEST, connection_id='b'*64+'\n')]:
            with self.assertRaises(ValueError):
                q.request(json.dumps(v).encode())
        for raw in [b'x'*(q.MAX_REQUEST+1), b'{"selector":"inspect","selector":"choose"}', b'\xff', b'NaN']:
            with self.assertRaises((ValueError, UnicodeError)):
                q.request(raw)
        for mutation in [dict(ORIGINAL, extra=True), dict(ORIGINAL, choice={'kind': 'shared-group'}), dict(ORIGINAL, choice={'kind': 'local-only', 'extra': True}), dict(ORIGINAL, expected={'actor': BOOT, 'sha256': 'bad'})]:
            with self.assertRaises(ValueError):
                q.request(json.dumps(choose(mutation)).encode())

    def test_fixed_command_single_write_and_eof(self):
        for selector in ['inspect', 'choose']:
            report = dict(REPORT, operation=selector)
            transport, channel = self.channel(json.dumps(report).encode()+b'\n')
            v = REQUEST if selector == 'inspect' else choose()
            with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
                result = q.execute(transport, v)
            channel.exec_command.assert_called_once_with(PREFIX+selector+(' --sync-mode-input -' if selector == 'choose' else ''))
            channel.shutdown_write.assert_called_once_with()
            if selector == 'choose':
                channel.sendall.assert_called_once_with(base64.b64decode(v['input_base64']))
            else:
                channel.sendall.assert_not_called()
            self.assertEqual(result['_local_mode_raw']['status'], 'reported')
            channel.close.assert_called_once()

    def test_post_write_failure_never_resends_original(self):
        transport, channel = self.channel()
        channel.sendall.side_effect = OSError('synthetic failure')
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            with self.assertRaises(OSError):
                q.execute(transport, choose())
        channel.sendall.assert_called_once()
        channel.exec_command.assert_called_once()
        channel.close.assert_called_once()

    def test_changed_boot_refuses_before_command_and_changed_after_refuses(self):
        transport, channel = self.channel()
        with patch.object(q.shared, 'inspect', return_value={'boot_id': 'changed'}):
            with self.assertRaises(q.shared.Refusal):
                q.execute(transport, REQUEST)
        transport.open_session.assert_not_called()
        transport, channel = self.channel()
        with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT), {'boot_id': 'changed'}]):
            with self.assertRaises(q.shared.Refusal):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()

    def test_exact_output_cap_and_invalid_framing(self):
        raw=json.dumps(REPORT).encode()
        padded=raw+b' '*(q.MAX_RESPONSE-len(raw)-1)+b'\n'
        transport, channel=self.channel(padded)
        with patch.object(q.shared,'inspect',return_value=launcher_observation(BOOT)):
            result=q.execute(transport,REQUEST)
        self.assertEqual(base64.b64decode(result['_local_mode_raw']['stdout_base64']),padded)
        for raw,code in [(b'x'*(q.MAX_RESPONSE+1),0),(b'{"status":1,"status":2}\n',0),(b'\xff\n',0),(b'{}',0),(b'{}\n{}\n',0),(b'PRIVATE_CANARY',1)]:
            transport,channel=self.channel(raw,code)
            with patch.object(q.shared,'inspect',return_value=launcher_observation(BOOT)):
                try:
                    result=q.execute(transport,REQUEST)
                    self.assertIsNone(result['_local_mode_raw']['stdout_base64'])
                    self.assertNotIn('PRIVATE_CANARY',json.dumps(result))
                except (ValueError,UnicodeError):
                    pass
            channel.close.assert_called_once()

    def test_remaining_budget_and_stderr_bounds(self):
        transport,channel=self.channel()
        with patch.object(q.time,'monotonic',return_value=5):
            with self.assertRaises(q.shared.Refusal):
                q.execute(transport,REQUEST,deadline=4)
        transport.open_session.assert_not_called()
        transport,channel=self.channel()
        channel.recv_stderr_ready.return_value=True
        channel.recv_stderr.return_value=b'x'*8193
        with patch.object(q.shared,'inspect',return_value=launcher_observation(BOOT)):
            with self.assertRaises(ValueError):
                q.execute(transport,REQUEST)
        channel.close.assert_called_once()

    def test_invalid_input_subprocess_emits_one_sanitized_failure(self):
        result=subprocess.run([sys.executable,str(ROOT/'host/local_mode_choice_transport.py')],input=b'PRIVATE_INPUT_CANARY',capture_output=True,timeout=3)
        self.assertEqual(result.returncode,0)
        self.assertEqual(result.stderr,b'')
        self.assertNotIn(b'PRIVATE_INPUT_CANARY',result.stdout)
        self.assertEqual(len(result.stdout.splitlines()),1)
        self.assertIsNone(json.loads(result.stdout)['local_mode_raw']['stdout_base64'])


if __name__ == '__main__':
    unittest.main()
