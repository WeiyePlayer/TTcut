import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const modelRoot = path.resolve('resources/models');
const assets = [
  {
    target: path.join(modelRoot, 'blurball_best.pt'),
    source: process.env.TTCUT_BLURBALL_SOURCE?.trim(),
    sourceVariable: 'TTCUT_BLURBALL_SOURCE',
    label: 'BlurBall',
  },
  {
    // Table model for fast-mode view selection and standard-mode automatic calibration
    // (exported to tablenet_d2.onnx / converted to TableNetD2.mlmodelc).
    target: path.join(modelRoot, 'tablenet_d2_best_crop.pt'),
    source: process.env.TTCUT_TABLENET_D2_SOURCE?.trim(),
    sourceVariable: 'TTCUT_TABLENET_D2_SOURCE',
    label: 'TableNet D2 (D2 developer pack reference/best_crop.pt)',
    sha256: '0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df',
  },
  {
    // Fast processing mode rally model, exported at both 4:3 (340x255) and full-frame (448x252) inputs.
    target: path.join(modelRoot, 'mobilenetv4_dual1250_selected.pt'),
    source: process.env.TTCUT_RALLY_DUAL_SOURCE?.trim(),
    sourceVariable: 'TTCUT_RALLY_DUAL_SOURCE',
    label: 'MobileNetV4-Conv-Medium dual-view Step 1250 (selected.pt)',
    sha256: '19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f',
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
