import json,os,pathlib,subprocess,sys,tempfile
from unittest.mock import patch
from pathlib import Path

source,settings=sys.argv[1:]
with tempfile.TemporaryDirectory() as temp:
    home=Path(temp).resolve()
    os.environ['HOME']=str(home)
    units=home/'.config/systemd/user'
    units.mkdir(parents=True)
    script=source.replace("Path('/run/user')/str(uid)","home").replace("Path('/proc/meminfo')","home.joinpath('meminfo')")
    (home/'meminfo').write_text('MemTotal: 33554432 kB\n')
    script=script.replace("Path('/sys/fs/cgroup')","home")
    group=home/'rat-king-seaweedfs.service'
    group.mkdir()
    (group/'memory.stat').write_text('anon 2100000000\nfile 11400000000\n')
    (group/'memory.events').write_text('high 100\noom_kill 0\n')
    controls=home/'systemd/user.control'
    original={}
    calls=[]
    gib=1024**3
    for name,high,maximum,livehigh,livemax in [('rat-king.slice',None,15,None,28),('rat-king-celld.service',6,7,22,24),('rat-king-seaweedfs.service',8,9,12,14)]:
        section='[Slice]' if high is None else '[Service]'
        folder=controls/(name+'.d')
        folder.mkdir(parents=True)
        body=section+'\nCPUQuota=500%\nMemorySwapMax=0\n'
        for key,value,live in [('MemoryHigh',high,livehigh),('MemoryMax',maximum,livemax)]:
            if value:
                body+=f'{key}={value}G\n'
                (folder/('50-'+key+'.conf')).write_text(f'# managed\n{section}\n{key}={live*gib}\n')
        original[name]=body
        (units/name).write_text(body)
    def run(args,**kwargs):
        assert args[:2]==['systemctl','--user']
        if args[2]=='daemon-reload':
            (group/'memory.events').write_text('high 99999\noom_kill 0\n')
            calls.append(args[2])
            return subprocess.CompletedProcess(args,0,'')
        assert args[2]=='show'
        name=args[-1]
        fragment=units/name
        paths=list((controls/(name+'.d')).glob('*.conf'))
        row=dict(FragmentPath=str(fragment),MemoryHigh='infinity',ControlGroup='/rat-king-seaweedfs.service',ActiveState='active',DropInPaths=' '.join(map(str,paths)),InvocationID='a'*32,NeedDaemonReload='no',LoadState='loaded')
        for path in [fragment,*paths]:
            for line in path.read_text().splitlines():
                if line.startswith(('MemoryHigh=','MemoryMax=')):
                    k,v=line.split('=')
                    row[k]=str(int(v[:-1])*gib) if v.endswith('G') else v
        return subprocess.CompletedProcess(args,0,'\n'.join(k+'='+v for k,v in row.items()))
    def invoke(mode,fail=False):
        with patch('subprocess.run',run),patch('sys.argv',['transition',settings,str(home),mode]),patch('builtins.print') as output:
            try:
                exec(script,{})
            except SystemExit as error:
                assert fail and error.code==1
            receipt=json.loads(output.call_args.args[0])
            assert (receipt['state']=='refused')==fail,receipt
            return receipt
    preview=invoke('preview')
    assert preview['state']=='preview'
    unknown=controls/'rat-king.slice.d/50-CPUQuota.conf'
    unknown.write_text('[Slice]\nCPUQuota=50%\n')
    invoke('apply',True)
    assert not calls and all((units/name).read_text()==value for name,value in original.items())
    unknown.unlink()
    (group/'memory.stat').write_text('anon 9900000000\n')
    invoke('apply',True)
    assert not calls
    (group/'memory.stat').write_text('anon 2100000000\nfile 11400000000\n')
    assert invoke('apply')['state']=='applied'
    assert invoke('apply')['state']=='verified'
    samples=iter(['oom_kill 0\n','oom_kill 1\n'])
    original_read=Path.read_text
    def read(path):
        if path==group/'memory.events':
            return next(samples)
        return original_read(path)
    with patch.object(Path,'read_text',read):
        assert invoke('apply',True)['reason']=='storage oom_kill changed'
    assert calls==['daemon-reload']
    assert len(list(controls.rglob('*.before-memory')))==5
    for name in original:
        body=(units/name).read_text()
        assert body==preview['fragments'][name] and 'CPUQuota=500%' in body
