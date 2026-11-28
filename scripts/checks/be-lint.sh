#!/bin/bash
# 后端项目自有目录的 lint（计划 003 KTD15）：资源工单与模拟云模块、worker 入口、本项目的迁移与全部测试，要求 0 错误 0 警告。
# 只依赖当前环境的 node 与 pnpm：本机经 scripts/devenv.sh lint 在 dev 容器内调用，CI 的 backend 作业直接调用。
set -euo pipefail
cd "$(dirname "$0")/../../backend"
pnpm exec eslint --max-warnings 0 \
  src/modules/resource-ticket \
  src/modules/mock-cloud \
  src/worker.ts \
  src/worker.module.ts \
  'src/migrations/1795*.ts' \
  test
echo "后端项目自有目录 lint：0 错误 0 警告"
