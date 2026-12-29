<div align="center">

<img src="./ui/favicon.svg" width="84" height="84" alt="DevDesk AI Logo" />

# DevDesk AI

**Zero-dependency local macOS AI engineering workbench**

Unify **DingTalk OA tickets**, **Azure DevOps dynamic sprint swimlanes**, and local **AGY / Codex** agents inside one minimal desktop app.<br/>
**Read-only root-cause analysis first. Human approval before any edit. Isolated `git worktree` PRs — never auto-merged.**

<p>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-blue.svg" alt="License: MITNC-1.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D%2020-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/macOS-13%2B-000000?logo=apple&logoColor=white" alt="macOS 13+" />
  <img src="https://img.shields.io/badge/dependencies-zero-10b981" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/PRs-welcome-6366f1.svg" alt="PRs Welcome" />
</p>

<p>
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p>
  <a href="#-why-devdesk-ai">Why</a> ·
  <a href="#-screenshots">Screenshots</a> ·
  <a href="#-workflow">Workflow</a> ·
  <a href="#-hard-safety-guardrails">Safety</a> ·
  <a href="#-quick-start">Quick Start</a> ·
  <a href="#-roadmap">Roadmap</a>
</p>

</div>

---

## 📸 Screenshots

<p align="center">
  <img src="./docs/assets/kanban.png" alt="DevDesk AI 3-column task kanban" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/assets/drawer.png" alt="AI diagnosis and editable plan drawer" />
      <br />
      <sub><strong>Wide Task Drawer:</strong> embedded original request, highlighted AI conclusion, and click-to-edit plan cards</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/assets/sprint.png" alt="Azure DevOps dynamic swimlane board" />
      <br />
      <sub><strong>Azure Sprint Swimlanes:</strong> dynamically renders custom board columns with drag-and-drop write-back</sub>
    </td>
  </tr>
</table>

> <sub>All screenshots above are rendered with 100% fictional sample data.</sub>

---

## ✨ Why DevDesk AI?

Most AI coding tools optimize for solo terminal sessions. Engineering leads spend their day coordinating **incoming OA tickets, sprint progress in Azure DevOps, and safe guardrails before letting an agent touch company code.**

| Area | Raw AI CLI + Tab Switching | DevDesk AI |
| --- | --- | --- |
| **Intake** | Scattered across DingTalk, boards, and terminals | One clean Inbox combining DingTalk & Azure items |
| **Permissions** | Temptation to pass auto-approve-all flags | Two-phase authorization + session-scoped minimal allowlist + `403` high-risk guard |
| **Isolation** | Edits directly inside your active working tree | Mandatory `git worktree` isolated branch with automatic cleanup |
| **Control** | Agent finishes editing before you catch a wrong direction | Read-only plan cards first — **click to edit or redirect AI** before coding |
| **Footprint** | Heavy Electron apps + huge `node_modules` | **Zero npm dependencies** · native Node.js + ~250-line Swift `WKWebView` |

---

## 🔄 Workflow

```mermaid
flowchart LR
  A["DingTalk OA Approvals<br/>(Polling / Stream)"] --> B["DingTalk Inbox"]
  C["Azure DevOps<br/>Current Iteration"] --> D["Dynamic Swimlanes<br/>(PBI + Custom Columns)"]
  B -->|"Add to Inbox"| E["3-Column Task Board"]
  D -->|"Add to Inbox"| E
  E -->|"1. Analyze Code"| F["AGY / Codex Read-Only"]
  F --> G["Editable Plan Cards<br/>(Click to Edit / Redirect)"]
  G -->|"2. Approve Dev"| H["git worktree Branch<br/>Tests & Draft PR"]
  H -->|"Human Review"| I["Archived"]
```

### Core Modules

- **Task Board (`Inbox`)**: 3-column Kanban (`To Start` / `Running` / `Done`) with clear source differentiation (sky-blue bar for DingTalk, violet bar for Azure Sprint items). Clicking any card opens a wide 3-tier drawer featuring an embedded collapsible original request, a **unified AI Conclusion & Editable Plan card** (click any numbered step to edit inline, auto-saves on blur), a **3-level model picker** (`Engine → Model Family → Reasoning Effort`), and a FIFO concurrency queue (default max 2 concurrent runs, cancellable while queued).
- **DingTalk Inbox**: Lightweight read-only ticket pool with clean list rows, a slide-over detail drawer separating body text from follow-up comments, and one-click `Add to Inbox` / `Close`. Supports `DEVDESK-DT1:` team config bundle export/import (automatically strips personal `UserID` on export) and auto-archives completed, terminated, or removed OA tickets (preserving running/queued/pending-review tasks with notices).
- **Azure DevOps Sprint Board**: Syncs the current iteration's PBIs, Tasks/Bugs, and parent-child links via the local `az` CLI using browser login (no PAT, manual org URL, or team input required). Automatically detects real token expiration and discovers orgs, projects, and the first team. **Mirrors custom Taskboard columns** (from standard `To Do / In Progress / Done` to custom localized workflows) with drag-and-drop write-back; if a custom-column PATCH fails, the server returns HTTP `502` and the UI rolls back and re-syncs the true Azure state.
- **Native macOS Menu Bar App**: Compiled from `macos/main.swift` (`AppKit` + `WKWebView`) as a self-contained Universal (`arm64 + x86_64`) bundle with a build-time generated Sequoia-style `.icns` icon via `macos/make-icon.swift`. Auto-manages the local Node server and keeps standard macOS `⌘C/⌘V/⌘X/⌘A/⌘Z/⌘R` shortcuts working.

