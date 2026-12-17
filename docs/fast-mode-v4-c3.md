# 开发任务｜替换 TTcut 桌面端「快速」模型

基线为 `origin/develop@7ddfe7e4`。Windows 和 macOS 的新「快速」任务统一使用 **MobileNetV4-Conv-Medium V2 ep08 EMA → Balanced Viterbi → C3**。替换现有 MobileNetV3-Small + v5 解码和固定 2 秒过滤。单任务、批量任务、结果页、历史重开和导出都在范围内。

保留「标准 / 快速」入口、现有默认选择和手动调整能力。标准模式的 BlurBall、球台、落点、记分牌及开发态 TrackNet 路径保持原行为。无需增加模式、联网调用 Gemini、重训、重新选参或发布版本。Gemini Decision 2 仅涉及训练来源。

## 1. 先锁定交付物

配套文件为 `TTcut-ep08-C3.zip`，单独交付，不进 Git。解压后校验 `SHA256SUMS`。训练工作区为 `/Users/weiye/DOS/MobileNet-V3-Small-02f8563`，其中 `v4_student/` 尚未纳入该仓库提交，仅检出 `02f8563` 无法复现。包内 `reference/` 是关键源码快照，供移植查阅，不是完整训练环境。

| 包内文件 | 用途 |
|---|---|
| `models/best_f1.pt` | 来自 `v4_student/runs/v2_36k_mixed/`，读取 `payload["model"]`。勿用 ep07 的 `best_balanced.pt` |
| `models/mobilenetv4_v2_ep08_fp32.onnx` | Windows 首选候选，opset 20，动态 batch，固定空间尺寸 |
| `models/MobileNetV4_ep08_fp16.mlpackage`、`models/MobileNetV4_ep08_fp32.mlpackage` | macOS 优先验证 FP16，FP32 用于对照和定位偏差 |
| `fixtures/balanced.json`、`fixtures/summary.json`、五份场馆 JSON | 完整参数、汇总、逐采样点输入与预期输出。无需原视频即可验证解码到导出区间 |
| `reference/v4_student/deploy_eval.py` | 查看转换选项和模型输入输出。运行时只分发对应平台所需资产 |

源权重 SHA-256 为 `ec790ac03f0e09ec1db4f204db815d9265b2e551d6baced9483dafe2dab02aa9`，交接 ONNX 为 `3af6b91888a7715e3a73b41c5749cdbcb0865daccf3467fc88c1d6f603b74005`。重新导出须记录工具版本、新哈希和等价性证据。

## 2. 双端算法契约

### 从视频到概率

按 `reference/v4_student/scan_video.py` 和 `round2_data.py` 实现。先按旋转元数据得到显示宽高 W、H。令 u = min(floor(W/4), floor(H/3))，取 4u × 3u，左、上偏移分别为剩余宽、高除以 2 向下取整。u 为零时报输入错误。参考 FFmpeg 滤镜如下，花括号替换为整数。

```text
setpts=PTS-STARTPTS,fps=fps=6:start_time=0:round=near,crop={cw}:{ch}:{left}:{top},scale=340:255:flags=bicubic
```

- 输出 RGB24，按通道除以 255 后减均值 (0.485, 0.456, 0.406)，再除以标准差 (0.229, 0.224, 0.225)。移除旧全幅高 256、INTER_AREA 和 JPEG Q95 往返。保留原视频供预览和导出，裁剪只用于识别。
- ONNX 输入 `input` 为 FP32 [N,3,255,340]，输出 `logits` 为 [N,3]。Core ML 按模型描述适配。仅做一次 softmax，固定顺序 [serve, play, other]，校验形状、有限值与归一化。索引 i 对应 i/6 秒。批次只切推理，整段连续解码。
- 单独验证 VFR、旋转、非零起始 PTS、奇数裁剪偏移及 HDR。现有 HDR 色调映射与参考扫描链可能产生差异，单列对照结果，不把 SDR 一致性外推到 HDR。

