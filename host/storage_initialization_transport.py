"""Bounded fixed storage initialization and inspection selectors using existing identity-verified wired callbacks."""
import base64
import json
import os
import re
import sys
import threading
import time
import wired_observer as shared

MAX_REQUEST = 512
MAX_RESPONSE = 16384
PREFIX = '/usr/bin/env -i HOME=/home/root PATH=/opt/bin:/usr/bin:/bin REMARKABLE_BUDDIES_CONFIG=/home/root/.config/remarkable-buddies/config.json /opt/bin/reader-buddy --sync-mode-operation '


def parse(raw, limit):
    if len(raw) > limit:
        raise ValueError('input refused')
    def pairs(items):
        value = {}
        for key, item in items:
            if key in value:
                raise ValueError('duplicate field')
            value[key] = item
        return value
    def integer(token):
        if not re.fullmatch(r'0|[1-9][0-9]*', token):
            raise ValueError('numeric token refused')
        return int(token)
    def fraction(_):
        raise ValueError('numeric token refused')
    return json.loads(raw.decode('utf-8'), object_pairs_hook=pairs, parse_int=integer, parse_float=fraction,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError('input refused')))


def exact(value, fields):
    if not isinstance(value, dict) or set(value) != set(fields.split()):
        raise ValueError('input refused')


def digest(value):
    return isinstance(value, str) and re.fullmatch('[a-f0-9]{64}', value)


def uuid(value):
    return (isinstance(value, str) and re.fullmatch('[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', value)
            and value != '00000000-0000-0000-0000-000000000000')


def report_shape(r, selector):
    exact(r, 'report_version operation status incomplete activation_performed data')
    if (type(r['report_version']) is not int or r['report_version'] != 1
            or r['operation'] != selector or r['status'] not in ('ok', 'invalid-input', 'unsupported', 'unavailable', 'busy', 'conflict', 'failed')
            or type(r['incomplete']) is not bool or r['activation_performed'] is not False):
        raise ValueError('report refused')


def request(raw):
    v = parse(raw, MAX_REQUEST)
    exact(v, 'connection_id boot_id selector budget_ms')
    if v['selector'] not in ('initialize', 'inspect') or not digest(v['connection_id']) or not uuid(v['boot_id']) or type(v['budget_ms']) is not int or not 1 <= v['budget_ms'] <= 12000:
        raise ValueError('input refused')
    return v


def exchange_no_input(transport, command, deadline, output, max_response, submitted=lambda: None, require_eof=False):
    def remaining():
        value = deadline - time.monotonic()
        if value <= 0:
            raise shared.Refusal('timeout')
        return value
    channel = transport.open_session(timeout=min(2, remaining()))
    try:
        channel.settimeout(min(2, remaining()))
        remaining()
        submitted()
        channel.exec_command(command)
        try:
            channel.shutdown_write()
        except (OSError, EOFError):
            pass
        discarded = 0
        command_deadline = min(deadline, time.monotonic() + 8)
        while True:
            if time.monotonic() >= command_deadline:
                raise shared.Refusal('timeout')
            while channel.recv_ready():
                remaining()
                output.extend(channel.recv(4096))
                if len(output) > max_response:
                    raise ValueError('oversized response')
            while channel.recv_stderr_ready():
                remaining()
                discarded += len(channel.recv_stderr(4096))
                if discarded > 8192:
                    raise ValueError('oversized diagnostics')
            if require_eof and channel.closed and not channel.eof_received:
                raise ValueError('command output EOF missing')
            if ((not require_eof or channel.eof_received) and channel.exit_status_ready()
                    and not channel.recv_ready() and not channel.recv_stderr_ready()):
                return channel.recv_exit_status()
            time.sleep(.01)
    finally:
        channel.close()


def execute(transport, v, deadline=None):
    if deadline is None:
        deadline = time.monotonic() + v['budget_ms'] / 1000
    def remaining():
        value = deadline - time.monotonic()
        if value <= 0:
            raise shared.Refusal('timeout')
        return value
    remaining()
    before = shared.inspect(transport)
    remaining()
    if before['boot_id'] != v['boot_id']:
        raise shared.Refusal('cable-lost')
    installation = shared.backup_installation(transport, before)
    output = bytearray()
    try:
        command = shared.backup_command(PREFIX + v['selector'], installation)
        code = exchange_no_input(transport, command, deadline, output, MAX_RESPONSE)
        one_line = output.endswith(b'\n') and output.count(b'\n') == 1
        report = parse(output, MAX_RESPONSE) if code == 0 and one_line else None
        if report is not None:
            report_shape(report, v['selector'])
        status = 'reported' if report is not None else 'unsupported' if code in (2, 126, 127) else 'unavailable'
        remaining()
        shared.check_backup_observation(transport, before, installation)
        remaining()
        before['_storage_initialization_raw'] = {'status': status, 'stdout_base64': base64.b64encode(output).decode('ascii') if report is not None else None}
        return before
    finally:
        output[:] = b'\x00' * len(output)
        output.clear()


def main():
    timer = None
    lock, responded = threading.Lock(), False
    def failure(status):
        return {'contract_version': 1, 'status': status, 'observation': None,
                'storage_initialization_raw': {'status': 'unavailable', 'stdout_base64': None}}
    def respond(value):
        nonlocal responded
        with lock:
            if not responded:
                responded = True
                print(json.dumps(value), flush=True)
    try:
        v = request(sys.stdin.buffer.read(MAX_REQUEST + 1))
        deadline = time.monotonic() + v['budget_ms'] / 1000
        def expire():
            respond(failure('timeout'))
            os._exit(0)
        timer = threading.Timer(max(0, deadline - time.monotonic()), expire)
        timer.daemon = True
        timer.start()
        if sys.platform not in ('linux', 'win32'):
            raise shared.Refusal('unsupported-host')
        import paramiko
        if paramiko.__version__ != '5.0.0':
            raise shared.Refusal('unconfigured')
        if time.monotonic() >= deadline:
            raise shared.Refusal('timeout')
        if sys.platform == 'win32':
            import windows_wired
            config = windows_wired.load_config(os.environ['MANAGER_WIRED_CONFIG'])
            observation = windows_wired.observe(config, shared, inspection=lambda t: execute(t, v, deadline), expected_connection=v['connection_id'])
        else:
            config = shared.load_config(os.environ['MANAGER_WIRED_CONFIG'])
            observation = shared.observe(config, inspection=lambda t: execute(t, v, deadline), expected_connection=v['connection_id'])
        mode = observation.pop('_storage_initialization_raw')
        respond({'contract_version': 1, 'status': 'observed', 'observation': observation, 'storage_initialization_raw': mode})
    except shared.Refusal as error:
        respond(failure(error.status))
    except Exception:
        respond(failure('observation-unavailable'))
    finally:
        if timer:
            timer.cancel()


if __name__ == '__main__':
    main()
