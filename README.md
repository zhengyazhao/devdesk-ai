<div align="center">

<img src="./ui/favicon.svg" width="84" height="84" alt="DevDesk AI Logo" />

# DevDesk AI

**零依赖本地 macOS AI 研发工作台**

把 **钉钉 OA 审批**、**Azure DevOps 动态迭代泳道** 与本机 **AGY / Codex** 串进同一个极简桌面应用。<br/>
**先只读查代码出方案，人工拍板后再在 `git worktree` 隔离分支开发并提 PR，绝不自动合并主干。**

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

<p align="center">
  <img src="./docs/assets/kanban.png" alt="DevDesk AI 待办三列任务看板" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/drawer.png" alt="AI 核心结论与可编辑方案卡抽屉" />
      <br />
      <sub><strong>右侧宽抽屉：</strong>顶部一体化任务卡（内嵌原始需求）、AI 核心结论与点按即改的步骤方案卡</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/sprint.png" alt="Azure DevOps 动态泳道看板" />
      <br />
      <sub><strong>Azure 迭代泳道：</strong>自动读取团队真实自定义列，支持跨列拖拽写回与归档</sub>
    </td>
  </tr>
</table>

> <sub>说明：以上预览图全部基于虚构示例数据渲染。</sub>

---

## ✨ 为什么做 DevDesk AI？

多数 AI Coding 工具适合个人在终端里“从零写一段代码”，但研发负责人 / Tech Lead 每天真正消耗精力的是：**分散在钉钉里的临时需求与故障排查、Azure DevOps 里的迭代进度、以及让 AI 动手前的安全边界。**

| 维度 | 裸跑 AI CLI + 多平台来回切 | DevDesk AI |
| --- | --- | --- |
| **任务入口** | 钉钉、看板、终端割裂，容易漏单 | 钉钉收件箱 + Azure 迭代统一收口到待办看板 |
| **权限与安全** | 容易误开全自动放行，风险不可控 | 强制两段式授权 + 会话级最小白名单 + 高风险 `403` 硬拦截 |
| **分支隔离** | 直接在本地开发目录改代码，容易弄脏工作区 | 强制 `git worktree` 独立分支开发，结束或中止自动清理 |
| **方案可控性** | AI 一口气改完才发现方向理解错了 | 先只读输出结论与分步方案，支持**点按修改 / 纠正 AI**后再开发 |
| **体积与依赖** | Electron 动辄数百 MB + 庞大 `node_modules` | **0 npm 依赖**，纯 Node.js 原生模块 + ~250 行 Swift `WKWebView` |

---

## 🔄 工作流

```mermaid
flowchart LR
  A["钉钉 OA 审批<br/>(只读轮询 / Stream)"] --> B["钉钉收件箱"]
  C["Azure DevOps<br/>当前迭代"] --> D["动态泳道看板<br/>(PBI + 自定义列)"]
  B -->|"加入待办"| E["待办 3 列看板"]
  D -->|"加入待办"| E
  E -->|"1. 让 AI 查代码给方案"| F["AGY / Codex 只读定位"]
  F --> G["独立方案卡<br/>(点按即改 / 纠正 AI)"]
  G -->|"2. 确认开发"| H["git worktree 隔离开发<br/>跑单测并提 PR"]
  H -->|"人工审 PR 后确认完成"| I["归档记录"]
```

### 4 大核心模块