---

## 🛡 Hard Safety Guardrails

> [!IMPORTANT]
> The following protections are enforced in server code and **cannot be disabled via config**:

| Guardrail | Enforcement |
| --- | --- |
| **No Auto-Merge** | PR creation forces `--auto-complete false`; direct operations on `main`/`master` are blocked |
| **Workspace Isolation** | Development runs inside a temporary `git worktree` under `~/.devdesk-ai/worktrees/` and cleans up automatically |
| **Sandbox / Non-Azure Local-Only** | Sandbox and non-Azure repositories only commit locally on the isolated branch and never execute `git push` |
| **Test Gate** | When a test command is configured, failures or timeouts hard-block `git commit`, `git push`, and PR creation; when omitted, tests are explicitly marked as skipped |
| **Two-Phase Auth** | Calling `develop` before read-only analysis completes returns `403` |
| **High-Risk Interception** | Tickets matching sensitive keywords (phone changes, PII/KYC, deletions, permissions, contracts) return `403` |
| **Minimal Tool Scope** | Headless `agy` runs rely on a session-scoped read/write allowlist (not an OS filesystem sandbox); no global `settings.json` edits and no `--dangerously-skip-permissions` |
| **Local HTTP Boundary** | Enforces `Host` / `Origin` / `Sec-Fetch-Site` / `CSRF Token` validation plus strict JSON body parsing |
| **Localhost Only** | Binds exclusively to `127.0.0.1:3847`; config file enforced at `0600` mode with masked secret responses |

---

## 🚀 Quick Start

### Prerequisites

- **Node.js 20+** (22/24 recommended for native `fetch` and `WebSocket`)
- **macOS 13.0+** (Web UI via `npm start` also runs on Linux)
- **Optional CLIs**:
  - `agy` or `codex` for local analysis & isolated development
  - `az` + `azure-devops` extension for Azure sprint sync & PR creation
  - Xcode Command Line Tools (`swiftc`) to build the native macOS `.app` wrapper

### 1. Run via CLI

```bash
git clone https://github.com/zhengyazhao/devdesk-ai.git
cd devdesk-ai
npm start
```

Open `http://127.0.0.1:3847`.

### 2. Build the Native macOS App (Recommended)

```bash
npm run build:app
open "DevDesk AI.app"

# Optional: build a distributable Universal (arm64 + x86_64) DMG
bash macos/build-app.sh --dmg /path/to/DevDesk-AI-1.0.0.dmg
```

> Azure DevOps setup is also browser-based inside **Settings → Azure DevOps**: click **Browser Login** / **Logout** (no PAT, manual org URL, or team input needed).

---

## Local Data & Privacy

Local configuration, masked secret previews, and task records are stored solely under `~/.devdesk-ai/` (override with `DEVDESK_HOME`). **However, when invoking external AI CLIs (AGY / Codex) for code analysis or development, relevant ticket text and code snippets are sent through your local CLI to the corresponding model provider.**

| Path | Purpose |
| --- | --- |
| `~/.devdesk-ai/config.json` | Local repo mappings, DingTalk credentials, Azure Team (`0600` permissions, masked in API) |
| `~/.devdesk-ai/state.json` | Task state, plans, and audit logs (in-flight runs safely stop on restart) |
| `~/.devdesk-ai/conversations/` | Per-task compact JSONL conversation step logs (`0600` permissions) |
| `~/.devdesk-ai/worktrees/` | Temporary `git worktree` sandboxes, auto-removed after completion or stop |

## 📂 Project Structure

```text
devdesk-ai/
├── docs/assets/   # README preview screenshots (fictional sample data)
├── macos/         # Native macOS WKWebView menu bar app & icon builder
├── server/        # Local HTTP/SSE API, store, runner, models, DingTalk & Azure connectors
├── test/          # Regression tests (node --test)
├── ui/            # Zero-dependency frontend assets
├── LICENSE
├── README.md
├── README.en.md
└── package.json
```

---

## 🗺 Roadmap

- [x] 3-column Task Board with 3-tier detail drawer
- [x] Read-mode editable AI Plan Cards (auto-save on blur)
- [x] DingTalk OA read-only polling & Stream inbox
- [x] Azure DevOps dynamic custom-column swimlanes with drag-and-drop write-back
- [x] Isolated `git worktree` execution & `403` high-risk hard guardrails
- [x] Native macOS menu bar wrapper with procedural `.icns` icon
- [ ] Optional GitHub Issues / PR & Linear connectors
- [ ] Customizable risk keywords & team prompt templates
- [ ] One-click mock snapshot demo mode

---

## 🤝 Contributing

Issues and Pull Requests are welcome! Please run `npm run check` (per-file syntax check) and `npm test` (regression tests) before submitting (and `npm run build:app` if touching `macos/`).

---

## 📄 License

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE).
