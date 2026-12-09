# 专注收件箱（Attention Inbox for Orca）

一个把 **跨机器项目 / Worktree / 原生聊天 / Bot 多条并行对话 / Bot 待审批决策 / 自由待办** 全部收口到 Orca 右侧栏**单一入口**的本地插件。

## 核心能力

- **跨机器全来源聚合**：自动拉取本机、SSH 主机与已配对的远程 Orca 服务器（Environment），每条卡片标明归属机器，离线主机静默标灰不报错。
- **四大行动分桶 + 强防遗忘**：
  - `🔴 待拍板`：Agent 阻塞/权限确认、Bot `needs_you` 决策事项、以及阻塞的子任务；超阈值（默认 30 分钟）标红置顶并二次提醒。
  - `🟡 待验收`：跑完未验收的会话与 Bot 对话；**默认点卡片跳转过去即自动验收完成**，对需要反复核对的重要会话可一键锁为「🔒 需手动验收」，直到亲自点击「✓ 验收」才移入已完成。
  - `📌 我的待办`：支持把任意会话转待办/延后提醒（30 分钟 / 2 小时 / 明天 09:00），也支持随手新建自由待办（可关联当前工作区或 Bot）。
  - `🔵 进行中`（默认折叠）与 `✅ 已完成`（默认隐藏，随时搜索恢复）。
- **双视图切换 & 上下文找回**：支持「按行动队列」与「按项目 / Bot 分组」一键切换；每张卡片清晰呈现「归属路径 + 我上次问了什么 + AI 最新回复摘要 + 个人备忘」。
- **原地工作台 + 一键直达**：支持原地展开 Markdown 全文回复、原地快速回复、原地批复 Bot 决策选项，以及一键精准跳转到对应工作区/终端/Bot 具体对话。
- **子任务智能降噪**：主控或 Bot 派出的子 worker 自动收进父卡片进度计数；子任务一旦阻塞需人工介入，立刻浮出到 `🔴 待拍板`。

- **📌 切换会话自动钉住右侧栏**：开启后切换项目/Worktree/Bot 时自动把右侧栏保持在本插件，无需反复寻找。
- **高可读卡片设计**：自动将 `Home` 等泛标题提炼为明确主题，以彩色标签区分来源与紧急度，正文直接按 Markdown 渲染并内置「⌄ 展开全文 / ⌃ 收起全文」，点击整张卡片直接直达，主操作行精简为 `💬 回复 / 🔒 锁住 / ✓ 验收 / ⋯ 更多`。

## 快捷键与命令

- `Ctrl+Alt+I`（macOS 为 `Cmd+Option+I`）：打开专注收件箱侧边栏
- 点击底部状态栏计数：打开专注收件箱侧边栏

## 安装方式

要求 Orca 版本 `>= 1.4.274`（支持 macOS / Linux / Windows）。

```bash
# macOS / Windows
orca plugin install EaniaHuui/orca-attention-inbox

# Linux（Orca 终端外使用 orca-ide）
orca-ide plugin install EaniaHuui/orca-attention-inbox
```

首次安装因为插件包含后台状态同步进程，Orca 会先打印权限清单与一条带 `--approve <指纹>` 的确认命令；核对无误后复制执行即可启用。也可在 Orca 中打开 **Settings → Plugins → Install from GitHub** 输入 `EaniaHuui/orca-attention-inbox`。

后续升级：

```bash
orca plugin update eaniahuui.attention-inbox
```

## 本地校验与开发

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --json
```
