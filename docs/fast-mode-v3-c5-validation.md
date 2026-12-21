# 快速模式 V3 + C5 与 TableNet D2 验证记录

对应设计：[快速模式 V3 + C5](fast-mode-v3-c5.md)。本记录只说明两端工程实现与冻结参考的一致性；
识别准确率沿用实验结论，未重新评估。上一版（ep08 + C3）的记录见[快速模式验证](fast-mode-validation.md)。

## 验证环境

- **分支与基线**：`feat/fast-mode-v3-c5-d2`（基于 `origin/develop@a679dbe1`），2026-12-20。
- **主机**：Apple Silicon arm64，macOS 27.0.1。**未在 Windows 主机执行任何验证。**
- **工具链**：Node v24.20.0、Swift 6.4.4；Worker 测试用 Python 3.12.13（NumPy 2.5.1、OpenCV 4.13.0、
  ONNX Runtime 1.24.3 CPU）；ONNX 导出用独立环境（Python 3.12.13、PyTorch 2.12.1、ONNX 1.19.0、
  ONNX Runtime 1.24.3）；Core ML 转换用 `macos/.venv`（Python 3.11.16、PyTorch 2.7.0、coremltools 9.0）；
  随包 macOS FFmpeg（`macos/Vendor/native`）。
- **资产**（清单 schema 4）：

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| `tablenet_d2.onnx` | 30,988,834 | `308afba8937e01c3e5a7362e654776fe498eedae01a3cab23814370e5492e133` |
| `mobilenetv4_dual1250_4x3_fp32.onnx` | 33,995,220 | `1a81f61f91a5716a3f24b2bc7d607d20981b6f228d09ea7fa68eb1dc15b2f18d` |
| `mobilenetv4_dual1250_full_fp32.onnx` | 33,995,218 | `850b14083c988f2e002d68ef4aefb4b112374d1e5bba5d7fb0a197f4d693acd3` |
| `blurball_best.onnx` | 5,971,009 | `e5058da26e92d78493475b46361cb63179f99aea5495b5ca599349a84307f5f4`（未改动） |
| `rally_decoder_v5_balanced_viterbi_dual1250_6fps.json` | — | `03d9d899b71720cc3d35735e1ad0a23aa75e8b2a1eb05122028920b12509321e` |

  上表三个新 ONNX 的摘要来自本机 macOS 导出。正式发布前须在 Windows 构建机按清单记录的导出环境重新导出，
  并提交更新后的清单。Core ML 包为构建产物，不进 Git：`TableNetD2.mlmodelc`（FP32 CPU）、
  `MobileNetV4Dual4x3.mlmodelc` / `MobileNetV4DualFull.mlmodelc`（FP16 CPU/NE，两者权重文件相同，
  只有输入尺寸不同）。

## 1. 解码器与 C5

- Python 与 Swift 读取同一份[共享样本](../macos/Tests/Core/Fixtures/mobilenet-v4-parity.json)，
  C3 对照与 C5 期望均由生成脚本独立计算，逐点标签、回合、默认边界与合并区间一致（误差 ≤ 1e-6 s）。
- 五场馆全量（31,802 帧）：Python 与 Swift 均得到 383 个原始回合、323 段入选、323 个导出区间，
  与 C3 相同；起点推后的片段 237 段（joplin 51、kaiqiu-purple 42、liverpool-league 27、njttc 69、whu-elite 48）。

## 2. TableNet D2

- **回放样本**：7 组中心采样预测，Python 与 Swift 的画面决定、票数、分段、标定拒绝原因与一致帧数相同；
  门槛附近三段的桌宽为 0.520777、0.512770、0.529191。
- **冻结实验对照（Python 生产规则）**：读取实验工作区 `d2_threshold_v1` 中每段视频的 12 帧中心采样预测。
  - `select_view` 在 `center_videos.csv` 全部 161 段上的决定与冻结的 `switch_width` 门槛结论逐段一致（104 段全画面、57 段 4:3），无分歧。
  - `aggregate_calibration` 在 `calibration_cases.csv`（中心采样、容差 0.020、6 帧）的 66 个样本上，逐段通过或拒绝与冻结结果相同，误差差异 ≤ 1e-6 像素。
  - 由此复现设计第 7 节第三列：第四至六批 31 / 26 / 1，未见机位 6 / 6 / 0，第七批 6 / 6 / 0。
  - Swift 未直接回放这 161 / 66 段，与 Python 的一致性由下列共享样本保证。
- **原始输出解码**：2 帧 4K 真实帧的 D2 原始输出（热图量化为 float16 后两端共用），Swift 与 Python 的
  九个关键点和四角点误差均 ≤ 1e-3 px（[样本](../macos/Tests/Core/Fixtures/tablenet-d2-parity.json)）。
