#!/bin/bash
# 前端检查（计划 003 KTD15）：类型检查、项目自有目录的 lint、单测与构建。
# 只依赖当前环境的 node 与 pnpm：本机经 scripts/devenv.sh fe:check 在 dev 容器内调用，CI 的 frontend 作业直接调用。
# 自有目录：资源工单的接口与页面、权限码扩展、资源工单的前端单测，要求 0 错误 0 警告；上游文件的既有 lint 问题由 lint-baseline.sh 按基线比较。
set -euo pipefail
cd "$(dirname "$0")/../../frontend"
pnpm typecheck
pnpm exec vp lint --max-warnings 0 src/api/resource-ticket src/views/resource-ticket src/permission/permCode.ts tests/resource-ticket*.test.ts
pnpm exec vp test run
pnpm build
