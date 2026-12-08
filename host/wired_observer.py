"""Fixed read-only wired USB observer. No caller-defined remote command or path."""
import base64
import errno
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import threading
import time

PEER = '10.11.99.1'
LIMIT = 65536
PACKAGE_LIMIT = 1024 * 1024
VELLUM_DATABASE = '/home/root/.vellum/lib/apk/db/installed'
VELLUM_EXTRA_LAYER = '/home/root/.vellum/lib/apk/db-uvol'
APK_VERSION = re.compile(r'[0-9][A-Za-z0-9._+]{0,84}-r[0-9]{1,8}')
EXACT_FIRMWARE = re.compile(r'remarkable-os=([0-9]{1,8}(?:\.[0-9]{1,8}){3})-r[0-9]{1,8}')
RM1_MAINTENANCE = '/home/root/.local/lib/remarkable-buddies/reader-buddy'
RM1_FIRMWARE = '3.29.1.0'
OWNED_COMMAND = '/usr/bin/env -i HOME=/home/root PATH=/opt/bin:/usr/bin:/bin REMARKABLE_BUDDIES_CONFIG=/home/root/.config/remarkable-buddies/config.json /opt/bin/reader-buddy --inspect-owned-data'
COMMAND = 'uname -m; systemctl show reader-buddy.service --no-pager -p LoadState -p ActiveState -p SubState'
STATUSES = {'unconfigured', 'unsupported-host', 'disconnected', 'usb-start-failed', 'untrusted', 'authentication-required',
            'timeout', 'cancelled', 'cable-lost', 'observation-unavailable', 'observed'}


class Refusal(Exception):
    def __init__(self, status):
        self.status = status


def private_bytes(path, parent_private=False, maximum=16384):
    if sys.platform == 'win32':
        from windows_wired import private_bytes as windows_private_bytes
        return windows_private_bytes(path, parent_private, maximum)
    path = Path(path)
    if not path.is_absolute() or str(path.resolve()) != str(path):
        raise Refusal('unconfigured')
    if parent_private:
        parent = path.parent.stat()
        if parent.st_uid != os.getuid() or stat.S_IMODE(parent.st_mode) != 0o700:
            raise Refusal('unconfigured')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > maximum:
            raise Refusal('unconfigured')
        data = os.read(fd, maximum + 1)
        if len(data) > maximum:
            raise Refusal('unconfigured')
        return data
    finally:
        os.close(fd)


def load_config(path):
    config = json.loads(private_bytes(path, parent_private=True))
    fields = {'contract_version', 'interface', 'usb_path', 'usb_vendor', 'usb_product', 'source_address', 'host_key_sha256', 'identity_file'}
    if not isinstance(config, dict) or set(config) != fields or config['contract_version'] != 1 or any(not isinstance(config[k], str) for k in fields - {'contract_version'}):
        raise Refusal('unconfigured')
    if not re.fullmatch(r'[a-zA-Z0-9_.-]{1,15}', config['interface']):
        raise Refusal('unconfigured')
    if not re.fullmatch(r'/sys/devices/[^\x00\r\n]+', config['usb_path']):
        raise Refusal('unconfigured')
    for name in ('usb_vendor', 'usb_product'):
        if not re.fullmatch(r'[0-9a-f]{4}', config[name]):
            raise Refusal('unconfigured')
    if not re.fullmatch(r'SHA256:[A-Za-z0-9+/]{43}', config['host_key_sha256']):
        raise Refusal('untrusted')
    ipaddress.IPv4Address(config['source_address'])
    return config


def ip_json(args):
    completed = subprocess.run(['ip', '-j', *args], capture_output=True, timeout=1, check=True)
    if len(completed.stdout) > LIMIT:
        raise Refusal('disconnected')
    return json.loads(completed.stdout)


def validate_route(routes, interface, source):
    if len(routes) != 1:
        raise Refusal('disconnected')
    route = routes[0]
    if route.get('dev') != interface or route.get('prefsrc', route.get('src', route.get('from'))) != source or route.get('gateway') or route.get('type', 'unicast') != 'unicast':
        raise Refusal('disconnected')
    return {key: route.get(key) for key in ('dev', 'prefsrc', 'src', 'from', 'gateway', 'table', 'type')}


