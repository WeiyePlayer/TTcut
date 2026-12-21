# TTcut 下一版分析链路开发方案 · V3 + C5 + TableNet D2

**下一版 Windows 和 macOS 的快速模式采用 V3 + C5，球桌模型统一改用 TableNet D2：快速模式用它选画面，标准模式用它自动标定，自动标定默认开启。**

| 项目 | 下一版 | 现行 |
|---|---|---|
| 回合模型 | 混合微调 Step 1250，同一套权重处理 4:3 和全画面 | V2 ep08，只处理 4:3 |
| 快速模式输入画面 | 分析前由 D2 对整段视频选定 4:3 或全画面，分析中不再改变 | 固定居中 4:3 |
| 快速模式剪辑 | C5：`serve_and_play` 起点为 `max(rally_start, first_play_start − 1.5)`，其余沿用 C3 v2；设置中的回合前/后时间按档位在此基础上增减，自定义片段同样生效 | C3 v2，发球最多保留 2.5 秒；回合前/后时间对快速结果不生效 |
| 标准模式自动标定 | D2（TableNet `frozen_D2_v1`），12 帧中心采样多帧聚合，默认开启，失败转手动 | Uplifting SegFormer++ B2（`table_analyze.onnx`），11 帧峰值聚类 |
| CLI 默认分析模式 | 快速；只有按板数筛选或显式要求标定、标准模式时才用标准模式 | 跟随桌面设置，产品默认为标准 |
| 回合后时间默认档 | 「中」（标准模式 2 秒，快速模式 +0.5 秒） | 「短」（1 秒） |
| 应用图标 | 新图标（胶片框内球拍与球） | 现行 `ttcut-icon.png` |
| 不变 | BlurBall 球追踪、落点、记分牌、手动标定与预标定、「标准 / 快速」入口与默认选择 | — |

V4 不采用，不再安排盲审。本方案以实验使用的 TTcut 1.3.12 源码 `c25945a8` 为基线，代码入口已对照当前 `develop`（`5c86b2b5`）核实。实验中的 V3 按镜头切换画面；产品改为整段视频只选一次，规则见第 5 节。D2 的模型、采样、后处理和参数以开发包 `tablenet/runs/phase5/D2_developer_v1.zip`（下称「D2 开发包」）为准，开发包内的 `TABLENET_D2_HANDOFF.md` 是本文第 4、5、7 节的来源。以上改动尚未集成。

| 首次对打前的时间 | C3 保留 | C5 保留 | 起点推后 |
|---:|---:|---:|---:|
| 0.8 秒 | 0.8 秒 | 0.8 秒 | 0 |
| 1.5 秒 | 1.5 秒 | 1.5 秒 | 0 |
| 2.0 秒 | 2.0 秒 | 1.5 秒 | 0.5 秒 |
| 4.0 秒 | 2.5 秒 | 1.5 秒 | 1.0 秒 |

## 1. 本次改动的边界

- **回合识别。** 模型换成实验工作区的 `v4_student/runs/v3_dual_pilot/selected.pt`，即 Step 1250 的 EMA 权重，SHA-256 为 `19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f`。架构、6 fps 采样、`serve / play / other` 三类输出及 Balanced Viterbi 解码参数都与现行相同。4:3 输入仍为居中裁取、缩放到 340 × 255；全画面输入为整幅画面等比缩放到 448 × 252 以内，空出部分填黑（原生 16:9 时恰好铺满，与实验一致）。任何宽高比的视频都参与画面选择。画面选择只影响识别，预览和导出沿用原画幅。
- **D2 是唯一的球桌模型。** 快速模式在分析前用它选定画面，不弹出标定，角点也不交给后续流程。标准模式用它生成自动标定的四个角点。两种模式共用同一套采样、推理和后处理代码。之前评估的 T0（`A_full_geometry/best_crop.pt`）不再采用。
- **C5 只改默认起点。** 只改合并、裁界、过滤之后 `serve_and_play` 的 `default_clip_start_time_seconds`。原始回合、阶段、入选条件、默认终点和用户编辑全部保留。单任务、批量和复用同一路径的 CLI 任务遵循同一规则。
- **CLI 默认快速模式。** CLI 任务不再继承桌面设置的分析模式，默认快速；按板数筛选时才转为标准模式（第 8 节）。桌面端「标准 / 快速」的入口和默认选择不变。
- **回合前/后时间作用于快速模式。** 新快速结果（v6）在生成片段、导出和自定义初稿时，按设置档位在策略边界上增减（第 3 节末）。v4、v5 历史记录照旧不受设置影响，已保存的自定义草稿不变。
- **标定方案保持现状。** 自动标定只替换模型和多帧聚合，输出仍是屏幕顺序的四个角点，交给现有 `TableCalibration` 及其几何检查。手动标定、预标定和下游坐标系都不变。不识别长边和短边，也不把它作为拦截条件。
- **不重新训练，不开放开关。** 不新增画面、策略或模型开关。自动标定沿用现有设置，默认 `automatic`。需要从现有权重导出 Step 1250 的两种输入尺寸和 D2，各提供 ONNX 与 Core ML 两种格式。已保存的结果、标定和草稿按保存时的策略打开。

现行依据为[策略 JSON](../resources/models/rally_decoder_v4_balanced_viterbi_ep08_6fps.json)、[Python 解码器](../worker/ttcut_worker/mobilenet_decoder.py)、[Swift 解码器](../macos/Sources/Core/MobileNetRallyDecoder.swift)、[球桌标定](../worker/ttcut_worker/table_analyze.py)及[现行验证记录第 1 节](fast-mode-validation.md)。[早期 C3 方案](fast-mode-v4-c3.md)描述的是保留独立纯发球的旧版行为。现行 `c3_v2` 先合并被短暂遮挡分开的回合，再丢弃独立纯发球。

## 2. 选择依据与风险

### V0、V3、V4 在 C5 下的对照

实验复用逐帧概率缓存，未训练、未推理，三种方案都使用 TTcut 的 `recognize()` 和 `ttcut_rallies()`，起点统一按 C5 计算。打分只用已有的人工答案。这些题目是从 V0 与 V3 有分歧的地方抽取的，只能比较方案之间的相对多少，不代表召回率。依据为实验工作区的 `v4_student/runs/v4_hybrid_compare/report.md`。

| 排除 Liverpool 后 | V0 | V3 | V4 |
|---|---:|---:|---:|
| 远景起点合格（69 题） | 51 | 53 | 56 |
| 远景回归真回合保留（14） | 4 | **10** | 5 |
| 自拍真回合保留（93） | 51 | **89** | 65 |
| 191 段的保留率（含 Liverpool） | 27.2% | 28.8% | 28.0% |

V3 的远景起点不差于 V0，近景保住的真回合明显更多。V4 的远景起点最好，但近景只拿到 V3 收益的约三分之一。Liverpool 那段视频贡献了 V3 起点不合格 16 题中的 12 题，按决定不计入。

### 按整段视频选择画面的离线验证

逐镜头 V3 在 161 段原生 16:9 视频（不含 Liverpool）中，有 112 段全程选全画面，45 段全程选 4:3，只有 4 段中途切换。所以整段视频只选一次，几乎不损失信息。

D2 的阈值搜索沿用同一批 V3 + C5 回合结果，只切换两种已有画面。清单共 192 段，排除 Liverpool 和缺少 V3 结果的竖屏 `self__VID_20241019_170610` 后，190 段计入时长，其中 161 段可切换、29 段固定。比较两种抽样：「旧」从 24 帧中取下标 1、3…23，「中心」即生产采用的 `(i + 0.5) / 12`。宽度门槛从 0.480 扫到 0.560，步长 0.001。依据为 D2 开发包第 2 节和 `metrics/center_sweep.csv`、`legacy_sweep.csv`。

| 抽样 | 门槛 | 选 4:3 /161 | 保留时长 | 自拍 /93 | 远景回归 /14 | 未见远景 /10 | 远景起点 /69 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 旧 | 0.520 | 56 | 28.40% | 79 | 10 | 5 | 53 |
| 旧 | 0.528 | 59 | 28.77% | 89 | 10 | 5 | 53 |
| 中心 | 0.520 | 55 | 28.43% | 80 | 10 | 5 | 53 |
| **中心** | **0.528（采用）** | 57 | 28.79% | **89** | **10** | **5** | **53** |
| 中心 | 0.530 | 59 | 28.70% | 89 | 10 | 5 | 51 |

