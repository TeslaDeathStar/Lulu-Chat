#!/usr/bin/python3
"""Provision a new immutable PTY runtime from trusted OS-installed binaries, without changing the original rootfs or installing packages."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import sysconfig
import tempfile

def trusted(path, directory=False):
    st=path.stat()
    if st.st_uid!=0 or st.st_mode & 0o022 or (not stat.S_ISDIR(st.st_mode) if directory else not stat.S_ISREG(st.st_mode)):
        raise RuntimeError('Not a trusted immutable OS path: '+str(path))
    return st

def mounts():
    import re
    for row in Path('/proc/self/mountinfo').read_text().splitlines():
        fields=row.split()
        if len(fields)>5:
            yield Path(re.sub(r'\\([0-7]{3})',lambda m:chr(int(m[1],8)),fields[4])), 'ro' in fields[5].split(',')

def within(root,other):
    return other==root or root in other.parents

def read_only(path):
    matches=sorted(((p,ro) for p,ro in mounts() if within(p,path)),key=lambda x:len(str(x[0])),reverse=True)
    return bool(matches and matches[0][1])

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--base',required=True,help='Existing administrator-provisioned immutable worker rootfs.')
    parser.add_argument('--parent',required=True,help='Trusted root-owned directory for a new, isolated sibling runtime.')
    args=parser.parse_args()
    if os.geteuid()!=0:
        raise RuntimeError('Root operator must provision and mount the new runtime; the Lulu service stays non-root.')
    base=Path(args.base).resolve(strict=True);parent=Path(args.parent).resolve(strict=True)
    if base==Path('/') or parent==Path('/') or within(base,parent):
        raise RuntimeError('Unsafe runtime paths.')
    trusted(base,True);trusted(parent,True)
    if not read_only(base) or any(p!=base and within(base,p) for p,_ in mounts()):
        raise RuntimeError('Existing worker rootfs must be mounted read-only and have no nested mounts.')
    # Fixed OS interpreter selection; no package installation, no arbitrary execution from caller.
    python=Path('/usr/bin/python3').resolve(strict=True)
    if python.parent!=Path('/usr/bin') or python.name!=f'python{sys.version_info.major}.{sys.version_info.minor}':
        raise RuntimeError('Run this script using the trusted /usr/bin/python3.')
    std=Path(sysconfig.get_path('stdlib'))
    if std.parent!=Path('/usr/lib') or std.name!=python.name:
        raise RuntimeError('Unsupported Python standard library layout.')
    trusted(std,True)
    bins=[Path('/bin/bash'),python,Path('/usr/bin/stty'),Path('/usr/bin/tty')]
    for f in bins:trusted(f)
    excluded={'site-packages','dist-packages','__pycache__'}
    extensions=[]
    for f in std.rglob('*'):
        if any(part in excluded for part in f.relative_to(std).parts):continue
        if f.is_symlink():continue
        if f.is_dir():trusted(f,True)
        elif f.is_file():
            trusted(f)
            if f.suffix=='.so':extensions.append(f)
        else:raise RuntimeError('Unexpected special file in Python runtime: '+str(f))
    paths=set(str(f) for f in bins)
    for f in bins+extensions:
        for line in subprocess.check_output(['/usr/bin/ldd',str(f)],text=True).splitlines():
            parts=line.split()
            if 'not found' in line:raise RuntimeError(line)
            if '=>' in parts and len(parts)>2 and parts[2].startswith('/'):paths.add(parts[2])
            elif parts and parts[0].startswith('/'):paths.add(parts[0])
    for raw in paths:trusted(Path(raw))
    dst=Path(tempfile.mkdtemp(prefix='worker-rootfs-pty-review.',dir=parent))
    os.chmod(dst,0o755)
    mounted=False
    try:
        subprocess.run(['/usr/bin/cp','-a',str(base)+'/.',str(dst)],check=True)
        dest_std=dst/str(std).lstrip('/')
        if dest_std.exists():raise RuntimeError('Python standard library already exists in base; review exact runtime manually.')
        shutil.copytree(std,dest_std,symlinks=True,ignore=shutil.ignore_patterns(*excluded))
        for raw in sorted(paths):
            f=Path(raw);target=dst/raw.lstrip('/');target.parent.mkdir(parents=True,exist_ok=True)
            if target.exists():
                if target.read_bytes()!=f.read_bytes():raise RuntimeError('Dependency differs from immutable base; no overwrite: '+raw)
            else:shutil.copy2(f,target,follow_symlinks=True)
        alias=dst/'usr/bin/python3'
        if alias.exists() or alias.is_symlink():raise RuntimeError('Python alias already exists in base; review manually.')
        alias.symlink_to(python.name)
        subprocess.run(['/usr/bin/mount','--bind',str(dst),str(dst)],check=True);mounted=True
        subprocess.run(['/usr/bin/mount','-o','remount,bind,ro,nosuid,nodev',str(dst)],check=True)
        if not read_only(dst):raise RuntimeError('New worker runtime is not mounted read-only.')
        trusted(dst,True)
        additions=[]
        for f in sorted(dst.rglob('*')):
            rel=f.relative_to(dst);old=base/rel
            if f.is_symlink():
                if not old.is_symlink() or os.readlink(old)!=os.readlink(f):
                    additions.append('SYMLINK '+str(rel)+' -> '+os.readlink(f))
            elif f.is_file() and (not old.is_file() or f.read_bytes()!=old.read_bytes()):
                additions.append(hashlib.sha256(f.read_bytes()).hexdigest()+'  '+str(rel))
        manifest=dst.with_name(dst.name+'.additions.sha256')
        fd=os.open(manifest,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o644)
        with os.fdopen(fd,'w') as handle:
            handle.write('\n'.join(additions)+'\n');handle.flush();os.fsync(handle.fileno())
        print(json.dumps({'runtimePath':str(dst),'manifest':str(manifest),'additionCount':len(additions),'readOnly':True,'gitPresent':(dst/'usr/bin/git').is_file()}))
    except BaseException:
        if mounted:subprocess.run(['/usr/bin/umount',str(dst)],check=False)
        print('Provisioning failed; retained unapproved copy for review: '+str(dst),file=sys.stderr)
        raise

if __name__=='__main__':
    main()
