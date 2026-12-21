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
def read(path):
    require(path.resolve()==path and path.is_file() and path.stat().st_uid==uid and path.stat().st_nlink==1,'unsafe unit file')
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
def weed_sample(row):
    group=row['ControlGroup']
    require(group.startswith('/') and '..' not in group and group.endswith('/rat-king-seaweedfs.service'),'unexpected storage cgroup')
    base=Path('/sys/fs/cgroup')/group.lstrip('/')
    def metric(file,key):
        return int(dict(line.split() for line in (base/file).read_text().splitlines())[key])
    sample={'anon':metric('memory.stat','anon'),'oom_kill':metric('memory.events','oom_kill')}
    require(sample['anon']<int(size(limits['seaweedfs']['memoryHigh']))*9//10,'storage anonymous memory near high mark')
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
def locked():
    before={unit:show(unit) for unit in spec}
    if not any('user.control/' in row.get('DropInPaths','') for row in before.values()):
        if not all(row.get('LoadState')=='loaded' for row in before.values()):
            return {'state':'not-installed'}
        if any(not (units/unit).is_file() or read(units/unit)!=render(read(units/unit),unit,*spec[unit][:2]) for unit in spec):
            return {'state':'no-controls'}
    files={}
    remove={}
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
        require(paths==set(directory.glob('*.conf')) and not any((home/'.config/systemd/user.control'/(unit+'.d')).glob('*.conf')),'unexpected control paths')
        for p in paths:
            raw=read(p)
            lines=[line.strip() for line in raw.decode().splitlines() if line.strip() and not line.lstrip().startswith(('#',';'))]
            section='[Slice]' if unit.endswith('.slice') else '[Service]'
            require(len(lines)==2 and lines[0]==section,'unexpected control contents')
            key,_,value=lines[1].partition('=')
            require(key in expected and p.name=='50-'+key+'.conf' and value in (expected[key],size(expected[key])),'unexpected control assignment')
            require(row[key]==size(expected.pop(key)),'unexpected effective control')
            remove[p]=raw
        require(not expected or (not paths and old==new),'incomplete runtime controls')
        if paths:
            prior={'rat-king.slice':(None,'15G'),'rat-king-celld.service':('6G','7G'),'rat-king-seaweedfs.service':('8G','9G')}
            require(old in (new,render(old,unit,*prior[unit])),'unexpected previous limits')
    weed='rat-king-seaweedfs.service'
    baseline=weed_sample(before[weed])
    require(not remove or len(remove)==5,'partial control set')
    if mode=='preview':
        return {'state':'preview','units':proof,'fragments':{p.name:new.decode() for p,(_,new) in files.items()}}
    if remove:
        for path,raw in remove.items():
            require(read(path)==raw and not os.path.lexists(str(path)+'.before-memory'),'control drift or previous backup')
        for path,(old,new) in files.items():
            require(read(path)==old,'fragment drift')
            if old!=new:
                replace(path,new)
        for path,raw in remove.items():
            require(read(path)==raw and not os.path.lexists(str(path)+'.before-memory'),'control drift or previous backup')
        for path in remove:
            os.link(path,str(path)+'.before-memory')
            path.unlink()
        ctl('daemon-reload')
    for unit,(high,maximum,_,_) in spec.items():
        row=show(unit)
        require(row['InvocationID']==before[unit]['InvocationID'] and row['ActiveState']=='active','unit restarted')
        require(not row['DropInPaths'] and row['NeedDaemonReload']=='no' and row['MemoryHigh']==size(high) and row['MemoryMax']==size(maximum),'effective memory mismatch')
        proof[unit].update(high=row['MemoryHigh'],maximum=row['MemoryMax'])
    sample=weed_sample(before[weed])
    require(sample['oom_kill']==baseline['oom_kill'],'storage oom_kill changed')
    return {'state':'applied' if remove else 'verified','units':proof,'storageBefore':baseline,'storageAfter':sample}
try:
    print(json.dumps({**transition(),'restarted':False,'followOn':'see FLEET_RELEASE_PLAN; a normal release may restart both services'}))
except Exception as error:
    print(json.dumps({'state':'refused','reason':str(error) if isinstance(error,RuntimeError) else type(error).__name__}))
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

    if (result.code !== 0 || receipt.state === "refused") {
      return yield* refuse(
        "Fleet memory transition refused; inspect the transition receipt"
      );
    }

    return receipt;
  }
);