- **门槛取 0.528。** 选参条件为：两种抽样的远景回归、未见远景和远景起点分别不少于 10、5、53，已标非回合保留不超过 3；在此前提下，让两种抽样中较低的自拍命中数最大。满足条件的共同网格为 0.527 至 0.529，取中间值。四项命中数与逐镜头 V3（89、10、5、53）持平，保留时长略增。
- **门槛离上界很近。** 中心抽样下的稳定区间约为 [0.526723, 0.529191)，上界由 `rttvr-germany`（宽 0.529191）决定，距 0.528 只有约 0.0012。平台之间的解码或推理差异可能让临界视频翻转，验收时优先复核（第 10 节）。
- **选参用到了已有的远景测试指标。** 泛化还需要新机位确认。
- **12 帧沿用此前的结论。** 8 帧和 6 帧时，`shanghai-elite` 这类机位多变的视频开始选错。

### C5 的依据与仍需关注的风险

- **时长。** 对 191 段视频，C5 相对 C3 少保留约 12%：V3 由 32.7% 降至 28.8%，即每小时原视频少保留约 2 分 20 秒。930 个发球接对打的起点推后，最多推后 1 秒；终点均不变，起点也没有提前。依据为 `v4_student/runs/c5_compare/report.md`。
- **盲审。** C3/C5 盲审共 60 个独立案例：C5 更好 31 例，都可以 28 例，C3 更好 1 例，因 C5 截断而选 C3 0 例。
- **首拍判晚。** V3 有时把发球后的前一两拍仍判为发球。在 33 条已确认的发球截断案例中，V3-C5 有 7 条晚于合格线，其中 5 条来自 Liverpool。若首次对打被判晚，1.5 秒的上限可能切掉抛球或触球，实机复核应优先检查这些位置。

## 3. C5 算法契约

### 计算顺序

1. 保持 `recognize` 的标签、阶段和原始回合组装不变。令 `D` 为有效视频时长。若 `video_duration_seconds` 为正，取其与 `duration_seconds` 的较小值，否则取 `duration_seconds`。采样序列的长度用于解码，生产边界以实际视频流为限。
2. 排除起点不小于 `D` 的原始回合。按原顺序，仅当后一段是 `play_only`，且间隔在 `[-1e-9, 1.5 + 1e-9]` 秒内时，接到上一段。保留第一段的来源 ID，追加阶段，允许连续合并。后段出现新发球就分开。前段即使只有发球也先参与合并。
3. 将合并后回合裁到 `[0, D]`，得到 `S`、`E`。丢弃 `E <= S` 的回合。将每个阶段与 `[S, E]` 取交集，移除空阶段。`P` 为所有有效 `play` 阶段时长之和，忽略中间空隙。`T` 为**第一个**有效 `play` 阶段的起点。
4. 按下表过滤并计算默认区间。比较时给 `P` 加 `1e-9` 秒容差，不提前取整。保留原始 `start_time_seconds = S`、`end_time_seconds = E`、`source_rally_id` 和阶段。过滤后沿用现有连续编号。

| 合并后类型 | 保留条件 | 默认起点 | 默认终点 |
|---|---|---|---|
| `serve_and_play` | 有有效对打且 `P + 1e-9 >= 1.5` | `max(S, T - 1.5)` | `min(D, E + 0.2)` |
| `play_only` | `P + 1e-9 >= 2.0` | `max(0, S - 0.6)` | `min(D, E + 0.2)` |
| `serve_only` | 丢弃 | — | — |

发球接对打未达门槛时整段丢弃。C5 不按上一片段终点或镜头切点另设下限，不使用固定前补，不再调用旧版 `compute_clip_intervals`。跨镜头和相邻默认区间重叠仍可能发生。

### 可直接写入测试的不变量

对于同一份概率和时长，令 `L = T - S`。发球接对打的起点变化满足

```text
C5_start - C3_start = min(L, 2.5) - min(L, 1.5)
                    = min(1.0, max(0, L - 1.5))
```

因此每个 C5 默认区间都是对应 C3 区间的子集。只允许发球接对打的起点推后 0 至 1 秒。相同输入的入选回合数量、顺序、类型、ID、阶段、识别边界和默认终点必须完全一致。导出区间的并集时长不能增加。起点推后可能拆开之前相接的区间，**合并后的区间数仅对指定样本断言**。

三个 1.5 秒参数要独立定义。`max_serve_lead_seconds` 决定保留多少准备时间，`min_play_with_serve_seconds` 决定回合是否入选，`split_merge_max_gap_seconds` 决定是否桥接断开的对打。只调整第一个。另一个易误改的值 `decoder.context_lookback_sec` 继续为 **2.5 秒**，修改它会改变识别结果。

### 回合前/后时间的档位增减

设置中的「回合前时间」「回合后时间」仍是两种模式共用的一份，存储值不变（回合前 1.5 / 2.5 / 5 秒，回合后 0.5 / 1 / 2 / 4 秒）。标准模式照旧按秒数使用。快速模式按档位换算成增减量，叠加在策略输出的默认边界上：

| 回合前时间 | 存储值 | 快速模式起点 | | 回合后时间 | 存储值 | 快速模式终点 |
|---|---:|---:|---|---|---:|---:|
| 短 | 1.5 | 推后 0.5 秒 | | 极短 | 0.5 | 提前 0.3 秒 |
| 中（默认） | 2.5 | 不变 | | 短 | 1 | 不变 |
| 长 | 5 | 提前 0.8 秒 | | 中（默认） | 2 | 延后 0.5 秒 |
| | | | | 长 | 4 | 延后 1 秒 |

- **回合后时间默认档改为「中」。** [settings.ts](../src/main/settings.ts) 的 `post_roll_seconds` 默认值由 1 改为 2，标准模式的默认回合后时间因此由 1 秒变为 2 秒。已经保存过设置的用户保留原档位。单任务页面的初始值（[App.tsx](../src/renderer/App.tsx) 中的 `post_roll_seconds: 1`）和批量页面的默认选项同步修改。
- **计算方法。** 令策略默认区间为 `[a, b]`（v6 结果中的 `default_clip_start_time_seconds` 和 `default_clip_end_time_seconds`），增减量为 `Δpre`、`Δpost`（提前或延后为正）。
  - 起点 `a' = clamp(a − Δpre, 0, U)`。上限 `U`：`serve_and_play` 为第一个有效 `play` 阶段的起点 `T`，`play_only` 为 `S`。即「短」档推后起点时不切进对打。若 `a` 本身已大于 `U`，保持 `a`。
  - 终点 `b' = clamp(b + Δpost, a' + 1 帧, D)`。「极短」档允许终点早于 `E + 0.2`，最多比 `E` 早 0.1 秒。
  - 之后照常应用排除区间、合并和导出校验。增减后相邻片段相接或重叠时，按现有规则合并（下一段起点不晚于上一段终点加 `1e-6` 秒）。
- **作用范围。** 「所有回合」、精彩筛选、批量导出、CLI 导出计划和自定义初稿（`createCustomClipDraft`）都使用增减后的边界。精彩筛选仍按原回合时长判断，不受增减影响。用户手调、拆分或恢复草稿后，以编辑后的区间为准。
- **实时按当前设置。** 增减不写入结果文件，v6 的 `default_clip_*` 字段仍是 C5 原值，契约校验不变。修改设置后，打开的 v6 记录在下次生成片段或新建自定义初稿时使用新档位，与标准模式一致。v4、v5 结果不使用增减，行为与现在相同。
- **实现位置。** [segments.ts](../src/domain/segments.ts) 的 `rallyLeadInStart` 和 `rallyClipEnd` 目前对快速结果直接返回策略边界，并注明「Fast results ignore the configured rolls」。改为按结果版本区分：v6 走上述增减，旧版本保持原逻辑。档位换算放在 [small-rally-policy.ts](../src/domain/small-rally-policy.ts)，以存储值查表，未知值按「中」处理并记录。CLI（[cli-jobs.ts](../src/domain/cli-jobs.ts)）和 match-update 查询中传入的秒数，按同一张表换算。设置页说明文案（`preRollSettingDetail`、`postRollSettingDetail`）补充快速模式的含义，中英文同步。
- **设置页位置。** 回合前/后时间卡片（[App.tsx](../src/renderer/App.tsx) 中的 `timing-settings-card`）移到「处理模式」和「记分牌样式」之间。设置页顺序变为：语言、处理模式、回合前/后时间、记分牌样式、硬件加速（仅 macOS）、可变帧率、球台标定、组件、版本。只改卡片在 JSX 中的位置，样式不依赖顺序，不需要改 CSS。[app-workflow.test.tsx](../tests/app-workflow.test.tsx) 与 E2E 中涉及设置页的断言和截图按新顺序核对，[dpi-layout.spec.ts](../tests/e2e/dpi-layout.spec.ts) 复核不同缩放下的布局。

## 4. D2 共享采样与推理

