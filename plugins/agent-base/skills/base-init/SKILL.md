---
name: base-init
description: 一键将通用 AI 协作基座（5 个自适应核心文件：AGENTS.md、docs/business/README.md、scripts/verify.sh、.agents/skills/{reviewer,verifier}/SKILL.md）生成或无损合并进当前项目仓库随代码提交。仅在用户明确要求「初始化基座 / 接入基座 / $base-init」时使用。
---

# 项目基座一键生成（通用自适应 5 文件 + 三档四步闭环）

目标：用最少的人工，在**当前项目仓库内**生成或无损补齐 **5 个随代码一起提交进 Git 的核心基座文件**——`AGENTS.md`、`docs/business/README.md`、`scripts/verify.sh`、`.agents/skills/reviewer/SKILL.md`、`.agents/skills/verifier/SKILL.md`（附带 `agents/openai.yaml`）。适配后端、前端及无单测存量老项目，团队同事与 CI 拉下代码零外部插件依赖即可使用。

## 1. 核对环境，保护工作区与暂存区

1. 执行 `git rev-parse --show-toplevel` 与 `git branch --show-current`，在仓库根目录工作；若在 `main` / `master` 先提醒切功能分支，确认后再写文件。
2. 执行 `git status --short --untracked-files=all` 与 `git diff --cached --name-only`：非基座的已有业务改动与暂存区原样保留，严禁 `git stash` / `git reset`；目标基座文件本身若已有未提交冲突改动，先列差异请用户确认。
3. 读取已有资产：`AGENTS.md`、`REVIEW.md`、`docs/tech-debt.md`、`CLAUDE.md`、`GEMINI.md`、`.cursorrules`、`.github/copilot-instructions.md`、`.codex/`、`.agents/skills/`、`scripts/`、`README*`、`docs/` 及 CI 配置。

## 2. 扫描项目客观底牌（禁止猜测，查不到标「待确认」）

| 扫描项 | 核查来源与用途 |
| --- | --- |
| 技术栈与入口 | `package.json`、`*.csproj`、`*.sln`、`pyproject.toml`、`go.mod`、启动入口与配置文件 |
| **自动化基线判定** | 核查是否存在真实可用的测试工程与测试命令，明确判定为 **`构建+测试`** 还是 **`仅构建无测试`**（如纯前端构建/类型检查或无单测老仓） |
| **运行禁区（外部副作用）** | 检查启动代码是否自动订阅消息队列消费组、启动定时任务、自动迁移或直连写库（填入 `AGENTS.md`「运行禁区」） |
| **可用真源与跨仓边界** | 检查是否有只读数据库工具/MCP、隔离接口测试宿主、本地页面预览，以及是否存在前后端/上下游跨仓契约耦合 |
| 已有规则与疑似过期说明 | 识别仍有效的技术红线、忽略路径，以及与代码实际不符的旧描述 |

## 3. 生成或单轨合并 5 个核心进仓文件

模板位于本技能目录 `references/` 下，生成内容**严禁引用任何外部插件路径**，必须在项目仓内 100% 自包含。

### 3.1 `AGENTS.md`（总规矩 + 项目验证底牌 + 三档四步闭环）
- **体积 ≤ 12 KB**，安全红线直接内联。
- **新项目**：按 `references/AGENTS.template.md` 生成，如实填入第 6 节 **《项目验证底牌》**（明确 `构建+测试` 或 `仅构建无测试`）与第 7 节 **三档四步流程**。
- **老项目（单轨合并防精分）**：
  - 保留原文件全部有效的架构分层、项目红线与专属命令，**严禁删减有效技术约束**；
  - 补齐缺失的《项目验证底牌》与三档四步机制（`.git/ai-brief.md` 生命周期、轻量直通、应急留痕补票、字典读写闭环）；**若原 `AGENTS.md` 已有一套日常开发/自审流程，严禁把新旧两套流程硬拼成双轨打架**——能无损融合为单一路径的直接融合，存在流程取舍冲突的保持原条款并在汇报【需要你确认】中给出单轨合并对照请负责人拍板。
  - 若仅有 `CLAUDE.md` / `GEMINI.md` 无 `AGENTS.md`，搬入有效规则并在汇报中列出过期项确认；原本无 `CLAUDE.md` / `GEMINI.md` 时**不追问也不新建**。

