import { Effect, FileSystem, Schema } from "effect";

import { refuse } from "../../packages/alchemy-nest/src/files.ts";
import type { Interface } from "../../packages/alchemy-nest/src/host-shell.ts";
import { MemoryReceipt } from "./ship-config.ts";
import { fleetMemoryLimits } from "./stop-memory.ts";

export const transitionScript = String.raw`
import fcntl,hashlib,json,os,re,subprocess,sys,tempfile
from pathlib import Path
limits=json.loads(sys.argv[1])
home=Path(sys.argv[2])
mode=sys.argv[3]
uid=os.getuid()
runtime=Path('/run/user')/str(uid)
units=home/'.config/systemd/user'
controls=runtime/'systemd/user.control'
gib=1024**3
spec={
    'rat-king.slice':(None,limits['slice'],None,'28G'),
    'rat-king-seaweedfs.service':(limits['seaweedfs']['memoryHigh'],limits['seaweedfs']['memoryMax'],'12G','14G'),
    'rat-king-celld.service':(limits['celld']['memoryHigh'],limits['celld']['memoryMax'],'22G','24G')
}
def require(ok,reason):
    if not ok:
        raise RuntimeError(reason)
def size(value):
    return 'infinity' if value is None else str(int(value[:-1])*gib)
def ctl(*args):
    return subprocess.run(['systemctl','--user',*args],check=True,capture_output=True,text=True,timeout=20).stdout
def show(unit):
    fields='LoadState,ActiveState,FragmentPath,InvocationID,DropInPaths,MemoryHigh,MemoryMax,ControlGroup,NeedDaemonReload'
    return dict(line.split('=',1) for line in ctl('show','--all','--property='+fields,unit).splitlines())
def read(path,links=1):
    require(path.resolve()==path and path.is_file() and path.stat().st_uid==uid and path.stat().st_nlink==links,'unsafe unit file')
    return path.read_bytes()
def render(raw,unit,high,maximum):
    section='Slice' if unit.endswith('.slice') else 'Service'
    body=raw.decode()
    require(body.count('['+section+']')==1 and 'MemorySwapMax=0\n' in body,'unexpected managed fragment')
    changes={'MemoryMax':maximum}
    if high:
        changes['MemoryHigh']=high
    seen=set()
    output=[]
    active=False
    for line in body.splitlines(keepends=True):
        if line.startswith('['):
            active=line.strip()=='['+section+']'
        if re.match(r'\s*Memory(High|Max)\s*=',line):
            key,_,value=line.partition('=')
            require(active and key in changes and key not in seen and re.fullmatch(r'[0-9]+G\n',value),'unexpected memory directive')
            seen.add(key)
            line=key+'='+changes[key]+'\n'
        output.append(line)
    require(seen==set(changes),'missing memory directive')
    return ''.join(output).encode()
def replace(path,data):
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        os.fchmod(f.fileno(),path.stat().st_mode & 0o777)
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name,path)
def digest(data):
    return hashlib.sha256(data).hexdigest()
def usage(row,unit):
    group=row['ControlGroup']
    require(group.startswith('/') and '..' not in group and group.endswith('/'+unit),'unexpected service cgroup')
    base=Path('/sys/fs/cgroup')/group.lstrip('/')
    def metric(file,key):
        return int(dict(line.split() for line in (base/file).read_text().splitlines())[key])
    sample={'anon':metric('memory.stat','anon'),'oom_kill':metric('memory.events','oom_kill')}
    require(sample['anon']*10<int(size(spec[unit][0]))*9,unit+' anonymous memory near high mark')
    return sample
def transition():
    require(mode in ('preview','apply') and home==Path.home(),'unexpected target')
    require(next(line.split()[1:] for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemTotal:'))==[str(limits['guestMiB']*1024),'kB'],'guest size mismatch')
    lock=os.open(runtime,os.O_RDONLY|os.O_DIRECTORY)
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        return locked()
    finally:
        os.close(lock)
journal=runtime/'rat-king-memory-transition.json'
def checkpoint(data):
    with tempfile.NamedTemporaryFile(dir=runtime,delete=False) as f:
        f.write(json.dumps(data).encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name,journal)
def locked():
    saved=json.loads(read(journal)) if os.path.lexists(journal) else {}
    pending=saved.get('state')=='partial'
    before={unit:show(unit) for unit in spec}
    live=any('user.control/' in row.get('DropInPaths','') for row in before.values())
    if not pending and not live:
        if not all(row.get('LoadState')=='loaded' for row in before.values()):
            return {'state':'not-installed'}
        if any(not (units/unit).is_file() or read(units/unit)!=render(read(units/unit),unit,*spec[unit][:2]) for unit in spec):
            return {'state':'no-controls'}
    weed='rat-king-seaweedfs.service'
    celld='rat-king-celld.service'
    changed={unit for unit,row in before.items() if row.get('DropInPaths')}
    weed_only=saved.get('weedOnly',False) if pending else live and changed=={weed}
    if weed_only and not pending:
        require(saved.get('state')=='applied','missing previous transition')
        for unit,(high,maximum,_,_) in spec.items():
            prior=saved['units'][unit]
            pair=('10G','12G') if unit==weed else (high,maximum)
            require((prior['high'],prior['maximum'])==tuple(map(size,pair)),'unexpected prior memory receipt')
    suffix='.before-weed-headroom' if weed_only else '.before-memory'
    files={}
    remove={}
    originals={}
    active=live or pending
    proof={}
    for unit,(high,maximum,oldhigh,oldmax) in spec.items():
        row=before[unit]
        path=units/unit
        require(row['FragmentPath']==str(path) and row['ActiveState']=='active' and re.fullmatch('[0-9a-f]{32}',row['InvocationID']),'unexpected managed unit')
        old=read(path)
        new=render(old,unit,high,maximum)
        files[path]=(old,new)
        proof[unit]={'before':digest(old),'after':digest(new),'invocation':row['InvocationID']}
        expected={'MemoryMax':oldmax}
        if oldhigh:
            expected['MemoryHigh']=oldhigh
        directory=controls/(unit+'.d')
        paths={Path(p) for p in row['DropInPaths'].split()}
        allowed={directory/('50-'+key+'.conf') for key in expected}
        present=set(directory.glob('*.conf'))
        require(present<=paths<=allowed and not any((home/'.config/systemd/user.control'/(unit+'.d')).glob('*.conf')),'unexpected control paths')
        if weed_only:
            if not pending:
                previous=render(old,unit,'10G','12G') if unit==weed else old
                require(digest(previous)==saved['units'][unit]['after'],'prior fragment drift')
            if unit!=weed:
                require(not paths and old==new,'non-storage drift')
                require(row['MemoryHigh']==size(high) and row['MemoryMax']==size(maximum),'non-storage limits changed')
                continue
            require(old in (new,render(old,unit,'10G','12G')),'unexpected storage limits')
            if not pending:
                require(paths==present==allowed,'missing storage control')
        for p in allowed if active else ():
            twin=Path(str(p)+suffix)
            copied=os.path.lexists(twin)
            require(not copied or pending,'unexpected previous backup')
            require(p in present or copied,'missing control and backup')
            linked=copied and p in present
            if linked:
                require(twin.resolve()==twin and twin.samefile(p),'different control backup')
            raw=read(p if p in present else twin,2 if linked else 1)
            originals[str(p)]=digest(raw)
            if pending:
                require(saved['controls'].get(str(p))==digest(raw),'control bytes changed')
            lines=[line.strip() for line in raw.decode().splitlines() if line.strip() and not line.lstrip().startswith(('#',';'))]
            section='[Slice]' if unit.endswith('.slice') else '[Service]'
            require(len(lines)==2 and lines[0]==section,'unexpected control contents')
            key,_,value=lines[1].partition('=')
            require(key in expected and p.name=='50-'+key+'.conf' and value in (expected[key],size(expected[key])),'unexpected control assignment')
            wanted=expected[key] if p in paths else (high if key=='MemoryHigh' else maximum)
            require(row[key]==size(wanted),'unexpected effective control')
            if p in present:
                remove[p]=(raw,linked)
        if active and not weed_only:
            prior={'rat-king.slice':(None,'15G'),'rat-king-celld.service':('6G','7G'),'rat-king-seaweedfs.service':('8G','9G')}
            require(old in (new,render(old,unit,*prior[unit])),'unexpected previous limits')
    baseline={unit:usage(before[unit],unit) for unit in (celld,weed)}
    if pending:
        require(all(proof[u]['invocation']==saved['units'][u]['invocation'] and proof[u]['after']==saved['units'][u]['after'] and files[units/u][0]==files[units/u][1] for u in spec),'interrupted transition drift')
        require(all(baseline[u]['oom_kill']==saved['samples'][u]['oom_kill'] for u in baseline),'oom_kill since interruption')
        baseline=saved['samples']
        proof=saved['units']
    if active:
        require(len(originals)==(2 if weed_only else 5),'partial control set')
    if mode=='preview':
        return {'state':'preview','units':proof,'fragments':{p.name:new.decode() for p,(_,new) in files.items()}}
    if active:
        for path,(old,new) in files.items():
            require(read(path)==old,'fragment drift')
            if old!=new:
                replace(path,new)
        if not pending:
            checkpoint({'state':'partial','weedOnly':weed_only,'controls':originals,'units':proof,'samples':baseline})
        for path,(raw,linked) in remove.items():
            require(read(path,2 if linked else 1)==raw,'control drift')
            if not linked:
                os.link(path,str(path)+suffix)
            path.unlink()
        if remove or live or any(row['NeedDaemonReload']!='no' for row in before.values()):
            ctl('daemon-reload')
    for unit,(high,maximum,_,_) in spec.items():
        row=show(unit)
        require(row['InvocationID']==before[unit]['InvocationID'] and row['ActiveState']=='active','unit restarted')
        require(not row['DropInPaths'] and row['NeedDaemonReload']=='no' and row['MemoryHigh']==size(high) and row['MemoryMax']==size(maximum),'effective memory mismatch')
        proof[unit].update(high=row['MemoryHigh'],maximum=row['MemoryMax'])
    samples={unit:usage(before[unit],unit) for unit in (celld,weed)}
    for unit in samples:
        require(samples[unit]['oom_kill']==baseline[unit]['oom_kill'],unit+' oom_kill changed')
    result={'state':'applied' if active else 'verified','units':proof,'storageBefore':baseline[weed],'storageAfter':samples[weed],'celldBefore':baseline[celld],'celldAfter':samples[celld],'resumed':pending}
    if active:
        checkpoint(result)
    return result
try:
    print(json.dumps({**transition(),'restarted':False,'followOn':'see FLEET_RELEASE_PLAN; a normal release may restart both services'}))
except Exception as error:
    try:
        partial=journal.is_file() and json.loads(read(journal)).get('state')=='partial'
    except (ValueError,OSError,RuntimeError):
        partial=True
    print(json.dumps({'state':'partial' if partial else 'refused','reason':str(error) if isinstance(error,RuntimeError) else type(error).__name__}))
    sys.exit(1)
`;