- **预处理**：TTNative 的 D2 letterbox 与 Python `preprocess` 在 64×48、1920×1080、1080×1920 三种合成图上
  逐点比对通过（容差一个 8 位灰阶）。
- **Core ML 与 ONNX**：`IMG_3324.mov`（3840×2160 HEVC，12 个采样帧）上，Core ML FP32 CPU 与 ONNX CPU 原始输出
  最大差 1.9e-5，四角点最大差 0.00017 px，画面决定相同（`center_4x3`、12 票）。
- **端到端标定**：同一视频上 Swift Worker 与 Python `analyze_table` 的 12 个采样时刻差 ≤ 0.6 ms，逐帧四角点差
  ≤ 0.0004 px，聚合四角点差 ≤ 0.0001 px，一致帧均为 9。调试中发现 Swift 原先取「目标时刻前半帧之后」的首帧，
  与 FFmpeg `-ss` 的「目标时刻之后首帧」不同，导致四角点相差 6.8 px；已改为与 Python 一致。

## 3. 双画面采样与回合模型

- **逐字节采样**：Swift 原生读取器与 Python FFmpeg 命令在三段真实片段（16:9 4K HEVC、4:3 1440×1080、
  竖屏 608×1080）的两种画面上，共 6 组、336 帧模型输入的 SHA-256 全部相同。
- **Core ML 与 ONNX**（`verify_mobilenet_coreml.py`，`IMG_3324.mov` 全片 1,625 帧）：

| 画面 | 概率最大差 | 标签不一致 | 片段数 | 片段与导出区间 |
|---|---:|---:|---:|---|
| `center_4x3` | 0.00087 | 0 | 20 | 完全相同 |
| `full_frame` | 0.00181 | 0 | 19 | 完全相同 |

- **转换筛查**：随机输入下 FP16 概率最大差 ≤ 0.0021（门限 0.02），D2 FP32 各输出最大差 ≤ 1.9e-6。
- **两端 Worker**：Python Worker（ONNX FP32）与 Swift Worker（Core ML FP16）在上述三段片段上的画面决定
  （`crop_equals_frame`、`table_too_wide`、`table_inside_crop`/12 票）、分段与回合边界一致。Swift 调试构建处理
  `IMG_3324.mov` 全片快速分析耗时 3 分 4 秒，选中 `center_4x3`，得到 20 个回合。

## 4. 自动化测试

- `npm run typecheck`：通过。
- `npx vitest run`：121 个文件、1069 项通过（含用 Swift Worker 实际输出验证 macOS Main 组装 v6 结果与
  原生 `table_analysis` v3 的 `macos-native-analysis`）。
- `python -m pytest worker/tests`：343 项通过，1 项跳过；加 `TTCUT_V4_FIXTURES_DIR` 的五场馆测试通过。
- `swift test --package-path macos`：Core 34 项、Media 37 项通过；`TTCUT_NATIVE_TESTS=1` 的媒体集成测试和
  `TTCUT_V4_FIXTURES_DIR` 的五场馆测试通过。
- `npm run build:native:mac`：暂存 38 个资源，`verifyMacRuntime` 与组件检查对暂存结果通过。

### 交接补测（macOS arm64）

- 在 `487deb8f` 上用随包 FFmpeg 和 ONNX Runtime CPU 对照实验缓存。第四至六批各取 2 段 16:9 原片，中心 4:3 与全画面各 210 帧，和 `p_v1`、`p_full` 的最大绝对差分别为 5.96e-7、1.073e-6，逐帧 argmax 均无差异。仅覆盖这 6 段。
- `b5__kr_challenge…14764f98` 约 0.8 秒处原帧的左侧桌角约为 (223, 232)，D2 中位数 (226.5, 230.2)，冻结参考 (177.1, 244.9)。参考点可能偏移，尚未重新标注，保留原评估结果。
- 修复比赛集锦计划对 v6 原始起止直接加减秒数的问题。`tests/cli-matches.test.ts` 覆盖查询参数优先于设置、复核后重建计划、标准模式与手动补分混排。每分保留独立片段以关联比分。

### macOS Electron 与磁盘映像（2026-12-20）

macOS 27.0.1 arm64，应用代码 `7a93c6fe`，Electron 43.1.1，沿用 1.3.12 版本号。本地 ad-hoc 签名，仅作验证。证据保存在本机 `output/c5mac`。

