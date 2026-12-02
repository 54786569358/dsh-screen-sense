# dsh-screen-sense · 屏幕感知

让 DeepSeek Harness 里的 Agent **真的能看见屏幕**：截整屏、截一块矩形，或者把某个区域存成"预设"，之后每一轮都对着同一块地方看。

两个工具、零运行时依赖、不开子进程（在 DSH 内），截图直接以图片形式回到模型眼前——用户说"我屏幕上这个报错什么意思"，你不用再让他复制粘贴。

**不想叫 Agent"框一下"？** 在对话框输入 `/` 选 **look**（或直接打 `/look`），屏幕上立刻盖一层遮罩，拖一个框松手，这一块就以"图片 + 说明"的形式作为一条消息发进对话，模型下一轮就看得到。不用打字、不用报坐标、也不用先让 Agent 调工具。

**一次不够，要一直看？** 用 `/watch <预设名> [秒数]` 起一个观察任务：同一块区域每隔几秒重拍一次，画面一变就自动把新截图推进对话，我在下一轮就能接着看到变化。

![工作流](docs/workflow.svg)

## 现在的三种用法（按"麻烦程度"排）

| 你想干什么 | 你只需要做 | 会发生什么 |
| --- | --- | --- |
| 看一眼现在什么情况 | 直接问："我屏幕上现在是什么"，或让我调 `screen_capture` | 整屏截图作为图片进入对话 |
| **就这一块，帮我看看** | 对话框打 `/look` → 屏幕上拖一个框 → 松手 | 这一块立刻作为"图片 + 说明"发进当前对话，我下一轮就能看到 |
| **这块要一直盯着** | `/look logs` 先存名字，然后 `/watch logs 10` | 每 10 秒重拍同一块，**画面变化才推**新截图；默认最多 8 帧，`/watch stop logs` 随时停 |

三句话记住：

- **一次性** → `screen_capture`
- **拖框一次、顺便记住这块** → `/look`（带名字就是 `/look 名字`）
- **持续盯** → `/watch 名字 秒数`（不带名字也可以用 `x,y,w,h`），`/watch` 看列表，`/watch stop 名字` 停

两条要知道的边界：

- **推一帧 = 一条消息 = 一次模型调用**。所以默认是 10 秒 / 8 帧；要长跑就显式给数字，例如 `/watch logs 15 20`（15 秒一次、最多 20 帧）。间隔小于 10 秒很容易把对话队列排满。
- 变化判定用 0.5% 像素阈值（`minChangeRatio` 可调），光标闪烁、时钟走字、转圈动画都不会叫醒我。
- 观察任务活在宿主进程里；插件被禁用/重载、或 DSH 重启后会停，需要重新 `/watch`。

---

## 它解决什么问题

| 场景 | 没有它 | 有它 |
| --- | --- | --- |
| "我这个报错什么意思" | 用户手动复制报错文本 | `screen_capture` 一眼看到窗口里的报错 |
| "帮我盯着这个日志窗口" | 每轮都要重新描述位置 | `screen_regions set logs 0,300,900,500`，之后 `region="logs"` |
| "就这块，你看看" | 用户报不出坐标，Agent 只能猜 | `screen_pick` 弹框让他自己拖一个矩形 |
| "不想等你调工具" | 先说话才能截图 | 打 `/look` → 拖框 → 截图直接变成一条消息 |
| "这个按钮在哪、点了会怎样" | 靠用户描述 UI | 截图 → 读数 → 给坐标 → 再截图验证 |
| "刚才那个菜单一闪就没了" | 来不及 | `delayMs=800` 延迟截取 |
| "把这张图存下来" | 用户自己截 | `savePath` 指定路径，落盘即证据 |

---

## 安装

### 方式一：让 Agent 装（推荐）

把本仓库克隆到本地，然后在 DSH 里对 Agent 说：

> 把这个目录作为插件安装：`D:\path\to\dsh-screen-sense`

Agent 会调用 `plugin_manager install_bundle` 完成安装（需要一次审批）。

### 方式二：手动挂载（不依赖 pnpm / 网络）

```powershell
# 1) 克隆
git clone https://github.com/54786569358/dsh-screen-sense.git D:\plugins\dsh-screen-sense

# 2) 在 profile 的 node_modules 下建目录联接
mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-screen-sense" D:\plugins\dsh-screen-sense

# 3) 编辑 %USERPROFILE%\.dsh\profiles\desktop\package.json
#    dependencies 里加：  "dsh-screen-sense": "file:D:/plugins/dsh-screen-sense"
#    dsh.profile.bundles 数组里加一项： "dsh-screen-sense"
```