### 从概率到原始回合

以 `ttcut_compare.py` 的 `BALANCED_VITERBI_CFG` 和 `temporal_decoder.py` 的 `decode_viterbi` 为准。策略 ID 为 `E5a_sm_moving_average0.50_vit_sc0.15_m1.15_cb0.70`。

1. 使用 float64 做居中 3 点均值，首尾只取有效样本并归一化。发球概率乘 1.15 后重新归一化，发射分为 log(clip(p, 1e-7, 1))/6。
2. 用倍率调整前的平滑概率确认对打。play ≥ 0.55 且 ≥ other，允许间隔最多 2 帧，间隔中 serve 峰值 ≥ 0.55 且均值高于 play 时禁止跨越。合并后至少 3 帧。向前看最多 15 帧，不跨上次对打结束。serve ≥ 0.25 且 ≥ play 的位置给发球加 0.70/6 分。
3. 行为来源、列为目标，转移代价矩阵为 `[[0,0,0.25],[0.45,0,0],[0,0.30,0]]`，切换另加 0.15，同态为零。最短驻留为 [2,3,3] 帧。按参考实现处理初末状态、同分和回溯，关闭额外 lookback。禁止再叠加 v5 特征或平滑。
4. 复用 `reference/rally_detection/decoder.py` 的 `segments`、`assemble_rallies` 语义。按 N/6 组装，连续同类成段，发球接对打归入同回合，遇 other、时间断开或对打后新发球就分开。保留原始阶段与 ID，直接送入 C3。

### C3 默认剪辑

按 `reference/v4_student/c3_policy.py` 实现。令 D 为视频流实际时长，S、E 为原回合与 [0,D] 的交集边界。先丢弃 E ≤ S，再累计各 play 阶段与 [S,E] 相交的秒数 P。阈值按 P + 1e-9 比较。所有保留片段的终点均为 min(D, E + 0.2)。

| 回合类型 | 保留条件 | 默认起点 |
|---|---|---|
| serve_and_play | P ≥ 1.5 秒 | max(S, 首个 play 起点 − 2.5) |
| play_only | P ≥ 2.0 秒 | max(0, S − 0.6) |
| serve_only | 直接保留 | max(S, E − 2.5) |

有发球但对打不足 1.5 秒的整个回合丢弃，不得转成纯发球。短发球不额外前补。识别边界、默认剪辑和用户调整分开保存。预览和导出共用最终选区，禁止重复补偿。仅在生成连续导出区间时合并重叠或相接区间（容差 1e-6 秒），不吞并回合列表，不跨正间隙套用标准模式规则。

## 3. 实施顺序与代码入口

| 顺序 | 交付与检查点 |
|---|---|
| 1 共享契约 | 在 [contracts.ts](../src/shared/contracts.ts) 为新快速请求、结果定义独立可辨识版本，建议方法名 `mobilenet_v4`。明确记录模型与哈希、预处理版本、6 fps、解码 ID、C3、阶段及原始和默认边界。按类型校验阶段、时序、视频范围与阈值。保留旧 `mobilenet_small` 结果 v4 的严格读取和原剪辑语义。新旧缓存键隔离。 |
| 2 Windows | 同步 [Main](../src/main/analysis.ts)、[组件检查](../src/main/components.ts)、`worker/ttcut_worker/{request,worker,mobilenet_analysis,mobilenet_sampling,mobilenet_onnx,mobilenet_decoder,directml_probe}.py`。验证 DirectML 真正执行、固定批次和尾批、CPU 回退及取消清理。回退仍用同一 ep08，记录实际 provider 和原因。 |
| 3 macOS | 同步 `src/main/macos/{analysis,runtime}.ts`、`macos/Sources/Worker/main.swift`、`NativeBridge/TTNative.cpp` 及其头文件、`Core/MobileNetRallyDecoder.swift`。检查 Core ML 输入布局、编译缓存、最低系统兼容性及批尾处理。转换样本的 macOS 15+ 要求须与产品支持范围核对。 |
| 4 剪辑和界面 | 更新 [small-rally-policy.ts](../src/domain/small-rally-policy.ts)、[segments.ts](../src/domain/segments.ts)、`App.tsx`、`MultiTaskPage.tsx`。集中判定两代快速方法，检查所有 `mobilenet_small`、`min_play_seconds`、`minPlaySeconds` 和 `MIN_PLAY_SECONDS` 分支。新结果不能经过旧 2 秒校验或二次过滤。纯发球可播放、调整、取消勾选和导出，重开历史不重算。 |
| 5 资源和打包 | 更新 [资源清单](../resources/model-manifest.json)、`scripts/{export-onnx-models.py,fetch-model-assets.mjs,verify-model-assets.mjs,stage-macos-runtime.py,verify-release.mjs}`、运行时路径和相关文档。替换旧快速资源及策略白名单，核对文件大小、哈希、版本和许可。缺失或错配须明确报错，不能静默调用旧模型或标准模式。 |

