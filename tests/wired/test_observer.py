import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import stat
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import paramiko

spec = importlib.util.spec_from_file_location('observer', Path(__file__).resolve().parents[2] / 'host/wired_observer.py')
o = importlib.util.module_from_spec(spec)
spec.loader.exec_module(o)

FILES = {'/sys/devices/soc0/machine': b'reMarkable 1.0\n', '/etc/os-release': b'IMG_VERSION="3.28.0.172"\n',
         '/usr/share/remarkable/update.conf': b'RELEASE_VERSION=3.28.0.172\n',
         '/proc/sys/kernel/random/boot_id': b'11111111-1111-1111-1111-111111111111\n'}
PACKAGE_RECORD = b'P:remarkable-buddies\nV:0.79.0_pre9-r0\nD:remarkable-os=3.27.0.172-r0 rm2\n\n'


class Peer(paramiko.ServerInterface):
    def __init__(self):
        self.auth = 0
        self.commands = []
        self.opens = []

    def check_auth_publickey(self, username, key):
        self.auth += 1
        return paramiko.AUTH_SUCCESSFUL if username == 'root' else paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == 'session' else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        self.commands.append(command.decode())
        if command.decode() != o.COMMAND:
            return False
        def send():
            channel.send(b'armv7l\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n')
            channel.send_exit_status(0)
            channel.shutdown_write()
        threading.Thread(target=send, daemon=True).start()
        return True


BUDDY_LAUNCHER_QUERY = 'systemctl show --no-pager --property=ExecStart --value reader-buddy.service'
STANDALONE_BUDDY = '/opt/bin/reader-buddy'
RESIDENT_BUDDY = '/home/root/.local/lib/remarkable-buddies/reader-buddy'


def launcher_observation(boot, executable=None):
    return {'boot_id': boot, 'service': {'LoadState': 'loaded' if executable else 'not-found'}}


def launcher_record(executable):
    if executable is None:
        return b''
    return f'{{ path={executable} ; argv[]={executable} ; ignore_errors=no }}\n'.encode()


def mock_launcher(executable):
    channel = Mock()
    value = launcher_record(executable)
    if value:
        channel.recv_ready.side_effect = [True, False, False]
        channel.recv.return_value = value
    else:
        channel.recv_ready.return_value = False
    channel.recv_stderr_ready.return_value = False
    channel.exit_status_ready.return_value = True
    channel.recv_exit_status.return_value = 0
    return channel


def command_sessions(transport, channel, executable=None, *, after=None):
    first = mock_launcher(executable)
    last = mock_launcher(executable if after is None else after)
    transport.open_session.side_effect = [first, channel, last]
    return first, last


class LauncherPeer(Peer):
    def __init__(self, executable=None, *, after=None):
        super().__init__()
        self.executable, self.after = executable, after
        self.launcher_reads = 0

    def check_channel_exec_request(self, channel, command):
        name = command.decode()
        if name not in (o.COMMAND, BUDDY_LAUNCHER_QUERY):
            return super().check_channel_exec_request(channel, command)
        self.commands.append(name)
        if name == o.COMMAND:
            state = 'not-found' if self.executable is None else 'loaded'
            output = f'armv7l\nLoadState={state}\nActiveState=inactive\nSubState=dead\n'.encode()
        else:
            executable = self.after if self.launcher_reads and self.after is not None else self.executable
            self.launcher_reads += 1
            output = launcher_record(executable)

        def send():
            if output:
                channel.sendall(output)
            channel.send_exit_status(0)
            channel.shutdown_write()

        threading.Thread(target=send, daemon=True).start()
        return True


class InspectorPeer(Peer):
    def __init__(self, output, code=0):
        super().__init__()
        self.output, self.code = output, code

    def check_channel_exec_request(self, channel, command):
        if command.decode() == o.COMMAND:
            return super().check_channel_exec_request(channel, command)
        self.commands.append(command.decode())
        if command.decode() != o.OWNED_COMMAND:
            return False
        def send():
            channel.sendall(self.output)
            channel.send_stderr(b'PROTECTED_STDERR_SENTINEL')
            channel.send_exit_status(self.code)
            channel.shutdown_write()
        threading.Thread(target=send, daemon=True).start()
        return True


