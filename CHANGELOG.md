# 更新日志

所有值得注意的改动都会记在这里。版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 0.5.3 — 2026-12-02

### 修复

- 探针种类不再中途切换：一旦某次用不上原始位图（Electron 抓屏偶发失败），后续全部固定走哈希比对。之前两种探针混用会让同一画面被比较成"整屏都变了"

## 0.5.2 — 2026-12-02

### 修复

- 变化检测偶尔误报"约 100% 像素"：`desktopCapturer` 两次返回的缩略图尺寸可能差一两个像素，旧的探针按比例缩放后尺寸不一致，被当成整屏都变了。现在探针固定缩到 **96 像素宽**再逐像素比对，尺寸恒定，静止画面不会再被判成变化

## 0.5.1 — 2026-12-02

### 变更

- `/watch` 与 `screen_watch` 的默认值收敛：间隔 5 → **10 秒**、帧数上限 40 → **8 帧**
- 文档与工具描述明确写清"推一帧 = 一条消息 = 一次模型调用"，避免一次观察把对话队列排满

### 修复

- 插件重载后旧实例的定时器仍在跑（幽灵观察任务）→ 观察任务表改为挂在进程级 `Symbol.for('dsh.screen-sense.watchers@1')` 上，新实例加载时先静默清理旧定时器

## 0.5.0 — 2026-12-02

### 新增

- **持续观察**：`/watch <预设名|x,y,w,h> [秒数] [every]` 启动一个宿主进程内的看门狗，每隔几秒重拍同一块区域；默认只在像素变化时把新截图推进当前会话，`every` 则每帧都发
- `/watch stop [名字]` 停止、`/watch` 或 `/watch list` 查看在跑的观察任务；默认 5 秒间隔、最多 40 帧后自动停
- 新工具 `screen_watch`（`action: start | stop | list`），让 Agent 自己也能开始/结束观察，并能在 `everyFrame`、`intervalSec`、`maxFrames` 上做选择
- 变化判定用 0.25 缩放探针帧的 sha1（同一画面在 PNG 下字节一致），命中变化才抓发全质量帧，避免无意义刷屏
- Electron 路径下改用 `probe()` 直接取 **原始像素**（`nativeImage.toBitmap()`），按"差异像素占比"判定：默认 0.5% 以下视为噪声（闪烁光标、时钟、转圈动画都不会再触发推送），可用 `minChangeRatio` 调整
- 基线只在真正推送后更新，因此短暂的开关菜单不会被算成两次变化；说明文字会带上"约 N% 像素"

### 行为

- 启动观察会立刻发第一帧，之后只在变化时推送；连续 3 次抓屏失败自动停
- 观察任务挂在插件生命周期上：插件被禁用/重载时会一并停止

### 文档

- README 新增"持续观察"一节与两个用法示例（盯构建日志 / 盯界面状态）

## 0.4.0 — 2026-12-02

### 新增

- `/look` 斜杠命令：在对话框输入 `/` 选 **look**，弹出遮罩拖框，松手即把这一块作为 **图片 + 说明** 的用户消息发进当前会话（走 `sessionController.prompt`，`mode: "queue"`），模型下一轮直接看到，不必先由 Agent 调工具
- `/look <预设名>`：同一次动作顺便把区域存成预设
- 取消语义：Esc 或 120 秒超时返回"已取消取景"，不会卡住对话框；宿主缺少 `sessionController` 时给出明确替代建议（用 `screen_pick`）

### 实现

- 命令注册走 `ctx.inject(['commands'], scope => scope.commands.register({...}))`，只在宿主提供 commands 服务时生效；截图由内部 `captureIntoShots` 落盘后以 base64 进入 `content` 的 `image` 块

## 0.3.0 — 2026-12-02

### 新增

- 新工具 `screen_pick`：鼠标框选区域。弹出半透明遮罩，拖一个矩形就得到坐标，默认顺手把这一块截图返回；`name` 参数可在同一个动作里存成预设
- `screen_pick` 支持 `capture: false` 只量坐标、`timeoutSec` 控制等待时长（10–600 秒），Esc 取消会给出明确的 `picking was cancelled`
- 框选实现在 `lib/win-pick.ps1`：DPI 不感知、全屏置顶窗体、自绘选区与提示条，只写坐标文本，不读写图片，因此不会被 AMSI 误拦

### 文档

- README 新增"框选区域"一节：为什么不用手写坐标、一次框选存成预设的写法
- 新增流程 A2：让用户自己框（量坐标 + 截图 + 存预设一次完成）

## 0.2.0 — 2026-12-02

### 新增

- `screen_capture` 新增 `clipped` 与 `requested` 字段：矩形超出主屏时自动裁剪到屏幕内，并在输出里说明原始请求，不再返回带黑边的图
- 完全落在屏幕外的矩形直接报错，提示当前只截主显示器
- `screen_regions set` 保存超出屏幕的区域时给出 `warning`，`list`/`set` 的输出里同样会提示
- 预设名查找改为**不区分大小写**（存 `Chat`，用 `chat` 也能命中）
- 未知预设名的报错会列出当前已保存的区域，便于自纠
- 截图输出在控制行里显示预设名（`preset chat`）

### 文档

- README 重写为中文完整版：安装、参数速查、8 条典型流程、坐标/DPI/多屏说明、配置、排错表、性能实测数据
- 新增 `README.en.md`（英文版）与 `docs/workflow.svg`（一轮抓屏流程图）
- 新增 `assets/icon.png`（512×512 位图图标，用于插件市场展示）
- 补充隐私说明与实现要点（为什么 Windows 兜底脚本故意保持极简）

## 0.1.0 — 2026-12-02

### 新增

- 首个版本：`screen_capture`（整屏 / 矩形 / 预设区域，支持 `scale`、`format`、`quality`、`delayMs`、`savePath`）与 `screen_regions`（`list` / `set` / `remove`）
- 截图以 image 块返回给模型；线路不支持图片时退化为返回文件路径
- 四条抓屏路径：Electron `desktopCapturer`（DSH 内）、Windows GDI PowerShell 兜底、macOS `screencapture`、Linux `grim`/`maim`/`import`
- 截图自动落盘并按 `keepShots` 清理旧文件；预设以原子写入方式保存在 `~/.dsh/screen-sense/presets.json`
- 零运行时依赖、无网络访问、无设置页
