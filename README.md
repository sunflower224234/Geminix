<p align="center">
  <img src="./ui/assets/codex.jpg" alt="Geminix Logo" width="128" />
</p>

# Geminix — 反重力「哈基米 × 啥子龙」三方研发群插件

基于 **Google Antigravity** 与 **MCP Apps** 打造的微信式三方协作群聊插件，把 **你（开发者）**、**哈基米（Antigravity / Gemini）** 和 **啥子龙（OpenAI Codex）** 拉进同一个侧边栏研发群：架构讨论、派发编码、实时看进度与 Diff、运行中纠偏、一键验收，全都像在群里聊天一样完成。

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./assets/preview-chat.png" alt="Geminix 三方研发群聊与实时施工界面" width="360" /><br />
      <sub><b>三方群聊 · 实时进度 / Diff / 红温彩蛋 / 引用回复</b></sub>
    </td>
    <td align="center" width="50%">
      <img src="./assets/preview-features.png" alt="Geminix 抽屉设置与斜杠快捷指令菜单" width="360" /><br />
      <sub><b>抽屉设置（壁纸 / 成员头像 / 持久会话）· <code>/</code> 快捷指令</b></sub>
    </td>
  </tr>
</table>

---

## 核心特性

### 1. 微信式三方研发群（侧边栏 MCP App）
- **三方同屏协作**：直接通过 `subagent_codex_monitor` 在 Antigravity 右侧边栏打开 **「Codex 研发群」**。
  - **默认 `@哈基米`**：不带 `@` 直接发消息默认唤醒 Antigravity 主对话，哈基米的回复自动同步回群里。
  - **直连 `@啥子龙`**：切换收件人或单击头像直接给 Codex 派单、多轮追问；任务运行中发消息会自动转为 **中途纠偏（`steer`）**。
- **反重力对话级自动分房与消息镜像**：
  - 自动读取宿主 `_meta["antigravity.google/conversation_id"]`，打开哪个反重力对话窗口，侧边栏就**自动跳到对应对话的独立群聊**（全新空白对话也会自动建好专属空房，绝不串台）；同一对话下的多个 Codex `sessionKey` 统一归并到该对话房间内。
  - 通过原生插件生命周期 Hook（`hooks.json` + `hooks/sync-antigravity.mjs`，纯只读观测、零权限干扰）自动将你在 Antigravity 主聊天框发出的消息与附带截图镜像到对应群聊，并与侧边栏消息自动去重，同时同步 Antigravity 真实对话标题。
- **清爽房间分组与抽屉对话管理**：顶栏下拉框按「当前对话 / 其他对话 / 汇总与归档」分组展示，旧版无归属碎片记录自动折叠为单个 **历史归档** 入口；抽屉内内置 **对话管理**，支持对单个对话一键切换、清空、删除，以及一键清理历史归档、**新开话题** 重置上下文。
- **模型 & 推理强度实时联动**：底部快捷下拉框实时切换后续 Codex 任务的默认模型与推理强度，未覆盖时自动跟随 `~/.codex/config.toml`。

### 2. 透明施工过程与验收闭环
- **实时施工气泡**：啥子龙干活不再是黑盒——群聊内实时展示当前阶段（思考/写代码/执行命令）、耗时、**实时进度播报（`liveNotes`）**、执行计划步骤（`plan`）、实时变更文件及 `+新增 -删除` 行数，点击文件路径可直接在 Antigravity 侧边栏打开查看。
- **一键 `@哈基米验收`**：任务完成且产生文件变更时，气泡底部自动提供 `@哈基米验收` 按钮，唤醒哈基米审 Diff、跑测试并把结论发回群里。
- **隐私边界隔离**：实时进度仅展示在本地侧边栏 UI，严格不向主模型遥测返回泄漏内部 commentary。

### 3. 高效实用工具
- **微信式引用回复 + 悬停复制**：鼠标悬停任意消息气泡即可一键 **引用** 或 **复制**；引用预览条支持点击 `×` 或按 `Esc` 取消，发送时自动将引用上下文透传给哈基米或啥子龙。
- **群内 `/` 快捷指令菜单**：输入 `/` 唤起键盘方向键可选菜单，内置 `/验收`、`/审查diff`、`/跑测试`、`/总结改动`、`/新话题`。
- **截图粘贴与上传**：支持 `Ctrl+V` 直接粘贴剪贴板截图或点击图片按钮选择本地图片（单次最多 4 张），自动切换为 `@啥子龙` 并作为多模态 `localImage` 发送。
- **安全 Markdown 渲染**：内置零依赖 XSS 安全渲染器，支持代码块语言标识与一键复制、`@哈基米` / `@啥子龙` 高亮。

