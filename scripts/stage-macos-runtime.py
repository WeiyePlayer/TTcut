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
# Fast mode ships the dual-view Step 1250 EMA checkpoint as two FP16 Core ML models (one per view)
# plus TableNet D2 (frozen_D2_v1, CPU only) for view selection and standard-mode calibration.
FAST_CHECKPOINT = '19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f'
TABLE_CHECKPOINT = '0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df'
FAST_POLICY = ROOT / 'resources/models/rally_decoder_v5_balanced_viterbi_dual1250_6fps.json'
FAST_POLICY_SHA256 = '03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e'
# name -> (checkpoint, Core ML compute precision); D2 stays FP32 like the Windows ONNX reference.
MODELS = {'BlurBall': None, 'TableNetD2': (TABLE_CHECKPOINT, 'Float32'),
          'MobileNetV4Dual4x3': (FAST_CHECKPOINT, 'Float16'), 'MobileNetV4DualFull': (FAST_CHECKPOINT, 'Float16')}
for name, expected in MODELS.items():
 if expected is None: continue
 checkpoint, precision = expected
 metadata = json.loads((NATIVE / 'Resources/Models/compiled' / f'{name}.mlmodelc/metadata.json').read_text())
 computed = metadata[0].get('computePrecision', '') if len(metadata) == 1 else ''
 if (precision not in computed or (precision == 'Float32' and 'Float16' in computed)
   or metadata[0].get('userDefinedMetadata', {}).get('checkpoint_sha256') != checkpoint):
  raise RuntimeError(f'{name} must be the {precision} conversion of its frozen checkpoint; see macos/ELECTRON.md')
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
for name in MODELS: shutil.copytree(NATIVE/'Resources/Models/compiled'/(name+'.mlmodelc'),STAGE/'Models'/(name+'.mlmodelc'))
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
 rpaths = re.findall(r'cmd LC_RPATH\s+cmdsize \d+\s+path (.*?) \(offset',run('otool','-l',p))
 for rpath in rpaths:
  if rpath.startswith('/Users/') or rpath.startswith('/opt/homebrew'): run('install_name_tool','-delete_rpath',rpath,p)
 expected='@loader_path' if p.parent.name=='lib' else '@loader_path/../lib'
 if expected not in rpaths: run('install_name_tool','-add_rpath',expected,p)
 run('codesign','--force','--sign','-',p)
files=[dict(path=str(p.relative_to(STAGE)),bytes=p.stat().st_size,sha256=digest(p)) for p in sorted(STAGE.rglob('*')) if p.is_file() and not p.is_symlink() and p.name!='manifest.json']
(STAGE/'manifest.json').write_text(json.dumps(dict(schema_version=1,architecture='arm64',minimum_os='15.0',files=files),indent=2)+'\n')
print(f'Staged {len(files)} verified native resources at {STAGE}')
