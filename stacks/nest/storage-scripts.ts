export const configureFsync = String.raw`
import fcntl,json,pathlib,re,subprocess,sys,time
weed,master,filer,bucket,setting=sys.argv[1:]
if not re.fullmatch(r'[a-z0-9][a-z0-9.-]*',bucket) or setting not in ('true','false'):
    raise ValueError('Invalid bucket rule')
prefix='/buckets/'+bucket+'/'
lock=pathlib.Path('bucket-fsync.lock').open('a')
fcntl.flock(lock,fcntl.LOCK_EX)
def shell(command):
    return subprocess.run([weed,'shell','-master='+master,'-filer='+filer],input=command+'\n',text=True,stdout=subprocess.PIPE,check=True,timeout=10).stdout
def read():
    rules=json.loads(shell('fs.configure')).get('locations',[])
    exact=[]
    for rule in rules:
        path=rule.get('locationPrefix','')
        if path==prefix:
            exact.append(rule)
        elif path.startswith(prefix) and not rule.get('fsync',False):
            raise RuntimeError('Conflicting child fsync policy')
        elif path and prefix.startswith(path) and rule.get('fsync') and setting=='false':
            raise RuntimeError('Inherited fsync prevents rollback')
    if len(exact)>1:
        raise RuntimeError('Duplicate bucket rule')
    return exact[0] if exact else None
for attempt in range(6):
    try:
        prior=read()
        break
    except (subprocess.SubprocessError,json.JSONDecodeError):
        if attempt==5:
            raise
        time.sleep(2)
def matches(rule):
    return rule is not None and rule.get('fsync',False)==(setting=='true')
if not matches(prior):
    if prior and any(prior.get(field) for field in ('collection','replication','ttl')):
        raise RuntimeError('Refusing to rewrite existing placement or TTL')
    shell('fs.configure -locationPrefix='+prefix+' -fsync='+setting+' -apply')
    for attempt in range(10):
        time.sleep(1)
        if matches(read()):
            break
    else:
        raise RuntimeError('Bucket fsync rule not persisted')
`;

export const mirrorRunner = String.raw`
import datetime,json,os,pathlib,re,selectors,shutil,subprocess,sys,tempfile,time
weed,filer,bucket,mode,source,target=sys.argv[1:]
if not re.fullmatch(r'[a-z0-9][a-z0-9.-]*',bucket) or mode not in ('seed','resume'):
    raise ValueError('Invalid mirror request')
nightly,root=map(pathlib.Path,(source,target))
for path in (nightly,root):
    if not path.is_absolute() or path.resolve(strict=True)!=path or not path.is_dir():
        raise ValueError('Canonical existing share required')
if root==nightly or root in nightly.parents or nightly in root.parents:
    raise ValueError('Mirror must be outside nightly publications')
def mounted(path):
    subprocess.run(['findmnt','-n','-t','cifs','--target',str(path)],check=True,stdout=subprocess.DEVNULL,timeout=5)
mounted(nightly)
mounted(root)
handle=os.open(root,os.O_DIRECTORY|os.O_NOFOLLOW)
os.dup2(handle,9)
pinned=pathlib.Path('/proc/self/fd/9')
def capacity():
    mounted(root)
    if not root.samefile(pinned):
        raise RuntimeError('Mirror mount changed')
    manifests=sorted((p for p in nightly.iterdir() if re.fullmatch(r'[0-9]{8}T[0-9]{6}\.[0-9]{6}Z-[0-9a-f]{32}',p.name) and not p.is_symlink() and (p/'manifest.json').is_file()),reverse=True)
    if not manifests:
        raise RuntimeError('Verify a nightly publication before mirroring')
    manifest=manifests[0]/'manifest.json'
    if manifest.is_symlink() or manifest.stat().st_size>16384:
        raise ValueError('Unsafe manifest')
    meta=json.loads(manifest.read_bytes())
    size=sum(meta['bytes'].values())
    if meta['format']==5:
        size+=sum(tree['bytes'] for tree in meta['trees'].values())
    if size<=0 or shutil.disk_usage(pinned).free<2*size+1024**3:
        raise RuntimeError('Mirror would consume nightly publication reserve')
capacity()
with tempfile.TemporaryDirectory(dir=pinned) as check:
    probe=pathlib.Path(check)/'did:web:Probe'
    probe.write_bytes(b'probe')
    renamed=probe.rename(probe.with_name('did:web:Read'))
    if renamed.read_bytes()!=b'probe' or renamed.name not in os.listdir(check) or renamed.with_name('did:web:read').exists():
        raise RuntimeError('Mirror needs exact colon and case handling')
dest=pinned/bucket
marker=pinned/('.seeded-'+bucket)
progress=pinned/('.progress-'+bucket)
if any(p.is_symlink() for p in (dest,marker,progress)):
    raise ValueError('Unsafe mirror destination')
seeded=marker.is_file() and dest.is_dir() and any(dest.iterdir())
if not seeded and mode=='resume':
    raise RuntimeError('Missing mirror; seed before resuming')
dest.mkdir(mode=0o700,exist_ok=True)
args=[weed,'filer.backup','-filer='+filer,'-filerPath=/buckets/'+bucket]
if not seeded:
    args.append('-initialSnapshot')
def record(path,value):
    with tempfile.NamedTemporaryFile(dir=pinned,delete=False) as tmp:
        tmp.write(str(value).encode())
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name,path)
with subprocess.Popen(args,pass_fds=(9,),stderr=subprocess.PIPE,env={**os.environ,'TZ':'UTC'}) as child:
    try:
        with selectors.DefaultSelector() as events:
            events.register(child.stderr,selectors.EVENT_READ)
            pending=b''
            deadline=time.monotonic()+30
            while True:
                if time.monotonic()>=deadline:
                    capacity()
                    deadline=time.monotonic()+30
                if not events.select(5):
                    continue
                chunk=os.read(child.stderr.fileno(),65536)
                if not chunk:
                    break
                sys.stderr.buffer.write(chunk)
                sys.stderr.buffer.flush()
                lines=(pending+chunk).split(b'\n')
                pending=lines.pop()[-4096:]
                for line in lines:
                    if b'initialSnapshot done; subscribing from ' in line:
                        record(marker,'complete')
                    match=re.search(rb'progressed to (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)',line)
                    if match:
                        stamp=datetime.datetime.fromisoformat(match[1].decode()).replace(tzinfo=datetime.timezone.utc)
                        record(progress,int(stamp.timestamp()))
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=10)
raise RuntimeError('Mirror stream ended')
`;