- **待办 · 三列任务看板**：按 `待开始` / `执行中` / `已完成` 聚合需跟进的任务；钉钉（天蓝竖条）与迭代（紫色竖条）一眼区分，支持来源切换、搜索和项目过滤。抽屉采用清晰三层层级——**焦点层**（内嵌可折叠 `原始需求` 的任务头卡）→ **行动层**（一体化的 **AI 核心结论与建议方案卡**，编号圆标阅读态，点击任意步骤即可就地编辑并失焦自动保存；代码位置胶囊）→ **底部控制栏**（三段式模型选择：`引擎 → 模型族 → 推理档位` + 并发执行队列，默认最多 2 个并行，支持排队取消）。
- **钉钉 · 轻量收件箱**：只读工单池，全宽列表展示模板标签、正文摘要、提交人与时间；点击滑出轻量抽屉查看全文和拆分的补充评论，行尾直接 `+ 加入待办` 或 `结束`。
- **迭代 · Azure DevOps 动态泳道看板**：通过本机 `az` CLI 同步当前迭代的 PBI、Task / Bug 与父子关系，**自动读取并渲染团队真实自定义列**（兼容默认 `To Do / In Progress / Done` 与任意自定义中文列，如 `计划 / Bug 确认 / 进行中 / 待测试 / 完成`）。跨列拖拽真实写回 Azure 状态与自定义列（若自定义列 PATCH 失败，服务端返回 HTTP `502`，前端自动回滚并重新拉取 Azure 真实状态），拖入完成列自动归档。
- **原生 macOS 菜单栏 App**：基于 `AppKit` + `WKWebView` 编译（`macos/build-app.sh`），内置原生脚本生成 Sequoia 风格 `.icns` 图标；自动托管本地 Node 服务，关闭窗口缩回菜单栏图标 `DD`，退出时一并停止后台进程。

---

## 🛡 硬编码安全红线

> [!IMPORTANT]
> 以下安全边界写死在服务端代码层（`server/store.mjs`、`server/index.mjs`、`server/runner.mjs`），**无法通过配置文件关闭**：

| 保护项 | 机制 |
| --- | --- |
| **禁止自动 Merge** | 创建 PR 强制 `--auto-complete false`，严禁直接操作 `main` / `master` 主干 |
| **工作区强隔离** | 所有开发强制在 `~/.devdesk-ai/worktrees/` 独立 `git worktree` 进行，结束或中止后自动清理 |
| **沙箱 / 非 Azure 仅本地提交** | 沙箱仓库或非 Azure 仓库仅在隔离分支做本地提交，绝不执行 `git push` |
| **测试门禁** | 已配置测试命令且失败或超时时，强制阻断 `git commit`、`git push` 与提 PR；未配置时显式标为跳过 |
| **两段式显式授权** | 未完成只读排查（`analysisReady`）前发起 `develop`，API 层直接返回 `403` |
| **高风险工单拦截** | 命中更换手机号、实名认证、删改数据、权限变更、合同等关键词时，API 层返回 `403` 硬拦截 |
| **最小权限调用 AI** | `agy` 无头模式仅注入会话级只读/读写工具白名单（非 OS 文件系统沙箱），不修改全局 `settings.json`，不使用 `--dangerously-skip-permissions` |
| **本地 HTTP 边界** | 强制校验 `Host` / `Origin` / `Sec-Fetch-Site` / `CSRF Token` 并严格解析 JSON 请求体，防范跨站与 DNS 重绑定攻击 |
| **仅限本机访问** | 服务端仅监听 `127.0.0.1:3847`，配置文件权限强制 `0600`，接口返回脱敏密钥预览 |

---

## 🚀 快速开始

### 环境要求

