import type { InstanceLayout } from "./instance.ts";
import type { UnitProps } from "./systemd.ts";

export const capacityCheckService = (layout: InstanceLayout) =>
  `${layout.instance}-capacity-check.service`;

export const capacityCheckTimerName = (layout: InstanceLayout) =>
  `${layout.instance}-capacity-check.timer`;

const implementation = String.raw`import http.client
import json
import pathlib
import subprocess
import sys
import time

SETTLE_SECONDS = 600
STALE_SECONDS = 300
IN_A_ROW_SECONDS = 480
ANSWER_SECONDS = 10
RETRY_SECONDS = 2
BODY_LIMIT = 4 * 1024 * 1024
MEANING = 'While celld cannot use this file, paging and balancing are off. This is not a mail outage: mail does not need this file.'

class Unusable(Exception):
    pass

def body():
    deadline = time.monotonic() + ANSWER_SECONDS
    connection = http.client.HTTPConnection('127.0.0.1', FILER_PORT, timeout=ANSWER_SECONDS)
    try:
        connection.request('GET', FILE)
        response = connection.getresponse()
        if response.status == 404:
            raise Unusable('is missing')
        if response.status != 200:
            raise Unusable(f'cannot be read: the store answered {response.status}')
        found = b''
        while piece := response.read1(65536):
            found += piece
            if len(found) > BODY_LIMIT:
                raise Unusable('is far too large')
            if time.monotonic() > deadline:
                raise Unusable('cannot be read: the store is sending it too slowly')
        return found
    except (OSError, http.client.HTTPException) as error:
        raise Unusable(f'cannot be read: the store gave no proper answer ({type(error).__name__})') from error
    finally:
        connection.close()

def is_lease(lease):
    return (isinstance(lease, dict) and isinstance(lease.get('node'), str)
            and type(lease.get('expires_ms')) is int and lease['expires_ms'] >= 0)

def sample_age():
    try:
        wire = json.loads(body())
    except (ValueError, RecursionError) as error:
        raise Unusable('is damaged: it is not valid JSON') from error
    sample = None
    if isinstance(wire, dict) and len(wire) == 1:
        refreshing = wire.get('refreshing')
        sample = refreshing.get('previous') if isinstance(refreshing, dict) else wire.get('ready')
    started = sample.get('started_ms') if isinstance(sample, dict) else None
    if type(started) is not int:
        raise Unusable('has no sample in it')
    if not isinstance(sample.get('leases'), list) or not all(is_lease(lease) for lease in sample['leases']):
        raise Unusable('holds a server record that celld cannot read')
    age = time.time() - started / 1000
    if age < 0:
        raise Unusable('has a sample dated in the future')
    return age

def look():
    try:
        return sample_age()
    except Unusable:
        time.sleep(RETRY_SECONDS)
        return sample_age()

def settled(unit):
    shown = subprocess.run(
        ['/usr/bin/systemctl', '--user', 'show', '--property=ActiveState,ExecMainStartTimestampMonotonic', '--', unit],
        capture_output=True, check=True, text=True, timeout=10).stdout
    fields = dict(line.split('=', 1) for line in shown.splitlines() if '=' in line)
    age = time.monotonic() - int(fields['ExecMainStartTimestampMonotonic']) / 1000000
    return fields['ActiveState'] == 'active' and age >= SETTLE_SECONDS

def record():
    return pathlib.Path.home() / '.local/state/storage-maintenance' / f'{NODE_UNIT}.capacity-check.json'

def bad_just_before(now):
    try:
        last = json.loads(record().read_text())
    except (OSError, ValueError):
        return False
    return (isinstance(last, dict) and last.get('good') is False and type(last.get('at')) in (int, float)
            and 0 <= now - last['at'] <= IN_A_ROW_SECONDS)

def save(now, good):
    path = record()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    staged = path.with_suffix('.tmp')
    staged.write_text(json.dumps({'at': now, 'good': good}))
    staged.replace(path)

def main():
    if not all([settled(unit) for unit in (NODE_UNIT, STORE_UNIT)]):
        print(json.dumps({'looked': False, 'reason': 'celld or the store is not running, or started less than 10 minutes ago'}), flush=True)
        return 0
    age, fault = None, None
    try:
        age = look()
        if age > STALE_SECONDS:
            fault = f'has not been refreshed for {int(age // 60)} minutes'
    except Unusable as error:
        fault = str(error)
    now = time.time()
    failed = fault is not None and (age is not None or bad_just_before(now))
    try:
        save(now, fault is None)
    except OSError as error:
        print(f'CANNOT RECORD THIS LOOK, so two bad looks in a row would go unseen: {type(error).__name__}', file=sys.stderr, flush=True)
        failed = True
    print(json.dumps({'looked': True, 'good': fault is None, 'sampleAgeSeconds': None if age is None else round(age, 1)}), flush=True)
    if fault is not None:
        print(f"{'CAPACITY FILE FAULT' if failed else 'NOTED, and a second bad look in a row will fail'}: {FILE} {fault}. {MEANING}", file=sys.stderr, flush=True)
    return 1 if failed else 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print(json.dumps({'looked': False, 'error': f'{type(error).__name__}: {error}'}), flush=True)
        sys.exit(1)
`;

export const capacityCheckScript = (layout: InstanceLayout, bucket: string) =>
  `FILE = ${JSON.stringify(`/buckets/${bucket}/fleet/capacity-v1.json`)}\nFILER_PORT = ${layout.ports.filer}\nNODE_UNIT = ${JSON.stringify(layout.nodeUnit)}\nSTORE_UNIT = ${JSON.stringify(layout.storeUnit)}\n${implementation}`;

export const capacityCheckUnit = (
  home: string,
  script: string,
  ready: readonly string[],
  layout: InstanceLayout
): UnitProps => ({
  enabled: false,
  home,
  name: capacityCheckService(layout),
  restartOn: ready,
  scope: "user",
  sections: [
    {
      lines: [
        [
          "Description",
          "Check that celld's capacity file is readable and fresh (paging and balancing, not mail)",
        ],
        ["Requisite", `${layout.storeUnit} ${layout.nodeUnit}`],
        ["After", `${layout.storeUnit} ${layout.nodeUnit}`],
      ],
      name: "Unit",
    },
    {
      lines: [
        ["Type", "oneshot"],
        ["ExecStart", `/usr/bin/python3 "${script}"`],
        ["Slice", layout.slice],
        ["MemoryMax", "128M"],
        ["MemorySwapMax", "0"],
        ["CPUQuota", "10%"],
        ["TasksMax", "32"],
        ["Nice", "10"],
        ["UMask", "0077"],
        ["TimeoutStartSec", "1min"],
        ["Restart", "no"],
        ["SuccessExitStatus", "SIGTERM"],
      ],
      name: "Service",
    },
  ],
  started: false,
});

export const capacityCheckTimer = (
  home: string,
  ready: readonly string[],
  layout: InstanceLayout
): UnitProps => ({
  home,
  name: capacityCheckTimerName(layout),
  restartOn: ready,
  scope: "user",
  sections: [
    {
      lines: [
        [
          "Description",
          "Look at celld's capacity file every five minutes, outside the overnight restarts and backup",
        ],
      ],
      name: "Unit",
    },
    {
      lines: [
        ["OnCalendar", "*-*-* 00,06..23:03/5:00 America/Los_Angeles"],
        ["Persistent", "false"],
        ["Unit", capacityCheckService(layout)],
      ],
      name: "Timer",
    },
    { lines: [["WantedBy", "default.target"]], name: "Install" },
  ],
});
