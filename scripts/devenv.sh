#!/usr/bin/env bash
# 宿主机入口：只封装隔离环境（colima profile qiyegd）中的 docker compose 调用。
# 约定：不在宿主机安装或运行任何项目工具链；不执行 `docker context use`，不改动宿主机全局 docker context。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE=qiyegd
export DOCKER_CONTEXT="${DOCKER_CONTEXT:-colima-$PROFILE}"
COMPOSE=(docker compose -f "$ROOT/docker-compose.yml")

log() { printf '\033[36m[devenv]\033[0m %s\n' "$*"; }
die() {
  printf '\033[31m[devenv]\033[0m %s\n' "$*" >&2
  exit 1
}

in_dev() { "${COMPOSE[@]}" exec -T dev bash -lc "$*"; }

ensure_vm() {
  if ! colima status --profile "$PROFILE" >/dev/null 2>&1; then
    log "启动 colima profile $PROFILE（--activate=false，不切换全局 docker context）"
    colima start --profile "$PROFILE" --activate=false
  fi
}

ensure_infra() {
  ensure_vm
  "${COMPOSE[@]}" up -d --build mysql redis dev
}

app_built() { [ -f "$ROOT/backend/dist/main.js" ] && [ -f "$ROOT/backend/dist/worker.js" ]; }

start_app() {
  if app_built; then
    "${COMPOSE[@]}" up -d api worker web
  else
    log "后端尚未构建（缺少 dist/main.js 或 dist/worker.js），只启动 web；先运行 scripts/devenv.sh build"
    "${COMPOSE[@]}" up -d web
  fi
}

restart_backend() {
  local running
  running="$("${COMPOSE[@]}" ps --status running --services 2>/dev/null || true)"
  for svc in api worker; do
    if grep -qx "$svc" <<<"$running"; then
      "${COMPOSE[@]}" restart "$svc"
    fi
  done
}

usage() {
  cat <<'EOF'
用法：scripts/devenv.sh <子命令>

环境
  setup         一键初始化：启动 VM 与基础服务 → 安装依赖 → 生成 env → 构建 → 迁移 → 演示数据 → 启动应用
  vm            启动 colima profile qiyegd（若未运行）
  up            启动基础服务（mysql/redis/dev），已构建时同时启动 api/worker/web
  down          停止并移除容器（保留数据卷）
  ps            查看服务状态
  logs [服务]   跟随日志（默认全部服务）
  exec <命令>   在 dev 容器中执行任意命令（工作目录 /workspace）
  hooks         把仓库 core.hooksPath 指向 devenv/git-hooks（提交前在容器内运行 lint-staged）

构建与数据
  install       在容器内安装前后端依赖（--frozen-lockfile）
  bootstrap     在容器内生成 backend/.env.development 与 frontend/.env.development.local（已存在则跳过）
  build         构建后端（nest build），并重启正在运行的 api/worker
  migrate       执行数据库迁移，随后写入演示部门与账号（seed:demo）
  seed          只执行 seed:demo

测试
  test          后端单元测试
  test:int      后端集成测试（真实 MySQL/Redis，库 qiyegd_test）
  fe:check      前端 typecheck + lint + 单测 + 构建
EOF
}

cmd="${1:-help}"
[ $# -gt 0 ] && shift

case "$cmd" in
  vm) ensure_vm ;;
  up)
    ensure_infra
    start_app
    ;;
  down) "${COMPOSE[@]}" down ;;
  ps) "${COMPOSE[@]}" ps ;;
  logs) "${COMPOSE[@]}" logs -f --tail=200 "$@" ;;
  exec)
    [ $# -gt 0 ] || die "用法：scripts/devenv.sh exec <命令>"
    in_dev "cd /workspace && $*"
    ;;
  hooks)
    git -C "$ROOT" config core.hooksPath devenv/git-hooks
    log "core.hooksPath -> devenv/git-hooks"
    ;;
  install) in_dev "cd /workspace/backend && pnpm install --frozen-lockfile && cd /workspace/frontend && pnpm install --frozen-lockfile" ;;
  bootstrap) in_dev "bash /workspace/devenv/bootstrap.sh" ;;
  build)
    in_dev "cd /workspace/backend && pnpm build"
    restart_backend
    ;;
  migrate)
    in_dev "cd /workspace/backend && pnpm migration:run"
    in_dev "cd /workspace/backend && if node -e \"process.exit(require('./package.json').scripts['seed:demo']?0:1)\"; then NODE_ENV=development pnpm seed:demo; else echo '[devenv] 尚无 seed:demo 脚本，跳过'; fi"
    ;;
  seed) in_dev "cd /workspace/backend && NODE_ENV=development pnpm seed:demo" ;;
  setup)
    ensure_infra
    "$0" install
    "$0" bootstrap
    "$0" build
    "$0" migrate
    "$0" hooks
    start_app
    log "完成：前端 http://127.0.0.1:8088 ，API http://127.0.0.1:7001/api ，Swagger http://127.0.0.1:7001/api-docs"
    ;;
  test) in_dev "cd /workspace/backend && pnpm test" ;;
  test:int) in_dev "cd /workspace/backend && pnpm test:integration" ;;
  fe:check) in_dev "cd /workspace/frontend && pnpm typecheck && pnpm lint && pnpm exec vp test run && pnpm build" ;;
  help | -h | --help) usage ;;
  *)
    usage
    die "未知子命令：$cmd"
    ;;
esac
