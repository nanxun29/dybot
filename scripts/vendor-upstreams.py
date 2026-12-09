"""Materialize complete pinned Git blobs; do not copy checkout filters or .git metadata."""
import argparse, hashlib, json, subprocess
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--cache', type=Path, required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent / 'vendor'
lock_path = root / 'upstreams.lock.json'
lock = json.loads(lock_path.read_text(encoding='utf-8'))
for upstream in lock['upstreams']:
    source = args.cache / upstream['directory']
    commit = subprocess.check_output(['git','-C',str(source),'rev-parse','HEAD'],text=True).strip()
    if commit != upstream['commit']: raise RuntimeError('Upstream commit differs from pin: '+upstream['directory'])
    entries = []
    raw = subprocess.check_output(['git','-C',str(source),'ls-tree','-r','-z','HEAD'])
    for entry in filter(None,raw.split(bytes([0]))):
        metadata, name = entry.split(bytes([9]),1)
        mode, kind, oid = metadata.decode().split(' ')
        if kind != 'blob': raise RuntimeError('Nested Git source requires explicit import')
        entries.append((mode,oid,name.decode('utf-8')))
    output = subprocess.check_output(['git','-C',str(source),'cat-file','--batch'],input=('\n'.join(oid for _,oid,_ in entries)+'\n').encode())
    offset = 0; files = []
    destination = root / upstream['directory']
    for mode,oid,name in entries:
        end = output.index(bytes([10]),offset)
        header = output[offset:end].decode().split(' ')
        size = int(header[2]); data = output[end+1:end+1+size]; offset=end+size+2
        if header[:2] != [oid,'blob'] or len(data) != size: raise RuntimeError('Invalid Git blob')
        target = destination / name
        if not target.resolve().is_relative_to(destination.resolve()): raise RuntimeError('Unsafe upstream filename')
        target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(data)
        files.append({'path':name,'mode':mode,'gitBlob':oid,'sha256':hashlib.sha256(data).hexdigest()})
    upstream['files']=files
    print(upstream['directory']+': '+str(len(files))+' complete Git blobs')
lock_path.write_text(json.dumps(lock,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
