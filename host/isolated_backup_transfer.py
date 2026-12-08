"""Stream one selected backup over the existing identity-bound wired connection."""
import json
import os
import sys
import threading
import time

import wired_observer as shared
from personalization_transport import COMMAND_PREFIX, confirm_executable, select_backup_executable
from isolated_stage_transport import remaining, send
from local_mode_choice_transport import backup_read_request, digest, exact, parse, uuid

SELECTOR = 'download-isolated-backup'
MAX_BUDGET = 60000
MAX_CONTROL = 2048
MAX_WIRE = 16384 + (512 << 20) + 40 * 4099


def controls(raw):
    value = parse(raw, MAX_CONTROL)
    exact(value, 'connection_id boot_id budget_ms body')
    budget = value['budget_ms']
    if (not digest(value['connection_id']) or not uuid(value['boot_id'])
            or type(budget) is not int or not 2000 <= budget <= MAX_BUDGET):
        raise ValueError('transfer control refused')
    fields = 'control_version operation expected_mode action revision marker_sha256'
    if isinstance(value['body'], dict) and 'recovery' in value['body']:
        fields += ' recovery'
    exact(value['body'], fields)
    body = json.dumps({**value['body'], 'budget_ms': budget}, separators=(',', ':')).encode()
    backup_read_request(body, budget, download=True)
    return value


def execute(transport, value, deadline, output):
    remaining(deadline)
    before = shared.inspect(transport)
    if before['boot_id'] != value['boot_id']:
        raise shared.Refusal('cable-lost')
    selection = select_backup_executable(transport, before, deadline=deadline)
    executable = selection[0]
    budget = int(remaining(deadline) * 1000) - 1500
    if budget < 1:
        raise shared.Refusal('timeout')
    body = json.dumps({**value['body'], 'budget_ms': budget}, separators=(',', ':')).encode()
    channel = transport.open_session(timeout=min(2, remaining(deadline)))
    stop = threading.Event()
    try:
        channel.settimeout(min(.2, remaining(deadline)))
        channel.exec_command(f'{COMMAND_PREFIX} {executable} --sync-mode-operation {SELECTOR} --sync-mode-input -')
        send(channel, body, deadline, stop)
        channel.shutdown_write()
        count = diagnostics = 0
        while True:
            remaining(deadline)
            if channel.recv_ready():
                chunk = channel.recv(65536)
                count += len(chunk)
                if count > MAX_WIRE:
                    raise ValueError('oversized transfer')
                output(chunk)
            if channel.recv_stderr_ready():
                diagnostics += len(channel.recv_stderr(4096))
                if diagnostics > 8192:
                    raise ValueError('oversized diagnostics')
            if channel.closed and not channel.eof_received:
                raise ValueError('transfer EOF missing')
            if (channel.eof_received and channel.exit_status_ready()
                    and not channel.recv_ready() and not channel.recv_stderr_ready()):
                break
            if not channel.recv_ready():
                time.sleep(.01)
        status = channel.recv_exit_status()
        remaining(deadline)
        confirm_executable(transport, before, selection, deadline=deadline)
        remaining(deadline)
        if count == 0 and status in (2, 126, 127):
            # Old executables reject the fixed selector before producing stdout.
            report = {'report_version': 1, 'operation': SELECTOR, 'status': 'unsupported',
                      'data': None, 'activation_performed': False, 'incomplete': False}
            output(json.dumps(report, separators=(',', ':')).encode() + b'\n')
        elif status != 0 or not count or diagnostics:
            raise ValueError('transfer did not complete')
        return before
    finally:
        stop.set()
        channel.close()


def main():
    def output(data):
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()

    timer = threading.Timer(MAX_BUDGET / 1000, lambda: os._exit(1))
    timer.daemon = True
    timer.start()
    try:
        if sys.platform == 'win32':
            import msvcrt
            msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
            msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
        output(b'READY\n')
        raw = sys.stdin.buffer.read(MAX_CONTROL + 1)
        request = controls(raw)
        deadline = time.monotonic() + request['budget_ms'] / 1000
        timer.cancel()
        timer = threading.Timer(remaining(deadline), lambda: os._exit(1))
        timer.daemon = True
        timer.start()

        import paramiko
        if paramiko.__version__ != '5.0.0':
            raise ValueError('transport runtime unavailable')

        def read_backup(transport):
            return execute(transport, request, deadline, output)

        if sys.platform == 'win32':
            import windows_wired
            config = windows_wired.load_config(os.environ['MANAGER_WIRED_CONFIG'])
            windows_wired.observe(config, shared, inspection=read_backup, expected_connection=request['connection_id'])
        elif sys.platform == 'linux':
            config = shared.load_config(os.environ['MANAGER_WIRED_CONFIG'])
            shared.observe(config, inspection=read_backup, expected_connection=request['connection_id'])
        else:
            raise ValueError('transport runtime unavailable')
    except Exception:
        return 1
    finally:
        timer.cancel()
    return 0


if __name__ == '__main__':
    sys.exit(main())