### 4. 个性化与趣味彩蛋（纯本地交互，零 Token 消耗）
- **自定义聊天背景**：抽屉内上传本地图片作为群聊壁纸（前端自动多档压缩至 `<= 600 KiB`），支持拖动 **背景柔化（模糊 + 遮罩）** 滑块实时预览并持久化。
- **成员头像热换**：内置三方默认头像，抽屉内随时点击任意角色头像裁剪替换（`144×144`）或一键恢复默认。
- **鞭策啥子龙 +「🔥 红温中」状态**：点击运行中气泡的 **鞭策** 按钮或双击啥子龙头像，触发 Web Audio 甩鞭音效、头像震动与连击飘字；短时间连抽（`>= 6` 连击）或单次任务耗时 `>= 120s` 时触发 **红温状态**（头像泛红发光 + `🔥 红温中` 徽章）。
- **双击哈基米「摸猫耳 / 投喂」**：双击哈基米头像触发柔和双音音效、Q 弹回弹动画与随机飘字（`✨` / `🐟`）。

### 5. 底层稳健性与 Windows 原生兼容
- **Windows 原生 Codex 自动探测**：自动识别 Windows 原生安装的 OpenAI Codex 客户端二进制（`codex.exe`）与全局 `@openai/codex` npm 包，开箱即用，无需手动配置绝对路径。
- **完整保留协议级能力**：支持持久多轮会话（`sessionKey` / `threadId`）、协议级沙箱切换（`read-only` / `workspace-write` / `danger-full-access`）、上下文压缩（`compact`）、会话分叉（`fork`）、崩溃重启恢复（`uncertain` 核对）与温池保活（Warm Worker Pool）。

---

## 前置要求

- **Node.js** `>= 20.0.0`
- 本机已安装 **OpenAI Codex CLI**（任选其一）：
  - 全局安装 npm 包：`npm install -g @openai/codex`
  - 或已安装 Windows 原生 OpenAI Codex 客户端（插件会自动探测内置 `codex.exe`）
- **Codex 登录认证**：已执行 `codex login`，或配置了 `OPENAI_API_KEY` / `~/.codex/config.toml`。

---

## 安装与使用（Antigravity）

1. 将本仓库克隆到 Antigravity 插件目录，并保持目录名为 `codex-subagent`：
   - **Windows（PowerShell）**：
     ```powershell
     git clone https://github.com/sunflower224234/Geminix.git "$env:USERPROFILE\.gemini\config\plugins\codex-subagent"
     ```
   - **macOS / Linux**：
     ```bash
     git clone https://github.com/sunflower224234/Geminix.git ~/.gemini/config/plugins/codex-subagent
     ```
2. *（可选）* 编辑 `mcp_config.json` 调整默认等待窗口（`CODEX_DEFAULT_WAIT_MS`，默认 `45000`）、温池空闲时间（`CODEX_WARM_IDLE_MS`，默认 `180000`）或代理环境变量（`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`）。
3. 在 Antigravity 中重载插件 / 刷新 MCP 服务，即可自动启用 `codex-subagent` 服务、插件生命周期钩子 `hooks.json` 与配套技能 `skills/codex-subagent/SKILL.md`。
4. 在对话中让哈基米打开 **Codex 研发群**（调用 `subagent_codex_monitor`），或直接从 Antigravity 侧边栏入口打开即可开始群聊协作。

---

## 提供的 MCP 工具

### 模型侧核心工具（5 个）
- `subagent_codex`：向独立 Codex 子代理派发任务，支持持久会话（`sessionKey` / `threadId`）、沙箱与权限预设、本地图片输入（`images`）、JSON Schema `outputSchema`，以及 `compact` / `fork` / `close` 生命周期操作。
- `subagent_codex_wait`：轮询后台任务实时遥测、运行中纠偏（`steer` + 可选 `images`）或取消任务；支持跨 MCP 重启认领磁盘回执与 MCP `notifications/progress`。
- `subagent_codex_list_sessions`：查看所有持久化会话（含上下文窗口占用）及运行中/待认领任务。
- `subagent_codex_monitor`：打开或同步 **Codex 研发群** MCP App 侧边栏视图（支持传入可选 `{ cwd }` 预选工作区）。
- `subagent_codex_chat`：由哈基米向研发群发送协作消息、进度播报或代码验收结论（`kind: "chat" | "review" | "status"`）。

### 侧边栏 App 专用工具（9 个，均严格符合 `<= 64` 字符前缀上限）
- `app_snapshot`、`app_config`、`app_close`、`app_steer`、`app_cancel`、`app_chat_post`、`app_send_codex`、`app_clear_chat`、`app_set_cwd` — 支撑侧边栏群聊的实时拉取、直发 Codex、模型/背景/头像配置持久化与房间管理。

---