- **Node.js 20+**（推荐 22 / 24，原生内置 `fetch` 与 `WebSocket`）
- **macOS 13.0+**（仅使用 Web 界面时，Linux / macOS 均可）
- **可选集成 CLI**（按需安装）：
  - [`agy`](https://antigravity.google) 或 `codex`（用于本地只读查代码与隔离开发）
  - [`az`](https://learn.microsoft.com/cli/azure/install-azure-cli) + `azure-devops` 扩展（用于迭代看板同步与 PR 创建）
  - Xcode Command Line Tools（`swiftc`，仅编译原生 `.app` 外壳时需要）

### 1. 克隆并启动 Web 工作台

```bash
git clone https://github.com/zhengyazhao/devdesk-ai.git
cd devdesk-ai
npm start
```

启动后在浏览器访问 `http://127.0.0.1:3847`。

### 2. 编译原生 macOS 菜单栏 App（推荐）

```bash
npm run build:app
open "DevDesk AI.app"
```

> 构建脚本会通过 `macos/make-icon.swift` + `iconutil` 自动生成 `AppIcon.icns`，并编译 Universal（`arm64 + x86_64`）自包含 `DevDesk AI.app`（`.app` 与 `.dmg` 产物已加入 `.gitignore`）。如需打包可分发安装包：
>
> ```bash
> bash macos/build-app.sh --dmg /path/to/DevDesk-AI-1.0.0.dmg
> ```

#### 检查本机 AI 引擎（v1.0.10 起）

打开「设置 → AI 引擎与模型」，检查本机 CLI 版本和模型数量。找不到程序时，可以选择可信的 `codex` 或 `agy` 可执行文件。切换账号或完成登录后，点击「刷新模型」。

- 「自动（跟随本机）」沿用本机 CLI 的默认配置，DevDesk 不指定模型和推理强度。
- 模型列表来自当前 CLI。目录可见不代表一定有调用权限或剩余额度。若服务端拒绝模型，检查登录账号，或改用其他模型。只读排查可以切回自动模式重试，开发任务需要再次确认。

#### 桌面版自动更新（v1.0.7 起）

旧版用户请最后一次手动退出并安装 v1.0.7，将应用放到可写的应用程序目录，例如 `~/Applications`。不要从 DMG 内运行。桌面版启动后和每 12 小时检查一次公开 Release，也可从菜单或设置检查。无需登录 GitHub 或另外安装 gh。首次打开仍受 macOS 安全策略限制，当前构建使用临时签名，未进行 Apple 公证。

- 下载并验证完成后，选「重启并更新」立即切换，或选「稍后」在下次正常退出时安装。关闭窗口只隐藏应用。
- v1.0.10 起后台静默下载和验证，手动检查只显示「检查中…」。有运行中或排队的 AI 任务时，等待任务结束再提示重启。重启前请保存编辑。更新不会替换 `~/.devdesk-ai`。
- 若新版启动异常，退出应用后可从 Finder 的「前往文件夹」打开 `~/Library/Application Support/DevDesk AI/Recovery`，用上一版应用恢复。浏览器模式保留手动下载。

构建时会下载并校验 GitHub CLI 的两个架构，缓存于 `dist/`。主干发版由 GitHub Actions 生成 DMG 的公开 SLSA 构建证明。客户端以 `update.json` 获取版本，使用内置 gh 和 Sigstore 公共信任根离线验证 `provenance.json`，限定本仓库 main 及发布工作流。证明不匹配时不会挂载安装包。维护者更新信任根时，核对 `gh attestation trusted-root` 输出中的 Sigstore 公共根并在轮换前随版本分发。

### 3. 配置接入（全部在界面「设置」中完成）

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
   - 复用公司线上已发布应用：务必选择 **「仅只读定时轮询」**（避免与线上服务抢占 Stream 事件）。
   - 新建专用应用：可启用 **「Stream 实时长连接 + 轮询」**。
   - 支持导出/导入 **团队配置串**（`DEVDESK-DT1:` 前缀），导出时自动剔除个人 `UserID`，方便同事一键复用模板与连接配置。
   - 已办结、已撤销或已移出待办的钉钉工单会自动归档（正在执行、排队中或待验收的任务保留并提示）。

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
| `~/.devdesk-ai/state.json` | 工单状态、方案与审计记录（重启时自动把中断中的任务标为已停止，绝不自动重跑） |
| `~/.devdesk-ai/conversations/` | 按任务存储的紧凑 JSONL 对话步骤记录（权限 `0600`） |
| `~/.devdesk-ai/worktrees/` | 开发期临时 `git worktree` 隔离目录，结束/中止后自动清理 |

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

- [x] 待办 3 列任务看板与三层信息结构右侧抽屉
- [x] 阅读态「AI 建议方案」步骤卡（点按即编辑、失焦自动保存）
- [x] 钉钉 OA 只读轮询 / Stream 收件箱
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
