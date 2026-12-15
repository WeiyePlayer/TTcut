# 快速模式验证记录

快速模式使用冻结的 MobileNetV3-Small 学生模型（`student_last.pt`，SHA-256
`3ae84a10…`）和 v5 6 fps 解码策略（`rally_decoder_v5_merged75v_ema_6fps.json`，
SHA-256 `1296809b…`）。本记录只说明两端实现与源仓库参考实现的一致性，**不**说明
识别准确率；准确率仍以源仓库的评估为准。

## 环境

- 主机：Apple M5，macOS 27.0.1；分支 `feat/fast-processing-mode`（基于 `origin/develop`
  `68a0a311` 的未提交工作树），2026-12-14。
- Python 3.12、NumPy 2.5.1、OpenCV 4.13.0.92、ONNX Runtime 1.24.3（CPU）。
- FFmpeg：仓库暂存的 macOS FFmpeg 9.0.1（含 zimg）。
- Core ML：coremltools 9.0 / torch 2.7.0 转换；macOS OpenCV 4.11.0
  （core、imgproc、imgcodecs，仅 libjpeg-turbo 3.0.3）。
- 视频：本地测试集 `VID_*`（1080p、约 60 fps、含 VFR 与 HDR10+），以及由其派生的
  4K、竖屏和带 90° 旋转元数据的片段。

## M1：预处理

参考预处理为 `full_frame_cv2_area_height256_jpeg95_pil_rgb_imagenet_v1`：6 fps 抽帧、
OpenCV INTER_AREA 缩放到高 256、JPEG Q95 往返、RGB、ImageNet 归一化。脚本：
`scripts/compare-mobilenet-preprocessing.py`（开发用，需要 Pillow）。

| 视频 | 用 OpenCV 解码 JPEG | 不做 JPEG 往返（A） | FFmpeg area 缩放（B） |
| --- | --- | --- | --- |
| 163217 | 一致 | MAE 0.015，回合一致 | MAE 0.015，回合**不同** |
| 165332 | 一致 | MAE 0.017，回合**不同** | 回合**不同** |
| 160848 HDR10+ | 一致 | MAE 0.020，回合**不同** | 回合**不同** |
| 4K 片段 | 一致 | MAE 0.016，回合**不同** | 回合**不同** |
| 竖屏 / 旋转 | 一致 | 回合一致（均无回合） | 回合一致 |
| 113817（VFR） | 一致 | MAE 0.010，回合**不同** | 回合**不同** |

结论：用 OpenCV 解码 JPEG 与 PIL 参考的概率完全相同（MAE 0）；两种省略 JPEG 往返的
候选都会改变回合，因此两端都保留 JPEG Q95 往返，记作
`full_frame_cv2_area_height256_jpeg95_cv2_rgb_imagenet_v1`。

HDR：同一 HDR10+ 视频直接解码与经 TTNative 相同色调映射链得到的回合边界不同，因此
Windows 也使用 macOS 的色调映射链，请求 v6 携带 `hdr` 字段。

**滤镜线程数**：sliced 的 zscale/swscale 输出与线程数有关（HDR 帧在 1–2 线程与 4 线程以上
不同，平均差 0.21/255）。Python Worker 加 `-filter_threads 1`，macOS 读取器的抽样图也固定
1 线程，结果与机器核数无关。因此上表 HDR 行（默认线程数）与下文数值不同。

## 解码器一致性

`macos/scripts/make_mobilenet_parity_fixtures.py` 用源仓库自己的
`rally_detection.pipeline.recognize` 和 `ttcut_small.mobilenet_small.convert_result`
生成 `macos/Tests/Core/Fixtures/mobilenet-v5-parity.json`：7 段真实 6 Hz 分数 +
6 个合成边界用例（交替回合、强噪声、以回合开头、全 other、单帧、均匀分布），共
30 个参考回合、22 个保留回合。

- Windows：`worker/tests/test_mobilenet_decoder.py` 要求段落、回合与 TTcut 过滤结果完全相等。
- macOS：`MobileNetRallyDecoderTests` 要求帧号、时间和标签完全相等；仅 `mean_score`
  允许 1e-12（矩阵乘法求和顺序）。Swift 端复刻 NumPy 的 pairwise 求和，3000 组随机
  数组上与 `np.mean` 逐位相同。
