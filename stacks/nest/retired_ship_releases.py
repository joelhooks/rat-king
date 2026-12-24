import argparse
import functools
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
from contextlib import contextmanager
from xml.parsers.expat import ExpatError


SHA = re.compile(r"[a-f0-9]{40}")
PROBE = re.compile(r"(?:zz-)?probe(?:-?[a-zA-Z0-9]+)?")
ATTEMPT = re.compile(r"attempt-(?:desk-)?[a-zA-Z0-9]{6}")
MARKER = ".metadata_never_index"
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
PINS = """
import { readFileSync } from 'node:fs';
import { pinnedShas } from './ship-prune.ts';
const { receipts, sha } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify([...pinnedShas(receipts, { attempt: '', sha })]));
"""


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def run(command, cwd, data=b""):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", GIT_NO_REPLACE_OBJECTS="1",
               GIT_NO_LAZY_FETCH="1", GIT_SSH_COMMAND="ssh -o BatchMode=yes")
    result = subprocess.run(command, input=data, capture_output=True, cwd=cwd, env=env, timeout=120)
    require(not result.returncode and not result.stderr,
            f"{command[0]} {command[1]} failed or warned (exit {result.returncode})")
    return result.stdout


def git(repo, *args, data=b""):
    return run(["git", *args], repo, data).decode().strip()


def identity(info):
    return [info.st_dev, info.st_ino]


def layout(root):
    require(root.is_absolute() and '..' not in root.parts and root.resolve(strict=True) == root,
            "use the physical absolute path, without symlinks")
    for part in (root, *root.parents):
        require(stat.S_ISDIR(part.lstat().st_mode), "symlink or non-directory in target")
    state = root.parent
    require(root.parts[-3:] == ('state', 'fleet', 'ship-releases'), "not the retired fleet path")
    ship = json.loads((state / 'stage.json').read_bytes())['ship']
    live = Path(ship['releases'])
    require(live.is_absolute(), "not an absolute live path")
    require(not live.is_relative_to(root) and not root.is_relative_to(live), 'overlaps live releases')
    live = live.resolve(strict=True)
    require(live.is_dir() and not live.is_relative_to(root) and not root.is_relative_to(live)
            and not live.samefile(root), "overlaps live releases")
    marker = (root / MARKER).lstat()
    require(stat.S_ISREG(marker.st_mode) and marker.st_size == 0, "missing fleet-ship index marker")
    for key, name in [('receipts', 'ship-receipts.jsonl'), ('checkpoint', 'ship-checkpoint.json')]:
        require(ship[key] == str(state / name), f"unexpected {key} location")
    source = Path(ship['source']).resolve(strict=True)
    require(source.is_dir() and not source.is_relative_to(root), "invalid ship source")
    return dict(root=str(root), directory=identity(root.stat()), marker=identity(marker),
                live=str(live), source=str(source), repository=ship['repository'])


def pins(state):
    receipts = []
    for line in (state / 'ship-receipts.jsonl').read_bytes().splitlines():
        row = json.loads(line)
        require(SHA.fullmatch(row['sha']) and row['result'] in
                ('success', 'failed', 'deferred', 'held', 'interrupted'), 'invalid receipt')
        receipts.append(dict(sha=row['sha'], result=row['result']))
    successful = {r['sha'] for r in receipts if r['result'] == 'success'}
    sha = json.loads((state / 'ship-checkpoint.json').read_bytes())['successful']
    require(len(successful) >= 2 and sha in successful, 'cannot establish live and rollback')
    data = json.dumps(dict(receipts=receipts, sha=sha)).encode()
    pinned = receipt_pins(data)
    require(len(pinned) >= 2 and sha in pinned and set(pinned) <= successful, 'invalid pins')
    return set(pinned), {r['sha'] for r in receipts}


@functools.lru_cache(maxsize=1)
def receipt_pins(data):
    return json.loads(run(['node', '--input-type=module', '-e', PINS], Path(__file__).parent, data))


def known_commits(source, objects):
    if not objects:
        return set()
    lines = git(source, 'cat-file', '--batch-check=%(objectname) %(objecttype)',
                data='\n'.join(sorted(objects)).encode()).splitlines()
    require(len(lines) == len(objects), 'incomplete object inventory')
    return {line.split()[0] for line in lines if line.endswith(' commit')}