快速模式选画面和标准模式自动标定共用一个 D2 模块。Python 端放在 `worker/ttcut_worker/` 下，Swift 端放在 `macos/Sources/Core/` 下，两端常量与样本测试一致。参考实现为 D2 开发包 `reference/` 下的 `model.py`、`geometry.py`、`crop.py`，与实验工作区 `tablenet/phase2/` 和 `tablenet/geometry.py` 的同名文件逐字相同。

1. **模型。** 权重为 D2 开发包的 `reference/best_crop.pt`，SHA-256 `0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df`。按 `config.json` 构造 `TableNetV2`（`medium`、FPN 128、`pretrained=False`），严格加载 checkpoint 中的 `model`，切到 eval 模式。不重新挑选权重。导出时记录运行库、精度、平台和导出文件的哈希。
2. **取帧。** 设有效时长为 `D`，取 12 帧，第 `i` 帧（i = 0…11）位于 `(i + 0.5) / 12 × D` 秒，上限为 `D − 0.25`，下限为 0。按显示方向解码，处理旋转和非方形像素；HDR 视频先做与识别相同的 Hable 色调映射。沿用 [table_analyze.py](../worker/ttcut_worker/table_analyze.py) 中 `_decode_sample_frames` 的 seek、预滚动和 VFR 处理，只把采样位置换成上述 12 个。记录每帧的请求时间和实际 PTS。缺帧或 PTS 重复的帧不重复计票。
3. **预处理。** RGB 帧用 bilinear 等比缩小到长边不超过 768，再等比放入 512 × 288，居中填充 RGB(114, 114, 114)。除以 255 后按 ImageNet 均值 (0.485, 0.456, 0.406) 和标准差 (0.229, 0.224, 0.225) 归一化，排成 NCHW。记录实际的缩放和平移，用于把坐标逆变换回显示画面。始终使用未裁切的原画面。
4. **解码。** 对 9 张原始热图各取峰值，步长 4，二次插值偏移限制在 ±0.5。热图分数不过 sigmoid；存在、出框和可见性三项输出过 sigmoid。取分数大于 0.15 的点拟合单应矩阵，至少 5 点，逐次删除残差最大的点，直到最大残差不超过 4（512 × 288 输入空间）或只剩 5 点。拟合无效时退回原始四角。四角保留网络输出的通道顺序，需要屏幕顺序时另行排序（第 7 节）。
5. **可靠帧。** 同时满足以下条件：存在概率 ≥ 0.5；出框概率 < 0.5；`validate_quad(allow_margin_ratio=0.6)` 通过；前四个角的最低分数 ≥ 0.20。每帧保留失败原因。单帧可靠不代表整段可以自动标定。

12 帧的 D2 推理量很小，耗时主要在 12 次 seek 和解码上，需要在验收中实测记录（见第 11 节）。

## 5. 快速模式：分析前选定整段画面

所有宽高比的视频都进入决策，整段只决定一次。参考代码 `crop.py` 的默认门槛 0.50 不用于这里，生产实现显式传入 **0.528**。

4:3 窗口沿用 [mobilenet_sampling.py](../worker/ttcut_worker/mobilenet_sampling.py) 的 `center_4x3_crop_box`。按窗口在原画面中的位置换算各项界限，下文记窗口左右边界为 `x0`、`x1`，上下边界为 `y0`、`y1`（都除以画面宽或高），窗口宽度占比 `c = x1 − x0`。原生 16:9 时 `x0 = 0.125`、`x1 = 0.875`、`c = 0.75`，没有上下裁切。第 1 至 3 步沿用原选画规则，第 4 步是 v2 的新增保护。

1. **取左右范围。** 按时间顺序处理可靠帧，四角 x 的最小值和最大值除以画面宽度，得到 `L` 和 `R`。可靠帧少于 6 帧时选全画面。
2. **机位分段。** 把每帧与当前段 `L`、`R` 各自的中位数比较。两者的最大绝对差 ≤ 0.06 时并入当前段，并清除待定帧。超出时把这一帧暂存为待定帧。连续两个偏离帧彼此相差 ≤ 0.06 时，用这两帧开新段，否则只保留最新的待定帧。丢弃孤立帧和不足两帧的段。有效段覆盖的帧数不足可靠帧一半时选全画面。段数减 1 记为「机位变化次数」，用来发现中途调整镜头的视频，写进日志和结果。
3. **按段投票。** 每段重新计算 `L`、`R` 的中位数。安全边界为 `L ≥ x0 + 0.03` 且 `R ≤ x1 − 0.03`；窗口有上下裁切时（宽高比小于 4:3，如竖屏），另取四角 y 的最小、最大值 `T`、`B`，要求 `T ≥ y0 + 0.03` 且 `B ≤ y1 − 0.03`。宽度门槛按窗口宽度换算为 `0.528 / 0.75 × c`，即 `R − L ≤ 0.704 × c`，16:9 时恰为 0.528。满足安全边界和宽度门槛的段，按段内帧数投「4:3」票。宽度用未取整的值比较。不足 **7 / 12** 票选全画面，否则继续检查偏心程度。
4. **保护靠边的球桌。** 仅当源画面宽高比大于 4:3 时，检查投给 4:3 的段。若较小的侧边留白 `min(L − x0, x1 − R)` 同时小于桌宽 `R − L` 的 14% 和左右总留白 `c − (R − L)` 的 25%，按段内帧数累计偏心票。跨段累计至少 7 票时整段视频用全画面，否则用 4:3。等于任一门槛时不算偏心。结果中的 `crop_votes` 保留第 3 步的原始票数。

| 情形 | 结果 | 原因 |
|---|---|---|
| 4:3 窗口与整幅画面相同（宽高比与 4:3 相差 ≤ 1%） | 4:3，不运行 D2 | `crop_equals_frame` |
| 可靠帧少于 6 帧 | 全画面 | `too_few_reliable_frames` |
| 有效段覆盖不足可靠帧一半 | 全画面 | `table_position_inconsistent` |
| 偏心票数 ≥ 7 | 全画面 | `table_off_center` |
| 4:3 票数 ≥ 7 且偏心票数 ≤ 6 | 4:3 | `table_inside_crop` |
| 4:3 票数 ≤ 6 | 全画面 | `table_too_wide` 或 `table_near_crop_edge`（取帧数最多的全画面段的原因） |
| 单视频推理出错 | 全画面 | `inference_error` |

- **为什么要求超过半数才用 4:3。** 回合的完整性取决于运动员是否在画面内，而球桌在 4:3 内并不保证运动员也在。D2 不可靠或机位变化频繁时，选全画面最稳妥。
- **中途调整镜头。** 能被分段检测出来并记录，但不会让分析中途改变画面。实验中逐镜头切换过的 4 段（`shanghai-elite`、自拍 `VID_20241020_105534`、`VID_20241020_141253`、`b4__iwakuni_oblique_reverse`）作为回归重点（第 10 节）。
- **非 16:9 视频没有离线依据。** 阈值搜索只覆盖原生 16:9 的 161 段，其余 29 段在实验中固定用 4:3。窗口换算和上下边界检查是按几何关系推得的，需要在验收中用 1068 × 600、4:3 附近、竖屏和超宽视频单独核对选择结果及回合数（第 10、11 节）。
- **不按文件名设例外。**
- **选定后只扫描一遍。** 只解码和推理选中的画面，耗时与现行快速模式相当。
- **结果记录。** 写入 `view_selection`：方法 `tablenet_d2_video_v2`（历史结果仍可读取 `tablenet_d2_video_v1`）、D2 模型摘要、全部常量、12 个采样点（请求时间、实际 PTS、是否可靠及失败原因、`L`、`R`）、分段、机位变化次数、4:3 票数、选中画面和原因。这些字段用于排查和复现，不参与预览或导出。
- **失败处理。** 模型缺失或无法加载时报告组件错误，不静默退回。单个视频推理出错时选全画面并记录原因。用户取消时，采样和扫描两个阶段都应能立即停止。新增「选择画面」进度阶段，两端文案同步更新。

## 6. 回合模型：Step 1250 两种输入

| 项目 | 4:3 | 全画面 |
|---|---|---|
| 预处理 | 现行 `ffmpeg_setpts_fps6_near_center4x3_bicubic_340x255_imagenet_v1`，HDR 版本加 `hable_` | `setpts=PTS-STARTPTS,fps=fps=6:start_time=0:round=near,scale=448:252:force_original_aspect_ratio=decrease:flags=bicubic,pad=448:252:(ow-iw)/2:(oh-ih)/2:black`，ImageNet 归一化，建议标识为 `ffmpeg_setpts_fps6_near_fullfit_bicubic_448x252_pad0_imagenet_v1`，HDR 版本加 `hable_`。原生 16:9 时不产生填充，结果与实验中的直接缩放相同；macOS 端按同样的等比缩放和居中填充实现 |
| ONNX（建议命名） | `mobilenetv4_dual1250_4x3_fp32.onnx`，输入 `[batch, 3, 255, 340]` | `mobilenetv4_dual1250_full_fp32.onnx`，输入 `[batch, 3, 252, 448]` |
| Core ML（建议命名） | `MobileNetV4Dual4x3.mlmodelc` | `MobileNetV4DualFull.mlmodelc` |