def wired_snapshot(config, net_root=Path('/sys/class/net')):
    net = net_root / config['interface']
    if not net.exists() or (net / 'carrier').read_text().strip() != '1':
        raise Refusal('disconnected')
    device = (net / 'device').resolve(strict=True)
    parents = [p for p in (device, *device.parents) if (p / 'idVendor').exists() and (p / 'idProduct').exists()]
    if not parents or str(parents[0]) != config['usb_path']:
        raise Refusal('disconnected')
    usb = parents[0]
    if (usb / 'idVendor').read_text().strip() != config['usb_vendor'] or (usb / 'idProduct').read_text().strip() != config['usb_product']:
        raise Refusal('disconnected')
    addresses = ip_json(['address', 'show', 'dev', config['interface']])
    if len(addresses) != 1 or 'UP' not in addresses[0]['flags'] or not any(a.get('local') == config['source_address'] and a.get('family') == 'inet' for a in addresses[0]['addr_info']):
        raise Refusal('disconnected')
    route = validate_route(ip_json(['route', 'get', PEER]), config['interface'], config['source_address'])
    constrained = validate_route(ip_json(['route', 'get', PEER, 'from', config['source_address'], 'oif', config['interface']]), config['interface'], config['source_address'])
    # This includes kernel interface generation and physical USB association, not a name/IP assertion.
    return {'ifindex': int((net / 'ifindex').read_text()), 'mac': (net / 'address').read_text().strip(),
            'device': str(device), 'usb': str(usb), 'driver': str((net / 'device/driver').resolve(strict=True)),
            'route': route, 'constrained': constrained, 'source': config['source_address']}


def bound_socket(config):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.settimeout(3)
        option = config['interface'].encode('ascii') + b'\0'
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, option)
        except OSError as error:
            if error.errno in (errno.EPERM, errno.EACCES, errno.ENOPROTOOPT, errno.EOPNOTSUPP):
                raise Refusal('unsupported-host') from None
            raise
        if sock.getsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, 16).rstrip(b'\0') != option.rstrip(b'\0'):
            raise Refusal('disconnected')
        sock.bind((config['source_address'], 0))
        sock.connect((PEER, 22))
        if sock.getsockname()[0] != config['source_address'] or sock.getpeername() != (PEER, 22):
            raise Refusal('disconnected')
        return sock
    except BaseException:
        sock.close()
        raise


def fingerprint(key):
    return 'SHA256:' + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip('=')


def accept_key(transport, config):
    if fingerprint(transport.get_remote_server_key()) != config['host_key_sha256']:
        raise Refusal('untrusted')


def read_key(config, paramiko):
    try:
        text = private_bytes(config['identity_file'], parent_private=True).decode('utf8')
    except OSError:
        raise Refusal('authentication-required') from None
    for key_type in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
        try:
            return key_type.from_private_key(io.StringIO(text))
        except paramiko.PasswordRequiredException:
            raise Refusal('authentication-required') from None
        except paramiko.SSHException:
            continue
    raise Refusal('authentication-required')


class Reads:
    def __init__(self, sftp, budget=LIMIT):
        self.sftp = sftp
        self.remaining = budget

    def file(self, path, limit=4096, optional=False):
        try:
            before = self.sftp.lstat(path)
        except FileNotFoundError:
            if optional:
                return None
            raise Refusal('observation-unavailable') from None
        if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
            raise Refusal('observation-unavailable')
        with self.sftp.open(path, 'rb') as f:
            data = f.read(limit + 1)
        self.remaining -= len(data)
        after = self.sftp.lstat(path)
        # This fixed sysfs attribute reports PAGE_SIZE rather than content length.
        synthetic_size = path == '/sys/devices/soc0/machine'
        if len(data) > limit or (not synthetic_size and before.st_size > 0 and len(data) != before.st_size) or self.remaining < 0 or (before.st_size, before.st_mtime, before.st_mode) != (after.st_size, after.st_mtime, after.st_mode):
            raise Refusal('observation-unavailable')
        return data.decode('utf8', errors='strict').strip()

    def os_release(self):
        path = '/etc/os-release'
        try:
            before = self.sftp.lstat(path)
        except FileNotFoundError:
            return None
        if not stat.S_ISLNK(before.st_mode):
            return self.file(path)
        target = self.sftp.readlink(path)
        # Yocto's fixed OS metadata alias; no general remote symlink traversal.
        if target not in ('../usr/lib/os-release', '/usr/lib/os-release'):
            raise Refusal('observation-unavailable')
        value = self.file('/usr/lib/os-release')
        after = self.sftp.lstat(path)
        if target != self.sftp.readlink(path) or (before.st_mode, before.st_size, before.st_mtime) != (after.st_mode, after.st_size, after.st_mtime):
            raise Refusal('observation-unavailable')
        return value