def published(site):
    source = site['source']
    repo = re.escape(site['repository'])
    url = git(source, 'remote', 'get-url', 'origin')
    require(re.fullmatch(r'(?:git@github\.com:|https://github\.com/)' + repo + r'(?:\.git)?', url),
            'ship origin is not the configured GitHub repository')
    mirror = git(source, 'remote', 'get-url', 'walgit')
    require(re.fullmatch(r'https://[^/]+/' + repo + r'(?:\.git)?', mirror), 'unexpected walgit repository')
    tips = set()
    for remote in ('origin', 'walgit'):
        refs = git(source, 'ls-remote', remote).splitlines()
        require(refs and all(SHA.fullmatch(line.partition('\t')[0]) for line in refs),
                f'no verified refs on {remote}')
        tips.update(line.partition('\t')[0] for line in refs)
    heads = known_commits(source, tips)
    require(heads, 'remote commits unavailable in ship source')
    return set(git(source, 'rev-list', '--stdin', data='\n'.join(sorted(heads)).encode()).splitlines())


def checkout(path, pinned, site, item):
    require(stat.S_ISDIR((path / '.git').lstat().st_mode), 'not a standalone checkout')
    require(git(path, 'rev-parse', '--show-toplevel') == str(path), 'wrong worktree')
    head = git(path, 'rev-parse', '--verify', 'HEAD')
    require(head not in pinned, 'checkout is live or rollback')
    require(not SHA.fullmatch(path.name) or head == path.name, 'checkout SHA mismatch')
    status = git(path, '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z',
                 '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none')
    for row in status.split('\0'):
        if row:
            require(row.startswith('!! '), 'dirty or untracked files')
            require(any(part in ('node_modules', 'dist', 'build') for part in row[3:].split('/')[:-1]),
                    f'unexpected ignored path: {row[3:]!r}')
    require(all(row.startswith('H ') for row in git(path, 'ls-files', '-v', '-z').split('\0') if row),
            'hidden index changes possible')
    require(not any((path / '.git' / part).exists() for part in
                    ('worktrees', 'shallow', 'objects/info/alternates', 'info/grafts')), 'non-standalone Git history')
    require(git(path, 'fsck', '--full', '--no-dangling') == '', 'cannot verify Git objects')
    objects = git(path, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)')
    commits = {line.split()[0] for line in objects.splitlines() if line.endswith(' commit')}
    reachable = set(git(path, 'rev-list', '--all', '--reflog', 'HEAD').splitlines())
    require(head in reachable and reachable <= commits, 'incomplete local history')
    leftovers = commits - reachable
    retained = known_commits(site['source'], leftovers)
    item['unreachable'] = [dict(sha=sha, inSource=sha in retained) for sha in sorted(leftovers)]
    require(reachable <= published(site), 'commit or stash not proven on GitHub or walgit')


def locations(root, site):
    home = Path.home()
    return [home / 'Library/LaunchAgents', Path('/Library/LaunchAgents'), Path('/Library/LaunchDaemons'),
            home / '.local/bin', root.parents[2] / 'bin', Path(site['source']) / 'scripts',
            root.parent, Path(site['live'])]


def references(path, places):
    for place in places:
        launchd = place.name in ('LaunchAgents', 'LaunchDaemons')
        direct = place in (path.parent.parent, places[-1])
        for folder, dirs, files in place.walk(on_error=raise_error):
            if direct:
                dirs.clear()
            for name in files:
                file = folder / name
                if launchd and file.suffix != '.plist':
                    continue
                info = file.lstat()
                if stat.S_ISLNK(info.st_mode):
                    raw = Path(os.path.abspath(file.parent / file.readlink()))
                    target = file.resolve()
                    require(not raw.is_relative_to(path) and not target.is_relative_to(path), f'link: {file}')
                    try:
                        info = target.stat()
                    except FileNotFoundError:
                        require(not launchd, f'unreadable plist: {file}')
                        continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                if direct and not (info.st_mode & 0o111 or file.suffix in
                                   ('.sh', '.py', '.js', '.mjs', '.ts', '.plist', '.zsh')):
                    continue
                with file.open('rb') as stream:
                    first = stream.read(4096)
                    if file.suffix == '.plist':
                        raw_plist = first + stream.read()
                        try:
                            content = str(plistlib.loads(raw_plist))
                        except ExpatError:
                            content = raw_plist.decode('utf-8')
                    elif b'\0' in first:
                        continue
                    else:
                        content = (first + stream.read()).decode(errors='replace')
                normalized = content.casefold()
                require(path.name.casefold() not in normalized and
                        not re.search(r'ship-releases(?!/[a-z0-9])', normalized), f'reference: {file}')


def raise_error(error):
    raise error