- **从同一 checkpoint 导出两份。** ONNX 和 Core ML 的空间尺寸都是固定的，所以从同一 checkpoint 按两种尺寸各导出一份。可参考实验工作区的 `v4_student/dual_export.py`，它已经验证过同一权重的双尺寸导出路径，但当时用的是 ep08 权重，需要改用 `selected.pt` 重新运行并记录一致性结果。
- **旧模型从安装包移除。** 现行的 ep08 文件不再随包分发。
- **解码参数沿用，但需要新的策略文件。** Balanced Viterbi 的参数与现行策略 JSON 完全相同，实验中的 V3 也使用这组参数。但现行 JSON 绑定了 ep08 的 checkpoint 摘要和单一预处理，因此需要新建策略文件，建议命名为 `rally_decoder_v5_balanced_viterbi_dual1250_6fps.json`，并做以下改动：
  - `schema_version` 改为 3；
  - `checkpoint_sha256` 改为上面的 Step 1250 摘要；
  - `model_id` 建议为 `mobilenetv4_conv_medium_dual_s1250_ema`；
  - `preprocessing` 改为按 `center_4x3` 和 `full_frame` 分别给出；
  - `clip_policy_id` 和 `clip_policy.id` 都改为 `c5_v1`，`max_serve_lead_seconds` 改为 1.5。

  其余字段逐字保留，包括 `decoder.context_lookback_sec = 2.5`。文件的 SHA-256 在定稿后计算，并同步到所有校验位置。

## 7. 标准模式：D2 自动标定，默认开启

现行自动标定从 11 个采样帧中找出四个角点，生成 `TableCalibration`。下游只使用这四个角点，网顶点从不参与计算。D2 用第 4 节的 12 帧采样，按以下规则输出同样的四个角点。标定方案的其余部分保持现状：屏幕顺序、`TableCalibration` 的坐标映射与几何检查、手动标定和预标定都不变。

1. **屏幕顺序。** 每帧的四角按质心极角顺时针排列，从 `x + y` 最小的点开始，对应 `top_left`、`top_right`、`bottom_right`、`bottom_left`。
2. **一致帧。** 对可靠帧按屏幕顺序取四角的逐坐标中位数。一帧中四个角到对应中位点的最大欧氏距离 ≤ `0.020 × 画面对角线`，即为一致帧。
3. **一致帧至少 6 / 12。** 恰好 6 帧可以通过。不足时报 `AutoCalibrationError`。这一条能自然排除中途换机位的视频：只有占多数的机位才能得到标定。若检测到两个互相冲突的稳定机位，拒绝让整段共用一组坐标。
4. **取中位数。** 对一致帧再取四角的逐坐标中位数，送入 `TableCalibration.from_points`，执行现有几何检查：点在画面内、点距 ≥ `max(3 px, 0.005 × 对角线)`、取整后为凸四边形、面积 ≥ `0.001 × 宽 × 高`、上下左右顺序约束、首边长度不超过对边的 1.35 倍、正逆单应矩阵有限。不为提高通过率而移除这些检查。
5. **失败转手动。** 任一步失败时，沿用现有流程把任务标为需要手动标定，不回退到旧模型。批量任务仍是先自动标定，失败的再由用户补充。

**默认开启。** 设置中的 `calibration_method` 默认值仍为 `automatic`（[settings.ts](../src/main/settings.ts)），批量页面添加视频后自动排队标定（[MultiTaskPage.tsx](../src/renderer/MultiTaskPage.tsx)），这两处不改。D2 开发包建议「不据离线结果默认开启自动标定」；这一点已于 2026-12-20 决定：照常默认开启，靠下面的保护措施控制风险。

- 模型缺失、超时、找不到可信的球桌，都要提示用户手动标定，不能写入无效标定。
- 自动结果不覆盖已有的手动标定，也不复用上一个视频的坐标。
- 标定完成后在原画面叠加四角，用户可以直接修正；修正后以手动结果为准。

**CLI 同样默认自动标定，失败交给 Agent。** CLI 默认是快速模式，不标定（第 8 节）；以下适用于转为标准模式的 CLI 任务。这条路径现有代码已经具备，换成 D2 后保持不变：

1. 标准模式的 CLI 任务默认先自动标定（[jobs.ts](../src/main/cli/jobs.ts) 中 `calibrationChoice` 在没有角点时为 `automatic`）。只有显式传入 `--calibration manual` 时，才不自动标定，直接等待角点。
2. 自动标定失败时，D2 模块必须报现有的错误码：找不到可信球桌、一致帧不足、几何检查不通过都报 `AUTO_CALIBRATION_FAILED`；模型缺失或加载失败报 `TABLE_MODEL_RESOURCE_ERROR`。CLI 据此把该视频标为 `needs_calibration`，其他视频继续处理，任务返回 `next_action: "provide_calibration"`。不要新增错误码，否则 CLI 会把这类视频当成普通失败。
3. Agent 按 [agent-kit.ts](../src/main/cli/agent-kit.ts) 的说明处理：用 `frames calibration` 取帧，标出四角，用 `calibration check` 查看叠加效果，再用 `jobs calibrate` 提交，任务随即继续。Agent 看不到图片时，请用户在 TTcut 中标定，不猜角点。
4. Agent 提交的角点和手动标定一样，经过 `TableCalibration` 校验。之后重试该视频，不再重新自动标定。
5. `agent-kit.ts` 中对失败原因的描述（「TTcut could not find it」）随新规则核对，必要时补充「画面中有多个机位」等原因。如果失败信息里带有拒绝原因（如一致帧数），一并通过 `jobs status` 返回给 Agent。

**离线复核。** 下表摘自 D2 开发包第 3 节。每格依次为：通过数、误差 ≤ 20 像素的数量、误差 > 50 像素的数量。人工参考取同一机位归一化四角的中位数，按屏幕顺序逐角比较，横纵分别折算到 1280 × 720，取四角中的最大误差。被拒绝的样本不计入误差统计。本方案采用第三列「中心采样加现有几何检查」。

| 样本 | 旧抽样聚合 | 中心采样聚合 | **中心采样加现有几何检查（采用）** |
|---|---:|---:|---:|
| 第四至六批 57 段 | 41 / 33 / 1 | 42 / 35 / 1 | **31 / 26 / 1** |
| 其中未见机位 9 段 | 7 / 6 / 0 | 7 / 6 / 0 | **6 / 6 / 0** |
| 第七批留出的 10 个场馆中可评分的 9 段 | 9 / 9 / 0 | 9 / 9 / 0 | **6 / 6 / 0** |

- **容差与帧数。** 一致容差改为 0.015 或 0.025 时，第三列分别为 30 / 25 / 1 和 36 / 28 / 1；容差 0.020 但要求至少 7 帧时为 31 / 26 / 1。本方案保留 0.020 和 6 帧。
- **已知风险。** 57 段中有 48 段与训练机位重合，第七批的参考由 D1 预标修订而来，样本少，可能有锚定偏差。`b5__kr_challenge…14764f98` 在 12 帧全部一致时仍偏差 68.7 像素，需要核对参考、目标球桌和原帧叠加。

**两端改动。**

- **Windows Worker：** [table_analyze.py](../worker/ttcut_worker/table_analyze.py) 改为调用 D2 模块，删除 13 点峰值聚类、`_select_geometric_consensus` 及相关常量。[calibration_worker.py](../worker/ttcut_worker/calibration_worker.py) 与 [worker.py](../worker/ttcut_worker/worker.py) 的接口不变，[onnx_models.py](../worker/ttcut_worker/onnx_models.py) 的 `load_table_session` 改为加载 D2。[calibration.py](../worker/ttcut_worker/calibration.py) 不改。
- **macOS：** [TableAggregation.swift](../macos/Sources/Core/TableAggregation.swift) 改为上述聚合规则，`Models/Table.mlmodelc` 换成 D2 的 Core ML 模型。
- **契约：** 新增 `tableAnalysisV4Schema`（Windows）和原生 `schema_version: 3`，模型 `id` 为 `tablenet_d2`，聚合规则为 `tablenet_d2_median_v1`。每个采样帧记录请求时间、实际 PTS、9 个点、分数、存在与出框概率、是否可靠及失败原因、是否一致。整段记录可靠帧数、一致帧数和拒绝原因。v1 至 v3 和原生 v2 保留，用于读取历史和预标定记录。
- **界面文案：** 标准模式的标定说明（现为「跨帧几何一致性」）按新规则更新，两端同步。