def safe_value(value, maximum=96):
    return value if value and re.fullmatch(r'[A-Za-z0-9 ._()+/-]{1,' + str(maximum) + '}', value) else None


def setting(text, key):
    matches = re.findall(r'^' + key + r'="?([^"\r\n]+)"?$', text or '', re.M)
    return safe_value(matches[0]) if len(matches) == 1 else None


def vellum_database(sftp):
    try:
        sftp.lstat(VELLUM_EXTRA_LAYER)
    except FileNotFoundError:
        pass
    else:
        raise Refusal('observation-unavailable')
    try:
        canonical = sftp.normalize(VELLUM_DATABASE)
    except FileNotFoundError:
        return None
    if canonical != VELLUM_DATABASE:
        raise Refusal('observation-unavailable')
    return Reads(sftp, PACKAGE_LIMIT).file(VELLUM_DATABASE, limit=PACKAGE_LIMIT, optional=True)

def vellum_records(database):
    return [[line.partition(':') for line in stanza.split('\n')]
            for stanza in (database or '').split('\n\n')]

def field_values(record, name):
    return [value for key, sep, value in record if key == name and sep]

def buddy_package(records):
    matches = [record for record in records if 'remarkable-buddies' in field_values(record, 'P')]
    if not matches:
        return None
    if len(matches) != 1 or field_values(matches[0], 'P') != ['remarkable-buddies']:
        raise Refusal('observation-unavailable')
    versions = field_values(matches[0], 'V')
    if len(versions) != 1 or not APK_VERSION.fullmatch(versions[0]):
        raise Refusal('observation-unavailable')
    return matches[0]

def installed_buddy(sftp):
    """Read only the root-layer record. It does not prove ownership of any file."""
    try:
        record = buddy_package(vellum_records(vellum_database(sftp)))
    except (OSError, UnicodeError, Refusal):
        return None, None
    if record is None:
        return None, None
    version = field_values(record, 'V')[0]
    dependencies = field_values(record, 'D')
    firmware_deps = [
        dependency for dependency in dependencies[0].split()
        if re.split('[<=>~]', dependency.lstrip('!'), maxsplit=1)[0] == 'remarkable-os'
    ] if len(dependencies) == 1 else []
    firmware = EXACT_FIRMWARE.fullmatch(firmware_deps[0]) if len(firmware_deps) == 1 else None
    return version, firmware[1] if firmware else None


def owned_package_paths(record):
    directory = None
    for key, sep, value in record:
        if key == 'F' and sep:
            directory = value
        elif key == 'R' and sep and directory is not None:
            yield '/' + directory + '/' + value


def backup_installation(transport, observation, *, deadline=None):
    """Select the package-owned RM1 binary without granting install authority."""
    if (observation.get('model') not in ('reMarkable 1', 'reMarkable 1.0')
            or observation.get('service', {}).get('LoadState') != 'not-found'):
        return None
    import paramiko
    from runtime_identity_transport import metadata

    timeout = 2 if deadline is None else min(2, deadline - time.monotonic())
    if timeout <= 0:
        raise Refusal('timeout')
    sftp = paramiko.SFTPClient.from_transport(transport)
    try:
        sftp.get_channel().settimeout(timeout)
        records = vellum_records(vellum_database(sftp))
        buddy = buddy_package(records)
        owners = [record for record in records for path in owned_package_paths(record)
                  if path == RM1_MAINTENANCE]
        dependencies = field_values(buddy, 'D') if buddy is not None else []
        if not owners and not any('rm1' in dep.split() for dep in dependencies):
            return None
        if (observation.get('architecture') != 'armv7l'
                or observation.get('firmware') != RM1_FIRMWARE
                or observation.get('firmware_conflict') is not False
                or buddy is None or len(owners) != 1 or owners[0] is not buddy
                or field_values(buddy, 'A') != ['armv7'] or len(dependencies) != 1
                or sorted(dependencies[0].split()) != [f'remarkable-os={RM1_FIRMWARE}-r0', 'rm1']):
            raise Refusal('observation-unavailable')
        db_info = sftp.lstat(VELLUM_DATABASE)
        if not stat.S_ISREG(db_info.st_mode) or db_info.st_uid != 0 or db_info.st_mode & 0o022:
            raise Refusal('observation-unavailable')
        entry = metadata(sftp, RM1_MAINTENANCE)
        if entry is None:
            raise Refusal('observation-unavailable')
        # First configuration can add .config under /home/root. Keep directory
        # modes and owners, and compare all fields for the executable itself.
        directories = tuple(parent[:3] for parent in entry[:-1])
        return buddy, directories, entry[-1]
    except (OSError, UnicodeError, ValueError):
        raise Refusal('observation-unavailable') from None
    finally:
        sftp.close()


