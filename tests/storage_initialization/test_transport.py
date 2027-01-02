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
import first_configuration_transport as first
import storage_initialization_transport as q
import wired_observer as o
from test_observer import (BUDDY_LAUNCHER_QUERY, LauncherPeer, Files,
                           RESIDENT_BUDDY, STANDALONE_BUDDY, command_sessions, launcher_observation)
import paramiko
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.hazmat.primitives import serialization

BOOT = '11111111-1111-1111-1111-111111111111'
BASELINE = {'generation': 1}
IDENTITY = hashlib.sha256(json.dumps(BASELINE, sort_keys=True).encode()).hexdigest()
# Synthetic accepted sync-mode DTO, not a captured tablet report.
ROWS = json.loads((root/'tests/fixtures/local-mode-choice-reports.json').read_text())
VALUE = json.loads(next(r['report_utf8'] for r in ROWS if r['name'] == 'inspect-unconfigured'))
VALUE['data']['receipt'] = None
VALUE['data']['receipt_status'] = None
CASES = {}
for selector in ('initialize', 'inspect'):
    value = dict(VALUE, operation=selector)
    CASES[selector] = {'stdout_utf8': json.dumps(value, separators=(',', ':'))+'\n'}
REPORT = CASES['initialize']['stdout_utf8'].encode()
REQUEST = {'connection_id': IDENTITY, 'boot_id': BOOT, 'selector': 'initialize', 'budget_ms': 12000}
def command(selector, executable=STANDALONE_BUDDY):
    return f'{q.COMMAND_PREFIX} {executable} --sync-mode-operation {selector}'
def request_for(selector):
    return dict(REQUEST, selector=selector)



class Notice:
    def recv(self, _):
        time.sleep(.01)
        raise socket.timeout()
    def close(self):
        pass


