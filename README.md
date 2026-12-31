<div align="center">

<img src="./ui/favicon.svg" width="84" height="84" alt="DevDesk AI Logo" />

# DevDesk AI

**本地 macOS AI 研发工作台 · 零 npm 依赖**

从钉钉 OA 或 Azure DevOps 选一张卡片，交给本机的 Codex 或 AGY 只读排查。<br/>
确认方案后，AI 在独立工作区开发，向 `test` 分支提 PR。合并由人决定。

[下载 macOS 正式版](https://github.com/zhengyazhao/devdesk-ai/releases/latest) · [快速开始](#-快速开始) · [待办与归档](#待办与归档)

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-blue.svg" alt="License: MITNC-1.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D%2020-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/macOS-13%2B-000000?logo=apple&logoColor=white" alt="macOS 13+" />
  <img src="https://img.shields.io/badge/dependencies-zero-10b981" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/PRs-welcome-6366f1.svg" alt="PRs Welcome" />
</p>

<p>
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

<p>
  <a href="#-为什么做-devdesk-ai">为什么做它</a> ·
  <a href="#-界面预览">界面预览</a> ·
  <a href="#-工作流">工作流</a> ·
  <a href="#-硬编码安全红线">安全红线</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-路线图">路线图</a>
</p>

</div>

---

## 📸 界面预览

以下截图来自 DevDesk AI v1.0.12。工单、人员、项目和额度均为虚构示例。

### 待办看板

在同一个看板上跟进钉钉工单和 Azure 任务。右侧「已完成」列会区分待确认的方案和待验收的 PR。

![待办看板按待处理、执行中和已完成三列展示任务](./docs/assets/kanban.png)

### AI 排查与方案确认

打开任务即可查看排查结论、修改执行步骤，再确认是否开发。输入框下方显示快捷键和剩余额度。

![任务抽屉中显示 Codex 对分页问题的分析、三步执行方案和剩余额度](./docs/assets/drawer.png)

### Azure 迭代看板

左侧是 PBI，右侧按团队的进度列排列子任务。示例中，PBI 底色表示状态，任务底色区分负责人。

![五条 PBI 泳道，子任务按计划、进行中、待测试和完成分列](./docs/assets/sprint.png)

---

## ✨ 为什么做 DevDesk AI？

多数 AI Coding 工具适合个人在终端里“从零写一段代码”，但研发负责人 / Tech Lead 每天真正消耗精力的是：**分散在钉钉里的临时需求与故障排查、Azure DevOps 里的迭代进度、以及让 AI 动手前的安全边界。**

| 维度 | 裸跑 AI CLI + 多平台来回切 | DevDesk AI |
| --- | --- | --- |
| **任务入口** | 钉钉、看板、终端割裂，容易漏单 | 钉钉收件箱 + Azure 迭代统一收口到待办看板 |
| **权限与安全** | 容易误开全自动放行，风险不可控 | 强制两段式授权 + 会话级最小白名单 + 高风险 `403` 硬拦截 |
| **分支隔离** | 直接在本地开发目录改代码，容易弄脏工作区 | 用 `git worktree` 隔离开发，失败或中止时保留已有工作区 |
| **方案可控性** | AI 一口气改完才发现方向理解错了 | 先只读输出结论与分步方案，支持**点按修改 / 纠正 AI**后再开发 |
| **体积与依赖** | Electron 动辄数百 MB + 庞大 `node_modules` | **0 npm 依赖**，纯 Node.js 原生模块 + Swift `WKWebView` |

---

## 🔄 工作流

```mermaid
flowchart LR
  A["钉钉 OA 审批<br/>(手动同步 / 只读轮询 / Stream)"] --> B["钉钉收件箱"]
  C["Azure DevOps<br/>当前迭代"] --> D["动态泳道看板<br/>(PBI + 自定义列)"]
  B -->|"加入待办"| E["待办 3 列看板"]
  D -->|"加入待办"| E
  E -->|"1. 让 AI 查代码给方案"| F["AGY / Codex 只读定位"]
  F --> G["独立方案卡<br/>(点按即改 / 纠正 AI)"]
  G -->|"2. 确认开发"| H["git worktree 隔离开发<br/>跑单测并提 PR"]
  H -->|"人工审查"| I["合并到 test"]
  E -->|"结束本次待办"| J["本地待办归档"]
```

### 待办与归档

从 **v1.0.12** 起，在「待办」里点「结束本次待办」或「确认完成」，只归档本次 AI 处理记录。钉钉审批、Azure 工作项和 PR 仍由各自的平台管理。

| 操作 | 待办里的变化 | 来源卡片的变化 |
| --- | --- | --- |
| 加入待办 | 进入待办看板 | 原卡片保留，显示待办标记 |
| 移出待办 | 从看板移除，不新增归档记录 | 原卡片保留，可再次加入 |
| 结束本次待办或确认完成 | 移入「设置 → 已归档」，保留对话、方案和 PR | 不提交钉钉审批，不改 Azure 状态、列或父子关系 |
| 恢复到待办 | 继续跟进仍可处理的任务 | 不重新打开原平台已办结的工单 |

例如，一个 PBI 下有开发和测试两张 Task。在待办中结束这个 PBI 后，回到「迭代」仍能看到父卡和两张子卡。**在迭代看板上拖动 Task 或修改状态会写回 Azure**，操作前请核对目标列。

首次升级时，若检测到旧版手动归档记录，应用会先备份并校验本地状态文件，再恢复仍有效的来源卡片。钉钉旧单需联网核实审批节点，看到「待核实」时可点击「同步 OA」。恢复来源卡片不会自动加入待办或启动 AI。

### 在待办中与 AI 协作

1. 在「待处理」打开任务，选择本地仓库、引擎和模型。输入框获得焦点后，按 **Shift + Tab** 可切换只读排查与计划模式。
2. 在「执行中」查看当前步骤和逐段返回的回复。「补充」按钮可用时，按 **Enter** 发送，按 **Shift + Enter** 换行。关闭抽屉不影响后台任务。
3. 在「已完成」查看方案或待验收的 PR。可以修改方案、补充要求或确认开发。这里的「已完成」表示 AI 已交付本轮结果，业务工单可能仍在处理中。

| 引擎 | 执行中补充要求 | 输入框下方的额度 |
| --- | --- | --- |
| Codex | 发送给当前执行轮次 | 显示当前账号可查询的剩余额度 |
| AGY | 在同一会话排队，当前轮结束后处理 | 按所选模型组显示可查询的剩余额度 |

鼠标悬停在额度上可查看可用的重置时间。「额度暂不可用」表示这次未读到数据，不能据此判断额度已耗尽。流式回复和补充消息需要本机 CLI 支持相应协议。

### 浏览 Azure 迭代

- 迭代下拉框最多显示 5 行，可以滚动或用方向键选择。切换时优先展示只读缓存，后台同步完成后再开放编辑。同步失败时可点击「同步」重试。
- 看板读取团队自定义列、PBI 顺序和卡片配色规则。PBI 底色随状态变化，任务卡按负责人配色。`Approved` 的状态点为灰色。详情支持 Markdown 和富文本。
- 当前迭代隐藏 Azure 已完成的工作项，历史迭代保留已完成卡片，方便复盘。

---

## 🛡 硬编码安全红线

> [!IMPORTANT]
> 以下安全边界写死在服务端代码层（`server/store.mjs`、`server/index.mjs`、`server/runner.mjs`），**无法通过配置文件关闭**：

| 保护项 | 机制 |
| --- | --- |
| **禁止自动 Merge** | Azure 开发 PR 以 `test` 为目标，关闭自动合并。远端缺少 `test` 时停止推送，不回退到 `main` |
| **工作区强隔离** | 在独立 `git worktree` 中开发。失败或中止后保留已有工作区，重试时可继续已有改动 |
| **沙箱 / 非 Azure 仅本地提交** | 沙箱仓库或非 Azure 仓库仅在隔离分支做本地提交，绝不执行 `git push` |
| **测试门禁** | 已配置测试命令且失败或超时时，强制阻断 `git commit`、`git push` 与提 PR；未配置时显式标为跳过 |
| **两段式显式授权** | 未完成只读排查（`analysisReady`）前发起 `develop`，API 层直接返回 `403` |
| **高风险工单拦截** | 命中更换手机号、实名认证、删改数据、权限变更、合同等关键词时，API 层返回 `403` 硬拦截 |
| **最小权限调用 AI** | `agy` 无头模式仅注入会话级只读/读写工具白名单（非 OS 文件系统沙箱），不修改全局 `settings.json`，不使用 `--dangerously-skip-permissions` |
| **本地 HTTP 边界** | 强制校验 `Host` / `Origin` / `Sec-Fetch-Site` / `CSRF Token` 并严格解析 JSON 请求体，防范跨站与 DNS 重绑定攻击 |
| **仅限本机访问** | 服务端仅监听 `127.0.0.1:3847`，配置文件权限强制 `0600`，接口返回脱敏密钥预览 |

---

## 🚀 快速开始

### 安装桌面版

从 [GitHub Releases](https://github.com/zhengyazhao/devdesk-ai/releases/latest) 下载 `.dmg`，将 `DevDesk AI.app` 拖到可写的应用程序目录（如 `~/Applications`），弹出磁盘映像后再启动。使用正式版无需自行编译。关闭窗口后应用仍在菜单栏运行，点击 `DD` 可重新打开。

### 环境要求

- **Node.js 20+**（推荐 22 / 24，原生内置 `fetch` 与 `WebSocket`）
- **macOS 13.0+**（仅使用 Web 界面时，Linux / macOS 均可）
- **可选集成 CLI**（按需安装）：
  - [`agy`](https://antigravity.google) 或 `codex`（用于本地只读查代码与隔离开发）
  - [`az`](https://learn.microsoft.com/cli/azure/install-azure-cli) + `azure-devops` 扩展（用于迭代看板同步与 PR 创建）
  - Xcode Command Line Tools（`swiftc`，仅编译原生 `.app` 外壳时需要）

### 从源码运行 Web 工作台（可选）

```bash
git clone https://github.com/zhengyazhao/devdesk-ai.git
cd devdesk-ai
npm start
```

启动后在浏览器访问 `http://127.0.0.1:3847`。

### 从源码编译 macOS 应用（可选）

```bash
npm run build:app
open "DevDesk AI.app"
```

> 构建脚本会通过 `macos/make-icon.swift` + `iconutil` 自动生成 `AppIcon.icns`，并编译 Universal（`arm64 + x86_64`）`DevDesk AI.app`（`.app` 与 `.dmg` 产物已加入 `.gitignore`）。如需打包可分发安装包：
>
> ```bash
> bash macos/build-app.sh --dmg /path/to/DevDesk-AI-$(node -p "require('./package.json').version").dmg
> ```

### 检查本机 AI 引擎

打开「设置 → AI 引擎与模型」，检查本机 CLI 版本和模型数量。找不到程序时，可以选择可信的 `codex` 或 `agy` 可执行文件。切换账号或完成登录后，点击「刷新模型」。

- 「自动（跟随本机）」沿用本机 CLI 的默认配置，DevDesk 不指定模型和推理强度。
- 模型列表来自当前 CLI。目录可见不代表一定有调用权限或剩余额度。若服务端拒绝模型，检查登录账号，或改用其他模型。只读排查可以切回自动模式重试，开发任务需要再次确认。

### 桌面版自动更新

v1.0.7 以前的用户请先手动安装最新正式版。桌面版更新无需登录 GitHub 或单独安装 `gh`。当前构建使用临时签名，未经 Apple 公证，首次启动受 macOS 安全策略限制。

从 v1.0.11 起，应用在启动时和此后每小时检查更新。距上次检查满 15 分钟后，切回应用也会检查。网络失败会自动重试。也可在菜单栏或设置中点击「检查更新」。

- 下载并验证完成后，选「重启并更新」立即切换，或选「稍后」在下次正常退出时安装。关闭窗口只隐藏应用。
- v1.0.10 起后台静默下载和验证，手动检查只显示「检查中…」。有运行中或排队的 AI 任务时，等待任务结束再提示重启。重启前请保存编辑。更新不会替换 `~/.devdesk-ai`。
- 若新版启动异常，退出应用后可从 Finder 的「前往文件夹」打开 `~/Library/Application Support/DevDesk AI/Recovery`，用上一版应用恢复。浏览器模式保留手动下载。

构建时会下载并校验 GitHub CLI 的两个架构，缓存于 `dist/`。主干发版由 GitHub Actions 生成 DMG 的公开 SLSA 构建证明。客户端以 `update.json` 获取版本，使用内置 gh 和 Sigstore 公共信任根离线验证 `provenance.json`，限定本仓库 main 及发布工作流。证明不匹配时不会挂载安装包。维护者更新信任根时，核对 `gh attestation trusted-root` 输出中的 Sigstore 公共根并在轮换前随版本分发。

### 在「设置」中配置接入

<details>
<summary><strong>📁 本地仓库映射（必填才能查代码/开发）</strong></summary>

1. 打开「设置 → 常规配置 → 本地仓库映射」。
2. 点击 **「选择文件夹」** 调用 macOS 原生弹窗选择本地代码目录。
3. 支持外层目录包含 1 个或多个子 Git 仓库：只读查代码会自动钻入子仓并用 `git grep` 预检索；隔离开发若检测到多个子仓，会提示直接绑定具体子仓库路径。

</details>

<details>
<summary><strong>📨 钉钉 OA 审批接入（可选）</strong></summary>

1. 在钉钉开放平台自建应用仅开通 `Workflow.Instance.Read`（审批实例只读）权限，并将应用权限范围限制为**指定部门**（无需开通 `Workflow.Form.Read` 全企业表单模板权限及任何审批写权限）。
2. 在「设置 → 钉钉 OA → 配置…」填入 `Client ID (AppKey)`、`Client Secret`、你的 `UserID`，以及指定工单表单后台地址栏中的 `ProcessCode`（如 `PROC-XXXX`，系统仅同步显式配置在白名单内的模板）。
3. **同步与团队共享**：
   - v1.0.14 新装和首次升级默认使用**节省模式**。启动、浏览缓存和后台驻留不轮询。点「同步 OA」查找新单，已有工单可点「刷新」。旧版已启用定时轮询或 Stream 的用户如需恢复自动同步，请在设置中重新选择并保存。
   - 节省模式每个本机数据目录每天最多发出 50 次钉钉 API 请求，按北京时间零点重置。多台电脑独立计数，切换账号、重启或切换模式不清零。登录、获取令牌、分页及失败请求均计入，和钉钉的组织计费口径可能不同。
   - 已有工单详情缓存 6 小时，非本人新单缓存 15 分钟。额度不足时，下一次同步继续处理待查页面和工单。缓存期间可能延迟显示评论和审批变化，紧急事项请以钉钉原单为准。
   - 需要自动同步可自定义轮询间隔与每日上限。仅新建专用应用适合 Stream 推送，避免与线上服务抢占事件。
   - 支持导出/导入 **团队配置串**（`DEVDESK-DT1:` 前缀），导出时自动剔除个人 `UserID`，方便同事一键复用模板与连接配置。
   - 原单办结或离开本人审批节点后，本地同步归档。执行中、排队中或待验收的任务保留现场并提示。原单撤销时会停止相关执行，必要时提示手动结束待办。

</details>

<details>
<summary><strong>🧱 Azure DevOps 迭代同步（可选）</strong></summary>

1. 确保本机已安装 `az` 与 `azure-devops` 扩展（`az extension add --name azure-devops`）。
2. 打开「设置 → 常规配置 → Azure DevOps 关联状态」，直接点击 **「浏览器登录 Azure」**（无需手填 PAT、组织 URL 或团队名）；也可随时点击 **「退出登录」** 清理会话。
3. 服务端会自动校验真实 Token 有效期（检测过期会提示重新登录），并自动发现组织、项目与首个团队。切到左侧「迭代」点击 **「同步」** 即可拉取当前迭代与真实自定义列；跨列拖拽写回自定义列时若 PATCH 失败，接口会返回 HTTP `502`，界面会回滚并重新拉取真实状态。

</details>

---

## 本机数据与隐私

本地配置、凭证预览与任务记录仅保存在本机 `~/.devdesk-ai/`（可通过环境变量 `DEVDESK_HOME` 自定义），**但调用外部 AI CLI（AGY / Codex）查代码或开发时，相关工单文本与代码片段会经由你本机 CLI 发送至对应模型服务商。**

| 路径 | 说明 |
| --- | --- |
| `~/.devdesk-ai/config.json` | 仓库映射、钉钉凭证与 Team 配置（权限 `0600`，前端脱敏回显） |
| `~/.devdesk-ai/state.json` | 工单状态、方案与审计记录（重启后不会自动重跑中断的任务） |
| `~/.devdesk-ai/state.json.before-inbox-*.bak` | 旧版归档迁移前的状态备份，权限为 `0600` |
| `~/.devdesk-ai/board-previews.json` | 按账号、组织、项目和团队区分的迭代预览，最多保留 6 份，超过 24 小时不再读取 |
| `~/.devdesk-ai/conversations/` | 按任务存储的紧凑 JSONL 对话步骤记录（权限 `0600`） |
| `~/.devdesk-ai/worktrees/` | 隔离开发目录，可能包含失败或中止时保留的未提交改动 |

---

## 📂 项目结构

```text
devdesk-ai/
├── docs/
│   └── assets/            # README 预览截图（虚构示例数据）
├── macos/
│   ├── main.swift         # 原生 macOS WKWebView + 菜单栏托盘外壳
│   ├── make-icon.swift    # 零依赖生成 Sequoia 风格 AppIcon.icns
│   └── build-app.sh       # 一键编译脚本
├── server/
│   ├── task-state.mjs     # 待办归档、恢复与历史数据迁移
│   ├── dialog.mjs         # 流式回复、执行中补充与额度查询
│   ├── sprint-style.mjs   # Azure 任务板顺序与配色规则
│   ├── index.mjs          # HTTP + SSE 本地服务与 API 路由
│   ├── store.mjs          # 配置/状态持久化与安全红线定义
│   ├── runner.mjs         # AGY/Codex 调度、并发队列、预检索、worktree 隔离与提 PR
│   ├── engines.mjs        # 本机程序定位与 Codex 账号目录查询
│   ├── models.mjs         # AGY / Codex 模型族与推理档位发现
│   ├── dingtalk.mjs       # 钉钉 OA 只读轮询、团队配置串与 Stream 客户端
│   ├── azure.mjs          # Azure DevOps 动态看板同步与状态写回
│   └── seed.mjs           # 空初始状态
├── test/                  # Node 原生回归测试（node --test）
├── ui/
│   ├── favicon.svg        # 与桌面图标同源的矢量 Favicon
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── LICENSE
├── README.md
├── README.en.md
└── package.json
```

---

## ❓ 常见问题

<details>
<summary><strong>为什么 PR 已合并，检查更新仍显示旧版本？</strong></summary>

桌面版读取最新正式 Release 的 `update.json`。合并后请先查看 [发布工作流](https://github.com/zhengyazhao/devdesk-ai/actions/workflows/release-on-main.yml)，等安装包、构建证明和版本清单发布完成后再检查。仅更新 README 不会在合入主干时发布新版。

</details>

<details>
<summary><strong>为什么一定要起一个 127.0.0.1:3847 本地服务？</strong></summary>

浏览器 / `WKWebView` 处于安全沙盒中，无法直接调用本机 `git`、`az`、`agy` / `codex` 或读取 `0600` 权限凭证文件。本地服务仅监听回环地址 `127.0.0.1`，专门替界面执行受控命令；双击 `DevDesk AI.app` 时会自动拉起并在退出时自动关闭。

</details>

<details>
<summary><strong>为什么只读查代码时不会直接修改我的仓库？</strong></summary>

只读模式依赖会话级工具与命令白名单（授予 `read_file` 与只读查询命令，如 `git grep` / `git ls-files` / `ls` 等，不含写文件工具），**并非操作系统级文件系统沙箱**；正式开发也强制在独立 `git worktree` 中进行。

</details>

<details>
<summary><strong>支持 Windows 或 Linux 吗？</strong></summary>

`npm start` Web 服务在 Node.js 20+ 的 Linux / macOS 上可直接运行；原生 `.app` 外壳与原生文件夹选择弹窗目前仅面向 macOS。

</details>

---

## 🗺 路线图

- [x] 待办独立归档、恢复与旧版误归档迁移
- [x] Codex / AGY 流式回复、补充消息、计划模式与额度展示
- [x] 迭代只读预览、Azure 卡片配色和 Markdown 详情
- [x] macOS 后台验证更新与重启安装
- [x] 阅读态「AI 建议方案」步骤卡（点按即编辑、失焦自动保存）
- [x] 钉钉 OA 手动同步 / 只读轮询 / Stream 收件箱
- [x] Azure DevOps 当前迭代动态自定义列泳道与拖拽写回
- [x] `git worktree` 隔离开发与安全红线 `403` 硬拦截
- [x] 原生 macOS 菜单栏 App 与自动生成 `.icns` 图标
- [ ] 支持 GitHub Issues / PR 与 Linear 作为可选数据源
- [ ] 支持自定义高风险关键词与团队级 Prompt 模板
- [ ] 支持一键导出脱敏演示模式（Mock Snapshot）

---

## 🤝 参与贡献

欢迎提交 Issue 或 PR 改进 DevDesk AI！

1. Fork 本仓库并创建分支：`git checkout -b feat/your-feature`
2. 修改后确保 `npm run check`（逐个文件语法校验）与 `npm test`（回归测试）全部通过（如改动 `macos/`，请验证 `npm run build:app`）
3. 提交 Pull Request，并简要说明改动动机与验证方式

---

## 📄 License

本项目基于 [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) 许可发布。