def inspect(transport, *, include_package=False):
    import paramiko
    sftp = paramiko.SFTPClient.from_transport(transport)
    sftp.get_channel().settimeout(2)
    try:
        reads = Reads(sftp)
        model = safe_value(reads.file('/sys/devices/soc0/machine', optional=True))
        os_release = reads.os_release()
        update = reads.file('/usr/share/remarkable/update.conf', optional=True)
        os_version, update_version = setting(os_release, 'IMG_VERSION'), setting(update, 'RELEASE_VERSION')
        firmware = os_version if os_version == update_version or not update_version else update_version if not os_version else None
        boot = reads.file('/proc/sys/kernel/random/boot_id')
        if not re.fullmatch(r'[a-f0-9-]{36}', boot):
            raise Refusal('observation-unavailable')
        channel = transport.open_session(timeout=2)
        try:
            channel.settimeout(2)
            channel.exec_command(COMMAND)
            output = bytearray()
            while True:
                chunk = channel.recv(1024)
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > 4096:
                    raise Refusal('observation-unavailable')
            text = output.decode('utf8')
            lines = text.splitlines()
            architecture = lines[0] if lines and lines[0] in ('armv7l', 'aarch64', 'armv6l') else None
            service = {k: None for k in ('LoadState', 'ActiveState', 'SubState')}
            for line in lines[1:]:
                key, _, value = line.partition('=')
                if key in service and re.fullmatch(r'[a-z-]{1,32}', value):
                    service[key] = value
            package = installed_buddy(sftp) if include_package else (None, None)
            if reads.file('/proc/sys/kernel/random/boot_id') != boot or reads.os_release() != os_release or reads.file('/usr/share/remarkable/update.conf', optional=True) != update:
                raise Refusal('observation-unavailable')
            # A missing unit is an observed service state, not package/provenance absence.
            return {'model': model, 'firmware': firmware, 'firmware_conflict': bool(os_version and update_version and os_version != update_version),
                    'architecture': architecture, 'boot_id': boot, 'service': service,
                    'installed_version': package[0], 'provenance': 'unknown',
                    **({'installed_firmware': package[1]} if include_package else {})}
        finally:
            channel.close()
    finally:
        sftp.close()


def inspect_owned(transport):
    before = inspect(transport)
    channel = transport.open_session(timeout=2)
    output, discarded = bytearray(), 0
    deadline = time.monotonic() + 8
    try:
        channel.settimeout(2)
        channel.exec_command(OWNED_COMMAND)
        while True:
            if time.monotonic() > deadline:
                raise Refusal('timeout')
            while channel.recv_ready():
                output.extend(channel.recv(4096))
                if len(output) > 32768:
                    raise Refusal('observation-unavailable')
            while channel.recv_stderr_ready():
                discarded += len(channel.recv_stderr(4096))
                if discarded > 65536:
                    raise Refusal('observation-unavailable')
            if channel.exit_status_ready() and not channel.recv_ready() and not channel.recv_stderr_ready():
                break
            time.sleep(.01)
        code = channel.recv_exit_status()
        if code in (2, 126, 127):
            payload = {'status': 'unsupported', 'report': None}
        elif code != 0:
            payload = {'status': 'unavailable', 'report': None}
        else:
            try:
                report = json.loads(output)
                payload = {'status': 'reported', 'report': report}
            except (ValueError, UnicodeError):
                payload = {'status': 'unavailable', 'report': None}
        if inspect(transport) != before:
            raise Refusal('observation-unavailable')
        before['_inspection'] = payload
        return before
    finally:
        channel.close()


def inspect_observation(transport):
    return inspect(transport, include_package=True)


