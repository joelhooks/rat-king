import type { InstanceLayout } from "./instance.ts";
import type { UnitProps } from "./systemd.ts";

export const chunkCheckService = (layout: InstanceLayout) =>
  `${layout.instance}-chunk-check.service`;

export const chunkCheckTimerName = (layout: InstanceLayout) =>
  `${layout.instance}-chunk-check.timer`;

const implementation = String.raw`import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

WEEK_SECONDS = 7 * 86400
SETTLE_SECONDS = 300
PAGE = 200
BODY_LIMIT = 32 * 1024 * 1024
LOOKS = 3
NAMED = 50
DIRECTORY = 1 << 31
QUARANTINE = re.compile(r'(?:[a-z0-9]+-)*quarantine-[0-9]{8}')
CHUNK = re.compile(r'[1-9][0-9]*,[0-9a-f]+(?:_[0-9]+)?')

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('the chunk check refuses redirects')

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

def fetch(url):
    request = urllib.request.Request(url, headers={'Accept': 'application/json'})
    try:
        with opener.open(request, timeout=30) as response:
            body = response.read(BODY_LIMIT + 1)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise
    if len(body) > BODY_LIMIT:
        raise RuntimeError('filer response too large')
    return json.loads(body)

def present(chunk):
    try:
        with opener.open(urllib.request.Request(VOLUME + '/' + chunk, method='HEAD'), timeout=30):
            return True
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return False
        raise

def address(path):
    return FILER + urllib.parse.quote(path)

def listing(path):
    cursor = ''
    while True:
        page = fetch(address(path) + '/?' + urllib.parse.urlencode({'limit': PAGE, 'lastFileName': cursor}))
        if page is None:
            if path == ROOT:
                raise RuntimeError(f'{ROOT} is not in the store')
            return
        if not isinstance(page, dict) or page.get('Path') != path or not isinstance(page.get('Entries'), (list, type(None))):
            raise RuntimeError(f'unexpected listing of {path}')
        for entry in page['Entries'] or []:
            name = entry.get('FullPath') if isinstance(entry, dict) else None
            if not isinstance(name, str) or not name.startswith(path + '/') or '/' in name[len(path) + 1:] or type(entry.get('Mode')) is not int:
                raise RuntimeError(f'unexpected entry in {path}')
            yield entry
        if page.get('ShouldDisplayLoadMore') is False:
            return
        following = page.get('LastFileName')
        if not isinstance(following, str) or following <= cursor:
            raise RuntimeError(f'listing of {path} does not advance')
        cursor = following

def chunks(entry):
    found = entry.get('chunks') or []
    if not isinstance(found, list):
        raise RuntimeError(f"unexpected chunk list in {entry['FullPath']}")
    for chunk in found:
        if not isinstance(chunk, dict) or not isinstance(chunk.get('file_id'), str) or not CHUNK.fullmatch(chunk['file_id']):
            raise RuntimeError(f"unexpected chunk id in {entry['FullPath']}")
    return found

def lost(entry):
    for look in range(LOOKS):
        gone = [chunk['file_id'] for chunk in chunks(entry) if not present(chunk['file_id'])]
        if not gone or look == LOOKS - 1:
            return entry, gone
        time.sleep(1)
        latest = fetch(address(entry['FullPath']) + '?metadata=true')
        if latest is None:
            return entry, []
        if not isinstance(latest, dict) or latest.get('FullPath') != entry['FullPath']:
            raise RuntimeError(f"unexpected metadata for {entry['FullPath']}")
        entry = latest

def check():
    counts = {'files': 0, 'chunks': 0, 'manifests': 0, 'quarantined': 0}
    missing = []
    pending = [ROOT]
    while pending:
        path = pending.pop()
        for entry in listing(path):
            name = entry['FullPath']
            if entry['Mode'] & DIRECTORY:
                if path == ROOT and QUARANTINE.fullmatch(name[len(ROOT) + 1:]):
                    counts['quarantined'] += 1
                else:
                    pending.append(name)
                continue
            counts['files'] += 1
            counts['chunks'] += len(chunks(entry))
            counts['manifests'] += sum(chunk.get('is_chunk_manifest') is True for chunk in chunks(entry))
            seen, gone = lost(entry)
            if gone:
                missing.append((name, gone, seen.get('FileSize'), seen.get('Mtime')))
    return counts, missing

def store_start():
    shown = subprocess.run(
        ['/usr/bin/systemctl', '--user', 'show', '--property=ActiveState,ExecMainStartTimestampMonotonic,InvocationID', '--', STORE_UNIT],
        capture_output=True, check=True, text=True, timeout=10).stdout
    fields = dict(line.split('=', 1) for line in shown.splitlines() if '=' in line)
    age = time.monotonic() - int(fields['ExecMainStartTimestampMonotonic']) / 1000000
    if fields['ActiveState'] != 'active' or not fields['InvocationID'] or age < 0:
        raise RuntimeError(f'{STORE_UNIT} is not running')
    return fields['InvocationID'], age

def record():
    return pathlib.Path.home() / '.local/state/storage-maintenance' / f'{STORE_UNIT}.chunk-check.json'

def due(start):
    try:
        last = json.loads(record().read_text())
        passed = last['passedAt']
        if last['start'] != start:
            return 'store start'
        return None if 0 <= time.time() - passed < WEEK_SECONDS else 'weekly'
    except FileNotFoundError:
        return 'no earlier pass'
    except (OSError, ValueError, KeyError, TypeError):
        return 'unreadable record'

def remember(start):
    path = record()
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        staged = path.with_suffix('.tmp')
        with staged.open('w') as file:
            file.write(json.dumps({'passedAt': time.time(), 'start': start}))
            file.flush()
            os.fsync(file.fileno())
        staged.replace(path)
    except OSError as error:
        print(f'WARNING: cannot record this pass, so the next tick checks again: {error}', file=sys.stderr, flush=True)

def main():
    if sys.argv[1:] not in ([], ['--now']):
        raise RuntimeError('expected no argument or --now')
    start, age = store_start()
    reason = 'asked' if sys.argv[1:] else due(start)
    if reason is None:
        print(json.dumps({'checked': False}), flush=True)
        return 0
    if age < SETTLE_SECONDS:
        time.sleep(SETTLE_SECONDS - age)
    record().unlink(missing_ok=True)
    counts, missing = check()
    print(json.dumps({'checked': True, 'reason': reason, **counts, 'missing': len(missing)}), flush=True)
    if counts['manifests']:
        print(f"WARNING: {counts['manifests']} chunk manifests are present, but the chunks they list were not checked", file=sys.stderr, flush=True)
    for name, gone, size, written in missing[:NAMED]:
        print(f"MISSING CHUNK in {name}: {', '.join(gone[:5])}{' and more' if len(gone) > 5 else ''} (file size {size}, written {written})", file=sys.stderr, flush=True)
    if len(missing) > NAMED:
        print(f'and {len(missing) - NAMED} more files with missing chunks', file=sys.stderr, flush=True)
    if missing:
        return 1
    remember(start)
    return 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print(json.dumps({'checked': False, 'error': f'{type(error).__name__}: {error}'}), flush=True)
        sys.exit(1)
`;

