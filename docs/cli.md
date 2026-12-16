# 用命令行剪辑比赛

启动 TTcut 时加上 `--cli`，脚本或 AI 就能在本机剪辑视频，无需打开窗口。每次调用处理一个 MP4 或 MOV，完成后进程退出。

在 macOS 上，如果 TTcut 装在“应用程序”目录，可用下面的命令导出全部回合。

```sh
TTCUT="/Applications/TTcut.app/Contents/MacOS/TTcut"
"$TTCUT" --cli cut "比赛.mp4"
```

在 Windows 上，把可执行文件路径换成实际安装位置。用 PowerShell 管道等待程序结束并读取结果。

```powershell
$ttcut = 'C:\Apps\TTcut\TTcut.exe'
$result = & $ttcut --cli cut '比赛.mp4' | ConvertFrom-Json
$result.outputPath
```

在源码目录中，Electron Forge 编译完当前版本后，可用 `npx electron . --cli help` 查看命令。视频处理还需要对应平台的运行资源。

## 从分析结果选片

`analyze` 返回 `analysisId`、识别方法 `method` 和回合数组 `rallies`。每个回合的起止时间为 `start_time_seconds` 和 `end_time_seconds`。没有识别到回合时，数组为空。

下面的 Python 脚本把前两个回合合并为一个 MP4。要按其他条件选片，只需调整 `ranges`。

```python
import json
import subprocess
import sys

executable, video = sys.argv[1:3]

def ttcut(*args):
    process = subprocess.run(
        [executable, "--cli", *args], stdout=subprocess.PIPE, encoding="utf-8"
    )
    result = json.loads(process.stdout)
    if process.returncode:
        raise RuntimeError(result["error"])
    return result

analysis = ttcut("analyze", video)
ranges = [
    [r["start_time_seconds"], r["end_time_seconds"]]
    for r in analysis["rallies"][:2]
]
if ranges:
    output = ttcut("export", analysis["analysisId"], "--segments", json.dumps(ranges))
    print(output["outputPath"])
```

把脚本保存为 `select_rallies.py`，在设置过 `TTCUT` 的终端运行 `python3 select_rallies.py "$TTCUT" "比赛.mp4"`。

## 命令和参数

| 命令 | 用途 |
| --- | --- |
| `--cli help` | 列出命令及支持的参数 |
| `--cli probe <video>` | 读取 `video` 中的时长、帧率、分辨率等信息 |
| `--cli analyze <video>` | 分析视频，保存本机历史记录 |
| `--cli export <analysisId>` | 复用本机分析记录导出成片，源文件须仍在原处且内容未变 |
| `--cli cut <video>` | 一次完成分析和导出 |

`analyze` 和 `cut` 默认沿用桌面设置中的分析模式。`--analysis standard` 自动标定球桌，`--analysis fast` 跳过标定。命令行不会弹出手动标定窗口。

`export` 和 `cut` 默认导出全部回合（`--mode all`）。要只保留部分片段，可以选用以下参数。

- `--mode highlight` 沿用界面的默认精彩筛选条件。连续运动和快速模式保留超过 4 秒的回合，其他模式保留超过 5 板的回合。
- `--segments '[[1,3.5],[8,12]]'` 指定以秒为单位的起止时间，不额外延长片段。片段须按时间排列，不能重叠或超出视频，每段至少一帧。此选项与 `--mode` 互斥。

成片优先写入源文件目录，遇到同名文件会另取文件名。源目录无法写入时，TTcut 会按桌面版的规则尝试系统视频目录下的 `TTcut` 文件夹。以返回的 `outputPath` 为准。

## 读取结果

标准输出只写一行 JSON。进度写入标准错误，调用方应分开读取两个流。批量处理时按顺序调用，避免多个进程同时写入同一份历史记录。

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功，`ok` 为 `true`。导出结果包含 `analysisId`、`outputPath` 和时长信息 `timing`。如有 `warning`，检查其中的提示，例如成片时长偏差或历史记录更新失败。 |
| `1` | 任务失败或取消。检查 `error.code` 和 `error.message`。如果 `cut` 已完成分析，返回的 `analysisId` 可用于重试导出。 |
| `2` | 参数错误。检查 `error.message` 和 `usage`。 |