def observe(config, snapshot=wired_snapshot, dial=bound_socket, inspection=inspect_observation, notices=None, expected_connection=None):
    import paramiko
    baseline = snapshot(config)
    if expected_connection is not None and hashlib.sha256(json.dumps(baseline, sort_keys=True).encode()).hexdigest() != expected_connection:
        raise Refusal('cable-lost')
    sock = dial(config)
    try:
        if snapshot(config) != baseline:
            raise Refusal('cable-lost')
        transport = paramiko.Transport(sock)
    except BaseException:
        sock.close()
        raise
    done = threading.Event()
    invalid = []

    if notices is None:
        notices = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
        try:
            notices.bind((0, 0x51))  # link, IPv4 address, IPv4 route
            notices.settimeout(.25)
        except BaseException:
            notices.close()
            transport.close()
            sock.close()
            raise Refusal('disconnected') from None

    def watch():
        try:
            while not done.is_set():
                try:
                    notices.recv(65536)
                except socket.timeout:
                    pass
                if done.is_set():
                    return
                if snapshot(config) != baseline:
                    raise Refusal('cable-lost')
        except Exception:
            invalid.append('cable-lost')
            sock.close()
        finally:
            try:
                notices.close()
            except Exception:
                invalid.append('cable-lost')

    watcher = threading.Thread(target=watch, daemon=True)
    watcher.start()
    try:
        transport.banner_timeout = 3
        transport.auth_timeout = 3
        transport.start_client(timeout=3)
        accept_key(transport, config)  # MUST precede any credential authentication.
        transport.auth_publickey('root', read_key(config, paramiko))
        result = inspection(transport)
        if invalid or snapshot(config) != baseline:
            raise Refusal('cable-lost')
    except Exception:
        if invalid:
            raise Refusal('cable-lost') from None
        raise
    finally:
        done.set()
        transport.close()
        sock.close()
        watcher.join(timeout=1.5)
    # Check settlement before reading the latch. A watcher still running here
    # could invalidate the connection after the final snapshot.
    settled = not watcher.is_alive()
    if invalid:
        raise Refusal('cable-lost')
    if not settled:
        raise Refusal('timeout')
    result['connection_id'] = hashlib.sha256(json.dumps(baseline, sort_keys=True).encode()).hexdigest()
    return result


def main():
    owned = sys.argv[1:] == ['inspect-owned']
    if sys.argv[1:] and not owned:
        return
    status, observation, inspection = 'unconfigured', None, None
    if sys.platform not in ('linux', 'win32'):
        status = 'unsupported-host'
    elif os.environ.get('MANAGER_WIRED_CONFIG'):
        try:
            import paramiko
            if paramiko.__version__ != '5.0.0':
                raise Refusal('unconfigured')
            def expire():
                value = {'contract_version': 1, 'status': 'timeout', 'observation': None}
                if owned:
                    value['inspection'] = None
                print(json.dumps(value), flush=True)
                os._exit(0)
            deadline = threading.Timer(12, expire)
            deadline.daemon = True
            deadline.start()
            try:
                if sys.platform == 'win32':
                    import windows_wired
                    config = windows_wired.load_config(os.environ['MANAGER_WIRED_CONFIG'])
                else:
                    config = load_config(os.environ['MANAGER_WIRED_CONFIG'])
            except (OSError, ValueError, TypeError, KeyError):
                raise Refusal('unconfigured') from None
            inspection_fn = inspect_owned if owned else inspect_observation
            if sys.platform == 'win32':
                observation = windows_wired.observe(config, sys.modules[__name__], inspection=inspection_fn,
                                                    report_start_failure=not owned)
            else:
                observation = observe(config, inspection=inspection_fn)
            if owned:
                inspection = observation.pop('_inspection')
            status = 'observed'
        except Refusal as error:
            status = error.status
        except (socket.timeout, TimeoutError):
            status = 'timeout'
        except Exception as error:
            # Never serialize exception text: it may contain paths or secret material.
            if isinstance(error, ModuleNotFoundError):
                status = 'unconfigured'
            elif type(error).__name__ in ('AuthenticationException', 'PasswordRequiredException'):
                status = 'authentication-required'
            elif isinstance(error, (ConnectionError, OSError)):
                status = 'disconnected'
            else:
                status = 'observation-unavailable'
        finally:
            if 'deadline' in locals():
                deadline.cancel()
    value = {'contract_version': 1, 'status': status, 'observation': observation}
    if owned:
        value['inspection'] = inspection
    print(json.dumps(value))


if __name__ == '__main__':
    sys.modules['wired_observer'] = sys.modules[__name__]
    main()
