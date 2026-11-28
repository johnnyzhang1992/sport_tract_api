#!/usr/bin/env bash
# 测试跑在独立库 sport-track-itest，绝不碰 dev 库。
#
# 背景（2026-11-28）：test/werun-sync.test.ts、test/werun-board.test.ts 里有
# `WerunDayModel.deleteMany({})`（清空全表）——它们的断言假设「全库只有 fixture 用户有数据」。
# 这个前提在**独占测试库**上成立，但之前测试连的是共享的 sport-track-dev，
# 结果每跑一次全量测试就把手工导入的 3513 天步数清空一次。
#
# 所以：库名从 .env.local 的 MONGODB_URI 派生（只把 sport-track-dev 换成 sport-track-itest），
# 连接串密码不进仓库。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env.local ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env.local
  set +a
fi

BASE_URI="${MONGODB_URI:-mongodb://127.0.0.1:27017/sport-track-dev}"
TEST_URI="$(printf '%s' "$BASE_URI" | sed -E 's#/sport-track-dev([?/]|$)#/sport-track-itest\1#')"

if [ "$TEST_URI" = "$BASE_URI" ]; then
  echo "✗ 无法从 MONGODB_URI 派生测试库（没找到 /sport-track-dev）" >&2
  echo "  当前值：${BASE_URI%%\?*}" >&2
  exit 2
fi

echo "▶ 测试库：${TEST_URI%%\?*}"
echo "  （dev 库 ${BASE_URI%%\?*} 不会被任何测试触碰）"

MONGODB_URI="$TEST_URI" WX_MOCK_LOGIN=true NODE_ENV=test \
  node --import tsx --test --test-concurrency=1 test/*.test.ts "$@"