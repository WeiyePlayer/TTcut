#!/usr/bin/env python3
"""Build and stage the Electron application's native helpers and their closed runtime."""
from pathlib import Path
import subprocess, shutil, json, hashlib, re, os
ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / 'macos'
STAGE = ROOT / '.runtime/macos'
# Reject stale FP32 assets before replacing the staged runtime.
ball_metadata = json.loads((NATIVE / 'Resources/Models/compiled/BlurBall.mlmodelc/metadata.json').read_text())
if len(ball_metadata) != 1 or 'Float16' not in ball_metadata[0].get('computePrecision', ''):
 raise RuntimeError('BlurBall must be converted and compiled as FP16; see macos/ELECTRON.md')
# Fast mode ships FP32 only: FP16 moved rally boundaries on real videos.
FAST_CHECKPOINT = '3ae84a103f1ba6a7e1662c465a17ab2899f4764d5b4380a189da82774f4f459a'
FAST_POLICY = ROOT / 'resources/models/rally_decoder_v5_merged75v_ema_6fps.json'
FAST_POLICY_SHA256 = '1296809b240496f31e4df6e7c1a12ae3dfc44a6330f48c5ab9471f828a92cf5f'
fast_metadata = json.loads((NATIVE / 'Resources/Models/compiled/MobileNetSmall.mlmodelc/metadata.json').read_text())
if (len(fast_metadata) != 1 or 'Float16' in fast_metadata[0].get('computePrecision', '')
  or fast_metadata[0].get('userDefinedMetadata', {}).get('checkpoint_sha256') != FAST_CHECKPOINT):
 raise RuntimeError('MobileNetSmall must be the FP32 conversion of student_last.pt; see macos/ELECTRON.md')
if hashlib.sha256(FAST_POLICY.read_bytes()).hexdigest() != FAST_POLICY_SHA256:
 raise RuntimeError(f'Fast-mode decoder policy changed: {FAST_POLICY}')
def run(*args): return subprocess.check_output(list(map(str,args)),text=True).strip()
# Reject stale pre-scoreboard builds before replacing the staged runtime.
decoders = run(NATIVE/'Vendor/native/bin/ffmpeg', '-hide_banner', '-decoders')
if not any(len(line.split()) > 1 and line.split()[1] == 'png' for line in decoders.splitlines()):
 raise RuntimeError('PNG decoder required for scoreboards; run macos/scripts/build_native_dependencies.py')
def digest(p):
 h=hashlib.sha256()
 with p.open('rb') as f:
  for b in iter(lambda:f.read(1024*1024),b''): h.update(b)
 return h.hexdigest()
for name in ['TTcutWorker','TTcutMediaWorker']:
 subprocess.run(['swift','build','--package-path',str(NATIVE),'-c','release','--product',name],check=True)
binpath=Path(run('swift','build','--package-path',NATIVE,'-c','release','--show-bin-path'))
STAGE.mkdir(parents=True,exist_ok=True)
for name in ['bin','lib','Models','Policies']:
 p=STAGE/name
 if p.exists(): shutil.rmtree(p)
 p.mkdir()
for name in ['TTcutWorker','TTcutMediaWorker']: shutil.copy2(binpath/name,STAGE/'bin'/name)
for name in ['ffmpeg','ffprobe']: shutil.copy2(NATIVE/'Vendor/native/bin'/name,STAGE/'bin'/name)
# Android USB transfer helper, linked against the patched libmtp in Vendor/native (never Homebrew).
if not (NATIVE/'Vendor/native/lib/libmtp.dylib').exists():
 raise RuntimeError('Patched libmtp missing; run macos/scripts/build_native_dependencies.py')
vendor=str(NATIVE/'Vendor/native')
subprocess.run([str(NATIVE/'MTPHelper/build.sh'),str(NATIVE/'.build/mtp-helper')],check=True,env={**os.environ,'LIBMTP_PREFIX':vendor,'LIBUSB_PREFIX':vendor})
shutil.copy2(NATIVE/'.build/mtp-helper/ttcut-mtp-helper',STAGE/'bin'/'ttcut-mtp-helper')
for p in (NATIVE/'Vendor/native/lib').glob('*.dylib'):
 dst=STAGE/'lib'/p.name
 if p.is_symlink(): dst.symlink_to(p.resolve().name)
 else: shutil.copy2(p,dst)
for name in ['BlurBall','Table','MobileNetSmall']: shutil.copytree(NATIVE/'Resources/Models/compiled'/(name+'.mlmodelc'),STAGE/'Models'/(name+'.mlmodelc'))
shutil.copy2(FAST_POLICY,STAGE/'Policies'/FAST_POLICY.name)
for p in list((STAGE/'lib').glob('*.dylib'))+list((STAGE/'bin').iterdir()):
 if p.is_symlink(): continue
 if run('lipo','-archs',p)!='arm64': raise RuntimeError(f'Not arm64: {p}')
 subprocess.run(['codesign','--remove-signature',str(p)],capture_output=True)
 for line in run('otool','-L',p).splitlines()[1:]:
  dep=line.strip().split(' (',1)[0]
  if dep.startswith(str(NATIVE/'Vendor/native')): run('install_name_tool','-change',dep,'@rpath/'+Path(dep).name,p)
  elif dep.startswith('/Users/') or dep.startswith('/opt/homebrew/'): raise RuntimeError(f'External dependency: {dep}')
 if p.parent.name=='lib': run('install_name_tool','-id','@rpath/'+p.name,p)
 for rpath in re.findall(r'cmd LC_RPATH\s+cmdsize \d+\s+path (.*?) \(offset',run('otool','-l',p)):
  if rpath.startswith('/Users/') or rpath.startswith('/opt/homebrew'): run('install_name_tool','-delete_rpath',rpath,p)
 expected='@loader_path' if p.parent.name=='lib' else '@loader_path/../lib'
 run('install_name_tool','-add_rpath',expected,p)
 run('codesign','--force','--sign','-',p)
files=[dict(path=str(p.relative_to(STAGE)),bytes=p.stat().st_size,sha256=digest(p)) for p in sorted(STAGE.rglob('*')) if p.is_file() and not p.is_symlink() and p.name!='manifest.json']
(STAGE/'manifest.json').write_text(json.dumps(dict(schema_version=1,architecture='arm64',minimum_os='15.0',files=files),indent=2)+'\n')
print(f'Staged {len(files)} verified native resources at {STAGE}')
