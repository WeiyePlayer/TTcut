import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const modelRoot = path.resolve('resources/models');
const assets = [
  {
    target: path.join(modelRoot, 'table_analyze.pt'),
    source: process.env.TTCUT_TABLE_ANALYZE_SOURCE?.trim(),
    sourceVariable: 'TTCUT_TABLE_ANALYZE_SOURCE',
    label: 'table analysis',
  },
  {
    target: path.join(modelRoot, 'blurball_best.pt'),
    source: process.env.TTCUT_BLURBALL_SOURCE?.trim(),
    sourceVariable: 'TTCUT_BLURBALL_SOURCE',
    label: 'BlurBall',
  },
  {
    // Fast processing mode (exported to mobilenetv4_v2_ep08_fp32.onnx / converted for Core ML).
    target: path.join(modelRoot, 'mobilenetv4_v2_ep08_best_f1.pt'),
    source: process.env.TTCUT_MOBILENET_V4_SOURCE?.trim(),
    sourceVariable: 'TTCUT_MOBILENET_V4_SOURCE',
    label: 'MobileNetV4-Conv-Medium fast-mode',
    sha256: 'ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9',
  },
];

async function fileExists(filePath) {
  return stat(filePath).then((value) => value.isFile() && value.size > 0).catch(() => false);
}

await mkdir(modelRoot, { recursive: true });
for (const asset of assets) {
  if (!await fileExists(asset.target)) {
    if (!asset.source || !await fileExists(asset.source)) {
      throw new Error(`Set ${asset.sourceVariable} to an existing ${asset.label} checkpoint for build-time staging.`);
    }
    await copyFile(asset.source, asset.target);
  }
  const content = await readFile(asset.target);
  if (asset.sha256 && createHash('sha256').update(content).digest('hex') !== asset.sha256) {
    throw new Error(`The ${asset.label} checkpoint is not the frozen release checkpoint: ${asset.target}`);
  }
  console.log(`${path.basename(asset.target)} ${content.length} ${createHash('sha256').update(content).digest('hex')}`);
}