## 8. 版本、资源与历史兼容

### 新快速结果使用 v6

现行 v5 是严格 schema，`method = mobilenet_v4` 的固定信息绑定 ep08，也放不下 `view_selection`。因此新快速任务写入结果 `schema_version = 6`，v5 只用于读取历史。不向渲染层开放任何策略参数。

| 结果 | 模型 | 画面 | `clip_policy.id` | `max_serve_lead_seconds` |
|---|---|---|---|---:|
| v5，只读历史 | V2 ep08，`ec790ac0…` | 固定 4:3 | `c3_v2` | 2.5 |
| v6，新分析 | Step 1250，`19fcdcb5…` | 整段选定 | `c5_v1` | 1.5 |

- **`fast_model`** 记录 checkpoint 摘要、`model_id`、选中画面、实际使用的模型文件名与 SHA-256、预处理标识，以及新策略文件的 SHA-256。
- **`rally_recognition.version`** 升为 2，包含 `view_selection`（见第 5 节）。
- **Windows 快速请求** 仍为 v7，字段不变。模型路径改由环境变量传入，建议使用 `TTCUT_RALLY_4X3_WEIGHTS`、`TTCUT_RALLY_FULL_WEIGHTS`、`TTCUT_TABLENET_D2_WEIGHTS` 和 `TTCUT_RALLY_POLICY`。
- **macOS 原生请求** 仍为 `schemaVersion = 1` 和 `operation = analyze_fast`，原生结果改为返回选中画面、`view_selection` 和对应的模型摘要。

**读写规则**

1. **历史读取。** 在 [contracts.ts](../src/shared/contracts.ts) 中把现有 `MOBILENET_V4` 拆成 ep08/C3（v5）和 Step 1250/C5（v6）两组常量。v5 schema 保持现有约束不变。v6 schema 把模型、两种画面的预处理、策略 ID、全部剪辑参数和策略摘要绑定在一起，`superRefine` 按 C5 上限校验默认起点，误差不超过 `1e-6` 秒。
2. **新任务只写 v6。** Windows 和 macOS 的新快速任务在写入历史前，必须再经过一次 v6 专用校验。结果为空、只有纯对打或全是短发球时，也要拒绝 v5、混配或未知策略。校验失败时明确报错，不切回 C3、固定 4:3 或标准模式。
3. **打开历史不重新分析。** v4、v5、v6 都按保存的边界预览和导出，保留手调结果和草稿。安装包里不保留旧模型，也不保留 C3 配置。
4. **标准模式历史。** 已保存的标定始终以四个角点为准。旧的 `table_analysis` 记录可以读取。预标定直接复用已有角点，不再运行 D2。
5. **重新分析。** 沿用 [history.ts](../src/main/history.ts) 的版本管理：只有满足原有条件时，才替换没有草稿的旧版本；有草稿的记录，以及最近一次非空的结果，都会保留。升级或浏览历史时不批量改写文件。

### CLI 默认分析模式

现行 [job-settings.ts](../src/domain/job-settings.ts) 中，`analysis_mode` 依次取命令参数、桌面设置、产品默认值（`standard`）。快速模式下要求按板数筛选或要求标定时，会派生为标准模式，并在 `overrides` 中记录原因。改为：

| 情形 | 分析模式 | `overrides` 原因 |
|---|---|---|
| 未指定 | **快速**，来源记为 `default` | — |
| `--bounces-gt` / `--bounces-gte`（按板数筛选） | 标准，来源记为 `derived` | `bounces_required` |
| 显式 `--calibration automatic` 或 `manual` | 标准，来源记为 `derived` | `calibration_requested` |
| 显式 `--analysis-mode standard` | 标准 | — |
| 显式 `--analysis-mode fast` 又要求板数或标定 | 报冲突，沿用现有 `fast_mode_without_bounces` / `fast_mode_without_calibration` | — |
| `--select all`、`--select analyze-only`、`--duration-tier` | 快速（按时长档位筛选不需要板数） | — |

- **不再继承桌面设置的分析模式。** CLI 的模式只由本次请求决定，桌面上把默认改成标准也不影响 CLI。其他设置（回合前/后时间、记分牌样式、可变帧率等）仍按「请求 → 桌面设置 → 产品默认」的顺序取值。`jobs plan` 返回的 `effective_settings` 和 `sources` 如实反映来源。
- **已有分析的复用。** 任务复用同一视频的已有分析时，若已有的是快速结果而本次需要板数，按现有重试规则重新做标准分析，不复用快速结果。`rallies list` 和 `matches` 对快速结果按板数筛选时，继续返回 `bounces_unavailable`。
- **Agent 说明。** [agent-kit.ts](../src/main/cli/agent-kit.ts) 中「fast mode / 快速模式 → `--analysis-mode fast`」改为：默认即为快速模式；用户要求按板数筛选时加 `--bounces-gt` 或 `--bounces-gte`，TTcut 自动改用标准模式；用户明确要求「标准模式 / 精确分析 / 统计落点」时才加 `--analysis-mode standard`。`capabilities` 的描述同步修改。
- **测试。** 更新 job-settings 和 CLI 任务的现有测试：无参数时为快速、`default` 来源；板数筛选派生为标准；时长档位保持快速；桌面设置为标准时 CLI 仍为快速；显式快速加板数报冲突。

### 随包模型

所有模型都随安装包分发，用户端不下载。checkpoint 不进 Git：构建时由 [fetch-model-assets.mjs](../scripts/fetch-model-assets.mjs) 从环境变量指定的本地路径复制到 `resources/models/`，并核对 SHA-256，再由 [export-onnx-models.py](../scripts/export-onnx-models.py) 导出 ONNX，由 macOS 转换流程生成 Core ML。D2 训练素材的使用权已确认。

| 资源 | 变化 | 构建来源 |
|---|---|---|
| `table_analyze.onnx`（102,278,496 字节）、`Table.mlmodelc` | 移除 | 同时删除 `TTCUT_TABLE_ANALYZE_SOURCE` |
| `mobilenetv4_v2_ep08_fp32.onnx`、`MobileNetV4.mlmodelc`、ep08 策略 JSON | 移除 | 同时删除 `TTCUT_MOBILENET_V4_SOURCE` |
| D2：`tablenet_d2.onnx`（输入 `[batch, 3, 288, 512]`，约 29 MB）、`TableNetD2.mlmodelc` | 新增 | `TTCUT_TABLENET_D2_SOURCE` 指向 D2 开发包的 `reference/best_crop.pt`，SHA-256 `0328853bb00bd37b37fee36ca95eeefcabd4f54b1b7351011e0cf784ed84d8df` |
| Step 1250 的两种输入（第 6 节） | 新增 | `TTCUT_RALLY_DUAL_SOURCE` 指向 `selected.pt`，SHA-256 `19fcdcb5df4e456359dca65b65a5b78a912f3d2406e9023a3d71ddb9ad169d6f` |
| 新策略 JSON | 新增 | 随仓库提交，LF 换行，[.gitattributes](../.gitattributes) 设为 `-text` |
| `blurball_best.onnx`、`BlurBall.mlmodelc` | 不变 | — |

### 应用图标

改用新图标：白色圆角底板，蓝紫渐变胶片框内为白色球拍和球。源文件为 1024 × 1024、16 位 RGBA 的 PNG（现存于 iOS 工程的发布目录 `pingduo-1.4-10-20261201/privacy-site/assets/app-icon.png`），需复制进仓库作为唯一来源，其余尺寸和格式都由它生成。

| 文件 | 用途 | 处理 |
|---|---|---|
| `public/ttcut-icon.png` | 窗口图标、页面 favicon（[index.html](../index.html)），Windows 安装器图标的来源（[generate-installer-assets.ps1](../scripts/generate-installer-assets.ps1)） | 换成新图，转为 8 位 RGBA，尺寸 1024 |
| `src/renderer/assets/ttcut-icon.png` | 界面内图标（[App.tsx](../src/renderer/App.tsx)） | 同上 |
| `website/public/ttcut-icon.png` | 官网 | 同上 |
| `public/ttcut.ico` | Windows 应用图标（[forge.config.ts](../forge.config.ts)） | 重新生成全部 7 个尺寸（16 至 256） |
| `macos/Resources/TTcut.icns` | macOS 应用包与 DMG（[electron-builder.macos.cjs](../electron-builder.macos.cjs)） | 用 `iconutil` 从 16 至 1024 的 iconset 重新生成 |

