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

worker_container() { "${COMPOSE[@]}" ps -aq worker; }

# 强制停止 worker：先关闭该容器的自动重启，再对 worker 进程执行 kill -9（模拟崩溃，不走优雅退出）
stop_worker_hard() {
  local cid
  cid="$(worker_container)"
  [ -n "$cid" ] || die "worker 容器不存在，请先运行 scripts/devenv.sh up"
  docker update --restart=no "$cid" >/dev/null
  if [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = "true" ]; then
    "${COMPOSE[@]}" exec -T worker sh -c 'kill -9 $(pgrep -f "node dist/worker.js")' || true
  fi
  for _ in $(seq 1 20); do
    [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = "false" ] && break
    sleep 0.5
  done
  [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = "false" ] || die "worker 未能停止"
  log "worker 已被 kill -9（退出码 $(docker inspect -f '{{.State.ExitCode}}' "$cid")），自动重启已关闭"
}

# 恢复自动重启策略后启动 worker，输出容器启动时间（RFC3339）
start_worker() {
  local cid
  cid="$(worker_container)"
  docker update --restart=unless-stopped "$cid" >/dev/null
  "${COMPOSE[@]}" start worker >/dev/null
  docker inspect -f '{{.State.StartedAt}}' "$cid"
}

E2E=(docker compose -f "$ROOT/docker-compose.yml" --profile e2e)

# 首次运行在 e2e 容器内安装依赖（node_modules 位于命名卷）；浏览器已内置于官方镜像
e2e_prepare() {
  "${COMPOSE[@]}" up -d web >/dev/null
  "${E2E[@]}" run --rm -T e2e sh -c 'test -d node_modules/@playwright/test || npm ci --no-audit --no-fund'
}

e2e_run() {
  e2e_prepare
  "${E2E[@]}" run --rm -T e2e npx playwright test tests/ticket-flow.spec.ts "$@"
}

crash_test() {
  local phases="cd /workspace/backend && pnpm exec tsx test/acceptance/recovery-phases.ts"
  local out ticket started_at with_browser=false observer_pid="" observer_status=0
  local signal_dir="$ROOT/e2e/observer"
  [ "${1:-}" = "--with-browser" ] && with_browser=true
  app_built || die "后端尚未构建，先运行 scripts/devenv.sh build"
  "${COMPOSE[@]}" up -d api worker >/dev/null
  in_dev "$phases assert-worker online 30000"

  if $with_browser; then
    e2e_prepare
    rm -rf "$signal_dir" && mkdir -p "$signal_dir"
    log "后台启动浏览器观察用例（日志：e2e/observer/observer.log）"
    "${E2E[@]}" run --rm -T -e E2E_SIGNAL_DIR=/workspace/e2e/observer e2e \
      npx playwright test tests/worker-restart.spec.ts --output=observer/artifacts >"$signal_dir/observer.log" 2>&1 &
    observer_pid=$!
    for _ in $(seq 1 240); do
      [ -f "$signal_dir/logged-in" ] && break
      kill -0 "$observer_pid" 2>/dev/null || { cat "$signal_dir/observer.log"; die "观察用例提前退出"; }
      sleep 0.5
    done
    [ -f "$signal_dir/logged-in" ] || die "观察用例未能在 120 秒内登录"
    log "观察用例已登录，开始 AE8"
  fi

  log "== AE8 worker 崩溃恢复 =="
  out="$(in_dev "$phases prepare-crash")" || die "prepare-crash 失败：$out"
  printf '%s\n' "$out"
  ticket="$(sed -n 's/^TICKET_ID=//p' <<<"$out")"
  $with_browser && printf '%s\n' "$ticket" >"$signal_dir/ticket-id"
  stop_worker_hard
  log "保持停止 35 秒（心跳过期 15 秒 + 两个徽标刷新周期 + 余量）"
  sleep 35
  in_dev "$phases assert-worker offline 5000"
  started_at="$(start_worker)"
  log "worker 已启动：$started_at"
  in_dev "$phases assert-worker online 30000"
  in_dev "$phases verify-crash $ticket $started_at"

  if $with_browser; then
    wait "$observer_pid" || observer_status=$?
    cat "$signal_dir/observer.log"
    [ "$observer_status" -eq 0 ] || die "浏览器观察用例失败（退出码 $observer_status）"
    log "浏览器观察用例通过"
  fi

  log "== AE9 投递丢失 =="
  stop_worker_hard
  out="$(in_dev "$phases prepare-lost")" || die "prepare-lost 失败：$out"
  printf '%s\n' "$out"
  ticket="$(sed -n 's/^TICKET_ID=//p' <<<"$out")"
  log "等待 25 秒（超过对账最小年龄 20 秒）"
  sleep 25
  started_at="$(start_worker)"
  log "worker 已启动：$started_at"
  in_dev "$phases verify-lost $ticket"
  log "crash-test 全部通过"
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
  acceptance    API 验收（针对运行中的 api + worker + 模拟云，串行）
  crash-test [--with-browser]
                worker kill -9 崩溃恢复（AE8）与投递丢失（AE9）编排；--with-browser 同时运行浏览器观察用例
  e2e [参数]    浏览器 E2E（Playwright 容器，参数透传给 playwright test）
  fe:check      前端 typecheck + 本次改动文件 lint + 单测 + 构建（上游 lint 基线见测试报告）

演示
  demo [--reset]  用真实 API 生成状态各异的演示工单（--reset 先清空工单数据）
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
  # 上游前端 lint 基线本身不为零（未改动的上游文件），这里只对本次新增/修改的前端文件做 lint
  fe:check) in_dev "cd /workspace/frontend && pnpm typecheck && pnpm exec vp lint src/api/resource-ticket src/views/resource-ticket src/permission/permCode.ts tests/resource-ticket.test.ts tests/resource-ticket-meta.test.ts && pnpm exec vp test run && pnpm build" ;;
  acceptance) in_dev "cd /workspace/backend && pnpm test:acceptance" ;;
  crash-test) crash_test "$@" ;;
  e2e) e2e_run "$@" ;;
  demo) in_dev "cd /workspace/backend && NODE_ENV=development pnpm demo:flow $*" ;;
  help | -h | --help) usage ;;
  *)
    usage
    die "未知子命令：$cmd"
    ;;
esac
