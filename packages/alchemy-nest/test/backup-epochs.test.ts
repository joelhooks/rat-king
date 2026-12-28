import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { localExec } from "../src/local-exec.ts";

const exercise = String.raw`
import contextlib, io, json, os, pathlib, subprocess, sys, tempfile, tarfile, traceback
sys.excepthook = lambda *args: traceback.print_exception(*args, file=sys.stdout)
program, step = sys.argv[1], int(sys.argv[2])
compiled = compile(program,'backup','exec')
flags = ['--mailbox-epochs']
def command(argv, **kwargs):
    if argv[0] == 'findmnt': return subprocess.CompletedProcess(argv,0,str(backup)+'\n','')
    if argv[0] == 'sync': return subprocess.CompletedProcess(argv,0)
    return subprocess.CompletedProcess(argv,0,'ActiveState=inactive\nResult=success\n','')
subprocess.run = command

def run(action, *args, opts=flags, script=compiled):
    sys.argv = ['backup', action, str(data), str(backup), *map(str,args), *opts]
    out = io.StringIO()
    warnings = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(warnings):
        try: exec(script,{})
        except RuntimeError:
            if mode in ('many','low-stop','double-big'): assert warnings.getvalue().strip()=='BACKUP_EPOCHS_BUDGET'
            if mode in ('crashed','missing-marker'): assert warnings.getvalue().strip()=='BACKUP_EPOCHS_FAILED'
            raise
        if action=='precopy' and mode=='failed': assert warnings.getvalue().strip()=='BACKUP_EPOCHS_FULL reason=none-eligible'
    return out.getvalue().strip()

def epoch(n): return parent/('e'+str(n))
def create(n):
    path=epoch(n)
    segment=path/'.db.sqlite-litestream/ltx/0'
    segment.mkdir(parents=True)
    (segment/'0000000000000001-0000000000000002.ltx').write_bytes(bytes([step]))
    for suffix in ('','-shm','-journal','-wal'):
        (path/('db.sqlite'+suffix)).write_bytes(str(n).encode())

def model(omit):
    return {str(p.relative_to(data)):p.read_bytes() if p.is_file() else None
            for root in (data/'celld', data/'seaweedfs') for p in [root,*root.rglob('*')]
            if all(path != p and path not in p.parents for path in [*(epoch(n) for n in omit), *extras])}

def preflight(omit,opts):
    result=json.loads(run('preflight',opts=opts).split(' ',1)[1])
    assert result['celld'].pop('omitEpochs',False) == bool(omit)
    policy=result['celld'].pop('epochPolicy',None)
    if opts: assert policy==('selected' if omit else 'requested' if mode=='forced' else 'selection-failed' if mode=='clean' else 'none-eligible')
    result['celld'].pop('unclearMailboxes',None)
    result['celld'].pop('temporaryEpochs',None)
    result['celld'].pop('vanishedMailboxes',None)
    assert set(result)=={'celld','seaweedfs'}
    for root in ('celld','seaweedfs'):
        entries=[v for k,v in model(omit).items() if k.startswith(root+'/')]
        assert result[root]==dict(files=sum(v!=None for v in entries),directories=entries.count(None),bytes=sum(len(v or b'') for v in entries))

def verify(omit,manifest):
    expected=model(omit)
    assert set(json.loads((stage/manifest).read_text()))==set(expected)
    assert {str(p.relative_to(stage)):p.read_bytes() if p.is_file() else None for root in (stage/'celld',stage/'seaweedfs') for p in [root,*root.rglob('*')]}==expected

optional_errors={'io':"OSError(errno.EIO,'read')",'quota':"OSError(errno.EDQUOT,'quota')",'raced':"RuntimeError('Missing data directory')",'denied':"PermissionError('read')"}
handoffs=[*optional_errors,'rename','double','double-big','insured','changed','no-room','no-time','lost-reserve','full-disk']
for mode in [*handoffs,'restart-before','restart-after','twice','stop-evicted','stop-tmp','low-live','low-stop','temp','many','crashed','forced','advance','retreat','missing-marker','corrupt-prior','unrecognized','clean','failed','evicted','overflow','empty-db','other-target','deadline']:
    with tempfile.TemporaryDirectory() as tmp:
        data=pathlib.Path(tmp).resolve();backup=data/'share';backup.mkdir()
        parent=data/'celld'/('Mailbox:'+'a'*64)/'ltx'
        a,b,c,d=1,1+step,11+step,100+step
        for n in (b,c,a): create(n)
        epoch(d+1).mkdir()
        for folder in (data/'celld'/('Issuer:'+'b'*64),data/'celld'/('AuthTokens:'+'c'*64),data/'seaweedfs'):
            for n in (a,b,c):
                path=folder/'ltx'/('e'+str(n));path.mkdir(parents=True)
                (path/'db.sqlite').write_bytes(b'keep')
        extras=[]
        if mode in ('many','unrecognized'):
            for idx in range(10 if mode=='many' else 1):
                other=data/'celld'/('Mailbox:'+format(idx,'064x'))/'ltx'
                for n in (1,2,3):
                    path=other/('e'+str(n));path.mkdir(parents=True)
                    (path/'db.sqlite').write_bytes(b'keep')
                extras.append(other/'e1')
        if mode=='forced': os.environ['RAT_KING_BACKUP_FULL']='1'
        else: os.environ.pop('RAT_KING_BACKUP_FULL',None)
        if mode=='temp':
            create(d)
            (epoch(b)/'.db.sqlite-litestream/ltx/0/0000000000000001-0000000000000002.ltx.tmp').write_bytes(b'temp')
        if mode=='clean': (data/'celld/.clean-reload.json').write_text('{}')
        if mode=='evicted': (epoch(a)/'db.evicted').write_bytes(b'keep')
        if mode=='overflow': epoch(2**64).mkdir()
        if mode=='empty-db': (epoch(c)/'db.sqlite').write_bytes(b'')
        opts=[] if mode=='other-target' else flags
        omit=[] if mode in ('forced','clean','evicted','overflow','empty-db','other-target') else [a]
        if mode in ('double','double-big'):
            create(d)
            omit=[a,b]
        if mode=='restart-before':
            # Before restart b is second. Opening d moves b to third before the live look.
            create(d)
            omit=[a,b]
        if mode in [*handoffs,'restart-before','restart-after','twice']:
            for file in parent.rglob('*'):
                if file.is_file(): os.utime(file,(1,1))
        preflight(omit,opts)
        stage=pathlib.Path(run('stage',opts=[]))
        if mode=='failed':
            (epoch(a)/'db.hibernated').write_bytes(b'keep');omit=[]
        low=program.replace('free = shutil.disk_usage(root).free', 'free = 0')
        if mode=='low-live':
            (data/'celld/.clean-reload.json').write_text('{}')
            try: run('precopy',stage,120,opts=opts,script=low)
            except RuntimeError as error: assert 'Not enough local space' in str(error)
            else: raise AssertionError('precopy did not check fallback space')
            assert not (stage/'seaweedfs').exists()
            continue
        room='0' if mode=='no-room' else '10**12'
        live=program.replace('shutil.disk_usage(data).free < floor',room+' < floor')
        if mode in optional_errors:
            live=live.replace("scan_tree(source, folder / 'tree'", "raise "+optional_errors[mode]+";scan_tree(source, folder / 'tree'")
        if mode=='full-disk': live=live.replace("scan_tree(source, folder / 'tree'", "raise OSError(errno.ENOSPC,'full');scan_tree(source, folder / 'tree'")
        output=run('precopy',stage,120 if mode=='no-time' else 5400,opts=opts,script=live)
        verify(omit,'precopy.json')
        if mode in handoffs:
            if mode in optional_errors: assert 'reason=error generations=0' in output
            elif mode in ('no-room','full-disk'):
                assert 'reason=space generations=0' in output
            elif mode=='no-time': assert 'reason=time generations=0' in output
            else: assert 'reason=complete generations=1' in output
            if mode=='lost-reserve': next((stage/'insurance').glob('*/tree/db.sqlite')).unlink()
            (epoch(c)/'db.sqlite').unlink()
            if mode in ('double','double-big'): (epoch(d)/'db.sqlite').unlink()
            if mode=='double-big':
                with (epoch(a)/'db.sqlite').open('wb') as f: f.truncate(10000000000)
            if mode=='changed': (epoch(a)/'db.sqlite').write_bytes(b'changed')
            omit=[]
        if mode=='restart-before':
            (epoch(d)/'db.sqlite').unlink()
            omit=[a]
        if mode in ('restart-after','twice'):
            # Open a new epoch after live, either idle already or released once in this window.
            if mode=='twice':
                (epoch(c)/'db.sqlite').unlink()
                omit=[]
            create(d+2)
            (epoch(d+2)/'db.sqlite').unlink()
        if mode in ('stop-evicted','stop-tmp'):
            create(d)
            (epoch(c)/'db.sqlite').rename(epoch(c)/('db.evicted' if mode=='stop-evicted' else 'db.sqlite.tmp'))
            (epoch(a)/'db.sqlite-wal').write_bytes(b'late')
            omit=[]
        if mode=='failed': (epoch(a)/'db.hibernated').unlink()
        if mode=='advance': create(d)
        if mode=='retreat': (epoch(c)/'db.sqlite').unlink();omit=[]
        if mode=='missing-marker': (stage/'epoch-selection.json').unlink();omit=[]
        if mode=='corrupt-prior': (stage/'precopy.json').write_text('[');create(d)
        if mode=='low-stop':
            (epoch(a)/'extra').write_text('keep')
            (data/'seaweedfs/not-copied').write_bytes(b'late')
            try: run('snapshot',stage,script=low)
            except RuntimeError as error: assert 'Not enough local space' in str(error)
            else: raise AssertionError('snapshot did not check fallback space')
            assert not (stage/'seaweedfs/not-copied').exists()
            continue
        if mode=='unrecognized': (epoch(a)/'extra').write_text('keep');omit=[]
        if mode=='many':
            for path in extras:
                with (path/'unknown').open('wb') as f: f.truncate(1000000000)
        if mode in ('deadline','crashed','many','double-big','missing-marker'):
            fault={'deadline':'snapshot_timeout()', 'crashed':'raise OSError'}.get(mode, 'pass')
            expired=program.replace('omitted, unclear, protected, vanished = mailbox_epochs(data /',fault+'; omitted, unclear, protected, vanished = mailbox_epochs(data /')
            (data/'seaweedfs/not-copied').write_bytes(b'late')
            try: run('snapshot',stage,script=expired)
            except RuntimeError as error: assert ('stop budget' if mode=='deadline' else 'safe time' if mode in ('many','double-big') else 'selection failed') in str(error)
            else: raise AssertionError('unsafe snapshot continued')
            assert not (stage/'seaweedfs/not-copied').exists()
            assert not (stage/'snapshot.json').exists()
            continue
        before=model([])
        stopped=program.replace('source.rename(target)',"raise OSError(errno.EIO,'rename')") if mode=='rename' else compiled
        report=json.loads(run('snapshot',stage,opts=opts,script=stopped).split(' ',1)[1])
        assert report['timing']['omittedEpochs']==len(omit)+len(extras),mode
        if mode=='temp': assert report['timing']['temporaryEpochs']==1
        if mode in handoffs:
            metrics=report['timing']
            cold=sum(p.stat().st_size for p in epoch(a).rglob('*') if p.is_file())
            covered=mode in ('double','insured','changed')
            assert metrics['fallbackBytes']==(cold if not covered or mode=='double' else 7 if mode=='changed' else 0),metrics
            assert (metrics['insuredBytes']>0)==covered
        if mode in ('restart-before','twice'):
            assert report['timing']['insuredBytes']>0 and report['timing']['fallbackBytes']==0
        if mode=='restart-after':
            assert report['timing']['fallbackEntries']==0 and report['timing']['insuredBytes']==0
        if mode=='advance': assert any((stage/'insurance').glob('*/tree/db.sqlite'))
        if mode in ('unrecognized','stop-evicted','stop-tmp'):
            assert report['timing']['unclearMailboxes']==1 and report['timing']['fallbackBytes']>0
        verify(omit,'entries.json')
        run('pack',stage,opts=[])
        with tarfile.open(stage/'mailbox.tar.gz') as archive:
            assert {m.name:archive.extractfile(m).read() if m.isfile() else None for m in archive}==model(omit)
        assert model([])==before
print('matched')
`;

it.effect.prop(
  "the stopped archive follows actual database generations across churn, keeps unclear mailboxes and refuses unsafe fallback before copying",
  {
    step: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 }))
    ),
  },
  ({ step }) =>
    Effect.gen(function* epochs() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-c",
        exercise,
        backupScript,
        String(step),
      ]);

      expect(result.code, result.stdout).toBe(0);

      expect(result.stdout.trim()).toBe("matched");
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 } }
);