- **macOS 留白。** 新图的白色底板几乎铺满 1024 画布，而 macOS 图标规范的底板约占 824 像素、四周透明留白。直接使用会在程序坞里显得比其他应用大。生成 `.icns` 前，把底板缩到规范尺寸并居中。Windows 图标不需要留白。
- **小尺寸可读性。** 16 和 24 像素下胶片孔会糊在一起，需要逐个尺寸目视检查。必要时为小尺寸单独简化。
- **安装器图片。** NSIS 的页眉和侧边图由脚本从 `public/ttcut-icon.png` 生成，替换后重新生成并检查效果。

[模型清单](../resources/model-manifest.json)中，每个模型记录文件名、字节数、SHA-256、输入形状和来源 checkpoint 摘要，策略记录 `bound_checkpoint_sha256`。[verify-release.mjs](../scripts/verify-release.mjs) 中「恰好三个生产 ONNX」的检查改为恰好四个：`blurball_best.onnx`、`tablenet_d2.onnx` 和两个 Step 1250 文件。以下位置中写死的摘要和文件集合都要同步更新：

- [verify-model-assets.mjs](../scripts/verify-model-assets.mjs)
- [stage-macos-runtime.py](../scripts/stage-macos-runtime.py)
- [components.ts](../src/main/components.ts)
- [macOS runtime.ts](../src/main/macos/runtime.ts)

## 9. 实施顺序与代码入口

| 顺序 | 开发位置 | 要完成的工作 |
|---|---|---|
| 1 | [共享契约](../src/shared/contracts.ts)、[剪辑测试](../tests/small-rally-policy.test.ts) | 保留 v5 历史样本，新增 v6 样本和交叉错配测试，新增 `tableAnalysisV4Schema` 与原生 v3。把 D2 开发包 `fixtures/` 中的 7 组中心采样 JSON 复制为两端共享的回放样本。历史读取接受所有合法组合，新任务只接受当前策略。 |
| 2 | [导出工具](../scripts/export-onnx-models.py)、[资源获取](../scripts/fetch-model-assets.mjs)、[清单](../resources/model-manifest.json)、[资源校验](../scripts/verify-model-assets.mjs)、[macOS 暂存](../scripts/stage-macos-runtime.py)、[打包校验](../scripts/verify-release.mjs) | 导出 D2 和 Step 1250 的两种输入，记录 PyTorch、ONNX、Core ML 三者的一致性。新建策略 JSON，替换随包文件，同步摘要与文件集合。 |
| 3 | D2 模块（Python 新文件）、[table_analyze.py](../worker/ttcut_worker/table_analyze.py)、[onnx_models.py](../worker/ttcut_worker/onnx_models.py) | 实现第 4 节的采样、推理、解码、可靠性判断和分段，第 5 节的画面选择，以及第 7 节的标定聚合。 |
| 4 | [Python 解码](../worker/ttcut_worker/mobilenet_decoder.py)、[结果组装](../worker/ttcut_worker/mobilenet_analysis.py)、[采样](../worker/ttcut_worker/mobilenet_sampling.py)、[Windows Main](../src/main/analysis.ts) | 同步模型、策略常量与校验，`ttcut_rallies` 与 `c3_clips` 使用同一 C5 公式。快速流程改为：先选画面，再用选中的模型扫描一遍。`fastWorkerEnvironment` 传入新的模型路径，仍不传入标定。确认 [request.py](../worker/ttcut_worker/request.py) 和 [worker.py](../worker/ttcut_worker/worker.py) 中 DirectML 与 CPU 回退使用同一组模型和策略。 |
| 5 | [Swift 解码](../macos/Sources/Core/MobileNetRallyDecoder.swift)、[球桌聚合](../macos/Sources/Core/TableAggregation.swift)、[原生 Worker](../macos/Sources/Worker/main.swift)、[macOS Main](../src/main/macos/analysis.ts) | 与 Python 实现同样的 D2 模块和快速流程，`runFast` 加载 D2 和两个回合模型，`fastResult` 组装 v6 结果。重新构建 Worker 并暂存运行时。 |
| 6 | [任务设置](../src/domain/job-settings.ts)、[Agent 说明](../src/main/cli/agent-kit.ts)、[默认边界](../src/domain/small-rally-policy.ts)、[选段](../src/domain/segments.ts)、[自定义剪辑](../src/domain/custom-clips.ts)、[CLI](../src/domain/cli-jobs.ts)、[设置默认值](../src/main/settings.ts) | 优先使用保存的边界。辅助计算显式传入策略，不能把 `c3ClipStart` 的 2.5 秒套用到 v6。核对 `fastClipStart / fastClipEnd` 和 `buildCutGroups`。为 v6 实现回合前/后时间的档位增减（第 3 节末），回合后时间默认改为 2 秒。CLI 默认快速模式，按板数筛选时派生为标准模式（第 8 节）。 |
| 7 | [单任务](../src/renderer/App.tsx)、[批量](../src/renderer/MultiTaskPage.tsx)、[历史](../src/main/history.ts)、图标文件 | 快速模式加入「选择画面」进度文案，标准模式的标定说明文案（「跨帧几何一致性」）按新规则更新。自动标定默认开启的现有行为保持不变，确认失败转手动、不覆盖手动结果。设置页回合前/后时间卡片移到「处理模式」与「记分牌样式」之间，说明补充快速模式含义，单任务和批量页面的回合后默认值改为 2 秒。替换应用图标（第 8 节）。随实现更新[资源说明](runtime-assets.md)和 [macOS 工程说明](../macos/ELECTRON.md)，验证记录按版本追加。 |

**导出与编辑分开核对。**
- **自动导出：** 仍按默认起点排序。只有允许合并、且下一段起点不晚于上一段终点加 `1e-6` 秒时才合并，同时保留回合列表。
- **精彩筛选：** 按原回合时长执行。
- **自定义剪辑：** `createCustomClipDraft` 用默认边界加档位增减初始化（v6）。用户手调、拆分或恢复草稿后，预览和导出一律使用编辑后的区间，不再套用 1.5 秒上限，也不再额外加 0.2 秒或档位增减。

## 10. 回归用例

### 可手算的边界

除注明外，时长足够，单位为秒。`play` 有多段时只累计实际对打时间。

| 输入 | C3 结果 | C5 预期 | 防止的错误 |
|---|---|---|---|
| `S=10, T=10.8, E=14` | [10, 14.2] | [10, 14.2] | 固定前补到 9.3 |
| `S=10, T=11.5, E=13` | [10, 13.2] | [10, 13.2] | 两个 1.5 秒临界值被误判 |
| `S=10, T=12, E=15` | [10, 15.2] | [10.5, 15.2] | 所有长发球一律切掉 1 秒 |
| `S=15, T=19, E=20.5` | [16.5, 20.7] | [17.5, 20.7] | 上限未切换 |
| `S=10, T=12, E=13.4` | 丢弃 | 丢弃 | 把准备时间计入对打 |
| 纯对打 [0.2, 2.2] | [0, 2.4] | [0, 2.4] | 起点小于零或漏掉 0.6 秒规则 |
| 纯对打 [25, 26.9] 或独立纯发球 | 丢弃 | 丢弃 | 恢复旧版过滤 |
| 发球 [50, 53]，纯对打 [53.8, 55.6] | [51.3, 55.8] | [52.3, 55.8] | 先过滤后合并，或从发球结束点倒推 |
| `S=37, T=38, E=39.9, D=40` | [37, 40] | [37, 40] | 片尾越界 |
| `S=38, T=39`，原终点 41，`D=40` | 丢弃 | 丢弃 | 按未裁界的对打时长入选 |

补充测试应覆盖间隔恰为 1.5 秒、略超上限、遇新发球不合并、连续多段 `play`、全 `other`、阈值相差一帧、默认区间相接或有微小正间隙。多段对打至少有一例要求第二段足够长，能暴露错误使用最后一个对打起点的问题。

### 五场馆固定概率验收

这组概率来自 ep08 模型，只用来验证解码与 C5 剪辑规则，与随包使用哪个模型无关。

在 macOS 27.0.1 arm64 上，用现有 Python 解码器读取外部 `TTcut-ep08-C3.zip` 中各场馆的 `probs` 和 `duration`，核对标签和原始回合数，再按第 3 节独立计算 C5 预期。下表的入选数及区间数两策略相同。

| 场馆 | 采样点 | 原始回合 | 入选回合 | 起点推后 | C5 导出区间 |
|---|---:|---:|---:|---:|---:|
| joplin | 5,833 | 62 | 58 | 51 | 58 |
| kaiqiu-purple | 5,080 | 58 | 53 | 42 | 53 |
| liverpool-league | 4,615 | 63 | 47 | 27 | 47 |
| njttc | 8,190 | 100 | 78 | 69 | 78 |
| whu-elite | 8,084 | 100 | 87 | 48 | 87 |
| **合计** | **31,802** | **383** | **323** | **237** | **323** |

