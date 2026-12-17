# 快速模式验证记录（MobileNetV4-Conv-Medium V2 ep08 EMA + Balanced Viterbi + C3）

快速模式使用冻结的 **MobileNetV4-Conv-Medium V2 ep08 EMA** 模型（`mobilenetv4_v2_ep08_best_f1.pt`，
SHA-256 `ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9`）与
Balanced Viterbi + C3 v2 6 fps 策略（`rally_decoder_v4_balanced_viterbi_ep08_6fps.json`，
SHA-256 `07818555c062683faa71f0caf2b6713168d269a00bb055454eedc9a86a66e9c1`）。
本记录只说明两端工程实现与冻结交付参考的一致性、性能与包体影响，**不**重新评估训练准确率；
识别准确率以交付基线为准。旧版 `mobilenet_small` 结果 schema v4 的严格历史读取与原 2 秒剪辑语义继续保留。

## 验证环境

- **分支与基线**：`auto/replace-fast-model`（基于 `origin/develop@7ddfe7e4`），2026-12-17。
- **主机与系统**：Apple Silicon arm64，macOS 27.0.1（最低部署要求 macOS 15.0+ arm64，与产品约束一致）。
- **工具链与运行时**：Node v24.20.0、Swift 6.4.4、Python 3.12.13（NumPy 2.5.1、OpenCV 4.13.0、ONNX 1.19.0、ONNX Runtime 1.24.3 CPU、PyTorch 2.15.0、coremltools 9.0）、随包 macOS FFmpeg 9.0.1（含 zimg / libx264 / libx265）。
- **资产与哈希**：
  - 源权重 `mobilenetv4_v2_ep08_best_f1.pt`：`ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9`
  - ONNX `mobilenetv4_v2_ep08_fp32.onnx`（33,999,886 B，opset 20，动态 `batch`，固定 `3×255×340`，`Reshape allowzero=0`）：`3af6b91888a7715e3a73b41c5749cdbcb0865daccf3467fc88c1d6f603b74005`
  - 策略 `rally_decoder_v4_balanced_viterbi_ep08_6fps.json`（1,513 B，LF 冻结）：`07818555c062683faa71f0caf2b6713168d269a00bb055454eedc9a86a66e9c1`（`c3_v2`：不再保留独立 `serve_only`，并在 C3 过滤前桥接 `≤ 1.5 s` 且续接 `play_only` 的回合中段遮挡/高球切分）
  - macOS Core ML `MobileNetV4.mlmodelc`（FP16 `CPU_AND_NE`，16,938,817 B，由交付 `MobileNetV4_ep08_fp16.mlpackage` 编译，`checkpoint_sha256` 绑定上述权重）
- **独立纯 PyTorch 架构核验**：`scripts/mobilenet_v4_model.py`（零 `timm` 依赖）与 `timm.create_model("mobilenetv4_conv_medium.e500_r256_in1k")` 逐元素对照，最大绝对误差 **`0.0`**；`scripts/export-onnx-models.py` 导出检查与交付 ONNX 均通过 batch 1/4/8/16/32（概率最大误差 `≤ 1e-5`）及 free-dimension override（`ORT_DISABLE_ALL`）检查。

## 1. 同概率严格门禁（解码器 + C3 一致性）

将 5 场馆冻结概率序列（`joplin`、`kaiqiu-purple`、`liverpool-league`、`njttc`、`whu-elite`，共 **31,802 帧**）
直接输入 Windows Python 端口（`worker/ttcut_worker/mobilenet_decoder.py`）和 macOS Swift 端口
（`macos/Sources/Core/MobileNetRallyDecoder.swift`）：

