export const publishPressureScript = String.raw`
# All probes run in the backup worker, never on the stopped path. Only fixed
# reason codes cross the logging boundary, not journal text or peer details.
PUBLISH_POLL = 10
PUBLISH_QUIET = 180

def publish_events(unit):
    group = subprocess.run(['systemctl', '--user', 'show', unit, '--property=ControlGroup', '--value'],
                           capture_output=True, text=True, check=True, timeout=2).stdout.strip()
    if not group.startswith('/') or '..' in pathlib.PurePosixPath(group).parts or not group.endswith('/' + unit):
        raise ValueError('Missing unit cgroup')
    root = pathlib.Path('/sys/fs/cgroup') / group.lstrip('/')
    events = dict(line.split() for line in (root / 'memory.events').read_text().splitlines())
    return root, [root.stat().st_ino, int(events['high']), int(events['max']), int(events['oom']), int(events['oom_kill'])]

def publish_errors():
    # celld coalesces failures, logging since_last at most once a second.
    # Overlap adjacent samples to cover probe latency and short scheduling gaps.
    result = subprocess.run(['journalctl', '--user', '--unit=rat-king-celld.service', '--no-pager',
                             '--quiet', '--output=cat', '--since=-20s', '--lines=8', '--case-sensitive=no',
                             r'--grep=http_connection_failures|timed out|\btimeouts?\b(?![=:]false)'],
                            capture_output=True, text=True, errors='replace', timeout=3)
    if result.returncode == 1 and not result.stdout and not result.stderr:
        return 0  # journalctl --grep found no matches
    result.check_returncode()
    errors = 0
    for line in result.stdout.splitlines():
        batch = re.search(r'\bsince_last[=: ]+(\d+)', line)
        errors += max(1, int(batch[1])) if batch else 1
    return errors

class PublishPressure:
    def __init__(self, staging):
        self.path = staging / 'publish-pressure.json'
        self.previous = json.loads(self.path.read_text()) if self.path.exists() else {}
        self.next_poll = 0
        self.degraded = False

    def sample(self):
        current = {}
        unavailable = False
        for name in ('celld', 'seaweedfs'):
            try:
                root, current[name] = publish_events('rat-king-' + name + '.service')
            except (OSError, KeyError, ValueError, subprocess.SubprocessError):
                unavailable = True
                continue
            # The shared slice can hit its hard cap before either service does.
            if name == 'celld':
                try:
                    local = dict(line.split() for line in (root.parent / 'memory.events.local').read_text().splitlines())
                    current['slice'] = [int(local['max']), int(local['oom'])]
                except (OSError, ValueError, KeyError):
                    pass
        # A reset (including a replaced service cgroup) breaks quiet too.
        pressure = next((name for name, value in current.items() if name in self.previous and self.previous[name] != value), None)
        self.previous.update(current)
        try:
            if publish_errors() >= 5:
                pressure = 'connections'
        except (OSError, ValueError, subprocess.SubprocessError):
            unavailable = True
        return pressure or ('unavailable' if unavailable else None)

    def wait(self, url):
        probe = ['curl', '--fail', '--silent', '--output', '/dev/null', '--max-time', '5',
                 '--write-out', '%{http_code}', '--url', url or 'http://127.0.0.1:18787/.well-known/celld/health']
        quiet_since = None
        last = time.monotonic()
        while True:
            try:
                response = subprocess.run(probe, capture_output=True, text=True, timeout=6)
                ready = response.returncode == 0 and response.stdout == '200'
            except (OSError, subprocess.SubprocessError):
                ready = False
            # The outer deadline interrupts this process, even if health never
            # answers. Persist each completed sample before the next sleep.
            quiet = self.sample() is None and ready
            self.save()
            now = time.monotonic()
            if not quiet:
                quiet_since = None
            elif quiet_since is None or now - last > 20:
                quiet_since = now
            elif now - quiet_since >= PUBLISH_QUIET:
                return
            last = now
            time.sleep(PUBLISH_POLL)

    def checkpoint(self):
        if time.monotonic() < self.next_poll:
            return
        while True:
            reason = self.sample()
            # Give a lost probe one retry, but don't turn missing telemetry into
            # a permanent stop. Any positive signal still takes precedence.
            retry = reason is not None and not (reason == 'unavailable' and self.degraded)
            self.degraded = reason == 'unavailable'
            if not retry:
                self.next_poll = time.monotonic() + PUBLISH_POLL
                return
            if operation == 'pack':
                self.previous['packPauses'] = self.previous.get('packPauses', 0) + 1
                self.save()
            print(f'BACKUP_PUBLISH_PAUSE step={operation} reason={reason} sleepMs={PUBLISH_POLL * 1000}', file=sys.stderr, flush=True)
            time.sleep(PUBLISH_POLL)

    def save(self):
        # Carry the last sample across bounded commands, including both gzip tests.
        pending = self.path.with_suffix('.pending')
        pending.unlink(missing_ok=True)
        with pending.open('x') as stream:
            json.dump(self.previous, stream)
        pending.replace(self.path)
`;