def idle(path):
    listing = run(['lsof', '-nP', '-F0nDi'], Path.cwd())
    require(f'p{os.getpid()}\0'.encode() in listing and b'fcwd\0' in listing and b'\0n/' in listing,
            'incomplete lsof process list')
    prefix = str(path).casefold()
    opened = set()
    for record in listing.split(b'\0\n'):
        fields = {field[:1]: field[1:] for field in record.split(b'\0')}
        if b'D' in fields and b'i' in fields:
            opened.add((int(fields[b'D'], 16), int(fields[b'i'])))
        value = os.fsdecode(fields.get(b'n', b'')).casefold()
        require(value != prefix and not value.startswith(prefix + '/'), 'open file or working directory')
    return opened


@contextmanager
def directory(name, parent=None):
    fd = os.open(name, READ | os.O_DIRECTORY, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def snapshot(parent, name, device, tree):
    digest = hashlib.sha256()
    repos = []

    def visit(fd, leaf, relative):
        info = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        require(info.st_dev == device, 'nested mount')
        tree[relative] = stamp(info)
        digest.update(json.dumps([relative, tree[relative][:-1]]).encode())
        if leaf == '.git':
            repos.append(relative)
        if stat.S_ISDIR(info.st_mode):
            with directory(leaf, fd) as child:
                require(os.path.samestat(info, os.fstat(child)), 'directory replaced')
                size = sum(visit(child, n, relative + '/' + n) for n in sorted(os.listdir(child)))
        elif stat.S_ISLNK(info.st_mode):
            digest.update(os.fsencode(os.readlink(leaf, dir_fd=fd)))
            size = info.st_size
        else:
            require(stat.S_ISREG(info.st_mode), 'special file')
            file = os.open(leaf, READ, dir_fd=fd)
            with os.fdopen(file, 'rb') as stream:
                require(os.path.samestat(info, os.fstat(file)), 'file replaced')
                digest.update(hashlib.file_digest(stream, 'sha256').digest())
            size = info.st_size
        after = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        require(os.path.samestat(info, after) and info.st_ctime_ns == after.st_ctime_ns, 'changed during scan')
        return size

    return dict(bytes=visit(parent, name, name), digest=digest.hexdigest(), repositories=repos)


def walk_checked(fd, name, relative, tree, opened, unlinked=None, report=None):
    info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    expected = tree.get(relative)
    actual = stamp(info)
    require(expected and actual[:-1] == expected[:-1] and
            (actual == expected or (unlinked is not None and expected[:2] in unlinked)), 'changed during checks')
    require(expected[:2] not in opened, 'open file or working directory')
    if stat.S_ISDIR(info.st_mode):
        with directory(name, fd) as child:
            require(os.path.samestat(info, os.fstat(child)), 'directory replaced')
            for leaf in sorted(os.listdir(child), key=lambda entry: entry == '.git'):
                walk_checked(child, leaf, relative + '/' + leaf, tree, opened, unlinked, report)
        if unlinked is not None:
            require(os.path.samestat(info, os.stat(name, dir_fd=fd, follow_symlinks=False)), 'directory replaced')
            os.rmdir(name, dir_fd=fd)
            report['action'] = 'partial'
    elif unlinked is not None:
        os.unlink(name, dir_fd=fd)
        report['action'] = 'partial'
        if info.st_nlink > 1:
            unlinked.add(expected[:2])


def eligible(path, item, site, places):
    name = path.name
    pinned, seen = pins(path.parent.parent)
    stem = name.removesuffix('.install.log')
    require(stem not in pinned, 'live or rollback')
    if item['kind'] == 'file':
        require(stem != name and (SHA.fullmatch(stem) or PROBE.fullmatch(stem)), 'not an install log')
    elif item['repositories']:
        require(item['repositories'] == [name + '/.git'] and
                ((SHA.fullmatch(name) and name in seen) or PROBE.fullmatch(name)), 'unexpected checkout')
        checkout(path, pinned, site, item)
    elif ATTEMPT.fullmatch(name):
        files = {p.name for p in path.iterdir()}
        require('stage.json' in files and files <= {'stage.json', 'deploy.log', 'restart-events.jsonl',
                'restart-events.jsonl.memory'} and all(stat.S_ISREG(p.lstat().st_mode) for p in path.iterdir()),
                'unexpected attempt contents')
        attempt = json.loads((path / 'stage.json').read_bytes())
        require(attempt['ship']['releases'] == str(path.parent) and SHA.fullmatch(attempt['shipAttempt']['sha'])
                and attempt['shipAttempt']['sha'] not in pinned, 'unknown or pinned ship attempt')
    else:
        require(PROBE.fullmatch(name) and os.listdir(path) == ['rk'] and
                stat.S_ISDIR((path / 'rk').lstat().st_mode) and os.listdir(path / 'rk') == ['node_modules']
                and stat.S_ISDIR((path / 'rk/node_modules').lstat().st_mode), 'unknown directory')
    references(path, places)
    require(pins(path.parent.parent) == (pinned, seen), 'ship receipts changed')
    return idle(path), (pinned, seen)


def entry(root, fd, name, site, places, approved):
    path = root / name
    item = dict(name=name, action='keep', bytes=None)
    try:
        info = path.lstat()
        kind = 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else 'other'
        item.update(kind=kind, device=info.st_dev, inode=info.st_ino, modified_ns=info.st_mtime_ns,
                    bytes=info.st_size)
        require(kind != 'other' and path.resolve(strict=True) == path, 'symlink or non-regular entry')
        tree = {}
        item.update(snapshot(fd, name, site['directory'][0], tree))
        require(name != MARKER, 'fleet-ship marker for reruns')
        if approved is not None:
            prior = approved.get(name)
            require(prior and prior['action'] == 'remove', 'not approved')
            require(all(prior.get(k) == v for k, v in item.items() if k != 'action'), 'changed since review')
        opened, evidence = eligible(path, item, site, places)
        if approved is not None:
            require(prior.get('unreachable') == item.get('unreachable'), 'unreachable commit evidence changed')
        walk_checked(fd, name, name, tree, opened)
        require(layout(root) == site and os.path.samestat(info, path.lstat()), 'target replaced')
        if approved is None:
            item.update(action='remove', reason='unused retired ship artifact')
        else:
            require(pins(root.parent) == evidence, 'ship receipts changed before removal')
            opened = idle(path)
            require(opened.isdisjoint(value[:2] for value in tree.values()), 'open file or working directory')
            walk_checked(fd, name, name, tree, opened, unlinked=set(), report=item)
            item.update(action='removed', reason='approved and rechecked')
    except KeyboardInterrupt:
        print(item['action'], repr(name), 'interrupted', flush=True)
        raise
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError,
            plistlib.InvalidFileException, ExpatError) as error:
        item['reason'] = str(error) or type(error).__name__
    print(item['action'], repr(name), item['bytes'], item['reason'], flush=True)
    return item


