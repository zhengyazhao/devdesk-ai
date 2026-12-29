#!/usr/bin/env bash
# 统一验收入口（由 $base-init 生成，随项目代码提交进 Git）
# 四态退出码：0=PASS / 1=FAIL / 2=NOT_VERIFIED / 3=BASELINE_ONLY
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 2

PASS=0; FAIL=1; NOT_VERIFIED=2; BASELINE_ONLY=3

# 检查必需工具，缺少时返回「未验证 (2)」而不是失败
require() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "NOT_VERIFIED: 缺少必需工具 $1"
    exit "$NOT_VERIFIED"
  fi
}

# ===== 由 $base-init 按项目真实配置填写 =====
# 若项目已有其他命名的四态验收脚本（如 "python3 -B scripts/verify.py"），填入 WRAP_SCRIPT 透传 "$@" 与 0/1/2/3
WRAP_SCRIPT=""
# require <工具名>
BUILD_CMD=""
TEST_CMD=""
# 匹配目标测试框架「至少执行并通过 >=1 条有效测试」的输出正则
# 示例：pytest/jest 填 '[1-9][0-9]* passed'；node --test 填 '(ℹ|#)[[:space:]]*pass[[:space:]]+[1-9]'；
#       dotnet test 填 '(Passed|已?通过)[[:space:]]*[:：][[:space:]]*[1-9][0-9]*'；unittest 填 'Ran [1-9][0-9]* test'；go test 填 '^ok[[:space:]]'
PASS_REGEX=""
# ============================================

ZERO_TEST_REGEX='Ran 0 tests|collected 0 items|No test is available|没有可用的测试|(Total tests|测试总数)[[:space:]]*[:：][[:space:]]*0|(ℹ|#)[[:space:]]*tests[[:space:]]+0'

if [ -n "$WRAP_SCRIPT" ]; then
  echo "== 调用已有验收入口：$WRAP_SCRIPT $*"
  code=0
  bash -eo pipefail -c "$WRAP_SCRIPT \"\$@\"" verify-wrap "$@" || code=$?
  case "$code" in
    0|1|2|3) exit "$code" ;;
    *) echo "FAIL: 被包装验收脚本返回非标准退出码 $code"; exit "$FAIL" ;;
  esac
fi

# 1. 先执行编译 / 类型检查（哪怕是暂无单测的老项目或前端项目，也必须先验构建是否通过）
if [ -n "$BUILD_CMD" ]; then
  echo "== 构建 / 静态检查：$BUILD_CMD"
  bcode=0
  bash -eo pipefail -c "$BUILD_CMD" || bcode=$?
  if [ "$bcode" -ne 0 ]; then
    echo "FAIL: 构建或静态检查失败 (退出码 $bcode)"
    exit "$FAIL"
  fi
fi

# 2. 未配置自动化测试时如实返回 NOT_VERIFIED (2)，绝不假报 PASS
if [ -z "$TEST_CMD" ]; then
  if [ -n "$BUILD_CMD" ]; then
    echo "NOT_VERIFIED: 构建通过，但本项目尚未配置自动化测试命令"
  else
    echo "NOT_VERIFIED: 尚未配置构建与测试命令"
  fi
  exit "$NOT_VERIFIED"
fi

if [ -z "$PASS_REGEX" ]; then
  echo "NOT_VERIFIED: 尚未配置有效测试执行数校验正则 PASS_REGEX"
  exit "$NOT_VERIFIED"
fi

# 3. 执行自动化测试并校验至少跑过 >=1 条有效用例（防止 0 用例空跑假绿）
TEST_LOG="$(mktemp "${TMPDIR:-/tmp}/verify-test.XXXXXX")"
trap 'rm -f "$TEST_LOG"' EXIT

echo "== 测试：$TEST_CMD"
tcode=0
bash -eo pipefail -c "$TEST_CMD \"\$@\"" verify-test "$@" 2>&1 | tee "$TEST_LOG" || tcode=$?

# 兼容 Python 3.12 unittest / pytest 在 0 用例时返回退出码 5 的情况
if grep -Eq "$ZERO_TEST_REGEX" "$TEST_LOG"; then
  echo "NOT_VERIFIED: 实际执行测试数为 0"
  exit "$NOT_VERIFIED"
fi

if [ "$tcode" -ne 0 ]; then
  echo "FAIL: 测试失败 (退出码 $tcode)"
  exit "$FAIL"
fi

# 剔除 Go 空测试包 "[no tests to run]" 行后再匹配有效通过标记，既防单空包假绿又不误杀多包工程
if ! grep -Ev '\[no tests to run\]' "$TEST_LOG" | grep -Eq "$PASS_REGEX"; then
  echo "NOT_VERIFIED: 未检测到有效测试通过记录（防止 0 测试或全跳过假绿）"
  exit "$NOT_VERIFIED"
fi

echo "PASS"
exit "$PASS"