export const chunkCheckScript = (layout: InstanceLayout, bucket: string) =>
  `ROOT = ${JSON.stringify(`/buckets/${bucket}`)}\nFILER = 'http://127.0.0.1:${layout.ports.filer}'\nVOLUME = 'http://127.0.0.1:${layout.ports.volume}'\nSTORE_UNIT = ${JSON.stringify(layout.storeUnit)}\n${implementation}`;

export const chunkCheckUnit = (
  home: string,
  script: string,
  ready: readonly string[],
  layout: InstanceLayout
): UnitProps => ({
  enabled: false,
  home,
  name: chunkCheckService(layout),
  restartOn: ready,
  scope: "user",
  sections: [
    {
      lines: [
        ["Description", "Check that every stored file still has its data"],
        ["Requisite", layout.storeUnit],
        ["After", layout.storeUnit],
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
        ["TimeoutStartSec", "30min"],
        ["Restart", "no"],
      ],
      name: "Service",
    },
  ],
  started: false,
});

export const chunkCheckTimer = (
  home: string,
  ready: readonly string[],
  layout: InstanceLayout
): UnitProps => ({
  home,
  name: chunkCheckTimerName(layout),
  restartOn: ready,
  scope: "user",
  sections: [
    {
      lines: [
        [
          "Description",
          "Hourly look at whether the stored-file check is due, outside the backup window",
        ],
      ],
      name: "Unit",
    },
    {
      lines: [
        ["OnCalendar", "*-*-* 00,06..23:05:00 America/Los_Angeles"],
        ["Persistent", "false"],
        ["Unit", chunkCheckService(layout)],
      ],
      name: "Timer",
    },
    { lines: [["WantedBy", "default.target"]], name: "Install" },
  ],
});