| 场馆 | 样本帧 | raw 回合（Balanced Viterbi） | C3 v2 片段 | 导出区间 | Python vs Swift（及参考解码） |
| --- | ---: | ---: | ---: | ---: | --- |
| `joplin` | 5,833 | 62 | 58 | 58 | 标签/raw 与冻结参考 `0.0 s` 一致；C3 v2 两端 `0.0 s` 一致（去 1 条 `serve_only`，合并 `#47` 挑高球扣杀断尾） |
| `kaiqiu-purple` | 5,080 | 58 | 53 | 53 | 标签/raw 与冻结参考 `0.0 s` 一致；C3 v2 两端 `0.0 s` 一致（去 1 条开场 `serve_only`） |
| `liverpool-league` | 4,615 | 63 | 47 | 47 | 标签/raw 与冻结参考 `0.0 s` 一致；C3 v2 两端 `0.0 s` 一致（去片头字幕与片尾黑屏 2 条 `serve_only`） |
| `njttc` | 8,190 | 100 | 78 | 78 | 标签/raw 与冻结参考 `0.0 s` 一致；C3 v2 两端 `0.0 s` 一致（去 4 条捡球/垫球 `serve_only`） |
| `whu-elite` | 8,084 | 100 | 87 | 87 | 标签/raw 与冻结参考 `0.0 s` 一致；C3 v2 两端 `0.0 s` 一致（去 2 条 `serve_only`，合并 `#2` 路人遮挡后半段） |
| **合计** | **31,802** | **383** | **323**（320 `serve_and_play` / 0 `serve_only` / 3 `play_only`） | **323** | **0 差异（`0.0 s`）** |

- 仓库内提交紧凑回归固件 `macos/Tests/Core/Fixtures/mobilenet-v4-parity.json`（13 用例：5 场馆真实片段 + 8 组 C3 v2 边界与切分合并合成用例），Python `test_mobilenet_decoder.py` 与 Swift `MobileNetRallyDecoderTests` 共用；设置 `TTCUT_V4_FIXTURES_DIR` 时两端测试都会执行全部 31,802 帧完整核验。

## 2. 预处理与跨平台逐字节一致性

统一输入链路：`setpts=PTS-STARTPTS,fps=fps=6:start_time=0:round=near[,HDR_TONEMAP],crop={cw}:{ch}:{left}:{top},scale=340:255:flags=bicubic,format=rgb24`（单滤镜线程 `-filter_threads 1` / `nb_threads = 1`），无 OpenCV 二次缩放、无 JPEG Q95 往返，直接 RGB24 ImageNet 归一化为 `(3, 255, 340)` float32。

通过 `macos/scripts/make_mobilenet_sampling_fixtures.py` 与 `MobileNetSamplingTests` 对比 Python Worker 与 macOS `TTNative` 输出的每帧 float32 CHW SHA-256：

| 测试视频 | 场景覆盖 | 帧数 | Python vs TTNative 逐帧 SHA-256 |
| --- | --- | ---: | --- |
| `joplin__FmfvUhQHQWU.mp4` | 常规 16:9（640×360，偶数裁剪 `left=80`） | 5,833 | **5,833 / 5,833 逐字节一致** |
| `njttc__8CmsTQq1NcA.mp4` | 奇数裁剪偏移（854×480，`left=107`） | 8,190 | **8,190 / 8,190 逐字节一致** |
| `rot_90.mp4` / `rot_180.mp4` / `rot_270.mp4` | 旋转 90° / 180° / 270° 元数据 | 108（36×3） | **108 / 108 逐字节一致** |
| `nonzero_pts_njttc.mp4` | 非零起始 PTS（+3.25 s）+ 奇数裁剪 | 36 | **36 / 36 逐字节一致** |
| `vfr_real_pts.mp4` / `VID_20241020_113817.mp4` | 合成 VFR + 实拍手机 VFR 1080p60 | 393（33+360） | **393 / 393 逐字节一致** |
| `VID_20241019_161550.mp4` | 实拍竖屏旋转 270° | 22 | **22 / 22 逐字节一致** |
| `VID_20241019_160848_HDR10PLUS.mp4` | HDR10+（启用 Hable 色调映射） | 139 | **139 / 139 逐字节一致** |
| **合计（含合成帧 `mobilenet-preprocessing.json`）** | 11 组真实/压力视频 + 合成归一化 | **14,722 帧** | **100% 逐字节一致（0 帧偏差）** |

## 3. Core ML FP16 vs FP32 与 ONNX CPU 精度及性能对照

### 5 场馆 SDR 完整基准（31,802 帧，固定 `batch=16`）

