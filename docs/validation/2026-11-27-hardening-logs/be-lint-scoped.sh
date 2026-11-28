#!/bin/bash
# 限定范围 lint：对计划 002 新增与修改的后端 .ts 文件运行 eslint，不允许错误与警告。
# 文件清单取自 git：相对计划 002 开始前的提交 607105f 有新增或修改的 backend 文件（含未提交的修改，不含未跟踪文件）。
set -euo pipefail
cd "$(dirname "$0")/../../.."
files="$(git diff --name-only --diff-filter=AM 607105f -- backend | grep -E '\.ts$' | sed 's#^backend/##' | tr '\n' ' ')"
[ -n "$files" ] || { echo "没有改动的后端文件"; exit 1; }
echo "限定范围 lint 的文件数：$(wc -w <<<"$files" | tr -d ' ')"
scripts/devenv.sh exec "cd /workspace/backend && pnpm exec eslint --max-warnings 0 $files && echo 'scoped-lint: 0 errors, 0 warnings'"
