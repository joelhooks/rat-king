export const mirrorHealth = String.raw`
import pathlib,subprocess,sys,time
root=pathlib.Path(sys.argv[1])
bucket=sys.argv[2]
subprocess.run(['systemctl','--user','is-active','--quiet','rat-king-cells-mirror.service'],check=True)
subprocess.run(['findmnt','-n','-t','cifs','--target',str(root)],check=True,stdout=subprocess.DEVNULL)
progress=root/('.progress-'+bucket)
def regular(path):
    return path.is_file() and not path.is_symlink()
if not regular(root/('.seeded-'+bucket)) or not regular(progress) or progress.stat().st_size>32:
    raise RuntimeError('Missing mirror evidence')
lag=int(time.time())-int(progress.read_text())
if lag<0:
    raise RuntimeError('Future mirror timestamp')
print(lag)
`;