| 场馆（帧数） | 引擎 | 推理耗时 / 吞吐 | 最大概率差 | 平均概率差 | Top-1 一致率 | 标签差异帧 | C3 片段与最大边界差 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `joplin` (5,833) | ONNX CPU FP32 | 155.2 s (37.6 fps) | `8.0e-7` | `1.0e-7` | 100.00% | 0 | 59/59 (`0.0 s`) |
| `joplin` (5,833) | Core ML FP32 CPU | 77.9 s (74.8 fps) | `1.0e-6` | `1.0e-7` | 100.00% | 0 | 59/59 (`0.0 s`) |
| `joplin` (5,833) | **Core ML FP16 CPU+NE** | **16.5 s (352.8 fps)** | `1.26e-3` | `1.06e-4` | 99.98% | **0** | **59/59 (`0.0 s`)** |
| `kaiqiu-purple` (5,080) | ONNX CPU FP32 | 135.3 s (37.5 fps) | `1.0e-6` | `1.0e-7` | 100.00% | 0 | 54/54 (`0.0 s`) |
| `kaiqiu-purple` (5,080) | Core ML FP32 CPU | 67.3 s (75.5 fps) | `1.3e-6` | `1.0e-7` | 100.00% | 0 | 54/54 (`0.0 s`) |
| `kaiqiu-purple` (5,080) | **Core ML FP16 CPU+NE** | **15.2 s (335.3 fps)** | `1.52e-3` | `1.23e-4` | 99.96% | **0** | **54/54 (`0.0 s`)** |
| `liverpool-league` (4,615) | ONNX CPU FP32 | 117.9 s (39.1 fps) | `1.0e-6` | `1.0e-7` | 100.00% | 0 | 49/49 (`0.0 s`) |
| `liverpool-league` (4,615) | Core ML FP32 CPU | 60.5 s (76.3 fps) | `1.0e-6` | `1.0e-7` | 100.00% | 0 | 49/49 (`0.0 s`) |
| `liverpool-league` (4,615) | **Core ML FP16 CPU+NE** | **11.7 s (396.1 fps)** | `1.27e-3` | `1.21e-4` | 100.00% | **0** | **49/49 (`0.0 s`)** |
| `njttc` (8,190) | ONNX CPU FP32 | 237.8 s (34.4 fps) | `9.0e-7` | `1.0e-7` | 100.00% | 0 | 82/82 (`0.0 s`) |
| `njttc` (8,190) | Core ML FP32 CPU | 180.0 s (45.5 fps) | `9.0e-7` | `1.0e-7` | 100.00% | 0 | 82/82 (`0.0 s`) |
| `njttc` (8,190) | **Core ML FP16 CPU+NE** | **27.2 s (301.2 fps)** | `1.83e-3` | `1.15e-4` | 99.99% | **0** | **82/82 (`0.0 s`)** |
| `whu-elite` (8,084) | ONNX CPU FP32 | 250.6 s (32.3 fps) | `1.1e-6` | `1.0e-7` | 100.00% | 0 | 89/89 (`0.0 s`) |
| `whu-elite` (8,084) | Core ML FP32 CPU | 159.3 s (50.7 fps) | `1.6e-6` | `1.0e-7` | 100.00% | 0 | 89/89 (`0.0 s`) |
| `whu-elite` (8,084) | **Core ML FP16 CPU+NE** | **35.6 s (227.3 fps)** | `2.29e-3` | `1.26e-4` | 99.99% | **0** | **89/89 (`0.0 s`)** |

- **批尾一致性**（`batch = 1, 3, 7, 15` 对比 `batch = 16` 切片）：ONNX CPU、Core ML FP32、Core ML FP16 `CPU_AND_NE` 与 `ALL` 概率最大差均 `≤ 1e-7`。
- **精度结论**：macOS 随包锁定 **Core ML FP16（`CPU_AND_NE`）**——全部 5 场馆 31,802 帧 **0 帧标签差异、333/333 C3 片段与导出区间 `0.0 s` 完全一致**，吞吐达 227–396 fps（较 FP32 CPU 快 3.6×–6.6×），编译体积 16.94 MB（约为 FP32 的一半）。

### HDR10+ 单独对照（不外推 SDR 一致性结论）

| 视频（帧数） | 同预处理下 Core ML FP16 vs ONNX CPU | Hable 色调映射 vs 无色调映射（ONNX CPU） |
| --- | --- | --- |
| `VID_20241019_160848_HDR10PLUS.mp4` (139) | Hable 链与无映射链均 **1/1 片段 `0.0 s` 一致**（最大概率差 `1.47e-3`） | 最大概率差 `0.2315`，Top-1 85.61%，片段由无映射 `play_only [12.9, 20.2]` 变为 Hable `serve_and_play [13.167, 20.533]` |
| `VID_20241019_161136_HDR10PLUS.mp4` (213) | Hable 链与无映射链均 **4/4 片段 `0.0 s` 一致**（最大概率差 `6.83e-4`） | 最大概率差 `0.4172`，Top-1 94.84%，4/4 片段类型一致，1 处起点偏移 `0.333 s` |

