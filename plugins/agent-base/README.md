# Agent Base (v0.1.0)

给任意新老项目（后端、前端、存量无单测老项目通用）一键生成**随代码提交进 Git** 的 AI 协作底座。支持 **Codex** 与 **Antigravity (AGY)**。

## 每个项目只进 Git 5 个文件

负责人装一次本插件，进入目标业务项目说一句 `使用 $base-init 给当前项目生成基座`，自动扫描项目真实能力写入以下 **5 个核心文件**（团队同事与 CI `git pull` 后零插件依赖直接可用）：

```text
你的业务项目/
├── 1. AGENTS.md                         # 项目总规矩：安全红线、项目验证底牌（自适应有无单测/禁跑项）、三档四步流程
├── 2. docs/business/README.md           # 业务字典：顶部待补审账单 + 产品确认权隔离（AI 严禁把猜测写进“已确认”）
├── 3. scripts/verify.sh                 # 一键自检脚本 (+x)：先验构建/类型检查，再验测试有效通过数 ≥ 1
├── 4. .agents/skills/reviewer/SKILL.md  # 只读审查：锁本单文件范围对题面，抓 P0/P1 核心缺陷与越界，过滤 P3 细枝末节
└── 5. .agents/skills/verifier/SKILL.md  # 独立验收：复用同版本构建证据、核对真源 vs 模拟，输出固定 4 行明白账
```

老项目已有 `AGENTS.md`、`REVIEW.md` 或 `scripts/verify.sh` 时，`$base-init` **绝不覆盖原脚本与原规则**，按单轨原则无损补齐。

## 按风险三档调度 × 4 步人机闭环

- **三档自适应**：低风险确定性小改走**轻量档**（跑 1 次 `verify.sh` 直接交 4 行账，免双子代理等待）；常规与触碰契约/表/共享状态的改动走**标准档 4 步**；线上救火走**应急档**（最小止血 + 待补审账单随 Git 留痕销账）。
- **标准档 4 步（主 AI 自动串跑 2→3→4 步）**：
  1. **先问清再写（人拍板）**：先查业务字典与可用真源，仅对真分歧抛 **1~3 道算例选择题**；每单开工及中途改口必刷 `.git/ai-brief.md`（绑定分支与本单文件白名单，隔离脏工作区）。
  2. **写代码 + 自适应自检 + 更字典（AI 自动）**：按项目底牌跑 `verify.sh`（无单测项目只验构建不死锁；缺依赖当场停下不空转），并按确认权隔离规则同步更新 `docs/business/`。
  3. **换脑子审代码（自动调独立上下文跑 `$reviewer`）**：只审本单文件，只修 `P0/P1` 核心缺陷与违背拍板需求的错误，将 `🟡[仅模拟，未过真源]` 与 `P2` 移交第 4 步。
  4. **独立验收交 4 行明白账（自动调独立子代理跑 `$verifier`，人看一眼放行）**：代码未变时直接复用验证证据不重复编译，输出固定 4 行人话（①测了啥/真源 vs 模拟 ②AI 自作主张项 ③待人点验与跨仓影响 ④业务字典与补审账单）。

## 安装生成器插件（仅初始化项目的人装一次）

**Codex**

```bash
codex plugin marketplace add zhengyazhao/devdesk-ai
codex plugin add agent-base@agent-base
```

（若已克隆本仓库到本地，也可直接执行 `codex plugin marketplace add <devdesk-ai本地路径>`。）

**Antigravity (AGY)**

```bash
agy plugin install <devdesk-ai本地路径>/plugins/agent-base
```

## License

MIT