## 常用环境变量（`mcp_config.json`）

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_MODEL` | 未设置（跟随 `~/.codex/config.toml`） | 新建会话的默认 Codex 模型（也可在群聊底部实时切换） |
| `CODEX_REASONING_EFFORT` | 未设置（跟随 `~/.codex/config.toml`） | 默认推理强度（`low` / `medium` / `high` / `xhigh` 等） |
| `CODEX_DEFAULT_WAIT_MS` | `45000`（`mcp_config.json`） | 返回 `status: "running"` 前的同步等待窗口（毫秒，范围 `1000..150000`） |
| `CODEX_PERMISSION_MODE` | `never` | 默认审批预设（`never` / `read-only` / `approve-for-me` / `dangerously-bypass-approvals-and-sandbox`） |
| `CODEX_SANDBOX` | 未设置 | 可选默认沙箱（`read-only` / `workspace-write` / `danger-full-access`） |
| `CODEX_WARM_IDLE_MS` | `180000`（`mcp_config.json`） | `app-server` 温池保活时长（毫秒，设为 `0` 则每轮冷启动） |
| `CODEX_WRAPPER_PATH` | 自动探测 | 可选手动指定 `codex` 可执行文件或 `codex.js` 路径 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` | 继承宿主环境 | 透传给 `codex app-server` 子进程的代理设置 |

---

## 开发与测试

仓库已预构建 `ui/monitor.html`，普通用户克隆即用。若需二次开发修改 UI 或服务端逻辑：

```bash
# 安装构建依赖（esbuild / @modelcontextprotocol/ext-apps）
npm install

# 重新打包侧边栏单文件 MCP App UI（ui/monitor.html，体积上限 < 1 MiB）
npm run build:ui

# 运行 17 项离线单元测试、协议并发、Hook 同步与 MCP App 回归测试（无需联网）
npm run test:unit

# 运行完整自动化测试（含真实 Codex E2E，需要本机已登录 Codex）
npm test
```

---

## 与上游仓库的主要差异

本项目的底层 `@openai/codex app-server` JSON-RPC 协议引擎与会话存储基于 [`Kiraliang954321/antigravity-codex-subagent`](https://github.com/Kiraliang954321/antigravity-codex-subagent) 演进而来，在此基础上进行了大幅扩展，将其从**纯无界面子代理工具**升级为**可视化三方研发群协作插件**：

| 维度 | 上游 `antigravity-codex-subagent` | Geminix（本仓库） |
| :--- | :--- | :--- |
| **交互形态** | 无界面 MCP 工具，仅在主对话中通过工具调用交互 | 内置微信式三方协作群聊 MCP App（`ui/monitor.html` + `esbuild` 打包链） |
| **对话隔离与消息同步** | 无多对话同步能力 | 读取宿主 `_meta["antigravity.google/conversation_id"]` 按反重力对话窗口自动分房跳转；内置 `hooks.json` 实时镜像主聊天框用户消息与截图，抽屉支持对话切换/清空/删除与历史归档清理 |
| **MCP 工具体系** | 3 个基础工具（`subagent_codex` / `wait` / `list_sessions`） | 扩展至 14 个工具（新增 `monitor`、`chat` 与 9 个 `app_*` 侧边栏交互工具，含 `<= 64` 字符前缀校验） |
| **消息与进度可视化** | 仅向模型返回 JSON 遥测摘要 | 持久化群聊记录（`mcp/chat-store.mjs`）、实时进度列表 `liveNotes`、可点击文件 Diff 卡片、一键 `@哈基米验收` |
| **实用效率体验** | 无 UI 输入能力 | 微信式引用回复（含 `Esc` 取消）、悬停复制、`/` 快捷指令菜单、`Ctrl+V` 贴图发给 Codex、XSS 安全 Markdown + 代码复制 |
| **个性化与彩蛋** | 无 | 自定义聊天背景 + 实时柔化滑块、抽屉热换三方头像、鞭策啥子龙 +「🔥 红温中」状态、双击哈基米摸猫耳/投喂 |
| **Windows 兼容性** | 依赖 npm `@openai/codex` 路径解析 | 新增 Windows 原生 Codex 客户端 `codex.exe` 自动探测，移除本机硬编码路径 |
| **协作规范与测试** | 14 项基础协议测试 | 升级 4 阶段防跑偏三方协作 `SKILL.md`，扩充至 **17 项自动化单测**（新增 MCP App、群聊、引用、头像、隐私边界与 Hook 分对话隔离覆盖） |

---

## 致谢与开源协议

- 底层 `@openai/codex` `app-server` 协议客户端、持久会话注册表与进程树安全回收基座基于 [`Kiraliang954321/antigravity-codex-subagent`](https://github.com/Kiraliang954321/antigravity-codex-subagent)（MIT License），其部分客户端生命周期设计参考了 [`@deepseek-ai/dsh-subagent-codex`](https://github.com/deepseek-ai/deepseek-harness)（MIT License）。
- 本项目继续采用 [MIT License](./LICENSE) 开源。
