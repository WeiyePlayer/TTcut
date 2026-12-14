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
    // Fast processing mode (exported to mobilenet_small.onnx / converted for Core ML).
    target: path.join(modelRoot, 'student_last.pt'),
    source: process.env.TTCUT_MOBILENET_SMALL_SOURCE?.trim(),
    sourceVariable: 'TTCUT_MOBILENET_SMALL_SOURCE',
    label: 'MobileNetV3-Small fast-mode',
    sha256: '3ae84a103f1ba6a7e1662c465a17ab2899f4764d5b4380a189da82774f4f459a',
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
