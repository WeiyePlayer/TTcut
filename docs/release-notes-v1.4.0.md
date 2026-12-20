# TTcut v1.4.0

**简体中文** | [English](https://github.com/WeiyePlayer/TTcut/blob/v1.4.0/docs/release-notes-v1.4.0.en.md)

## 更新内容

- **快速处理模式（新，默认）**：无需手动标定球桌。TableNet D2 自动识别球桌并为整段视频选择画面，MobileNetV4 双画面模型以 6 fps 识别回合，按 C5 策略生成片段。精彩回合按时长档位（短回合 / 相持 / 长相持）筛选；需要板数筛选时可在设置中切换到标准模式。Windows 使用 ONNX DirectML / CPU，macOS 使用 Core ML。
- **回合前 / 后时间**：快速模式按设置档位整体调整片段边界，默认在回合结束后多留约 1.3 秒；标准模式回合后默认改为 2 秒。修改设置后，自定义剪辑可用「重置改动」按新档位重新生成片段。
- **安卓手机 USB 传输**（Windows 与 macOS）：数据线连接手机即可选片导入，导出时可同时把成片保存到手机 `Movies/TTcut`；无需手机端 App。
- **TTcut CLI 与 Agent 页**：Agent 可通过本机 CLI 驱动 TTcut 批量分析、剪辑、逐分复核比分并导出带真实比分的记分牌；桌面端新增 Agent 页用于安装 SKILL 和复核。
- **历史版本与草稿保护**：同一视频重新分析不再覆盖已精修的草稿，历史页按视频分组显示多个版本。
- **剪辑工作区**：分开播放与编辑工具，增加快捷键提示与导出选项，优化窄窗口下的复核与多任务布局；更换应用图标。
- **macOS 硬件加速**（#140，感谢 lovetian0910）：设置中可开启 VideoToolbox 硬件解码与编码，默认关闭，失败时自动回退软件处理。
- **修复**：杜比视界 / HLG 导出发灰；源目录不可写时导出改存到「影片 / 视频」下的 TTcut 文件夹；macOS HDR 兼容预览不再阻塞分析和导出；Windows 多任务剪辑时视频卡片持续晃动。
- 标准模式的 BlurBall 模型、默认采样与回合识别规则不变。

## 安装包

- **Windows x64 v1.4.0**：`TTcut-1.4.0-x64-Setup.exe`，包含模型、运行时、原生预览与视频工具。沿用固定 `CN=weiye` 自签名证书和时间戳，系统仍可能提示 SmartScreen 或未知发布者。
- **macOS 15+ Apple Silicon v1.4.0**：`TTcut-1.4.0-arm64-Setup.dmg`（推荐）和 `TTcut-1.4.0-arm64-Setup.zip`；不支持 Intel Mac。
- macOS 为临时签名、未公证；首次打开受阻时可在系统设置的隐私与安全性中允许。应用内更新禁用，不提供 `latest-mac.yml`。

## 验证边界

- 两端功能验收由作者在各自主机完成，验收记录见 `docs/fast-mode-v3-c5-validation.md` 及相关 PR。
- 本次不重复算法准确率评估、实际 Premiere 导入或安装 / 升级验证；macOS 临时签名检查不等于 Apple 公证。