重启 DSH 后，`screen_capture` / `screen_pick` / `screen_regions` 会出现在可用工具列表里。

> 注意：`package.json` 必须是 **不带 BOM 的 UTF-8**，否则插件清单解析会报 `Unexpected token '﻿'`。

安装完成后可以这样自检：

> 用 `screen_capture` 截个整屏，scale 0.4，看看你能看到什么

---

## 工具速查

### `screen_capture` —— 截图

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `region` | string | `"full"` | `full`（整屏）、`"x,y,width,height"`（矩形）、或 `screen_regions` 存好的预设名 |
| `scale` | number | `1` | 0.1–1，保存前缩小；0.5 通常仍能看清文字 |
| `format` | string | `png` | `png`（无损，文字清晰）/ `jpeg`（体积小） |
| `quality` | int | `82` | JPEG 质量 20–100，PNG 忽略 |
| `delayMs` | int | `0` | 截前等待 0–15000 ms，用来等菜单/动画稳定 |
| `savePath` | string | 自动 | 绝对路径；目录不存在会自动创建 |

返回：文件路径、实际像素尺寸、区域坐标、屏幕尺寸、耗时，以及**图片块**（模型能看到）。
控制台里看起来像：

```
Screenshot 720x450 px | region 0,0 1440x900 | screen 1440x900 | scale 0.5 | png | 1648 ms | C:\Users\...\shot-....png
```

### `screen_pick` —— 让用户用鼠标框一块

不用先整屏截图推算坐标：屏幕上会盖一层半透明遮罩，用户拖一个矩形，坐标就直接回来了，默认连这块的截图一起给。

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `name` | string | — | 顺手把框出来的区域存成预设，之后用 `region="这个名字"` |
| `note` | string | — | 预设备注 |
| `capture` | bool | `true` | `false` 只量坐标，不截图 |
| `scale` / `format` / `quality` / `savePath` | — | 同上 | 与 `screen_capture` 一致 |
| `timeoutSec` | int | `120` | 等用户拖完的时长，10–600 秒 |

行为细节：拖不满 8×8 像素按取消处理，Esc 也取消；取消和超时都会返回明确错误，不会静默返回一个空区域。只在 Windows 上可用，其它平台让它直接给坐标。

### `screen_regions` —— 命名区域管理

| 参数 | 说明 |
| --- | --- |
| `action` | `list` / `set` / `remove` |
| `name` | 1–40 个字符：字母、数字、点、下划线、连字符（最多 64 个预设） |
| `region` | `set` 时用：`"x,y,width,height"`，或另一个预设名（复制一份） |
| `note` | 可选备注，会显示在 `list` 里 |

预设存在 `%USERPROFILE%\.dsh\screen-sense\presets.json`，跨会话保留。名字**不区分大小写**（存 `Chat`，用 `chat` 也能取到）。

### `screen_watch` —— 持续观察一块区域

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `action` | string | — | `start` / `stop` / `list` |
| `target` | string | — | `start` 时必填：预设名、`full`、或 `"x,y,width,height"`；`stop` 时用作名字（省略=停掉本会话全部） |
| `intervalSec` | number | `5` | 1–300 秒；每次只抓一张 0.25 缩放的探针帧用来比对 |
| `everyFrame` | bool | `false` | `true` 时每帧都发，否则只在像素变化时发 |
| `maxFrames` | number | `40` | 推送到这个帧数后自动停 |
| `minChangeRatio` | number | `0.005` | 0–1，差异像素低于这个比例就当作噪声（光标闪烁、时钟走字、转圈动画不会触发推送）；想看更细的变化就调小 |
| `label` | string | 区域名 | 观察任务的显示名 |

返回当前任务信息（区域、间隔、已发帧数）。每次推送都是**一条独立消息**（图片 + `【持续观察·名字】第 N 帧` 说明），因此模型每轮都能接着看。

---

## 具体使用流程

### 流程 0 · 用户自己发起：`/look`（不经过 Agent 的工具）

1. 在对话框里输入 `/`，从菜单里选 **look**（描述：框选屏幕区域，把这一块直接作为消息发进对话）
2. 屏幕变暗，拖一个矩形，松手
3. 这一块立刻以 **图片 + 说明**（坐标、尺寸、文件路径）的形式作为一条用户消息进入会话
4. Agent 下一轮就能看到它，接着回答