def audit(root, manifest, sha256=None):
    site = layout(root)
    require(not manifest.resolve().is_relative_to(root), 'manifest belongs outside target')
    if sha256 is None and os.path.lexists(manifest):
        raise FileExistsError(f'manifest already exists: {manifest}')
    places = locations(root, site)
    scope = [str(p) for p in places]
    print('Search lsof and', *scope, '(last two top-level only)', flush=True)
    visibility = 'lsof covers only the invoking user. Check the target with sudo lsof before apply.'
    print(visibility, flush=True)
    header = dict(site=site, search=scope, processVisibility=visibility, uid=os.getuid())
    approved = None
    if sha256 is not None:
        data = manifest.read_bytes()
        require(hashlib.sha256(data).hexdigest() == sha256, 'wrong manifest SHA-256')
        previous = json.loads(data)
        require(all(previous[k] == v for k, v in header.items()), 'different target or search scope')
        approved = {i['name']: i for i in previous['entries']}
    with directory(root) as fd:
        require(identity(os.fstat(fd)) == site['directory'], 'target replaced')
        try:
            rows = [entry(root, fd, name, site, places, approved) for name in sorted(os.listdir(fd))]
        finally:
            if approved is not None:
                print('Remaining:', repr(sorted(os.listdir(fd))))
        if approved is None:
            data = json.dumps(dict(**header, entries=rows), indent=2).encode() + b'\n'
            with manifest.open('xb') as output:
                output.write(data)
            print('SHA-256:', hashlib.sha256(data).hexdigest())
    return rows


def main():
    parser = argparse.ArgumentParser(description='Review retired fleet releases. No removal without the reviewed file and its approved SHA-256.')
    parser.add_argument('target', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--manifest', type=Path, help='new dry-run file (default: ~/retired-ship-releases.json)')
    mode.add_argument('--apply', type=Path)
    parser.add_argument('--sha256')
    args = parser.parse_args()
    if (args.apply is None) != (args.sha256 is None):
        parser.error('--apply and --sha256 are required together')
    audit(args.target, args.manifest or args.apply or Path.home() / 'retired-ship-releases.json', args.sha256)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError) as failure:
        sys.exit(f'Refused: {failure}')