例如 joplin 第一回合从 `[19.833333, 24.533333]` 改为 `[20.833333, 24.533333]`。对同一概率序列，要求 Python 与 Swift 逐点标签一致，逐回合 ID、类型、阶段顺序一致，默认边界及 TypeScript 合并后区间的绝对误差不超过 `1e-6` 秒。该容差适用于逻辑时间，实际媒体输出需另记帧对齐、时间基与编码误差。

### 复用仓库现有样本

- **v5 与 v6 样本。** 保留 [v5 结果样本](../tests/fixtures/mobilenet-v4-result-v5.json) 原文件，以它为基础新建 v6 样本，换成新的模型与策略字段，并补入 `view_selection`。回合部分仅首回合由 `[2.0, 16.7]` 变为 `[3.0, 16.7]`；第二回合有两段对打，仍为 `[21, 27.2]`；第三回合是纯对打，仍从 33.4 开始。[v4 历史样本](../tests/fixtures/mobilenet-small-result-v4.json) 继续通过。
- **快速分析测试。** [analysis-fast-mode.test.ts](../tests/analysis-fast-mode.test.ts) 改用 v6 样本验证成功，另测 v5 结果不得落库。补测以下错误输入：缺少 `view_selection`、画面与所用模型不匹配、C5 ID 配旧摘要、正确摘要配错误上限、长发球沿用 C3 起点、未知 ID、空结果错配，以及配置换行损坏。
- **双端一致性样本。** [生成脚本](../macos/scripts/make_mobilenet_parity_fixtures.py) 的 `reference_c3_clips` 写死了 2.5 秒。保留 C3 对照，另外独立计算 C5 的期望起点和合并区间，然后更新[共享样本](../macos/Tests/Core/Fixtures/mobilenet-v4-parity.json)，以及 [Python](../worker/tests/test_mobilenet_decoder.py) 和 [Swift](../macos/Tests/Core/MobileNetRallyDecoderTests.swift) 两个读取方。

### 回合前/后时间

在同一 v6 结果上，逐档断言默认区间（`T` 为首个对打起点，`D` 足够长）：

| 输入 | 回合前 | 回合后 | 预期区间 | 防止的错误 |
|---|---|---|---|---|
| `S=10, T=12, E=15`，C5 为 [10.5, 15.2] | 中 | 短 | [10.5, 15.2] | 默认档误加增减 |
| 同上 | 中 | 中 | [10.5, 15.7] | 回合后默认档未生效 |
| 同上 | 长 | 长 | [9.7, 16.2] | 增减方向反了 |
| 同上 | 短 | 极短 | [11.0, 14.9] | 极短档被截到 `E + 0.2` |
| `S=10, T=10.2, E=14`，C5 为 [10, 14.2] | 短 | 中 | [10.2, 14.7] | 推后起点切进对打 |
| 纯对打 [0.2, 2.2]，C5 为 [0, 2.4] | 长 | 中 | [0, 2.9] | 起点小于零 |
| `D=40`，C5 为 [37, 40] | 中 | 长 | [37, 40] | 片尾越界 |

另测：增减后两个片段相接时合并、有排除区间时仍被限制、自定义初稿与「所有回合」边界一致、手调后的草稿不再叠加增减、v5 结果不受任何档位影响、修改设置后 v6 记录的新初稿使用新档位、CLI 传入的秒数按同一张表换算、未保存过设置的用户回合后默认为 2 秒而已有设置不变。

### 画面选择

- **回放样本。** D2 开发包 `fixtures/` 中有 7 组中心采样的预测 JSON。Python 和 Swift 都用它们复放后处理，逐项核对决定、票数、分段和拒绝原因。其中 3 段对应门槛边界：

| 回放样例 | 旧抽样宽度 | 中心抽样宽度 | 0.528 下的期望 | 改为 4:3 相对全画面 |
|---|---:|---:|---|---|
| `VID_20241020_154802` | 0.520453 | 0.520777 | 4:3 | 自拍 +9 |
| `VID_20241019_161348_HDR10PLUS` | 0.526723 | 0.512770 | 4:3 | 自拍 +1 |
| `rttvr-germany__3rwjxnVvIkQ` | 0.530672 | 0.529191 | 全画面 | 起点净损失 2 |

- **规则边界。** 用合成的 D2 输出逐项断言决定和原因，覆盖以下情形：
  - 可靠帧恰为 6 帧和 5 帧；
  - 4:3 票数恰为 7 和 6；
  - 宽度恰为 0.528 和略超 0.528；
  - `L` 恰为 0.155、`R` 恰为 0.845，以及略越出安全边界；
  - 单帧偏移被丢弃，连续两帧偏离开出新段，连续切换机位；
  - 出框概率恰为 0.5；
  - 非 16:9 的视频：1068 × 600 的窗口换算、恰为 4:3 时直接选 4:3（`crop_equals_frame`）、竖屏的上下边界检查、超宽视频的宽度门槛换算；
  - 非 16:9 选中全画面时，448 × 252 输入的填充位置和尺寸。
- **冻结的实验对照。** 生产规则在 D2 开发包 `metrics/center_videos.csv` 的每段视频上的决定应完全一致。生产实现自己解码时，若有决定不同的视频，逐段列出并确认原因，优先复核两个平台结果不同的视频。
- **切换处的回合边界。** 产品在一段视频内不会切换画面。原先逐镜头切换的地方，改为整段使用一种画面，回合边界的差异集中在以下三类视频，要逐个来源回合对比：
  - **实验中逐镜头切换过的 4 段**：`shanghai-elite`、自拍 `VID_20241020_105534` 和 `VID_20241020_141253`、`b4__iwakuni_oblique_reverse`。比较整段选定后的回合，与逐镜头 V3 在切换点前后 10 秒内的回合，看起止和阶段的差异。
  - **门槛 0.528 下与 0.520 决定不同的视频**（见 `metrics/center_changes.csv`）：同样逐回合对比。
  - **宽度接近门槛的视频**：上表 3 段。两种画面各跑一遍，记录回合增减和起点差异。
- **概率一致性。** 对同一视频、同一画面，生产实现得到的逐帧概率要与实验缓存（`data/v4-phase3/video_compare/scan/*.npz` 中的 `p_v1` 和 `p_full`）对比。ONNX FP32 CPU 的概率最大绝对差不超过 `1e-3`，Core ML 按现行 V0 验证的容差执行，并统计逐帧标签不一致的比例。

### D2 标定

- **解码与聚合。** 用冻结的热图和回放样本覆盖以下情形：亚像素峰值、单应性剔除离群点、可用点少于 5 个时退回原始角点、屏幕排序、一致帧恰为 6 帧和 5 帧、两个冲突机位、各项几何检查失败。在同一组 D2 原始输出上，Python 与 Swift 的四角误差不超过 `1e-3` 像素。
- **导出一致性。** 用同一解码帧比较导出模型与 PyTorch，720p 下四角最大差不超过 2 像素，任何决策分歧逐条解释。
- **冻结评估对照。** 生产聚合规则在 D2 开发包 `metrics/calibration_cases.csv` 的样本上，应复现第 7 节表格「中心采样加现有几何检查」一列的通过数和误差。
- **默认开启与回退。** 新安装和已有设置都保持 `automatic`；批量添加视频后自动排队标定；自动失败转为需要手动标定；已有手动标定不被覆盖；不同视频不复用坐标；模型缺失时整批转手动并提示。
- **CLI 回退。** 标准模式 CLI 任务默认自动标定；D2 各类失败都映射为 `AUTO_CALIBRATION_FAILED` 或 `TABLE_MODEL_RESOURCE_ERROR`，视频进入 `needs_calibration`，任务给出 `provide_calibration`；`jobs calibrate` 提交角点后任务继续，重试时不再自动标定；`--calibration manual` 时不调用 D2。沿用并更新现有 CLI 任务测试。
- **契约。** 新的 `table_analysis` 能写能读。旧版 v1 至 v3 和原生 v2 继续通过。预标定记录不触发 D2。

## 11. 集成验收与回退

以下为实施后的验证命令，均从仓库根目录执行，Python 使用带项目依赖的环境。外部样本（实验缓存、五场馆 `fixtures` 等）缺失时，相应测试记为跳过，不能算作通过。新增的测试文件按实际命名补进命令。

**Windows** 在仓库约定的 PowerShell 7 环境执行。

