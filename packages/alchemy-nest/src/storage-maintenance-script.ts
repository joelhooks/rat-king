export const maintenancePrelude = String.raw`import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

`;

export const maintenanceImplementation = String.raw`DAYS = 2
SLOT_FLOOR = 64
SLOT_CRITICAL = 16
WRITABLE_MINIMUM = 4
FRESH_START_SECONDS = 60
READY_WAIT_SECONDS = 30
READY_POLL_SECONDS = 1
UNREADY_START_LIMIT = 3
START_ORDER_SECONDS = 300

def slot_floor(maximum):
    return min(SLOT_FLOOR, max(2, maximum // 8))

def slot_critical(maximum):
    return min(SLOT_CRITICAL, max(1, maximum // 32))
GROW_COUNT = 8

class StoreNotReady(RuntimeError):
    pass

class FilerNotReady(StoreNotReady):
    pass

class StoreStarting(Exception):
    pass

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('storage diagnostic/retention refuses redirects')

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

def request(url, method='GET'):
    req = urllib.request.Request(url, method=method, headers={'Accept': 'application/json'})
    with opener.open(req, timeout=30) as response:
        body = response.read(8 * 1024 * 1024 + 1)
        if len(body) > 8 * 1024 * 1024:
            raise RuntimeError('storage response too large')
        result = json.loads(body) if body else {}
        if result.get('error'):
            raise RuntimeError('storage request failed: ' + str(result['error']))
        return result

def reach(call, url, refused=StoreNotReady):
    try:
        return call(url)
    except urllib.error.URLError as error:
        if isinstance(error.reason, ConnectionRefusedError):
            raise refused(str(error)) from error
        raise

def store_start():
    try:
        shown = subprocess.run(
            ['/usr/bin/systemctl', '--user', 'show', '--property=ActiveState,ExecMainStartTimestampMonotonic,NRestarts', '--', STORE_UNIT],
            capture_output=True, check=True, text=True, timeout=10).stdout
        fields = dict(line.split('=', 1) for line in shown.splitlines() if '=' in line)
        started, restarts = int(fields['ExecMainStartTimestampMonotonic']), int(fields['NRestarts'])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return None
    age = time.monotonic() - started / 1000000
    if fields.get('ActiveState') != 'active' or started <= 0 or age < 0:
        return None
    return age, restarts, started

def logged_order(started, invocation):
    try:
        log = subprocess.run(
            ['/usr/bin/journalctl', '--user', '--quiet', '--no-pager', '--output=cat', f'--since=@{started}', f'--until=@{started + START_ORDER_SECONDS}',
             '--grep=Start Seaweed (volume server|Filer) ', f'_SYSTEMD_INVOCATION_ID={invocation}'],
            capture_output=True, check=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError, ValueError):
        return []
    return re.findall('Start Seaweed (volume server|Filer) ', log)

def socket_order(started):
    try:
        made = {part: os.lstat(path).st_mtime_ns - started * 1000000000 for part, path in SOCKETS.items()}
    except OSError:
        return []
    if len(set(made.values())) != 2 or not all(0 <= at <= START_ORDER_SECONDS * 1000000000 for at in made.values()):
        return []
    return sorted(made, key=made.get)

def start_order():
    found = {'startOrder': 'unknown', 'storeStartedAt': None}
    try:
        shown = subprocess.run(
            ['/usr/bin/systemctl', '--user', 'show', '--timestamp=unix', '--property=ActiveState,ExecMainStartTimestamp,InvocationID', '--', STORE_UNIT],
            capture_output=True, check=True, text=True, timeout=3).stdout
        fields = dict(line.split('=', 1) for line in shown.splitlines() if '=' in line)
        started, invocation = int(fields['ExecMainStartTimestamp'].removeprefix('@')), fields['InvocationID']
        found['storeStartedAt'] = datetime.datetime.fromtimestamp(started, datetime.timezone.utc).isoformat()
        if fields['ActiveState'] != 'active' or not re.fullmatch('[0-9a-f]{32}', invocation):
            return found
        parts = logged_order(started, invocation)
        if len(parts) < 2:
            parts = socket_order(started)
        found['startOrder'] = {('volume server', 'Filer'): 'right', ('Filer', 'volume server'): 'wrong'}.get(tuple(parts), 'unknown')
    except (OSError, OverflowError, subprocess.SubprocessError, ValueError, KeyError):
        pass
    return found

def unready_record():
    return pathlib.Path.home() / '.local/state/storage-maintenance' / f'{STORE_UNIT}.{sys.argv[1]}.json'

def record_unready_start(started):
    path = unready_record()
    try:
        starts = json.loads(path.read_text())
    except FileNotFoundError:
        starts = []
    except ValueError:
        starts = [0]
    if not isinstance(starts, list):
        starts = [0]
    starts = [start for start in starts if start != started][1 - UNREADY_START_LIMIT:] + [started]
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    staged = path.with_suffix('.tmp')
    with staged.open('w') as file:
        file.write(json.dumps(starts))
        file.flush()
        os.fsync(file.fileno())
    staged.replace(path)
    return len(starts)

def forget_unready_starts():
    try:
        unready_record().unlink(missing_ok=True)
    except OSError as error:
        print(f'WARNING: cannot clear the unready store record: {error}', file=sys.stderr, flush=True)

def when_ready(work, call=request):
    deadline = None
    while True:
        try:
            if deadline is not None:
                diagnostic(call)
                time.sleep(READY_POLL_SECONDS)
            return work()
        except StoreNotReady as error:
            start = store_start() if deadline is None or time.monotonic() >= deadline else None
            if deadline is None:
                if start is None or start[0] >= FRESH_START_SECONDS:
                    raise
                unready = record_unready_start(start[2])
                if unready >= UNREADY_START_LIMIT:
                    raise RuntimeError(f'store not ready across its last {unready} starts: {error}') from error
                deadline = time.monotonic() + READY_WAIT_SECONDS
            elif time.monotonic() >= deadline:
                if isinstance(error, FilerNotReady) or start is None or start[1] > 0:
                    raise
                unready = record_unready_start(start[2])
                if unready > 1:
                    raise RuntimeError(f'store not ready across its last {unready} starts: {error}') from error
                raise StoreStarting(f'store just started ({start[0]:.0f}s ago) and is not ready after waiting {READY_WAIT_SECONDS}s; will try at the next tick')
            time.sleep(READY_POLL_SECONDS)

def retention(call=request, now=None):
    today = (now or datetime.datetime.now(datetime.timezone.utc)).date()
    cutoff = today - datetime.timedelta(days=DAYS)
    cursor = ''
    targets = []
    # Bound work and refuse incomplete or non-advancing listings before deleting.
    for _ in range(100):
        query = urllib.parse.urlencode({'limit': 1000, 'lastFileName': cursor})
        try:
            url = FILER + ROOT + '/?' + query
            page = call(url) if cursor else reach(call, url, FilerNotReady)
        except urllib.error.HTTPError as error:
            if error.code == 404 and not cursor:
                return 0
            raise
        if page.get('Path') != ROOT or not isinstance(page.get('Entries'), (list, type(None))):
            raise RuntimeError('unexpected metadata log listing')
        for entry in page['Entries'] or []:
            path = entry.get('FullPath', '')
            if not isinstance(path, str) or not re.fullmatch(re.escape(ROOT) + r'/[0-9]{4}-[0-9]{2}-[0-9]{2}', path):
                continue
            mode = entry.get('Mode', 0)
            if not isinstance(mode, int) or not mode & (1 << 31):
                continue
            try:
                date = datetime.date.fromisoformat(path[len(ROOT) + 1:])
            except ValueError:
                continue
            if date < cutoff:
                targets.append(path)
        if page.get('ShouldDisplayLoadMore') is False:
            break
        next_cursor = page.get('LastFileName')
        if not isinstance(next_cursor, str) or next_cursor <= cursor:
            raise RuntimeError('non-advancing metadata log listing')
        cursor = next_cursor
    else:
        raise RuntimeError('metadata log listing exceeded page budget')
    for path in sorted(set(targets)):
        call(FILER + path + '?recursive=true', 'DELETE')
    return len(set(targets))

def default_volume_count(call):
    status = call(MASTER + '/vol/status')
    if not isinstance(status, dict) or not isinstance(status.get('Version'), str) or not isinstance(status.get('Volumes'), dict):
        raise RuntimeError('invalid volume status')
    maximum, free = status['Volumes'].get('Max'), status['Volumes'].get('Free')
    if type(maximum) is not int or type(free) is not int or maximum <= 0 or free < 0 or free > maximum:
        raise RuntimeError('invalid volume slot counters')
    centers = status['Volumes'].get('DataCenters')
    if not isinstance(centers, dict):
        raise RuntimeError('invalid volume data centers')
    volumes = set()
    for racks in centers.values():
        if not isinstance(racks, dict):
            raise RuntimeError('invalid volume racks')
        for nodes in racks.values():
            if not isinstance(nodes, dict):
                raise RuntimeError('invalid volume nodes')
            for entries in nodes.values():
                if not isinstance(entries, list):
                    raise RuntimeError('invalid volume entries')
                for volume in entries:
                    if not isinstance(volume, dict) or type(volume.get('Id')) is not int or volume['Id'] <= 0 or not isinstance(volume.get('Collection'), str):
                        raise RuntimeError('invalid volume identity')
                    replica, ttl = volume.get('ReplicaPlacement'), volume.get('Ttl')
                    if not isinstance(replica, dict) or set(replica) - {'node', 'rack', 'dc'} or any(type(value) is not int or value < 0 or value > 9 for value in replica.values()):
                        raise RuntimeError('invalid volume replication')
                    if 100 * replica.get('dc', 0) + 10 * replica.get('rack', 0) + replica.get('node', 0) > 255:
                        raise RuntimeError('invalid volume replication encoding')
                    if not isinstance(ttl, dict) or set(ttl) != {'Count', 'Unit'} or type(ttl['Count']) is not int or not 0 <= ttl['Count'] <= 255 or type(ttl['Unit']) is not int or not 0 <= ttl['Unit'] <= 6:
                        raise RuntimeError('invalid volume ttl')
                    if volume['Collection'] == '' and not any(replica.values()) and (ttl['Count'] == 0 or ttl['Unit'] == 0):
                        volumes.add(volume['Id'])
    return len(volumes)

def diagnostic(call=request):
    topo = reach(call, MASTER + '/dir/status')['Topology']
    free, maximum = topo['Free'], topo['Max']
    if type(free) is int and type(maximum) is int and free == 0 and maximum == 0:
        raise StoreNotReady('invalid storage slot counters')
    if type(free) is not int or type(maximum) is not int or maximum <= 0 or free < 0 or free > maximum:
        raise RuntimeError('invalid storage slot counters')
    layouts = topo['Layouts']
    if layouts is None:
        layouts = []
    if not isinstance(layouts, list):
        raise RuntimeError('invalid storage layouts')
    writable = set()
    for layout in layouts:
        if not isinstance(layout, dict) or any(not isinstance(layout.get(key), str) for key in ('collection', 'replication', 'ttl')) or (layout.get('writables') is not None and not isinstance(layout.get('writables'), list)):
            raise RuntimeError('invalid storage layout')
        # Match the metadata log's default collection / replication / no TTL.
        if layout['collection'] == '' and layout['replication'] == '000' and layout['ttl'] == '':
            for volume in layout['writables'] or []:
                if type(volume) is not int or volume <= 0:
                    raise RuntimeError('invalid writable volume id')
                writable.add(volume)
    default_volume_count(call)
    return {'freeVolumeSlots': free, 'maxVolumeSlots': maximum,
            'defaultCollectionWritableVolumes': len(writable),
            'alarm': free <= slot_floor(maximum) or (not writable and free < slot_critical(maximum)),
            'observedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}

def grow(call=request):
    before = when_ready(lambda: diagnostic(call), call)
    floor = slot_floor(before['maxVolumeSlots'])
    if before['freeVolumeSlots'] <= floor or before['defaultCollectionWritableVolumes'] >= WRITABLE_MINIMUM:
        return {'grew': 0, 'before': before, 'after': before}
    wanted = min(GROW_COUNT, before['freeVolumeSlots'] - floor)
    result = call(MASTER + '/vol/grow?count=' + str(wanted) + '&replication=000', 'POST')
    count = result.get('count') if isinstance(result, dict) and set(result) == {'count'} else None
    if type(count) is not int or count < 1 or count > wanted:
        raise RuntimeError('unexpected volume grow response')
    return {'grew': count, 'before': before, 'after': diagnostic(call)}

def warn_slot_floor(free, maximum, floor, suffix=''):
    print(f'WARNING: storage free-volume slots {free} of {maximum} at or below {floor}; shortfall {floor + 1 - free}{suffix}', file=sys.stderr, flush=True)

def main():
    if sys.argv[1:] not in (['retain'], ['diagnose'], ['grow']):
        raise RuntimeError('expected retain, diagnose or grow')
    if sys.argv[1] == 'grow':
        receipt = grow()
        forget_unready_starts()
        print(json.dumps(receipt), flush=True)
        free, maximum = receipt['before']['freeVolumeSlots'], receipt['before']['maxVolumeSlots']
        floor = slot_floor(maximum)
        if free <= floor:
            warn_slot_floor(free, maximum, floor, '; skipping growth')
        return 0
    if sys.argv[1] == 'retain':
        print(json.dumps({'deletedLogDays': when_ready(retention), 'retentionDays': DAYS}), flush=True)
    signal = when_ready(diagnostic) if sys.argv[1] == 'retain' else {**diagnostic(), **start_order()}
    if sys.argv[1] == 'retain':
        forget_unready_starts()
    print(json.dumps(signal), flush=True)
    free, maximum = signal['freeVolumeSlots'], signal['maxVolumeSlots']
    floor = slot_floor(maximum)
    if free <= floor:
        if sys.argv[1] == 'retain':
            warn_slot_floor(free, maximum, floor)
            return 0
        print('storage free-volume slots at or below threshold ' + str(floor), file=sys.stderr, flush=True)
    elif not signal['defaultCollectionWritableVolumes']:
        print('no writable default-collection volume yet; will grow on first write', file=sys.stderr, flush=True)
    return 1 if signal['alarm'] else 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except StoreStarting as notice:
        print(str(notice), file=sys.stderr, flush=True)
        sys.exit(0)
    except Exception as error:
        print(json.dumps({'alarm': True, 'diagnosticUnavailable': True, 'error': str(error)}), flush=True)
        sys.exit(1)
`;

export const legacyMaintenanceScript = (
  master: number,
  filer: number,
  volumeGrpc: number
) =>
  `${maintenancePrelude}ROOT = '/topics/.system/log'\nMASTER = 'http://127.0.0.1:${master}'\nFILER = 'http://127.0.0.1:${filer}'\nSTORE_UNIT = 'rat-king-seaweedfs.service'\nSOCKETS = {'volume server': '/tmp/seaweedfs-volume-grpc-${volumeGrpc}.sock', 'Filer': '/tmp/seaweedfs-filer-${filer}.sock'}\n${maintenanceImplementation}`;

export const storageMaintenanceScript = legacyMaintenanceScript(
  19_333,
  18_888,
  28_081
);
