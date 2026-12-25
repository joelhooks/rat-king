import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { localExec } from "../src/local-exec.ts";

const fixture = String.raw`
import base64, contextlib, hashlib, io, json, os, pathlib, subprocess, sys, tarfile, tempfile
script = sys.argv[1].replace('fcntl.ioctl(dst.fileno(), FICLONE, src.fileno())', 'raise OSError("reflink unavailable")')
layouts = json.loads(sys.argv[2])
assert script != sys.argv[1]
def write_layout(path, layout):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('wb') as stream:
        offset = 0
        for hole, data in layout['segments']:
            offset += hole
            stream.seek(offset)
            payload = base64.b64decode(data)
            stream.write(payload)
            offset += len(payload)
        stream.truncate(offset + layout['tail'])
def allocated(path):
    return path.stat().st_blocks * 512
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, backup = root/'data', root/'backup'
    data.mkdir(); backup.mkdir()
    for name in ['celld', 'seaweedfs']:
        (data/name).mkdir()
    subprocess.run = lambda argv, **kwargs: subprocess.CompletedProcess(argv, 0, 'ActiveState=inactive\nResult=success\n', '')
    keys = ['celld/c' + str(index) + '/db.sqlite' for index in range(len(layouts))]
    def run(action, *args):
        sys.argv = ['backup', action, str(data), str(backup), *args, *(['1490'] if action == 'precopy' else [])]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            exec(script, {})
        return out.getvalue().strip()
    for key, (before, after) in zip(keys, layouts):
        write_layout(data/key, before)
    staging = pathlib.Path(run('stage'))
    run('precopy', str(staging))
    for key, (before, after) in zip(keys, layouts):
        write_layout(data/key, after)
    reads = []
    pread = os.pread
    def measure(*args):
        chunk = pread(*args)
        reads.append(len(chunk))
        return chunk
    try:
        os.pread = measure
        report = run('snapshot', str(staging))
    finally:
        os.pread = pread
    measured = json.loads(report.split(' ', 1)[1])['timing']
    assert measured['copiedBytes'] == sum(reads)
    bands = measured['copyProfile']['bands']
    assert all(key.startswith('celld.replaced.') for key in bands)
    assert sum(row['bytes'] for row in bands.values()) == sum(reads)
    assert sum(row['files'] for row in bands.values()) == len(keys)
    assert measured['fallbackFiles'] == len(keys)
    entries = json.loads((staging/'entries.json').read_text())
    for key in keys:
        source, staged = data/key, staging/key
        assert staged.read_bytes() == source.read_bytes(), key
        if allocated(source) + (1 << 20) < source.stat().st_size:
            assert allocated(staged) < source.stat().st_size, (key, allocated(staged), source.stat().st_size)
        assert entries[key][4] is None, entries[key]
    run('pack', str(staging))
    sealed = json.loads((staging/'entries.json').read_text())
    assert not (staging/'entries.sealed').exists()
    assert sealed.keys() == entries.keys()
    assert all(value is None or value[4] is not None for value in sealed.values()), sealed
    with tarfile.open(staging/'mailbox.tar.gz') as archive:
        for key in keys:
            archived = archive.extractfile(key).read()
            assert archived == (data/key).read_bytes(), key
            assert sealed[key][4] == hashlib.sha256(archived).hexdigest(), key
    print('SPARSE_PASSED')
`;

const Segment = Schema.Tuple([
  Schema.Int.check(Schema.isBetween({ maximum: 3_145_728, minimum: 0 })),
  Schema.Uint8Array.check(Schema.isMaxLength(5000)),
]);

const Layout = Schema.Struct({
  segments: Schema.Array(Segment).check(Schema.isMaxLength(5)),
  tail: Schema.Int.check(Schema.isBetween({ maximum: 3_145_728, minimum: 0 })),
});

const encode = (layout: typeof Layout.Type) => ({
  segments: layout.segments.map(([hole, data]) => [
    hole,
    Buffer.from(data).toString("base64"),
  ]),
  tail: layout.tail,
});

it.effect.prop(
  "stopped copies of sparse files stay byte-identical, keep holes unallocated, and are sealed into the archive and the on-disk inventory after restart",
  {
    layouts: Arbitrary.schema(
      Schema.Array(Schema.Tuple([Layout, Layout])).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(3)
      )
    ),
  },
  ({ layouts }) =>
    Effect.gen(function* sparse() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-c",
        fixture,
        backupScript,
        JSON.stringify(
          layouts.map(([before, after]) => [encode(before), encode(after)])
        ),
      ]);

      expect(result.stdout.trim()).toBe("SPARSE_PASSED");
      expect(result.code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);