class ModePeer(LauncherPeer):
    def __init__(self, code, selector, executable=None):
        super().__init__(executable)
        self.code, self.selector, self.received = code, selector, None
    def check_channel_exec_request(self, channel, command):
        if command.decode() in (o.COMMAND, BUDDY_LAUNCHER_QUERY):
            return super().check_channel_exec_request(channel, command)
        self.commands.append(command.decode())
        if command.decode() != globals()['command'](self.selector, self.executable or STANDALONE_BUDDY):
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
        command_sessions(transport, channel)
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
        run = subprocess.run([sys.executable, str(root/'host/storage_initialization_transport.py')], input=b'PRIVATE_INPUT_CANARY',
                             capture_output=True, timeout=3)
        self.assertEqual(run.returncode, 0)
        self.assertEqual(run.stderr, b'')
        self.assertNotIn(b'PRIVATE_INPUT_CANARY', run.stdout)
        self.assertEqual(len(run.stdout.splitlines()), 1)
        self.assertIsNone(json.loads(run.stdout)['storage_initialization_raw']['stdout_base64'])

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
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            self.assertEqual(q.execute(transport, REQUEST)['_storage_initialization_raw']['stdout_base64'], base64.b64encode(padded).decode())
        channel.shutdown_write.assert_called_once_with()
        channel.sendall.assert_not_called()
        channel.exec_command.assert_called_once_with(command('initialize'))
        channel.close.assert_called_once()
        for raw, code in [(b'x'*(q.MAX_RESPONSE+1), 0), (b'{"status":0,"status":1}\n', 0), (b'\xff\n', 0),
                          (b'{}', 0), (b'{}\n{}\n', 0), (b'PRIVATE_OUTPUT_CANARY\n', 1)]:
            with self.subTest(code=code, size=len(raw)):
                transport, channel = self.channel(raw, code)
                with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
                    try:
                        value = q.execute(transport, REQUEST)
                        self.assertIsNone(value['_storage_initialization_raw']['stdout_base64'])
                        self.assertNotIn('PRIVATE_OUTPUT_CANARY', json.dumps(value))
                    except (ValueError, UnicodeError):
                        pass
                channel.close.assert_called_once()

    def test_timeout_stderr_bound_and_post_identity_change_close_channel(self):
        transport, channel = self.channel(REPORT)
        channel.recv_ready.return_value = False
        channel.recv_ready.side_effect = None
        channel.exit_status_ready.return_value = False
        clock=[0]
        def advance(_):
            clock[0]=13
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)), patch.object(q.time, 'monotonic', side_effect=lambda:clock[0]), patch.object(q.time, 'sleep', side_effect=advance):
            with self.assertRaises(o.Refusal):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()
        transport, channel = self.channel(REPORT)
        channel.recv_stderr_ready.side_effect = [True, False, False]
        channel.recv_stderr.return_value = b'x'*8192
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            self.assertEqual(q.execute(transport, REQUEST)['_storage_initialization_raw']['stdout_base64'], base64.b64encode(REPORT).decode())
        channel.close.assert_called_once()
        transport, channel = self.channel(REPORT)
        channel.recv_stderr_ready.return_value = True
        channel.recv_stderr.return_value = b'x'*8193
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)):
            with self.assertRaises(ValueError):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()
        transport, channel = self.channel(REPORT)
        with patch.object(q.shared, 'inspect', side_effect=[launcher_observation(BOOT), {'boot_id': 'changed'}]):
            with self.assertRaises(o.Refusal):
                q.execute(transport, REQUEST)
        channel.close.assert_called_once()

    def test_inherited_remaining_budget_caps_channel_and_prevents_late_command(self):
        transport, channel = self.channel(REPORT)
        with patch.object(q.shared, 'inspect', return_value=launcher_observation(BOOT)), patch.object(q.time, 'monotonic', return_value=0):
            q.execute(transport, dict(REQUEST, budget_ms=1500))
        self.assertEqual([call.kwargs for call in transport.open_session.call_args_list], [{"timeout": 1.5}] * 3)
        channel.settimeout.assert_called_once_with(1.5)
        transport = Mock()
        clock=[0]
        def late_identity(_):
            clock[0]=2
            return launcher_observation(BOOT)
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
        observation = {'boot_id': BOOT, '_storage_initialization_raw': {'status': 'reported', 'stdout_base64': base64.b64encode(REPORT).decode()}}
        with patch.object(q.sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(json.dumps(REQUEST).encode()))), \
                patch.object(q.sys, 'stdout', output), patch.object(q.threading, 'Timer', ExpiredTimer), \
                patch.object(q.os, '_exit'), patch.dict(os.environ, {'MANAGER_WIRED_CONFIG': '/fixture'}), \
                patch.object(q.shared, 'load_config', return_value={}), patch.object(q.shared, 'observe', return_value=observation):
            q.main()
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertEqual(json.loads(output.getvalue())['status'], 'timeout')

    def test_raw_lexical_gate_preserves_original_numeric_evidence(self):
        for token in ('1.0', '1e0', '-0', '1.00000000000000001'):
            raw = REPORT.replace(b'"report_version":1', ('"report_version":'+token).encode())
            with self.assertRaises(ValueError):
                q.parse(raw, q.MAX_RESPONSE)
        for raw in (b'{"report_version":1,"report_version":1}\n', b'\xef\xbb\xbf'+REPORT):
            with self.assertRaises(ValueError):
                q.parse(raw, q.MAX_RESPONSE)
        q.report_shape(q.parse(REPORT, q.MAX_RESPONSE), 'initialize')

    @unittest.skipUnless(sys.platform == 'linux', 'Local POSIX SSH peer, not native Windows USB qualification')
    def test_actual_ssh_peer_fixed_selectors_original_stdin_and_capability_refusal(self):
        for selector in ('initialize', 'inspect'):
            for code in [0, 2, 127]:
                with self.subTest(selector=selector, code=code), tempfile.TemporaryDirectory() as folder:
                    client_bytes, _ = fixed_fixture_key(bytes(range(32)))
                    _, hostkey = fixed_fixture_key(bytes([7])*32)
                    key_path = Path(folder)/'public-fixture-identity'
                    key_path.write_bytes(client_bytes)
                    key_path.chmod(0o600)
                    client, server = socket.socketpair()
                    executable = RESIDENT_BUDDY if code == 0 else None
                    peer = ModePeer(code, selector, executable)
                    transport = paramiko.Transport(server)
                    transport.add_server_key(hostkey)
                    transport.set_subsystem_handler('sftp', paramiko.SFTPServer, Files)
                    transport.start_server(event=threading.Event(), server=peer)
                    try:
                        request = request_for(selector)
                        observed = o.observe({'host_key_sha256': o.fingerprint(hostkey), 'identity_file': str(key_path)},
                            snapshot=lambda _: BASELINE, dial=lambda _: client, notices=Notice(), expected_connection=IDENTITY,
                            inspection=lambda t: q.execute(t, request))
                        self.assertEqual(peer.commands, [o.COMMAND, BUDDY_LAUNCHER_QUERY,
                            command(selector, executable or STANDALONE_BUDDY), o.COMMAND, BUDDY_LAUNCHER_QUERY])
                        self.assertEqual(peer.received, b'')
                        self.assertNotIn('--config', command(selector).split())
                        self.assertNotIn('--model-credential-input', command(selector).split())
                        self.assertNotIn('PRIVATE_STDERR_CANARY', json.dumps(observed))
                        raw = observed['_storage_initialization_raw']
                        self.assertEqual(raw['status'], 'reported' if code == 0 else 'unsupported')
                        if code == 0:
                            self.assertEqual(base64.b64decode(raw['stdout_base64']), CASES[selector]['stdout_utf8'].encode())
                        else:
                            self.assertIsNone(raw['stdout_base64'])
                    finally:
                        transport.close()
                        client.close()
                        server.close()