### 3.2 `docs/business/README.md`（业务规则字典）
- 不存在则按 `references/business.template.md` 新建（含顶部 `待补审账单` 锚点、「已确认仅限产品/负责人长期口径」防污染铁律及真实业务模块索引）；已存在则保留原内容，仅在缺失防污染铁律或待补审锚点时最小增量补齐。严禁编造业务规则。

### 3.3 `scripts/verify.sh`（统一自检脚本）
- **已存在 `scripts/verify.sh`**：**严禁覆盖**，确保 `chmod +x`，识别其退出码与基线机制并在 `AGENTS.md` 注明。
- **已有其他命名验收脚本（如 `scripts/verify.py`）**：保留原脚本，用 `references/verify.template.sh` 的 `WRAP_SCRIPT` 透传 `"$@"` 与 `0/1/2/3`，执行 `chmod +x scripts/verify.sh`。
- **尚无验收脚本**：按 `references/verify.template.sh` 生成（先跑 `BUILD_CMD` 构建/静态类型检查，再跑 `TEST_CMD` 并用 `PASS_REGEX` 校验有效通过测试数 ≥ 1；`仅构建无测试` 项目填好 `BUILD_CMD`、`TEST_CMD` 留空，构建通过后返回 `2`），执行 `chmod +x scripts/verify.sh`。
- **实跑校验**：运行一次 `bash scripts/verify.sh`。缺依赖未装包时**严禁未经确认执行 `npm install` / `dotnet restore` / `pip install`**，如实记录退出码 `2`。

### 3.4 `.agents/skills/reviewer/` 与 `.agents/skills/verifier/`
- 将 `references/{reviewer,verifier}.template.md` 与 `{reviewer,verifier}.openai.yaml` 写入 `.agents/skills/{reviewer,verifier}/`（含 `agents/openai.yaml`）。
- **防覆盖**：内容一致跳过；带旧版 `<!-- agent-base:` 标记且无手工定制段落可平滑升至 `0.1.0`；团队手写定制技能严禁静默覆盖，列差异请用户确认。保留项目原有 `REVIEW.md` 不动。

## 4. Git 入仓完整性核验（必做）

1. 执行 `git check-ignore -v --no-index -- AGENTS.md docs/business/README.md scripts/verify.sh .agents/skills/reviewer/SKILL.md .agents/skills/reviewer/agents/openai.yaml .agents/skills/verifier/SKILL.md .agents/skills/verifier/agents/openai.yaml`，若有被忽略文件当场告警并给最小解禁建议（禁 `git add -f`）。
2. 确认 `test -x scripts/verify.sh` 通过，且工作区原有其他未提交文件与暂存区未被触碰。

## 5. 汇报格式

按固定五段收尾，输出**精确到基座文件的 `git add` 命令**（严禁 `git add .` / `git add -A`）：

```text
【已进仓就绪】5 个核心基座文件清单、大小与可执行权限
【项目验证底牌】识别出的自动化基线（构建+测试 / 仅构建无测试）、运行禁区与可用真源
【验收入口实测】实际执行命令、输出摘要与退出码
【推荐提交命令】git add <精确基座文件路径列表>
【需要你确认】老仓流程单轨收口项、待确认事实、.gitignore 拦截或同名技能冲突（无则写「无」）
```

## 禁止
- 未经确认覆盖已有有效规则或自动执行联网装包。
- 写入凭证、内网敏感地址或真实用户/财务数据。
- 自动 `git commit` / `git push`，或给出 `git add .`。