- 两端都拒绝哈希不同的策略字节（含 CRLF）。

## macOS 输入逐字节一致

`macos/scripts/make_mobilenet_sampling_fixtures.py` 记录 Python Worker 每帧模型输入
（float32 CHW）的 SHA-256；`MobileNetSamplingTests` 用 TTNative 读取同一视频比较。

结果：7 段视频（163217、160848 HDR10+、161136 HDR10+、113817 VFR、4K、竖屏、
旋转 90°）共 1702 帧，帧数与每帧输入全部逐字节相同。合成帧的 JPEG 预处理固定为
已提交的 `mobilenet-preprocessing.json`。

## Core ML 精度门禁

`macos/scripts/verify_mobilenet_coreml.py` 用同一输入比较 ONNX CPU 与 Core ML，再经
同一解码器比较回合（10 段视频，含 2 段 HDR10+、4K、竖屏、旋转）。

| 配置 | 概率最大误差 | 回合完全一致 |
| --- | --- | --- |
| FP32，CPU | ≤ 2.0e-6 | 10/10 |
| FP16，CPU + 神经网络引擎 | ≤ 0.043 | 8/10（160848 HDR10+、4K 边界移动 1–2 帧） |

结论：macOS 随包 FP32 CPU 版本；暂存脚本拒绝 FP16 或绑定其他权重的模型。
转换脚本的 6 种形状张量检查（宽 64–1024、批 1–16）FP32 概率最大误差 1.3e-6。

## 端到端

- Windows Python Worker（macOS 上以 CPU 运行，DirectML 不可用并记录回退原因）：
  113817 得到 `[0, 6.833] [16.667, 26.0] [48.667, 53.833]`，与参考相同。
- macOS `TTcutWorker analyze_fast`（debug 构建）：113817、161136 HDR10+、160848 HDR10+、
  4K、旋转片段的回合与 ONNX 参考完全一致。60 秒 1080p60 视频约 10 秒。

## Windows x64 实测（2026-12-15）

基于 `698e40d` 和本地 Windows WPD 改动。随包模型 SHA-256 与清单一致
（`d7f0b74a…`）。本机证据目录为 `output/windows-698e40d-1797317404582/`。

- 使用随包 NumPy 2.5.1，快速模式 Python 测试 31 项通过。系统 NumPy 1.26.4 在
  9 个对照中仅有 `mean_score` 的末位差异，最大 2.22×10⁻¹⁶。
- `test1.mp4`（1920×1080，HLG，37.134 秒）得到 223 个样本。DirectML 以
  455×256、批次 32 连续探测 3 次通过。CPU 批次 16。两端回合边界相同，分别为
  0–11.667、15.167–24.333、24.667–37.134 秒。段落与回合中仅平均分数有差异，
  最大 1.57×10⁻⁷。注入 DirectML 推理异常后只回退一次，结果与 CPU 完全一致。
  见 `directml.json`、`cpu.json`、`fallback.json`。
- 随包 FFmpeg 对上述视频、DV 8.1 和 DV 8.4 样片分别生成 223、1579、1579 帧输入，
  逐帧哈希见 `sampling.json`。没有相同样片的 macOS 哈希，无法判定逐像素一致。
- 打包后通过 Electron 实测设置快速模式、跳过标定、识别、导出，28.023 秒成片
  完整解码通过。Redmi K70 导入后自动快速分析并预选原手机，回传成片与本地 SHA-256
  一致。见 `app.json`、`phone.json`、`send.json`。
- `npm.cmd run test:e2e -- --max-failures=1` 打包成功，旧组件导入用例等待
  「导入组件」超时，另 10 项未执行。现行设置页显示内置组件。见 `e2e.log`。

## 未验证

- Windows 与 macOS 同源 HDR 逐像素对照、完整 E2E 套件、安装器与签名。
- macOS：Electron 端到端（`verify:mac`）、发布构建打包与签名。
- `scripts/export-onnx-models.py` 需在 Windows 正式构建环境重跑以写入完整清单（本机
  导出的 `mobilenet_small.onnx` 使用 torch 2.15.0，仅用于开发验证）。
- 识别准确率：未在本仓库重新评估。
