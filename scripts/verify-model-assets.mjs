import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'resources', 'model-manifest.json'), 'utf8'));

if (manifest.schema_version !== 4 || manifest.opset !== 20 || !Array.isArray(manifest.models) || manifest.models.length !== 4
  || !Array.isArray(manifest.policies) || manifest.policies.length !== 1) {
  throw new Error('Model manifest must contain exactly four schema-v4 opset-20 ONNX entries and one decoder policy.');
}

const FAST_CHECKPOINT_SHA256 = '19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f';
const FAST_POLICY_SHA256 = '03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e';
const TABLENET_D2_CHECKPOINT_SHA256 = '0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df';
const FAST_VIEW_FILES = {
  center_4x3: { filename: 'mobilenetv4_dual1250_4x3_fp32.onnx', shape: ['batch', 3, 255, 340] },
  full_frame: { filename: 'mobilenetv4_dual1250_full_fp32.onnx', shape: ['batch', 3, 252, 448] },
};
const expectedNames = new Set([
  'tablenet_d2.onnx', 'blurball_best.onnx', FAST_VIEW_FILES.center_4x3.filename, FAST_VIEW_FILES.full_frame.filename,
]);
const modelsDirectory = path.join(root, 'resources', 'models');
const forbiddenLocalTestWeights = new Set(['analyze.pt', 'tracknet_best.pt']);
for (const entry of await readdir(modelsDirectory)) {
  if (forbiddenLocalTestWeights.has(entry.toLowerCase())) {
    throw new Error(`Local-only TrackNet test weight must not be bundled: ${entry}`);
  }
}
for (const model of manifest.models) {
  if (!expectedNames.delete(model.filename)) throw new Error(`Unexpected or duplicate model asset: ${model.filename}`);
  if (!model.source_filename?.endsWith('.pt') || !/^[a-f0-9]{64}$/.test(model.source_sha256 ?? '')) {
    throw new Error(`Model source provenance is invalid: ${model.filename}`);
  }
  if (!Number.isSafeInteger(model.size_bytes) || model.size_bytes <= 0 || !/^[a-f0-9]{64}$/.test(model.sha256)) {
    throw new Error(`Invalid model manifest entry: ${model.filename}`);
  }
  const modelPath = path.join(modelsDirectory, model.filename);
  const metadata = await stat(modelPath).catch(() => null);
  if (!metadata?.isFile()) throw new Error(`Required bundled model is missing: ${modelPath}`);
  if (metadata.size !== model.size_bytes) {
    throw new Error(`Bundled model size mismatch for ${model.filename}: ${metadata.size} !== ${model.size_bytes}`);
  }
  const actualHash = createHash('sha256').update(await readFile(modelPath)).digest('hex');
  if (actualHash !== model.sha256) throw new Error(`Bundled model SHA-256 mismatch for ${model.filename}.`);
  console.log(`Verified bundled model ${model.filename}: ${metadata.size} bytes, sha256=${actualHash}`);
}

if (expectedNames.size) throw new Error(`Missing model manifest entries: ${[...expectedNames].join(', ')}`);

// Both fast-mode views and the decoder policy are bound to the one frozen Step 1250 checkpoint.
for (const [view, expected] of Object.entries(FAST_VIEW_FILES)) {
  const model = manifest.models.find((entry) => entry.filename === expected.filename);
  if (model.source_sha256 !== FAST_CHECKPOINT_SHA256 || model.view !== view
    || JSON.stringify(model.input?.shape) !== JSON.stringify(expected.shape)) {
    throw new Error(`Fast-mode ${view} model is not the frozen Step 1250 export: ${expected.filename}`);
  }
}
const tableModel = manifest.models.find((model) => model.filename === 'tablenet_d2.onnx');
if (tableModel.source_sha256 !== TABLENET_D2_CHECKPOINT_SHA256) {
  throw new Error('TableNet D2 model is not the frozen frozen_D2_v1 export.');
}
const [policy] = manifest.policies;
if (policy.filename !== 'rally_decoder_v5_balanced_viterbi_dual1250_6fps.json' || policy.clip_policy_id !== 'c5_v1'
  || policy.sha256 !== FAST_POLICY_SHA256 || policy.bound_checkpoint_sha256 !== FAST_CHECKPOINT_SHA256) {
  throw new Error('Fast-mode models and decoder policy are not bound to the frozen checkpoint.');
}
const policyBytes = await readFile(path.join(modelsDirectory, policy.filename)).catch(() => null);
if (!policyBytes || policyBytes.length !== policy.size_bytes
  || createHash('sha256').update(policyBytes).digest('hex') !== policy.sha256) {
  throw new Error(`Bundled decoder policy is missing or changed: ${policy.filename}`);
}
console.log(`Verified decoder policy ${policy.filename}: ${policyBytes.length} bytes, sha256=${policy.sha256}`);