## 4. 验收与交付

**先验收同一份概率。** 将各场馆 JSON 的 `probs` 分别传给 Python 和 Swift，逐帧比对 `labels`（0/1/2），再核对 `raw`、`clips` 和 `export_intervals`。类别、数量、顺序、来源 ID 一致，时间误差 ≤ 1e-6 秒。出现差异时输出首个不同采样点及前后概率、阶段和剪辑边界。

| 场馆 | 采样点 | 原始回合 | C3 保留 |
|---|---:|---:|---:|
| joplin | 5833 | 62 | 59 |
| kaiqiu-purple | 5080 | 58 | 54 |
| liverpool-league | 4615 | 63 | 49 |
| njttc | 8190 | 100 | 82 |
| whu-elite | 8084 | 100 | 89 |
| 合计 | 31802 | 383 | 333 |

333 个回合含 320 个发球接对打、10 个纯发球、3 个纯对打。**271 是同一 ep08 + Balanced 沿用旧 2 秒过滤的结果**，现役 V3 + v5 在该实验中为 343。C3 相对 271 多保留 52 个短对打和 10 个纯发球。数量变化无法证明准确率提升。新增片段尚待视觉复核。

**再验收产品链路。**

- 自动化覆盖全 other、空输入、纯发球长短、两类对打阈值上下及等值、视频首尾截断、连续回合、重叠补偿、跨推理批次、旧历史、新旧资源错配。补齐 `tests/analysis-fast-mode.test.ts`、`tests/small-rally-policy.test.ts`、组件和 macOS runtime 测试、`worker/tests/test_mobilenet_*.py` 及 Swift 采样和解码测试。运行 typecheck、Vitest、pytest 和对应平台 Swift 测试。
- 同一视频逐层对比参考 RGB、张量、logits、概率、标签及导出边界。按后端报告最大和平均概率误差、Top-1 一致率及回合增删、边界差异。FP16 或视频解码引起的差异逐项解释并复核，不能用同概率测试代替实机验收。原视频另从获授权的本地验证集读取，包内不含视频。
- Windows 真机测 DirectML 与 CPU，Apple Silicon 真机测 Core ML。各自用打包应用验证单任务、批量、取消重试、重开历史、手调、预览与实际导出，并回归标准模式。对照 V3 记录同机同视频冷启动、端到端耗时、峰值内存、包体变化，重点报告 Windows CPU 降速风险。
- 交付代码、可复现的模型生成与校验步骤、测试和差异报告。报告列明提交、主机、系统、运行时、实际执行后端、模型哈希、样本、命令及日志。未测平台标待验收。回滚时成套恢复旧快速入口、模型、策略和清单，保留新历史读取能力。双端实机证据齐备后再评估上线。
