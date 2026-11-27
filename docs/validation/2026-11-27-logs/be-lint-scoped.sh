#!/bin/bash
# 只对本次新增/修改的后端源文件执行 ESLint（基线 2d1d4b6 = 上游导入提交）；上游未改动文件的既有错误见 be-lint 全量结果
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
files=$(git diff --name-only --diff-filter=ACMR 2d1d4b6f6fa823d274acdf7d349b5729f51563eb HEAD -- backend | grep -E '\.(ts|js|cjs|mjs)$' | sed 's#^backend/##' | tr '\n' ' ')
echo "scoped files: $(wc -w <<<"$files")"
scripts/devenv.sh exec "cd /workspace/backend && pnpm exec eslint --max-warnings=0 $files"
echo "eslint scoped: 0 errors, 0 warnings"