> 想顺便存成预设：`/look logs` —— 框完既发图，也把这块记成 `logs`，以后 `screen_capture(region="logs")` 直接用。
> Esc 或 120 秒不动会自动取消，不会卡住对话框。

### 流程 0b · 持续观察：`/watch`（一块区域，一直盯）

一次截图是"这一秒"，持续观察是"接下来每一变"。输入：

```text
/watch logs 10         # 盯预设 logs，每 10 秒查一次，画面变了就发新截图
/watch logs 10 every   # 每 10 秒都发，不管变没变
/watch 0,0,600,300 3   # 直接给坐标，3 秒查一次
/watch stop logs       # 停掉这个任务
/watch                 # 看看现在有哪些观察任务在跑
```

- 启动时立刻发第一帧，之后只在**像素变化**时把新截图推进对话（所以不会刷屏，也不会白白花钱）
- 每个观察任务默认 10 秒一次、最多 8 帧；**推一帧 = 一条消息 = 一次模型调用**，想看更久就把帧数和间隔一起调大，但别让队列堆积
- 连续 3 次抓屏失败会自动停
- Agent 自己也能用工具 `screen_watch` 起停（`action: start | stop | list`）
- 观察任务活在宿主进程里，插件被禁用或重载时会一起停；DSH 重启后需要重新 `/watch`

> 适合：等构建/测试跑完看结果、盯一个正在变的日志窗口、看着某个界面状态直到它变绿。

### 流程 A · 看整屏，弄清楚"现在是什么情况"

1. 用户："我屏幕上现在什么情况？"
2. Agent 调 `screen_capture`（默认 `region="full"`）
3. 得到整屏图 + 尺寸（例如 `1440x900`）
4. 根据图回答；需要局部细节时，进入流程 B

> 小技巧：第一次整屏用 `scale=0.5`，先看布局；确认要看的地方再放大截。

### 流程 A2 · 让用户自己框（最省事，推荐）

用户说："你帮我看看这块" / "就这里" / "我圈一下"。

1. Agent 调 `screen_pick(name="target", note="用户框的区域")`
2. 用户拖一个框，松手即完成；**框完的坐标直接存成预设 `target`，同一张图也回来了**
3. 之后要看同一块：`screen_capture(region="target")`，不用再框、也不用算坐标

> 一次动作 = 量坐标 + 截图 + 存预设。想只存不截：`screen_pick(name="target", capture=false)`。

### 流程 B · 读某个窗口 / 面板里的文字（矩形截取）

1. 先按流程 A 截整屏，从图上读出目标区域大致坐标
2. 用矩形精确截一次：`screen_capture(region="120,80,900,600", scale=1, format="png")`
3. 文字仍看不清 → 缩小范围再截（区域越小、同样的 scale 下细节越多）
4. 用 `savePath` 把关键截图存档，作为证据

### 流程 C · 固定区域，跨轮次持续观察（预设）

1. 第一轮：`screen_regions(action="set", name="chat", region="0,120,900,700", note="对话面板")`
2. 之后每轮只看这块：`screen_capture(region="chat", scale=0.8)`
3. 位置变了：重新 `set` 覆盖同名预设
4. 不再需要：`screen_regions(action="remove", name="chat")`

好处：坐标只算一次，Agent 不必每轮"猜"位置，也不会因为猜错截到空白。

### 流程 D · 抓一闪而过的菜单 / 提示

1. Agent 先估算位置，再带延迟截：`screen_capture(region="400,300,600,400", delayMs=800)`
2. `delayMs` 放在点击/按键之后调用，给动画留 300–1500 ms
3. 抓到后可以再 `scale=1` 精读文字

### 流程 E · 截图存到指定位置

```text
screen_capture(region="full", savePath="D:\证据\报错-2026-12-02.png")
```

- 目录不存在会自动创建（含多级）
- 文件扩展名不强制，`format` 决定真实编码（`format="jpeg"` 时建议路径写 `.jpg`）
- 截图同时也会保存在 `~/.dsh/screen-sense/shots/`，默认保留最近 40 张（`keepShots` 可调）

### 流程 F · 省体积 / 省 token 的截法

实测（1440×900 逻辑屏，200% 缩放，Windows）：

| 用法 | 输出尺寸 | 体积 | 耗时 |
| --- | --- | --- | --- |
| 整屏 `scale=0.5` png | 720×450 | 309 KB | 1.6 s |
| 区域 600×400 `scale=0.5` jpeg q60 | 300×200 | 11.5 KB | 0.39 s |
| 区域 500×400 `scale=0.5` jpeg q70 | 250×200 | 3.2 KB | 0.53 s |
| 区域 png 原尺寸 | 全尺寸 | 较大 | 0.4–2.5 s |