class FirstConfigurationTransport(unittest.TestCase):
    SERVICE = {'LoadState': 'loaded', 'ActiveState': 'inactive', 'SubState': 'dead'}
    REPLY = b'{"report_version":1,"operation":"create-initial","state":"created"}\n'

    def sequence(self, tail=b'', eof=True, closed=False):
        class Channel:
            def __init__(self, output):
                self.buffers = [bytearray(output)]
                self.closed = closed
                self.eof_received = False
                self.commands = []
                self.polls = 0
                self.exit_reads = 0
            def settimeout(self, _):
                pass
            def exec_command(self, command):
                self.commands.append(command)
            def shutdown_write(self):
                pass
            def recv_ready(self):
                return bool(self.buffers)
            def recv(self, _):
                return self.buffers.pop(0)
            def recv_stderr_ready(self):
                return False
            def exit_status_ready(self):
                return True
            def recv_exit_status(self):
                self.exit_reads += 1
                return 0
            def advance(self, _):
                self.polls += 1
                if self.polls == 1 and tail:
                    self.buffers.append(tail)
                if self.polls >= 2:
                    self.eof_received = eof
            def close(self):
                self.closed = True
        channel = Channel(self.REPLY)
        transport = Mock()
        transport.open_session.return_value = channel
        return transport, channel

    def run_first(self, transport, channel, service=None):
        value = dict(REQUEST, selector='create-initial', service=self.SERVICE,
                     expected_executable_sha256=None)
        sample = {'boot_id': BOOT, 'service': self.SERVICE if service is None else service}
        submitted = Mock()
        with patch.object(first.shared, 'inspect', side_effect=lambda _: dict(sample)), \
                patch.object(first.time, 'sleep', side_effect=channel.advance):
            return first.execute(transport, value, time.monotonic()+1, submitted)

    def test_exit_status_before_explicit_eof_keeps_waiting(self):
        transport, channel = self.sequence()
        observation = self.run_first(transport, channel)
        self.assertEqual(channel.commands, [
            f'{first.COMMAND_PREFIX} /opt/bin/reader-buddy --configuration-operation create-initial'
        ])
        self.assertEqual(channel.polls, 2)
        self.assertEqual(channel.exit_reads, 1)
        self.assertEqual(observation['_first_config'], (json.loads(self.REPLY), None))

    def test_valid_json_followed_by_late_tail_is_refused_after_eof(self):
        transport, channel = self.sequence(tail=b'{}\n')
        with self.assertRaises(ValueError):
            self.run_first(transport, channel)
        self.assertEqual(channel.polls, 2)
        self.assertEqual(channel.exit_reads, 1)

    def test_missing_eof_refuses_even_with_exit_status_and_valid_json(self):
        transport, channel = self.sequence(eof=False, closed=True)
        with self.assertRaisesRegex(ValueError, 'EOF missing'):
            self.run_first(transport, channel)
        self.assertEqual(channel.exit_reads, 0)

    def test_running_service_or_wrong_command_fields_refuse_before_dispatch(self):
        transport, channel = self.sequence()
        with self.assertRaises(o.Refusal):
            self.run_first(transport, channel, dict(self.SERVICE, ActiveState='active'))
        transport.open_session.assert_not_called()
        self.assertEqual(channel.commands, [])
        value = dict(REQUEST, selector='check-initial', service=self.SERVICE,
                     expected_executable_sha256=None)
        self.assertEqual(first.request(json.dumps(value).encode()), value)
        for altered in [dict(value, selector='inspect'), dict(value, source='/foreign'),
                        dict(value, service=dict(self.SERVICE, SubState='running'))]:
            with self.assertRaises(ValueError):
                first.request(json.dumps(altered).encode())


if __name__ == '__main__':
    unittest.main()
