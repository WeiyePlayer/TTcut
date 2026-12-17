import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'resources', 'model-manifest.json'), 'utf8'));

if (manifest.schema_version !== 3 || manifest.opset !== 20 || !Array.isArray(manifest.models) || manifest.models.length !== 3
  || !Array.isArray(manifest.policies) || manifest.policies.length !== 1) {
  throw new Error('Model manifest must contain exactly three schema-v3 opset-20 ONNX entries and one decoder policy.');
}

const FAST_CHECKPOINT_SHA256 = 'ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9';
const FAST_POLICY_SHA256 = '07818555c062683faa71f0caf2b6713168d269a00bb055454eedc9a86a66e9c1';
const expectedNames = new Set(['table_analyze.onnx', 'blurball_best.onnx', 'mobilenetv4_v2_ep08_fp32.onnx']);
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

// The fast-mode ONNX and its decoder policy are bound to one frozen checkpoint.
const fastModel = manifest.models.find((model) => model.filename === 'mobilenetv4_v2_ep08_fp32.onnx');
const [policy] = manifest.policies;
if (fastModel.source_sha256 !== FAST_CHECKPOINT_SHA256 || policy.filename !== 'rally_decoder_v4_balanced_viterbi_ep08_6fps.json'
  || policy.sha256 !== FAST_POLICY_SHA256 || policy.bound_checkpoint_sha256 !== FAST_CHECKPOINT_SHA256) {
  throw new Error('Fast-mode model and decoder policy are not bound to the frozen checkpoint.');
}
const policyBytes = await readFile(path.join(modelsDirectory, policy.filename)).catch(() => null);
if (!policyBytes || policyBytes.length !== policy.size_bytes
  || createHash('sha256').update(policyBytes).digest('hex') !== policy.sha256) {
  throw new Error(`Bundled decoder policy is missing or changed: ${policy.filename}`);
}
console.log(`Verified decoder policy ${policy.filename}: ${policyBytes.length} bytes, sha256=${policy.sha256}`);
