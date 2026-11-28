#!/usr/bin/env bash
# 重建独立测试库（sport-track-itest）。
#
# 什么时候需要：测试库被写坏（索引冲突、残留脏数据导致某用例一直红），
# 或者想从零验证一遍。drop 后下次 npm test 会自动重建集合与索引。
#
# 不会碰 dev 库。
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
  echo "✗ 无法派生测试库 URI" >&2
  exit 2
fi

echo "▶ 即将 drop 测试库：${TEST_URI%%\?*}"
echo "  （dev 库不受影响）"

# 用连接串本身的凭据；mongosh 支持直接吃 URI，把库名换成测试库
mongosh "$TEST_URI" --quiet --eval 'db.dropDatabase(); print("✅ 已 drop：" + db.getName())' 2>/dev/null \
  || docker exec -i database8 mongosh "$TEST_URI" --quiet --eval 'db.dropDatabase(); print("✅ 已 drop：" + db.getName())'

echo "  下次 npm test 会重新建集合与索引。"