export const recordMemory = Effect.fn("Ship.recordMemory")(
  function* recordMemory(events: string, receipt: typeof MemoryReceipt.Type) {
    const fs = yield* FileSystem.FileSystem;

    yield* fs.writeFileString(
      `${events}.memory`,
      yield* Schema.encodeEffect(Schema.fromJsonString(MemoryReceipt))(receipt),
      { mode: 0o600 }
    );
  }
);

export const transitionMemory = Effect.fn("Nest.transitionMemory")(
  function* transitionMemory(
    shell: Pick<Interface, "exec">,
    home: string,
    events: string
  ) {
    yield* recordMemory(events, {
      reason: "Transition started; inspect guest journal before retry",
      state: "partial",
    });

    const result = yield* shell.exec([
      "/usr/bin/python3",
      "-c",
      transitionScript,
      JSON.stringify(fleetMemoryLimits),
      home,
      "apply",
    ]);

    const receipt = yield* Schema.decodeEffect(
      Schema.fromJsonString(MemoryReceipt)
    )(result.stdout);

    yield* recordMemory(events, receipt);
    yield* Effect.log("FLEET_MEMORY_TRANSITION", receipt);

    if (
      result.code !== 0 ||
      receipt.state === "refused" ||
      receipt.state === "partial"
    ) {
      return yield* refuse(
        "Fleet memory transition refused; inspect the transition receipt"
      );
    }

    return receipt;
  }
);