class Files(paramiko.SFTPServerInterface):
    def __init__(self, server, *args, **kwargs):
        super().__init__(server, *args, **kwargs)
        self.peer = server

    def stat(self, path):
        if path not in FILES:
            return paramiko.SFTP_NO_SUCH_FILE
        attr = paramiko.SFTPAttributes()
        attr.st_mode = stat.S_IFREG | 0o444
        attr.st_size = len(FILES[path])
        attr.st_mtime = 1
        return attr

    lstat = stat

    def open(self, path, flags, attr):
        self.peer.opens.append((path, flags))
        if path not in FILES or flags != os.O_RDONLY:
            return paramiko.SFTP_PERMISSION_DENIED
        handle = paramiko.SFTPHandle(flags)
        handle.readfile = io.BytesIO(FILES[path])
        return handle


class ObserverTests(unittest.TestCase):
    def test_route_refuses_gateway_wrong_interface_source_and_ambiguity(self):
        good = {'dev': 'usb0', 'prefsrc': '10.11.99.2'}
        o.validate_route([good], 'usb0', '10.11.99.2')
        # Actual iproute2 constrained lookup reports the selected source as 'from'.
        o.validate_route([{'dev': 'usb0', 'from': '10.11.99.2'}], 'usb0', '10.11.99.2')
        for route in [[], [good, good], [dict(good, dev='wifi0')], [dict(good, gateway='10.11.99.3')], [dict(good, prefsrc='10.11.99.4')]]:
            with self.subTest(route=route), self.assertRaises(o.Refusal):
                o.validate_route(route, 'usb0', '10.11.99.2')

    @unittest.skipUnless(os.name == 'posix' and hasattr(socket, 'AF_NETLINK'), 'Linux observer')
    def test_socket_binds_device_and_source_before_fixed_connect(self):
        sock = Mock()
        sock.getsockopt.return_value = b'usb0\0'
        sock.getsockname.return_value = ('10.11.99.2', 333)
        sock.getpeername.return_value = ('10.11.99.1', 22)
        with patch.object(o.socket, 'socket', return_value=sock):
            self.assertIs(o.bound_socket({'interface': 'usb0', 'source_address': '10.11.99.2'}), sock)
        names = [c[0] for c in sock.method_calls]
        self.assertLess(names.index('setsockopt'), names.index('bind'))
        self.assertLess(names.index('bind'), names.index('connect'))
        sock.connect.assert_called_once_with(('10.11.99.1', 22))
        sock.getsockopt.return_value = b'wifi0\0'
        with patch.object(o.socket, 'socket', return_value=sock), self.assertRaises(o.Refusal):
            o.bound_socket({'interface': 'usb0', 'source_address': '10.11.99.2'})
        sock.close.assert_called_once()

    @unittest.skipUnless(os.name == 'posix' and hasattr(socket, 'AF_NETLINK'), 'Linux observer')
    def test_protected_config_refuses_mode_symlink_and_extra_fields(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'config.json'
            path.write_text('{}')
            path.chmod(0o600)
            with self.assertRaises(o.Refusal): o.load_config(path)
            path.chmod(0o644)
            with self.assertRaises(o.Refusal): o.private_bytes(path)
            alias = Path(root) / 'alias'
            alias.symlink_to(path)
            with self.assertRaises(o.Refusal): o.private_bytes(alias)

    def test_sftp_refuses_symlink_oversize_truncation_and_changed_snapshot(self):
        for size, mode, content, changed in [(3, stat.S_IFLNK, b'abc', False), (9999, stat.S_IFREG, b'abc', False),
                                            (4, stat.S_IFREG, b'abc', False), (3, stat.S_IFREG, b'abc', True)]:
            first = Mock(st_mode=mode, st_size=size, st_mtime=1)
            second = Mock(st_mode=mode, st_size=size, st_mtime=2 if changed else 1)
            sftp = Mock()
            sftp.lstat.side_effect = [first, second]
            sftp.open.return_value = io.BytesIO(content)
            with self.subTest(size=size, mode=mode, changed=changed), self.assertRaises(o.Refusal):
                o.Reads(sftp).file('/fixed')

    def test_fixed_sysfs_size_and_os_release_alias(self):
        sftp = Mock()
        attribute = Mock(st_mode=stat.S_IFREG, st_size=4096, st_mtime=1)
        sftp.lstat.return_value = attribute
        sftp.open.return_value = io.BytesIO(b'reMarkable 1.0\n')
        self.assertEqual(o.Reads(sftp).file('/sys/devices/soc0/machine'), 'reMarkable 1.0')
        alias = Mock(st_mode=stat.S_IFLNK, st_size=21, st_mtime=1)
        text = b'IMG_VERSION="3.28.0.172"\n'
        regular = Mock(st_mode=stat.S_IFREG, st_size=len(text), st_mtime=1)
        sftp.lstat.side_effect = [alias, regular, regular, alias]
        sftp.readlink.return_value = '../usr/lib/os-release'
        sftp.open.return_value = io.BytesIO(text)
        self.assertEqual(o.Reads(sftp).os_release(), text.decode().strip())
        sftp.open.assert_called_with('/usr/lib/os-release', 'rb')
        for target in ('/secret', '../root/secret'):
            sftp.lstat.side_effect = None
            sftp.lstat.return_value = alias
            sftp.readlink.return_value = target
            with self.assertRaises(o.Refusal): o.Reads(sftp).os_release()
        sftp.lstat.side_effect = [alias, regular, regular, alias]
        sftp.readlink.side_effect = ['../usr/lib/os-release', '/usr/lib/os-release']
        sftp.open.return_value = io.BytesIO(text)
        with self.assertRaises(o.Refusal): o.Reads(sftp).os_release()

    @unittest.skipUnless(os.name == 'posix' and hasattr(socket, 'AF_NETLINK'), 'Linux observer')
    def test_actual_ssh_peer_trust_precedes_auth_and_only_fixed_read_operations(self):
        for trusted, package in ((False, False), (True, False), (True, True)):
            files = {o.VELLUM_DATABASE: PACKAGE_RECORD} if package else {}
            with self.subTest(trusted=trusted, package=package), patch.dict(FILES, files), tempfile.TemporaryDirectory() as root:
                key = paramiko.RSAKey.generate(2048)
                keypath = Path(root) / 'identity'
                key.write_private_key_file(str(keypath))
                keypath.chmod(0o600)
                hostkey = paramiko.RSAKey.generate(2048)
                client, server = socket.socketpair()
                peer = Peer()
                transport = paramiko.Transport(server)
                transport.add_server_key(hostkey)
                transport.set_subsystem_handler('sftp', paramiko.SFTPServer, Files)
                ready = threading.Event()
                transport.start_server(event=ready, server=peer)
                config = {'host_key_sha256': o.fingerprint(hostkey) if trusted else 'SHA256:' + 'A' * 43,
                          'identity_file': str(keypath)}
                try:
                    if trusted:
                        result = o.observe(config, snapshot=lambda _: {'generation': 1}, dial=lambda _: client)
                        self.assertEqual(result['model'], 'reMarkable 1.0')
                        self.assertEqual(result['firmware'], '3.28.0.172')
                        self.assertEqual(result['service']['LoadState'], 'not-found')
                        self.assertEqual(result['installed_version'], '0.79.0_pre9-r0' if package else None)
                        self.assertEqual(result['installed_firmware'], '3.27.0.172' if package else None)
                        self.assertEqual(result['provenance'], 'unknown')
                        self.assertEqual(peer.commands, [o.COMMAND])
                        self.assertTrue(peer.opens)
                        self.assertTrue(all(p in FILES and f == os.O_RDONLY for p, f in peer.opens))
                        self.assertEqual(peer.auth, 1)
                    else:
                        with self.assertRaises(o.Refusal) as refusal:
                            o.observe(config, snapshot=lambda _: {'generation': 1}, dial=lambda _: client)
                        self.assertEqual(refusal.exception.status, 'untrusted')
                        self.assertEqual(peer.auth, 0)
                        self.assertEqual(peer.opens, [])
                finally:
                    transport.close()
                    server.close()
                    client.close()

    def test_package_metadata_never_guesses_from_an_ambiguous_or_unsupported_record(self):
        fixtures = [
            (PACKAGE_RECORD + PACKAGE_RECORD, (None, None)),
            (PACKAGE_RECORD.replace(b'V:0.79.0_pre9-r0', b'V:0.79.0_pre9-r0\nV:0.80.0-r0'), (None, None)),
            (PACKAGE_RECORD.replace(b'remarkable-os=', b'remarkable-os>='), ('0.79.0_pre9-r0', None)),
            (PACKAGE_RECORD.replace(b' rm2', b' remarkable-os<4.0.0.0-r0 rm2'), ('0.79.0_pre9-r0', None)),
            (b'P:other\nV:0.79.0_pre9-r0\n', (None, None)),
        ]
        for database, result in fixtures:
            with self.subTest(database=database):
                sftp = Mock()
                sftp.normalize.return_value = o.VELLUM_DATABASE
                regular = Mock(st_mode=stat.S_IFREG, st_size=len(database), st_mtime=1)
                sftp.lstat.side_effect = [FileNotFoundError, regular, regular]
                sftp.open.return_value = io.BytesIO(database)
                self.assertEqual(o.installed_buddy(sftp), result)
        sftp = Mock()
        sftp.lstat.return_value = Mock(st_mode=stat.S_IFDIR)
        self.assertEqual(o.installed_buddy(sftp), (None, None))
        sftp.open.assert_not_called()

    @unittest.skipUnless(os.name == 'posix' and hasattr(socket, 'AF_NETLINK'), 'Linux observer')
    def test_owned_inspection_actual_fixed_ssh_command_and_old_cli_refusal(self):
        for output, code, expected in [(b'{"report_version":1}', 0, 'reported'),
                                       (b'PROTECTED_STDOUT_SENTINEL', 2, 'unsupported'),
                                       (b'', 127, 'unsupported'), (b'bad json', 0, 'unavailable')]:
            with self.subTest(code=code, expected=expected), tempfile.TemporaryDirectory() as root:
                key = paramiko.RSAKey.generate(2048)
                keypath = Path(root) / 'identity'
                key.write_private_key_file(str(keypath)); keypath.chmod(0o600)
                hostkey = paramiko.RSAKey.generate(2048)
                client, server = socket.socketpair()
                peer = InspectorPeer(output, code)
                transport = paramiko.Transport(server)
                transport.add_server_key(hostkey)
                transport.set_subsystem_handler('sftp', paramiko.SFTPServer, Files)
                transport.start_server(event=threading.Event(), server=peer)
                try:
                    result = o.observe({'host_key_sha256': o.fingerprint(hostkey), 'identity_file': str(keypath)},
                                       snapshot=lambda _: {'generation': 1}, dial=lambda _: client, inspection=o.inspect_owned)
                    self.assertEqual(result['_inspection']['status'], expected)
                    self.assertEqual(peer.commands, [o.COMMAND, o.OWNED_COMMAND, o.COMMAND])
                    self.assertNotIn('SENTINEL', json.dumps(result))
                    self.assertTrue(all(p in FILES and f == os.O_RDONLY for p, f in peer.opens))
                finally:
                    transport.close(); server.close(); client.close()

    @unittest.skipUnless(os.name == 'posix' and hasattr(socket, 'AF_NETLINK'), 'Linux observer')
    def test_usb_ancestry_generation_and_route_fixture_refusals(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            usb = root / 'devices/usb3/3-5'
            device = usb / '3-5:1.0'
            net = root / 'class/net/usb0'
            device.mkdir(parents=True); net.mkdir(parents=True)
            (device / 'driver').symlink_to(device, target_is_directory=True)
            (net / 'device').symlink_to(device, target_is_directory=True)
            for name, value in {'carrier': '1', 'ifindex': '7', 'address': 'aa:bb:cc:dd:ee:ff'}.items(): (net / name).write_text(value)
            (usb / 'idVendor').write_text('1234'); (usb / 'idProduct').write_text('5678')
            config = {'interface': 'usb0', 'usb_path': str(usb), 'usb_vendor': '1234', 'usb_product': '5678', 'source_address': '10.11.99.2'}
            address = [{'flags': ['UP'], 'addr_info': [{'local': '10.11.99.2', 'family': 'inet'}]}]
            route = [{'dev': 'usb0', 'prefsrc': '10.11.99.2'}]
            with patch.object(o, 'ip_json', side_effect=lambda args: address if args[0] == 'address' else route):
                before = o.wired_snapshot(config, root / 'class/net')
                (net / 'ifindex').write_text('8')
                self.assertNotEqual(before, o.wired_snapshot(config, root / 'class/net'))
                (usb / 'idProduct').write_text('9999')
                with self.assertRaises(o.Refusal): o.wired_snapshot(config, root / 'class/net')
                (usb / 'idProduct').write_text('5678')
                (net / 'carrier').write_text('0')
                with self.assertRaises(o.Refusal): o.wired_snapshot(config, root / 'class/net')

    def test_changed_identity_after_dial_refuses_before_ssh(self):
        sock = Mock()
        with self.assertRaises(o.Refusal) as refusal:
            o.observe({}, snapshot=Mock(side_effect=[{'index': 1}, {'index': 2}]), dial=lambda _: sock)
        self.assertEqual(refusal.exception.status, 'cable-lost')
        sock.close.assert_called_once()

    @unittest.skipUnless(hasattr(socket, 'AF_NETLINK'), 'Linux observer')
    def test_watcher_invalidates_active_authenticated_read_before_result(self):
        changed = threading.Event()
        checked = threading.Event()
        sock, transport = Mock(), Mock()
        def snapshot(_):
            if changed.is_set():
                checked.set()
                return {'generation': 2}
            return {'generation': 1}
        def inspection(_):
            changed.set()
            self.assertTrue(checked.wait(1.5), 'watcher must detect identity change during read')
            return {'model': 'stale'}
        with patch.object(paramiko, 'Transport', return_value=transport), patch.object(o, 'accept_key'), patch.object(o, 'read_key'), self.assertRaises(o.Refusal) as refusal:
            o.observe({}, snapshot=snapshot, dial=lambda _: sock, inspection=inspection)
        self.assertEqual(refusal.exception.status, 'cable-lost')
        transport.auth_publickey.assert_called_once()
        self.assertTrue(sock.close.called)
        transport.close.assert_called_once()

    def test_matching_final_snapshot_requires_valid_settled_watcher(self):
        for unsettled, expected in ((False, 'cable-lost'), (True, 'timeout')):
            with self.subTest(unsettled=unsettled):
                foreground = threading.get_ident()
                final_snapshot = threading.Event()
                watcher_snapshot = threading.Event()
                watcher_closed = threading.Event()
                release_watcher = threading.Event()
                sock, transport, notices = Mock(), Mock(), Mock()
                notices.close.side_effect = watcher_closed.set
                reads = 0

                def receive(_):
                    if not final_snapshot.wait(5):
                        raise socket.timeout()

                def snapshot(_):
                    nonlocal reads
                    if threading.get_ident() != foreground:
                        watcher_snapshot.set()
                        if unsettled:
                            release_watcher.wait(5)
                            return {'generation': 1}
                        return {'generation': 2}
                    reads += 1
                    if reads == 3:
                        final_snapshot.set()
                        boundary = watcher_snapshot if unsettled else watcher_closed
                        self.assertTrue(boundary.wait(5))
                    return {'generation': 1}

                notices.recv.side_effect = receive
                try:
                    with patch.object(paramiko, 'Transport', return_value=transport), \
                         patch.object(o, 'accept_key'), patch.object(o, 'read_key'), \
                         self.assertRaises(o.Refusal) as refusal:
                        o.observe({}, snapshot=snapshot, dial=lambda _: sock,
                                  inspection=lambda _: {'model': 'stale'}, notices=notices)
                    self.assertEqual(refusal.exception.status, expected)
                    self.assertEqual(reads, 3)
                    self.assertTrue(sock.close.called)
                    transport.close.assert_called_once()
                finally:
                    release_watcher.set()
                    self.assertTrue(watcher_closed.wait(5))



class InspectionIntegrationTests(unittest.TestCase):
    def test_portable_real_ssh_inspection_callback_with_injected_notice_fixture(self):
        # Real SSH/SFTP/CLI protocol, synthetic route/notification/key custody.
        # Actual Windows ACL/native-notice controls remain in test_windows.
        class Notices:
            def recv(self, _size):
                threading.Event().wait(.01)
                raise socket.timeout()
            def close(self):
                pass
        key, hostkey = paramiko.RSAKey.generate(2048), paramiko.RSAKey.generate(2048)
        client, server = socket.socketpair()
        peer = InspectorPeer(b'{"report_version":1}', 0)
        transport = paramiko.Transport(server)
        transport.add_server_key(hostkey)
        transport.set_subsystem_handler('sftp', paramiko.SFTPServer, Files)
        transport.start_server(event=threading.Event(), server=peer)
        try:
            with patch.object(o, 'read_key', return_value=key):
                result = o.observe({'host_key_sha256': o.fingerprint(hostkey)},
                                   snapshot=lambda _: {'generation': 1}, dial=lambda _: client,
                                   inspection=o.inspect_owned, notices=Notices())
            self.assertEqual(result['_inspection']['status'], 'reported')
            self.assertEqual(peer.commands, [o.COMMAND, o.OWNED_COMMAND, o.COMMAND])
            self.assertNotIn('SENTINEL', json.dumps(result))
        finally:
            transport.close(); server.close(); client.close()

    def test_windows_main_dispatches_fixed_owned_callback_and_preserves_timeout_envelope(self):
        import sys
        from types import SimpleNamespace
        from contextlib import redirect_stdout
        fixture = {'boot_id': '11111111-1111-1111-1111-111111111111',
                   '_inspection': {'status': 'unsupported', 'report': None}}
        windows = SimpleNamespace(load_config=Mock(return_value={'fixture': True}),
                                  observe=Mock(side_effect=lambda *_args, **_kw: dict(fixture)))
        timer = Mock()
        output = io.StringIO()
        with patch.dict(sys.modules, {'observer': o, 'windows_wired': windows}), \
             patch.object(o.sys, 'platform', 'win32'), patch.object(o.sys, 'argv', ['wired_observer.py', 'inspect-owned']), \
             patch.dict(os.environ, {'MANAGER_WIRED_CONFIG': 'FIXTURE_ONLY'}), \
             patch.object(o.threading, 'Timer', return_value=timer), redirect_stdout(output):
            o.main()
        self.assertIs(windows.observe.call_args.kwargs['inspection'], o.inspect_owned)
        self.assertEqual(json.loads(output.getvalue())['inspection'], {'status': 'unsupported', 'report': None})
        timer.cancel.assert_called_once()
        output = io.StringIO()
        def immediate(_seconds, callback):
            deadline = Mock()
            deadline.start.side_effect = callback
            return deadline
        with patch.object(o.sys, 'platform', 'win32'), patch.object(o.sys, 'argv', ['wired_observer.py', 'inspect-owned']), \
             patch.dict(os.environ, {'MANAGER_WIRED_CONFIG': 'FIXTURE_ONLY'}), \
             patch.object(o.threading, 'Timer', side_effect=immediate), \
             patch.object(o.os, '_exit', side_effect=SystemExit(0)), redirect_stdout(output):
            with self.assertRaises(SystemExit):
                o.main()
        self.assertEqual(json.loads(output.getvalue()), {'contract_version': 1, 'status': 'timeout', 'observation': None, 'inspection': None})

if __name__ == '__main__':
    unittest.main()