- `npm run make:mac` 构建 App、DMG、ZIP。两个产物的 SHA-256 与构建清单一致，DMG 通过 hdiutil verify 和只读挂载。挂载应用通过 verify-macos-bundle.py 对 32 个 Mach-O 的签名、架构、依赖与最低系统版本检查。三个应用的 339 个文件及符号链接逐项一致，electron.icns 与新图标源文件一致。DMG SHA-256 为 `206610c16b22de4ee3608630284b84d85a464c02287e3b7be00a145b7d7030b9`。
- `npm run verify:mac:ui` 开发版真实 Electron，文件对话框使用测试输入。4 组通过，含损坏素材、批量手动标定、取消及重试、后台恢复和退出确认。
- 从只读挂载点运行 `node scripts/verify-electron-macos.mjs /挂载目录/TTcut.app`，设置 `TTCUT_VERIFY_FAST_VIDEO` 指向可自动标定的 b6-0b5124ee.mp4。23 项通过，含中英文设置页、D2 标定、v6 画面选择进度事件、标准分析、120 fps、HDR 两种传递函数、VFR、VideoToolbox、自定义时间轴和导出。设置页截图确认顺序及默认中档。历史编辑使用受控回合，HDR 和 VFR 使用合成素材。
- ZIP 解出的应用通过 preload 对 Joplin 原片第 90 秒起的 50 秒 H.264 测试片段快速分析，选中心 4:3，得到 4 回合。按前后档位（秒）1.5/0.5、2.5/1、2.5/2、5/4 导出全部回合，预期 14.6、17.8、19.8、25.0 秒，ffprobe 实测 14.615、17.818、19.786、24.992 秒，均在一帧内，全部完整解码通过。

## 5. 未验证项

以下项目**尚未执行，不可外推为通过**：

- Windows 全部项目：DirectML 探测与回退、D2 在 Windows CPU 上的耗时、正式构建机重新导出 ONNX 并更新清单、
  `verify-release.mjs`、NSIS 安装包（含新图标生成的页眉与侧边图）与签名；
- 单任务、批量和 CLI 各档位的完整交互矩阵与逐拍人工复核、「选择画面」文案可见性；
- macOS 正式 Developer ID 签名、公证及 Gatekeeper 分发验收；
- 设计第 11 节列出的耗时预算（1080p H.264、4K HEVC HDR、VFR 手机视频、2 小时长视频）及 HDR 素材上的两端对照；
- 更多视频及 Windows 上与实验缓存的逐帧概率对照，以及逐镜头切换改为整段单一画面后三类视频的逐回合对比；
- `b5__kr_challenge…14764f98` 偏差 68.7 px 的参考标注全片复核；
- 识别准确率与画面选择效果的重新评估。

## 6. 偏心保护对照（2026-12-21）

macOS arm64，develop 的 `d35f76ca` 加本地改动。前后保留相同的 A、B、C，以侧边距 0.03 的 v1 对照新增偏心保护的 v2。

- **冻结预测回放**。190 段中 29 段固定选画，161 段分别按两种采样方式回放。Swift 和 Python 的 322 组选画、原因及原始 4:3 票数全部一致。center 选 4:3 的数量从 57 降至 55，legacy 从 59 降至 55。两种采样下，已标注回合、非回合及起点的命中集合均未改变。这组数据复用了已有预测。
- **重新推理**。12 个输入包含同源视频的不同构图和时长。Swift/Core ML 和 Windows 代码路径的 Python/ONNX Runtime CPU 各跑新旧两版，共 48 次。各版本两端的选画、原因和默认剪辑边界一致（时间取到微秒）。7 个选画未变的输入，剪辑边界也未变。另 5 个由 4:3 改为全画面，其中 holiday_gym 和 elder_e_yellow_adjacent 两个原始短片前后均无回合，其余 3 个为偏心裁切样本。
- **片尾差异**。Joplin 从第 90 秒开始截取 50 秒，原构图前后均为 4 个回合，两种偏心裁切均从 5 个变为 4 个。片尾在准备发球或发球时截断。保持相同起点延长至 60 秒，原构图和 520 × 292 偏心构图前后均为 5 个回合。偏心版末段从 47.333–53.533 秒变为 48.833–53.533 秒。更换画面可改变剪辑边界，截断片尾的召回仍有不确定性。
- **验证范围**。TypeScript 类型检查通过，Vitest 1077 通过、111 跳过，Python 353 通过，Swift TTcutCoreTests 37 通过。重新构建并暂存 macOS 原生资源后，偏心样本返回 `table_off_center`。本轮未在 Windows 实机或 DirectML 上运行，也未使用用户问题视频原片。逐项对照保存在本机 `output/edge.RLOY/checks.json`。
