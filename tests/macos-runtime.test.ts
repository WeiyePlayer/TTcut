// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MOBILENET_V4_DUAL } from '../src/shared/contracts';
const state = vi.hoisted(() => ({ root: '' }));
const POLICY = MOBILENET_V4_DUAL.policy_filename;
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => state.root } }));
let runtime: typeof import('../src/main/macos/runtime');
let manifest: { schema_version: number; architecture: string; minimum_os: string; files: { path: string; bytes: number; sha256: string }[] };
beforeEach(async () => {
  vi.resetModules(); state.root = await mkdtemp(path.join(tmpdir(),'ttcut-runtime-test-'));
  const required = ['bin/TTcutWorker','bin/TTcutMediaWorker','bin/ffmpeg','bin/ffprobe','Models/BlurBall.mlmodelc/weights/weight.bin','Models/TableNetD2.mlmodelc/weights/weight.bin','Models/MobileNetV4Dual4x3.mlmodelc/weights/weight.bin','Models/MobileNetV4DualFull.mlmodelc/weights/weight.bin'];
  manifest = { schema_version: 1, architecture: 'arm64', minimum_os: '15.0', files: [] };
  for (const name of required) {
    const file = path.join(state.root,'.runtime/macos',name);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'fixture',{mode:0o755});
    manifest.files.push({ path:name, bytes:7, sha256:createHash('sha256').update('fixture').digest('hex') });
  }
  // The real decoder policy: the runtime only accepts the bytes bound to the fast checkpoint.
  const policy = await readFile(path.resolve('resources/models', POLICY));
  await mkdir(path.join(state.root,'.runtime/macos/Policies'),{recursive:true});
  await writeFile(path.join(state.root,'.runtime/macos/Policies',POLICY),policy);
  manifest.files.push({ path:`Policies/${POLICY}`, bytes:policy.length, sha256:createHash('sha256').update(policy).digest('hex') });
  runtime = await import('../src/main/macos/runtime');
});
afterEach(async () => { await rm(state.root,{recursive:true,force:true}); });
async function saveManifest() { await writeFile(path.join(state.root,'.runtime/macos/manifest.json'),JSON.stringify(manifest)); }
it('reports a damaged model and allows a repaired runtime to be checked again',async()=>{
  await saveManifest(); const weight=path.join(state.root,'.runtime/macos/Models/TableNetD2.mlmodelc/weights/weight.bin');await writeFile(weight,'changed');
  expect((await runtime.inspectMacComponents()).analysis).toMatchObject({available:false,detail:expect.stringContaining('BUNDLED_RESOURCE_CORRUPT')});
  await writeFile(weight,'fixture');expect((await runtime.inspectMacComponents()).analysis.available).toBe(true);
});
it('rejects incomplete and path-escaping manifests',async()=>{
  const removed=manifest.files.pop()!;await saveManifest();await expect(runtime.verifyMacRuntime()).rejects.toThrow('BUNDLED_RUNTIME_MANIFEST_INVALID');
  manifest.files.push(removed,{...removed,path:'../outside'});await saveManifest();await expect(runtime.verifyMacRuntime()).rejects.toThrow('BUNDLED_RUNTIME_MANIFEST_INVALID');
});
it('rejects a missing executable before launching work',async()=>{
  await saveManifest();await rm(path.join(state.root,'.runtime/macos/bin/ffprobe'));expect((await runtime.inspectMacComponents()).media.available).toBe(false);
});
it('rejects a decoder policy that is not bound to the fast-mode checkpoint',async()=>{
  const entry=manifest.files.find((file)=>file.path.startsWith('Policies/'))!;
  await writeFile(path.join(state.root,'.runtime/macos',entry.path),'fixture');
  Object.assign(entry,{bytes:7,sha256:createHash('sha256').update('fixture').digest('hex')});
  await saveManifest();await expect(runtime.verifyMacRuntime()).rejects.toThrow('BUNDLED_RUNTIME_MANIFEST_INVALID');
});
it('reports verified digests for fast-mode provenance',async()=>{
  await saveManifest();
  for (const weights of [runtime.MAC_FAST_MODEL_WEIGHTS.center_4x3, runtime.MAC_FAST_MODEL_WEIGHTS.full_frame, runtime.MAC_TABLE_MODEL_WEIGHTS]) {
    await expect(runtime.macRuntimeFileSha256(weights)).resolves.toBe(createHash('sha256').update('fixture').digest('hex'));
  }
});
it('rejects a runtime that still ships the retired table or rally model',async()=>{
  for (const retired of ['Models/Table.mlmodelc/weights/weight.bin','Models/MobileNetV4.mlmodelc/weights/weight.bin']) {
    vi.resetModules(); runtime = await import('../src/main/macos/runtime');
    const file=path.join(state.root,'.runtime/macos',retired);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,'fixture');
    const saved=manifest.files.slice();
    manifest.files.push({ path:retired, bytes:7, sha256:createHash('sha256').update('fixture').digest('hex') });
    await saveManifest();await expect(runtime.verifyMacRuntime()).rejects.toThrow('BUNDLED_RUNTIME_MANIFEST_INVALID');
    manifest.files=saved;
  }
});
