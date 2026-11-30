import { Schema } from "effect";

export const WeeklyLauncherFailure = {
  "config-invalid": 40,
  "not-configured": 42,
  "receipt-mismatch": 43,
  "wrong-stage": 41,
} as const;

export const RestoreDrillFailure = Schema.Literals([
  "backup-lock-busy",
  "backup-lock-unavailable",
  "config-invalid",
  "drill-failed",
  "interrupted",
  "launcher-exec-failed",
  "launcher-failed",
  "not-configured",
  "receipt-mismatch",
  "timeout",
  "wrong-stage",
]);

const receiptTail = String.raw`
import os, stat

LIMIT = 1024 * 1024

def receipt_tail(path):
    if os.path.realpath(path) != path:
        raise OSError('Noncanonical receipt path')

    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise OSError('Expected a regular receipt file')

        offset = max(0, info.st_size - LIMIT)
        stream.seek(max(0, offset - 1))
        suffix = stream.read(LIMIT + bool(offset))

        if not offset:
            return suffix

        _, _, complete = suffix.partition(b'\n')
        if not complete.strip():
            raise ValueError('Newest receipt exceeds the tail bound')

        return complete
`;

export const restoreDrillTailScript = `${receiptTail}${String.raw`
import sys

try:
    sys.stdout.buffer.write(receipt_tail(sys.argv[1]))
except FileNotFoundError:
    sys.exit(44)
except ValueError:
    sys.exit(65)
`}`;

export const restoreDrillFailureScript = `${receiptTail}
import datetime, fcntl, json, re, subprocess, sys

codes = {str(value): key for key, value in json.loads(${JSON.stringify(JSON.stringify(WeeklyLauncherFailure))}).items()}
${String.raw`
result = os.environ.get('SERVICE_RESULT')
if result == 'success':
    sys.exit(0)

run_id = os.environ.get('INVOCATION_ID', '')
if not re.fullmatch(r'[a-f0-9]{32}', run_id):
    sys.exit('Weekly restore drill: missing systemd invocation ID')

path = sys.argv[1]
recorded = None
try:
    for line in reversed(receipt_tail(path).splitlines()):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and row.get('runId') == run_id:
            recorded = row
            break
except (OSError, ValueError):
    pass

codes['203'] = 'launcher-exec-failed'
reason = 'timeout' if result == 'timeout' else codes.get(os.environ.get('EXIT_STATUS'), 'launcher-failed')
if recorded is not None and recorded.get('status') == 'fail':
    if reason != 'timeout' or recorded.get('failureReason') == 'timeout':
        sys.exit(0)

print('Weekly restore drill failed: ' + reason, flush=True)
teardown = {}
if recorded is not None:
    teardown = recorded.get('teardown', {})
elif reason in ('timeout', 'launcher-failed'):
    unit = 'restore-drill-' + run_id + '.service'
    try:
        subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        pass
else:
    teardown = dict(unitAbsent=True, processesAbsent=True, rootAbsent=True)

if os.path.realpath(path) != path:
    sys.exit('Weekly restore drill: receipt path is not canonical')

receipt = dict(schemaVersion=1, status='fail', runId=run_id, archiveId=None, failureReason=reason,
               finishedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(), teardown=teardown)
with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), 'a') as stream:
    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
        sys.exit('Weekly restore drill: expected a regular receipt file')
    fcntl.flock(stream, fcntl.LOCK_EX)
    os.fchmod(stream.fileno(), 0o600)
    stream.write(json.dumps(receipt) + '\n')
    stream.flush()
    os.fsync(stream.fileno())
`}`;
