# Windows 分析与媒体运行时资产

## 随包版本

Windows x64 生产包固定携带：

- Python 3.12.13
- NumPy 2.5.1
- OpenCV 4.13.0.92
- `onnxruntime-directml` 1.24.3
- 支持 `libx264` 和 `libx265` 的同一套 FFmpeg/ffprobe
- `blurball_best.onnx` 与 `table_analyze.onnx`
- 快速模式的 `mobilenetv4_v2_ep08_fp32.onnx` 与解码策略 `rally_decoder_v4_balanced_viterbi_ep08_6fps.json`

构建目录为 `.runtime/windows`，安装后的目录为
`<resources>/windows`。Worker 分别位于 `.runtime/worker` 和
`<resources>/worker`，模型分别位于 `.runtime/resources/models` 和
`<resources>/resources/models`。安装包不包含 PyTorch、CUDA、`.pt`、
TrackNet、OpenH264或模型转换工具。

## 模型转换与清单

在包含受控源权重、Torch、ONNX 和 ONNX Runtime 的离线构建环境执行：

```powershell
python scripts/export-onnx-models.py
node scripts/verify-model-assets.mjs
node scripts/stage-windows-resources.mjs
```

快速模式源权重 `mobilenetv4_v2_ep08_best_f1.pt`（MobileNetV4-Conv-Medium V2 ep08 EMA）用
`TTCUT_MOBILENET_V4_SOURCE` 交给 `scripts/fetch-model-assets.mjs`，SHA-256 必须为
`ec790ac0…`。解码策略 JSON（Balanced Viterbi + C3）已随仓库提交（`.gitattributes`
禁止换行转换），其 SHA-256 必须为 `76604e26…`。

`resources/model-manifest.json`（schema 3）记录 opset、转换工具版本、ONNX 文件名、
大小、SHA-256、源 `.pt` 哈希及输入输出契约。源 `.pt` 只用于转换和
回归，不进入暂存目录或安装包。转换脚本执行 ONNX checker、CPU 数值
回归、阈值判定、Argmax 和峰值候选门禁。

BlurBall 图使用动态批次与宽高，输出 scale-0 logits。CPU 批次为 4；
DirectML 批次固定为 16，尾批补零并裁剪输出。球桌图输入固定为
`[1,3,896,1600]`，输出为 `[1,4,224,400]`，且只在 CPU provider 上运行。

MobileNetV4 图输入固定空间尺寸 `[batch,3,255,340]`（中心 4:3 裁剪 + bicubic 缩放
RGB24），输出 `[batch,3]` logits（serve/play/other）。DirectML 按 32/16/8/4/2/1 探测
批次并按模型 SHA-256 独立缓存（与旧模型和 BlurBall 隔离），失败时整次分析改用 CPU
（批次 16）。清单的 `policies` 项把 Balanced Viterbi + C3 策略 JSON 绑定到同一源权重；
`verify-model-assets.mjs`、`stage-windows-resources.mjs` 和 `verify-release.mjs`
都核对该绑定。macOS 对应资产为 FP16 CPU/NE Core ML `MobileNetV4.mlmodelc` 与
`Policies/` 下的同一策略文件，见 `macos/ELECTRON.md`。验证记录见
[快速模式验证](fast-mode-validation.md)。

## 运行时暂存

`scripts/stage-windows-runtime.py` 从受控 Python 3.12.13 基座复制标准库，
明确排除 Torch/TorchGen/Functorch/Triton，再安装固定版本的 NumPy、
OpenCV 和 ONNX Runtime DirectML，并复制 x264/x265 FFmpeg/ffprobe。脚本在
`.runtime/windows/runtime-manifest.json` 写入版本和关键文件哈希，并执行
导入、provider、两种编码器的 8/10 位色度格式、HDR 预览滤镜、packet duration
滤镜、x265 10 位编码和 x264 8K 单帧编码检查。

ONNX Runtime 还依赖 Visual C++ x64 运行库。暂存脚本从 Visual Studio 的
`VC/Redist/MSVC/<version>/x64/Microsoft.VC*.CRT` 目录复制 DLL 到 Python
可执行文件所在目录，不依赖用户预先安装系统运行库。默认通过 `vswhere`
定位；构建机也可用 `TTCUT_VC_REDIST_SOURCE` 指定该目录。目录必须包含
`msvcp140.dll`、`msvcp140_1.dll`、`vcruntime140.dll` 和 `vcruntime140_1.dll`。
缺失或架构错误会中止暂存，发行校验也会核对这些文件及清单中的哈希。

启动检查、分析与校准统一使用随包 Python 的隔离启动：`-I -S -X utf8`，
并显式限定标准库、DLL、`Lib/site-packages` 与受控 Worker 的搜索目录。
子进程不会继承外部 `PYTHON*` 配置，也不会加载用户级包、`.pth` 或
`sitecustomize` 启动钩子。暂存时的导入检查使用同样的目录限制，核对
NumPy、OpenCV 和 ONNX Runtime 的实际文件路径确实位于随包依赖目录；
不能用构建机或用户电脑的依赖补足缺失文件。显式本地 TrackNet 的外部
Python 开发路径仍按该外部环境启动。

```powershell
python scripts/stage-windows-runtime.py
npm.cmd run stage:release
```

DirectML Session 使用顺序执行、关闭 memory pattern 和图优化。初始化、
运行或非有限输出触发当前模型阶段整体 CPU 重跑，不允许在同一分析结果
中混合 provider。球桌模型不会尝试 DirectML。

## 产品行为

设置页只显示内置分析运行时和媒体工具的状态，并提供“重新检查”。
缺失或自检失败显示不可用提示；启动和手动检测结果写入 `logs/app.log`，
成功检查记录依赖的实际文件路径；失败时保留模型路径、Python 路径、
依赖路径、退出码和原始输出，便于区分文件缺失、
完整性失败和运行时加载失败。应用不会下载、导入或安装组件，也不会
把旧组件目录作为生产回退。全部内置自检成功后，应用只按固定白名单清理
旧运行时、FFmpeg、下载缓存、暂存、回滚和组件清单；任一自检失败则保留
旧数据。

macOS Core ML 和应用版本更新流程不受此文档影响。显式本地 TrackNet 仅在
未打包开发环境通过外部 Python 与外部权重启用。

## 跨平台导出

Windows 和 macOS 的 HDR10/HLG 或 HEVC 输入使用 x265/HEVC 导出，其他 SDR
使用 x264/H.264。保留 8/10 位、色度、色彩及 HDR 静态元数据；Dolby Vision /
HDR10+ 可以分析和预览，但拒绝会丢失动态元数据的视频导出。合并集锦的
输入必须符合相同的保真规格，不再强制降成 8 位 SDR。详细规则见
[ADR 0018](adr/0018-cross-platform-export-fidelity.md)。
