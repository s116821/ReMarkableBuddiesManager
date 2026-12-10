"""Fixed-command SSH/channel controls; route, notices and response bytes are fixtures."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / 'host'))
sys.path.insert(0, str(root / 'tests/wired'))
import conversation_inventory_transport as q
import wired_observer as o
from test_observer import Peer, Files
import paramiko
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.hazmat.primitives import serialization

BOOT = '11111111-1111-1111-1111-111111111111'
BASELINE = {'generation': 1}
IDENTITY = hashlib.sha256(json.dumps(BASELINE, sort_keys=True).encode()).hexdigest()
# Public synthetic metadata; no retained producer execution.
VALUE = dict(report_version=1, status='complete', scope='ordinary-current-root-candidates', complete=True, candidates=[], candidate_count=0, eligibility_evaluated=False, mutation_authority=False, native_authority=False, runtime_unverified=True, physical_reclamation=False, local_only=True, service_observation='inactive')
CASES = {'inspect': {'stdout_utf8': json.dumps(VALUE, separators=(',', ':'))+'\n', 'stdin_base64': None}}
REPORT = CASES['inspect']['stdout_utf8'].encode()
REQUEST = {'connection_id': IDENTITY, 'boot_id': BOOT, 'budget_ms': 12000}
def command(_):
    return q.COMMAND
def request_for(_):
    return dict(REQUEST)



class Notice:
    def recv(self, _):
        time.sleep(.01)
        raise socket.timeout()
    def close(self):
        pass


class ModePeer(Peer):
    def __init__(self, code, selector):
        super().__init__()
        self.code, self.selector, self.received = code, selector, None
    def check_channel_exec_request(self, channel, command):
        if command.decode() == o.COMMAND:
            return super().check_channel_exec_request(channel, command)
        self.commands.append(command.decode())
        if command.decode() != globals()['command'](self.selector):
            return False
        def send():
            self.received = bytearray()
            while part := channel.recv(4096):
                self.received.extend(part)
            channel.sendall(CASES[self.selector]['stdout_utf8'].encode())
            channel.send_stderr(b'PRIVATE_STDERR_CANARY')
            channel.send_exit_status(self.code)
            channel.shutdown_write()
        threading.Thread(target=send, daemon=True).start()
        return True


def fixed_fixture_key(seed):
    # Public deterministic test bytes; never a user identity or generated secret.
    private = ed25519.Ed25519PrivateKey.from_private_bytes(seed)
    raw = private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.OpenSSH,
                                serialization.NoEncryption())
    return raw, paramiko.Ed25519Key.from_private_key(io.StringIO(raw.decode()))


class Transport(unittest.TestCase):
    def channel(self, raw, code=0):
        channel = Mock()
        channel.recv_ready.side_effect = [True, False, False]
        channel.recv.return_value = raw
        channel.recv_stderr_ready.return_value = False
        channel.exit_status_ready.return_value = True
        channel.recv_exit_status.return_value = code
        transport = Mock()
        transport.open_session.return_value = channel
        return transport, channel

    def test_fixed_private_requests_and_inclusive_input_bound(self):
        raw = json.dumps(REQUEST).encode()
        self.assertEqual(q.request(raw), REQUEST)
        self.assertEqual(q.request(raw+b' '*(q.MAX_REQUEST-len(raw))), REQUEST)
        for value in [dict(REQUEST, command='choose'), dict(REQUEST, path='/private'), dict(REQUEST, expected={}), dict(REQUEST, selector='choose'), dict(REQUEST, input_base64='e30='), dict(REQUEST, budget_ms=0), dict(REQUEST, budget_ms=True), dict(REQUEST, budget_ms=12001),
                      dict(REQUEST, boot_id=BOOT+'\n'), dict(REQUEST, connection_id=IDENTITY+'\n'), {}, None]:
            with self.assertRaises(ValueError):
                q.request(json.dumps(value).encode())
        for raw in [b'\xff', b'{"boot_id":"one","boot_id":"two"}', b'x'*(q.MAX_REQUEST+1), b'NaN']:
            with self.assertRaises((ValueError, UnicodeError)):
                q.request(raw)

    def test_request_failure_never_echoes_private_input(self):
        run = subprocess.run([sys.executable, str(root/'host/conversation_inventory_transport.py')], input=b'PRIVATE_INPUT_CANARY',
                             capture_output=True, timeout=3)
        self.assertEqual(run.returncode, 0)
        self.assertEqual(run.stderr, b'')
        self.assertNotIn(b'PRIVATE_INPUT_CANARY', run.stdout)
        self.assertEqual(len(run.stdout.splitlines()), 1)
        self.assertIsNone(json.loads(run.stdout)['conversation_inventory_raw']['stdout_base64'])

    def test_boot_or_connection_change_refuses_before_dispatch(self):
        transport = Mock()
        with patch.object(q.shared, 'inspect', return_value={'boot_id': 'changed'}):
            with self.assertRaises(o.Refusal):
                q.execute(transport, REQUEST)
        transport.open_session.assert_not_called()
        dial = Mock()
        with self.assertRaises(o.Refusal):
            o.observe({}, snapshot=lambda _: BASELINE, dial=dial, expected_connection='a'*64)
        dial.assert_not_called()

    def test_raw_output_bounds_duplicates_partial_utf8_and_nonzero_exit(self):
        padded = REPORT[:-1]+b' '*(q.MAX_RESPONSE-len(REPORT))+b'\n'
        self.assertEqual(len(padded), q.MAX_RESPONSE)
        transport, channel = self.channel(padded)
        with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}):
            self.assertEqual(q.execute(transport, REQUEST)['_conversation_inventory_raw']['stdout_base64'], base64.b64encode(padded).decode())
        channel.shutdown_write.assert_called_once_with()
        channel.sendall.assert_not_called()
        channel.exec_command.assert_called_once_with(command('inspect'))
        channel.close.assert_called_once()
        for raw, code in [(b'x'*(q.MAX_RESPONSE+1), 0), (b'{"status":0,"status":1}\n', 0), (b'\xff\n', 0),
                          (b'{}', 0), (b'{}\n{}\n', 0), (b'PRIVATE_OUTPUT_CANARY\n', 1)]:
            with self.subTest(code=code, size=len(raw)):
                transport, channel = self.channel(raw, code)
                with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}):
                    try:
                        value = q.execute(transport, REQUEST)
                        self.assertIsNone(value['_conversation_inventory_raw']['stdout_base64'])
                        self.assertNotIn('PRIVATE_OUTPUT_CANARY', json.dumps(value))
                    except (ValueError, UnicodeError):
                        pass
                channel.close.assert_called_once()

    def test_optional_deleted_pages_uses_fixed_read_and_preserves_ordinary_inventory(self):
        def framed(report):
            return json.dumps(report, ensure_ascii=False).encode() + b'\n'

        root_id = '22222222-2222-4222-8222-222222222222'
        ordinary = framed(dict(VALUE, candidates=[root_id], candidate_count=1))
        rows = [{'conversation': root_id, 'title': 'Workshop Δ'}]
        deleted = dict(VALUE, scope=q.DELETED_SCOPE, candidates=rows, candidate_count=1)
        oversized_title = dict(deleted, candidates=[dict(rows[0], title='Δ' * 81)])
        for payload, code, expected in [
            (framed(deleted), 0, {'status': 'complete', 'candidates': rows}),
            (ordinary, 0, {'status': 'unsupported', 'candidates': None}),
            (b'', 2, {'status': 'unsupported', 'candidates': None}),
            (b'PRIVATE_INVALID_OUTPUT\n', 0, {'status': 'unavailable', 'candidates': None}),
            (framed(oversized_title), 0, {'status': 'unavailable', 'candidates': None}),
            (b'x' * (q.MAX_RESPONSE + 1), 0, {'status': 'too-large', 'candidates': None}),
        ]:
            with self.subTest(code=code, status=expected['status']):
                transport, first = self.channel(ordinary)
                _, second = self.channel(payload, code)
                transport.open_session.side_effect = [first, second]
                with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}):
                    result = q.execute(transport, REQUEST)['_conversation_inventory_raw']
                self.assertEqual(result['status'], 'reported')
                self.assertEqual(base64.b64decode(result['stdout_base64']), ordinary)
                self.assertEqual(result['deleted_pages'], expected)
                first.exec_command.assert_called_once_with(q.COMMAND)
                second.exec_command.assert_called_once_with(q.COMMAND + ' --deleted-pages')
                second.sendall.assert_not_called()
                second.close.assert_called_once()

    def test_full_width_deleted_inventory_fits_existing_transport_and_deadline(self):
        ids = [f'00000000-0000-4000-8000-{i:012x}' for i in range(1, 17)]
        title = '"' * 158 + 'é'
        candidates = [{'conversation': id_, 'title': title} for id_ in ids]
        ordinary = dict(VALUE, candidates=ids, candidate_count=len(ids))
        deleted = dict(ordinary, scope=q.DELETED_SCOPE, candidates=candidates)
        transport, first = self.channel(q.encode_envelope(ordinary).encode() + b'\n')
        _, second = self.channel(q.encode_envelope(deleted).encode() + b'\n')
        transport.open_session.side_effect = [first, second]
        clock = [0.]

        def delayed_title_report(_):
            clock[0] = 5.
            return q.encode_envelope(deleted).encode() + b'\n'

        second.recv.side_effect = delayed_title_report
        with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}), \
                patch.object(q.time, 'monotonic', side_effect=lambda: clock[0]):
            observation = q.execute(transport, REQUEST, deadline=12.)
        self.assertEqual(observation['_conversation_inventory_raw']['deleted_pages'],
                         {'status': 'complete', 'candidates': candidates})

    def test_timeout_stderr_bound_and_post_identity_change_close_channel(self):
        transport, channel = self.channel(REPORT)
        channel.recv_ready.return_value = False
        channel.recv_ready.side_effect = None
        channel.exit_status_ready.return_value = False
        clock=[0]
        def advance(_):
            clock[0]=13
        with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}), patch.object(q.time, 'monotonic', side_effect=lambda:clock[0]), patch.object(q.time, 'sleep', side_effect=advance):
            with self.assertRaises(o.Refusal):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()
        transport, channel = self.channel(REPORT)
        channel.recv_stderr_ready.side_effect = [True, False, False]
        channel.recv_stderr.return_value = b'x'*8192
        with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}):
            self.assertEqual(q.execute(transport, REQUEST)['_conversation_inventory_raw']['stdout_base64'], base64.b64encode(REPORT).decode())
        channel.close.assert_called_once()
        transport, channel = self.channel(REPORT)
        channel.recv_stderr_ready.return_value = True
        channel.recv_stderr.return_value = b'x'*8193
        with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}):
            with self.assertRaises(ValueError):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()
        transport, channel = self.channel(REPORT)
        with patch.object(q.shared, 'inspect', side_effect=[{'boot_id': BOOT}, {'boot_id': 'changed'}]):
            with self.assertRaises(o.Refusal):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()

    def test_inherited_remaining_budget_caps_channel_and_prevents_late_command(self):
        transport, channel = self.channel(REPORT)
        with patch.object(q.shared, 'inspect', return_value={'boot_id': BOOT}), patch.object(q.time, 'monotonic', return_value=0):
            q.execute(transport, dict(REQUEST, budget_ms=1500))
        transport.open_session.assert_called_once_with(timeout=1.5)
        channel.settimeout.assert_called_once_with(1.5)
        transport = Mock()
        clock=[0]
        def late_identity(_):
            clock[0]=2
            return {'boot_id': BOOT}
        with patch.object(q.shared, 'inspect', side_effect=late_identity), patch.object(q.time, 'monotonic', side_effect=lambda:clock[0]):
            with self.assertRaises(o.Refusal):
                q.execute(transport, dict(REQUEST, budget_ms=1000))
        transport.open_session.assert_not_called()

    def test_outer_deadline_and_completion_cannot_append_two_reports(self):
        class ExpiredTimer:
            def __init__(self, _, callback): self.callback = callback
            def start(self): self.callback()
            def cancel(self): pass
        output = io.StringIO()
        observation = {'boot_id': BOOT, '_conversation_inventory_raw': {'status': 'reported', 'stdout_base64': base64.b64encode(REPORT).decode()}}
        with patch.object(q.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(json.dumps(REQUEST).encode()))), \
                patch.object(q.sys, 'stdout', output), patch.object(q.threading, 'Timer', ExpiredTimer), \
                patch.object(q.os, '_exit'), patch.dict(os.environ, {'MANAGER_WIRED_CONFIG': '/fixture'}), \
                patch.object(q.shared, 'load_config', return_value={}), patch.object(q.shared, 'observe', return_value=observation):
            q.main()
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertEqual(json.loads(output.getvalue())['status'], 'timeout')

    def test_all_accepted_conversation_semantics(self):
        vectors=json.loads((root/'tests/fixtures/conversation-inventory-reference-vectors.json').read_text(encoding='utf-8'))
        for row in vectors['valid']:
            q.report_shape(q.parse(row['encoded_utf8'].encode(),8192))
        for row in vectors['invalid']:
            if row['name'] == 'oversize8193':
                with self.assertRaises(ValueError):
                    q.parse(row['encoded_utf8'].encode(),8192)
                continue
            value=q.parse(row['encoded_utf8'].encode(),8192)
            if row['expected'] == 'unsupported':
                q.report_shape(value)
            else:
                with self.subTest(name=row['name']), self.assertRaises(ValueError):
                    q.report_shape(value)

    @unittest.skipUnless(sys.platform == 'linux', 'Local POSIX SSH peer, not native Windows USB qualification')
    def test_actual_ssh_peer_fixed_selectors_original_stdin_and_capability_refusal(self):
        for selector in ('inspect',):
            for code in [0, 2, 127]:
                with self.subTest(selector=selector, code=code), tempfile.TemporaryDirectory() as folder:
                    client_bytes, _ = fixed_fixture_key(bytes(range(32)))
                    _, hostkey = fixed_fixture_key(bytes([7])*32)
                    key_path = Path(folder)/'public-fixture-identity'
                    key_path.write_bytes(client_bytes)
                    key_path.chmod(0o600)
                    client, server = socket.socketpair()
                    peer = ModePeer(code, selector)
                    transport = paramiko.Transport(server)
                    transport.add_server_key(hostkey)
                    transport.set_subsystem_handler('sftp', paramiko.SFTPServer, Files)
                    transport.start_server(event=threading.Event(), server=peer)
                    try:
                        request = request_for(selector)
                        observed = o.observe({'host_key_sha256': o.fingerprint(hostkey), 'identity_file': str(key_path)},
                            snapshot=lambda _: BASELINE, dial=lambda _: client, notices=Notice(), expected_connection=IDENTITY,
                            inspection=lambda t: q.execute(t, request))
                        self.assertEqual(peer.commands, [o.COMMAND, command(selector), o.COMMAND])
                        self.assertEqual(peer.received, b'' if selector == 'inspect' else base64.b64decode(request['input_base64']))
                        self.assertNotIn('--config', command(selector).split())
                        self.assertNotIn('--model-credential-input', command(selector).split())
                        self.assertNotIn('PRIVATE_STDERR_CANARY', json.dumps(observed))
                        raw = observed['_conversation_inventory_raw']
                        self.assertEqual(raw['status'], 'reported' if code == 0 else 'unsupported')
                        if code == 0:
                            self.assertEqual(base64.b64decode(raw['stdout_base64']), CASES[selector]['stdout_utf8'].encode())
                        else:
                            self.assertIsNone(raw['stdout_base64'])
                    finally:
                        transport.close()
                        client.close()
                        server.close()


if __name__ == '__main__':
    unittest.main()