原则：**先整屏低 scale 定位 → 再小区域高 scale 精读**。JPEG 适合照片/大块 UI，PNG 适合小字。

### 流程 G · 多轮巡检（"帮我盯着"）

插件本身不调度，靠调用方循环：

1. 建好预设：`screen_regions(action="set", name="logs", region="0,300,1200,400")`
2. 用定时任务（`schedule_create`）或普通循环，每轮调一次 `screen_capture(region="logs")`
3. 有变化就汇报，没变化就沉默，避免刷屏
4. 盯完删预设

### 流程 H · 报错了怎么办

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `unknown region "x": saved regions are ...` | 名字写错/预设不存在/尚未保存 | 用 `screen_regions(list)` 看现成名字，或直接给矩形坐标 |
| 输出带 `clipped from ...` | 矩形超出屏幕，被裁到主屏 | 看返回值里的 `requested` 与实际 `region`，按屏幕尺寸修正 |
| 只有文字没有图片 | 当前模型线路不支持图片输入，或 attachments 服务不可用 | 仍可用返回的文件路径 + `read_image` 查看 |
| `region ... does not overlap the screen` | 坐标完全在屏幕外（常见于多屏的副屏坐标） | 目前只截主屏，改用主屏内坐标 |
| 截图全黑 | 部分受保护窗口/独占全屏游戏不允许捕获 | 退出全屏或换窗口截 |
| 没有 `screen_capture` 工具 | 插件未加载 | 检查 profile 的 `dsh.profile.bundles` 是否包含 `dsh-screen-sense`，然后重启 |

---

## 坐标、DPI 与多屏

- 坐标是**主显示器的逻辑像素**，从左上角 `0,0` 开始，与 Windows 设置里显示的数值一致
- 200% 缩放时：逻辑 `1440×900`，物理 `2880×1800`；截图内部按物理像素取，再映射回逻辑坐标，所以**换缩放比例不用重算预设**
- 目前**只捕获主显示器**；副屏坐标会被判为"不相交"或裁剪
- 负坐标（挂在主屏左侧的屏幕）暂不支持

---

## 配置（可选）

在 `cordis.patch.yml` 的插件条目里写 `config`：

```yaml
- insert:
    - id: screen-sense
      name: dsh-screen-sense
      config:
        keepShots: 40      # 自动保留的截图数量，1–500
        defaultScale: 1    # 未指定 scale 时的默认值，0.1–1
        emitImages: true   # false = 只返回文件路径，不把图片塞进上下文
```

---

## 隐私与安全

- 截图**只在本机**处理，不上传任何服务器；图片走 DSH 原有的附件通道（与用户手动粘贴图片同一路径）
- 截图文件默认留在 `~/.dsh/screen-sense/shots/`，超过 `keepShots` 自动删最旧的
- 插件不监听键盘、不注入输入、不访问网络
- 会截到密码框、令牌等敏感内容——**截之前请自行确认屏幕上没有不该看的东西**

---

## 实现要点

| 环境 | 截图方式 |
| --- | --- |
| DSH 应用内（Electron） | `desktopCapturer.getSources` + `nativeImage.crop/resize`，无子进程，最快 |
| 纯 Node（Windows） | 极简 GDI PowerShell 脚本，结果写状态文件（`stdio: 'ignore'`，避免管道限制） |
| macOS | `screencapture -x -R` |
| Linux | `grim` / `maim` / ImageMagick `import` / `gnome-screenshot` |

为什么兜底脚本写得那么"朴素"：把 P/Invoke 的 DPI 调用和抓屏混在一个脚本里，会被 AMSI 当恶意脚本拦下；分开后两个单独都能跑，合在一起就会被杀。所以 DPI 感知交给 Electron，脚本只做最老实的 `CopyFromScreen`。

---

## 开发

```text
index.js              两个工具的定义与参数校验
lib/capture.js        Electron / PowerShell / macOS / Linux 四条抓屏路径
lib/presets.js        预设的原子读写与校验
lib/win-capture.ps1   Windows 兜底脚本（保持极简，别加 P/Invoke）
```

本地自测（无需打开 DSH）：用假 ctx 调 `apply()`，跑 `tmp/smoke-plugin2.mjs` 那套断言即可覆盖命名、裁剪、警告、路径分支。

---

## 更新日志

见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

MIT © Yan_jiang