```powershell
npm.cmd run typecheck
npm.cmd test -- tests/analysis-fast-mode.test.ts tests/analysis-contracts.test.ts tests/small-rally-policy.test.ts tests/component-inspection.test.ts
npm.cmd test -- tests/segments.test.ts tests/history-versions.test.ts tests/custom-clips.test.ts tests/multi-task-page.test.tsx tests/cli-jobs-domain.test.ts
python -m pytest worker/tests/test_mobilenet_decoder.py worker/tests/test_mobilenet_worker.py worker/tests/test_table_sampling.py -q -rs
node scripts/verify-model-assets.mjs
```

**macOS** 在已准备好原生依赖的 Apple Silicon 主机上执行。

```sh
npm run typecheck
npm test -- tests/small-rally-policy.test.ts tests/segments.test.ts tests/history-versions.test.ts tests/custom-clips.test.ts tests/multi-task-page.test.tsx tests/cli-jobs-domain.test.ts
npm test -- tests/macos-runtime.test.ts tests/macos-protocol.test.ts
npm run test:native:mac -- --filter MobileNetRallyDecoderTests
npm run build:native:mac
```

### 打包应用验收清单

- [ ] **模型权重。** 解开 Windows NSIS 安装包和 macOS 应用包，逐个核对以下内容：
  - 每个模型文件的文件名、字节数和 SHA-256 都与清单一致，D2 与 Step 1250 的来源摘要正确；
  - 包内不再有 `table_analyze.onnx`、`Table.mlmodelc` 和 ep08 的任何文件；
  - 策略 JSON 的摘要与绑定的 checkpoint 一致；
  - 记录安装包体积相对上一版的变化。

  再用三种错误组合各做一次，组件自检都必须报错：缺少任一模型、摘要不符、旧 Worker 配新资源。
- [ ] **D2 推理耗时。** 在 Windows x64（ONNX CPU 和 DirectML）和 macOS arm64（Core ML）上，分别记录运行库版本、精度和以下耗时：模型冷启动时间、12 帧的 seek 与解码时间、12 次 D2 推理时间、画面选择总时间、标准模式自动标定总时间。Windows 分别测 DirectML 和 CPU，macOS 记录 Core ML 的计算单元配置。测试素材包括 1080p H.264、4K HEVC HDR、VFR 手机视频和 2 小时以上的长视频。建议预算：12 次 D2 推理在 Windows CPU 上不超过 0.5 秒，在 Core ML 上不超过 0.1 秒；包含 seek 在内的画面选择，1080p 视频不超过 5 秒，4K HDR 不超过 10 秒。超出预算时，记录主要耗时出在哪一步，再决定如何优化。同时对比快速分析和标准分析的总耗时与上一版的差异。
- [ ] **画面选择。** 覆盖以下场景：远景、近距离侧拍、运动员在画面两侧、多球台背景、球桌偏离中心、中途调整机位、竖屏、1068 × 600、4:3、超宽等非 16:9 视频、VFR 和 HDR。非 16:9 视频分别以 4:3 和全画面各跑一遍，对比回合数。逐段视频记录选中画面、原因、可靠帧数、机位变化次数，并与冻结评估对照。抽查选了全画面的视频，确认发球、首拍和回合结束都在成片中。
- [ ] **切换处的回合边界。** 按第 10 节列出的三类视频，逐来源回合核对起止和阶段，记录每处差异是来自画面不同、首拍判晚还是剪辑规则。
- [ ] **C5 剪辑。** 在同一台机器、同一视频上，分别运行 C3 和 C5，逐来源回合对比。优先复核首拍偏晚的长发球，以及起点推后 1 秒的回合，逐条查看抛球、触球和首拍。
- [ ] **标准模式自动标定。** 从打开原视频开始，经过抽帧、推理、聚合，到原画面四角叠加、保存后重开、手动修正优先为止，端到端检查。素材覆盖：短片、长片、HDR、VFR、旋转、静态正面与侧面、抖动和切镜、空场、错桌、半桌、多桌和遮挡。逐视频记录视频 ID、版本哈希、PTS、尺寸、可靠帧数、一致帧数、四角、边长比、拒绝原因，并附失败截图。按机位统计总数、可评分数、接受数、拒绝原因、达标数 / 可评分数、达标数 / 接受数、大错数 / 接受数。建议门槛：接受的样本中 ≥ 90% 在 20 像素以内，> 50 像素的不超过 2%，不得把错桌自动写入，独立机位覆盖率与达标总数不低于同批离线结果，零接受不算通过。缺模型、超时、无可信球桌时提示手动；手动标定和预标定的结果与上一版一致。之后完整运行 BlurBall、落点和记分牌，人工核对结果。
- [ ] **回合前/后时间。** 设置页中该卡片位于「处理模式」与「记分牌样式」之间，Windows 和 macOS 各截图确认。在单任务、批量、CLI 中分别切换各档位，对同一 v6 记录导出「所有回合」并新建自定义初稿，核对首个片段的起止，回放确认推后起点时没有切掉首拍，「极短」档没有截掉最后一拍。重新打开 v5 记录，确认边界不变。
- [ ] **应用图标。** 在 Windows 的任务栏、开始菜单、安装器和卸载器，macOS 的程序坞、Finder、DMG 窗口，以及应用界面和官网中检查新图标，确认小尺寸清晰、macOS 下大小与其他应用一致。
- [ ] **CLI 默认模式。** 在桌面设置为标准模式的机器上，不带参数提交 CLI 任务，确认按快速模式分析；加 `--bounces-gt 8` 后，`jobs plan` 报告派生为标准模式，结果包含板数。
- [ ] **CLI 标定。** 用一个能自动标定的视频和一个会失败的视频（如多机位或看不到完整球桌）一起提交标准模式 CLI 任务，确认前者自动完成，后者进入 `needs_calibration`；再由 Agent 按 `frames calibration`、`calibration check`、`jobs calibrate` 走完，确认任务完成且导出正常。
- [ ] **单任务与批量。** 两种入口都要完成以下操作：新分析、取消后重试、全部导出、精彩筛选、自定义调整和实际回放，并核对成片首帧。在同一来源、同一选区下核对 CLI 的导出计划。快速模式不弹出标定。
- [ ] **历史记录。** 分别重新打开 v4、v5/C3、v6/C5、带草稿的记录，以及使用旧 `table_analysis` 的标准模式记录，确认旧记录保持保存时的边界。重新分析失败或取消时，不覆盖已有的成功结果。

记录每台验收主机的系统版本、提交、应用版本、模型与策略摘要、样本、命令和日志。模拟平台的测试单独列出。用同一组概率回放时，如果出现回合增删、阶段漂移或意外的边界变化，必须先查明原因再交付。

**回退。** 三项改动可以分别回退：

- **整段画面选择：** 快速模式固定使用 4:3，并在 `view_selection` 里记录原因，回合模型仍用 Step 1250。
- **C5：** 新任务的策略切回 C3 参数，需要另建一个绑定 Step 1250 的策略 ID，不能沿用 `c3_v2`。
- **D2 标定：** 恢复 `table_analyze.onnx`、`Table.mlmodelc` 和原有的聚合逻辑。画面选择和标定任一分支验收不通过时，只回退该分支，另一分支照常上线。

回退后要重新构建并复测。v6 和新 `table_analysis` 的读取分支要保留，已保存的编辑也要保留。直接降级到旧版程序时，v6 记录可能在历史列表中看不到。

## 附录 · 复现离线评估

实验工作区为 `/Users/weiye/DOS/MobileNet-V3-Small-02f8563`，以下路径都相对于这个目录。所有脚本都只读取已有缓存，不训练模型，不运行回合模型推理，也不改动 TTcut。

| 文件 | 内容 |
|---|---|
| `v4_student/runs/v4_hybrid_compare/report.md`、`stats.json` | V0、V3、V4 在 C5 下的对照，以及排除 Liverpool 后的结论 |
| `v4_student/runs/c5_compare/report.md`、`stats.json`、`review_result.json` | C3、C4、C5 剪辑对照，以及 C3/C5 盲审结果 |
| `tablenet/runs/phase5/D2_developer_v1.zip` | D2 开发包：交接说明、冻结模型与参考代码、阈值搜索和标定指标、7 组回放样本，先用 `SHA256SUMS` 校验 |
| `tablenet/phase5/d2_views.py`、`d2_sweep.py`、`d2_calibration.py` | D2 的画面选择、阈值搜索和标定复算入口，依赖原工作区缓存；最后一项还需 OpenCV 和 TTcut worker 的只读导入路径 |
| `data/v4-phase3/video_compare/scan/*.npz`、`table/*.json` | 逐帧概率缓存（`p_v1` 为 4:3，`p_full` 为全画面）和逐镜头 T0 决定 |

D2 的复算方法见开发包中 `TABLENET_D2_HANDOFF.md` 末尾。
