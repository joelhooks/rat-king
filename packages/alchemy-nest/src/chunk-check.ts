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

DAY_SECONDS = 86400
WEEK_SECONDS = 7 * DAY_SECONDS
SETTLE_SECONDS = 300
PAGE = 200
BODY_LIMIT = 32 * 1024 * 1024
LOOKS = 3
RETRY_SECONDS = 2
NAMED = 50
DIRECTORY = 1 << 31
QUARANTINE = re.compile(r'(?:[a-z0-9]+-)*quarantine-[0-9]{8}')
CHUNK = re.compile(r'[1-9][0-9]*,[0-9a-f]+(?:_[0-9]+)?')

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('the chunk check refuses redirects')

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

state = {}
unreadable = set()
unchecked = set()

def send(url, method):
    request = urllib.request.Request(url, headers={'Accept': 'application/json'}, method=method)
    for last in (False, True):
        try:
            with opener.open(request, timeout=30) as response:
                return 200, response.read(BODY_LIMIT + 1)
        except urllib.error.HTTPError as error:
            return error.code, b''
        except TimeoutError as error:
            if method == 'HEAD':
                return 504, b''
            if last:
                raise RuntimeError(f'{method} {urllib.parse.urlsplit(url).path}: {error}') from error
        except OSError as error:
            if last:
                raise RuntimeError(f'{method} {urllib.parse.urlsplit(url).path}: {error}') from error
        time.sleep(RETRY_SECONDS)

def fetch(url):
    code, body = send(url, 'GET')
    if code == 404:
        return None
    if code != 200:
        raise RuntimeError(f'GET {urllib.parse.urlsplit(url).path} answered {code}')
    if len(body) > BODY_LIMIT:
        raise RuntimeError('filer response too large')
    return json.loads(body)

def whole(chunk):
    if chunk in unreadable:
        return False
    volume = chunk.split(',')[0]
    if volume in state['errors']:
        unchecked.add(chunk)
        return True
    code, _ = send(VOLUME + '/' + chunk, 'HEAD')
    if code >= 500:
        unreadable.add(chunk)
        state['errors'][volume] = {'at': time.time(), 'chunk': chunk}
        save()
    elif code not in (200, 404):
        raise RuntimeError(f'HEAD {chunk} answered {code}')
    return code == 200

def address(path):
    return FILER + urllib.parse.quote(path)

def metadata(path):
    entry = fetch(address(path) + '?metadata=true')
    if entry is not None and (not isinstance(entry, dict) or entry.get('FullPath') != path):
        raise RuntimeError(f'unexpected metadata for {path}')
    return entry

def listing(path, unlisted):
    cursor, looks = '', 0
    while True:
        page = fetch(address(path) + '/?' + urllib.parse.urlencode({'limit': PAGE, 'lastFileName': cursor}))
        if page is None:
            if metadata(path) is None:
                if path == ROOT:
                    raise RuntimeError(f'{ROOT} is not in the store')
                return
            looks += 1
            if looks == LOOKS:
                unlisted.append(path)
                return
            time.sleep(1)
            continue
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

def damaged(entry):
    for look in range(LOOKS):
        bad = [chunk['file_id'] for chunk in chunks(entry) if not whole(chunk['file_id'])]
        if not bad or look == LOOKS - 1:
            return entry, bad
        time.sleep(1)
        latest = metadata(entry['FullPath'])
        if latest is None:
            return entry, []
        entry = latest

def check():
    counts = {'files': 0, 'chunks': 0, 'manifests': 0, 'quarantined': 0}
    found, unlisted = [], []
    pending = [ROOT]
    while pending:
        path = pending.pop()
        for entry in listing(path, unlisted):
            name = entry['FullPath']
            folder = entry['Mode'] & DIRECTORY
            if folder and path == ROOT and QUARANTINE.fullmatch(name[len(ROOT) + 1:]):
                counts['quarantined'] += 1
                continue
            if folder:
                pending.append(name)
                if not chunks(entry):
                    continue
            counts['files'] += 1
            counts['chunks'] += len(chunks(entry))
            counts['manifests'] += sum(chunk.get('is_chunk_manifest') is True for chunk in chunks(entry))
            seen, bad = damaged(entry)
            for problem, ids in (('MISSING', [chunk for chunk in bad if chunk not in unreadable]), ('UNREADABLE', [chunk for chunk in bad if chunk in unreadable])):
                if ids:
                    found.append((problem, name, ids, seen.get('FileSize'), seen.get('Mtime')))
    return counts, found, unlisted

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

def load():
    try:
        saved = json.loads(record().read_text())
    except (OSError, ValueError):
        return {}
    return saved if isinstance(saved, dict) else {}

def save():
    path = record()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    staged = path.with_suffix('.tmp')
    with staged.open('w') as file:
        file.write(json.dumps(state))
        file.flush()
        os.fsync(file.fileno())
    staged.replace(path)

def within(moment, seconds):
    return type(moment) in (int, float) and 0 <= time.time() - moment < seconds

def due(saved, start):
    if saved.get('passedAt') is None:
        return 'no earlier pass'
    if saved.get('start') != start:
        return 'store start'
    return None if within(saved['passedAt'], WEEK_SECONDS) else 'weekly'

def held(saved, start):
    errors = saved.get('errors')
    if saved.get('start') != start or not isinstance(errors, dict):
        return {}
    return {volume: error for volume, error in errors.items()
            if isinstance(error, dict) and isinstance(error.get('chunk'), str) and within(error.get('at'), DAY_SECONDS)}

def main():
    if sys.argv[1:] not in ([], ['--now']):
        raise RuntimeError('expected no argument or --now')
    start, age = store_start()
    saved = load()
    reason = 'asked' if sys.argv[1:] else due(saved, start)
    if reason is None:
        print(json.dumps({'checked': False}), flush=True)
        return 0
    if age < SETTLE_SECONDS:
        time.sleep(SETTLE_SECONDS - age)
    state.update({'start': start, 'errors': held(saved, start)})
    unreadable.update(error['chunk'] for error in state['errors'].values())
    save()
    counts, found, unlisted = check()
    totals = {problem.lower(): sum(kind == problem for kind, *_ in found) for problem in ('MISSING', 'UNREADABLE')}
    print(json.dumps({'checked': True, 'reason': reason, **counts, **totals, 'unlisted': len(unlisted), 'unchecked': len(unchecked)}), flush=True)
    if counts['manifests']:
        print(f"WARNING: {counts['manifests']} chunk manifests are present, but the chunks they list were not checked", file=sys.stderr, flush=True)
    problems = [f"{problem} CHUNK in {name}: {', '.join(ids[:5])}{' and more' if len(ids) > 5 else ''} (file size {size}, written {written})" for problem, name, ids, size, written in found]
    problems += [f'UNLISTED FOLDER {path}: it exists, but the filer cannot list it, so its files were not all checked' for path in unlisted]
    for problem in problems[:NAMED]:
        print(problem, file=sys.stderr, flush=True)
    if len(problems) > NAMED:
        print(f'and {len(problems) - NAMED} more', file=sys.stderr, flush=True)
    if unchecked:
        print(f"NOT CHECKED: {len(unchecked)} more chunks in volumes {', '.join(sorted(state['errors']))}, because a volume that gave an error is not read again for a day, or until the store restarts", file=sys.stderr, flush=True)
    if problems or unchecked:
        return 1
    state['passedAt'] = time.time()
    try:
        save()
    except OSError as error:
        print(f'WARNING: cannot record this pass, so the next tick checks again: {error}', file=sys.stderr, flush=True)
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