- 两端保持相同的单线程 Hable 色调映射链以保证 Windows/macOS 在 HDR 输入上一致，并在 `fast_model.preprocessing` 中显式区分 `ffmpeg_setpts_fps6_near_hable_center4x3_bicubic_340x255_imagenet_v1`。

## 4. 发布态端到端性能、内存与包体变化（vs 旧版 MobileNetV3-Small）

| 指标 | 旧版 V3（参考） | 新版 V4（实测） | 变化 / 备注 |
| --- | --- | --- | --- |
| macOS `joplin` (16.2 min, 5,833 帧) 端到端 | — | 首次冷启动 1.56 s，总计 **28.18 s**（207.0 fps），峰值 RSS **171.0 MB** | 59/59 片段 `0.0 s` 偏差（34.5× 实时） |
| macOS `njttc` (22.75 min, 8,190 帧) 端到端 | — | 温启动 0.055 s，总计 **32.75 s**（250.1 fps），峰值 RSS **187.0 MB** | 82/82 片段 `0.0 s` 偏差（41.7× 实时） |
| macOS `VID_20241020_113817.mp4` (60 s 1080p60 VFR) | ~10 s（debug FP32） | 发布态 **14.22 s**（峰值 RSS 168.1 MB），与 Python CPU `15.42 s` 4/4 片段 `0.0 s` 一致 | 含 1080p60 软解 + 中心裁剪 |
| macOS 模型编译包体 | `MobileNetSmall.mlmodelc` 6.17 MB（FP32） | `MobileNetV4.mlmodelc` **16.94 MB**（FP16） | **+10.77 MB**（策略 JSON −11.1 KB） |
| Windows ONNX 模型包体 | `mobilenet_small.onnx` 6.36 MB | `mobilenetv4_v2_ep08_fp32.onnx` **34.00 MB** | **+27.64 MB**（策略 JSON −11.1 KB） |
| **Windows CPU 回退耗时风险** | 较轻量 | Apple Silicon ORT CPU 仅 **32–39 fps**（22 分钟视频推理约 4 分钟） | **Windows 上必须优先跑通 DirectML GPU；无 DirectML 回退 CPU 时长视频耗时明显增加** |

## 5. 自动化测试与 macOS 打包实机验收

- `npm run typecheck`：0 错误。
- `npm test`（Vitest 全量）：`102 passed / 891 passed`（含 `analysis-fast-mode`、`small-rally-policy` 新旧双版本、`component-inspection`、`macos-runtime`、`app-workflow`、`multi-task-page`）。
- `pytest worker/tests`（含 `TTCUT_V4_FIXTURES_DIR` 全 5 场馆）：`298 passed`。
- `TTCUT_NATIVE_TESTS=1 swift test --package-path macos`（全量含标准模式 + 全 5 场馆 Swift 解码器 + 11 组视频逐字节采样）：全部通过，0 失败。
- `npm run package:mac` + `scripts/verify-macos-bundle.py`：`out/TTcut-darwin-arm64/TTcut.app` 通过 32 个 arm64 Mach-O 文件、签名、最小系统 15.0 与依赖隔离审计。
- 打包产物实机验证：在原 `c3_v1` 上完成 Electron 全流程及标准模式回归（`verify-electron-macos.mjs`）；升级 `c3_v2` 后完成全量 TypeScript / Python / Swift 自动化回归及打包产物真实视频核验（含 `杜比视界.mp4` 与 5 场馆同概率门禁）。

## 6. 未验证项（待 Windows 实机验收）

本机为 macOS arm64，以下 Windows 实机项目**尚未执行，不可外推为通过**：

- Windows x64 真机 DirectML 探测（32/16/8/4/2/1）、实际执行、尾批补零裁剪、注入失败后单次 CPU 回退及取消清理；
- Windows x64 CPU 回退真实吞吐与长视频耗时评估；
- Windows 正式构建环境运行 `scripts/export-onnx-models.py`、`scripts/verify-model-assets.mjs`、`scripts/stage-windows-resources.mjs`、`scripts/verify-release.mjs` 与 NSIS 安装包构建/签名；
- Windows 与 macOS 双机同源 HDR 逐像素哈希对照；
- 识别准确率重新评估（沿用交付包验收结论）。
