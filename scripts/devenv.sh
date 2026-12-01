#!/usr/bin/env bash
# 宿主机入口：只封装隔离环境（colima profile qiyegd）中的 docker compose 调用。
# 约定：不在宿主机安装或运行任何项目工具链；不执行 `docker context use`，不改动宿主机全局 docker context。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEVENV_ENV_FILE="$ROOT/.devenv.env"
# 首次创建虚拟机时使用的规格；已存在的 profile 沿用它自己的配置
VM_CPU="${QY_VM_CPU:-4}"
VM_MEMORY="${QY_VM_MEMORY:-6}"
VM_DISK="${QY_VM_DISK:-40}"
PROFILE="${QY_COLIMA_PROFILE:-qiyegd}"
DOCKER_CONTEXT="colima-${PROFILE}"
COMPOSE=()
E2E=()

log() { printf '\033[36m[devenv]\033[0m %s\n' "$*"; }
die() {
  printf '\033[31m[devenv]\033[0m %s\n' "$*" >&2
  exit 1
}

# 加载 $ROOT/.devenv.env（若存在），且允许调用方环境变量覆盖
load_devenv_env() {
  local line key val
  [ -f "$DEVENV_ENV_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      '' | '#'*) continue ;;
      export\ *) line="${line#export }" ;;
    esac
    case "$line" in
      *=*)
        key="${line%%=*}"
        val="${line#*=}"
        key="$(printf '%s' "$key" | tr -d '[:space:]')"
        case "$key" in
          '' | *[!A-Za-z0-9_]*) continue ;;
        esac
        case "$val" in
          \"*\") val="${val#\"}"; val="${val%\"}" ;;
          \'*\') val="${val#\'}"; val="${val%\'}" ;;
        esac
        if eval "[ -z \"\${${key}+x}\" ]"; then
          export "${key}=${val}"
        fi
        ;;
    esac
  done <"$DEVENV_ENV_FILE"
}

is_worktree() {
  [ -f "$ROOT/.git" ]
}

# Worktree 防误触护栏、保留环境名保护与隔离变量解析
init_isolation() {
  local raw_env="${QY_ENV_NAME:-}"
  local raw_proj="${QY_COMPOSE_PROJECT:-}"

  if is_worktree; then
    if [ -z "$raw_env" ] && [ -z "$raw_proj" ]; then
      die "当前目录为 git worktree（${ROOT}），禁止回落到默认 qiyegd 环境。请设置非 default 的 QY_ENV_NAME / QY_COMPOSE_PROJECT，或在 ${DEVENV_ENV_FILE} 中配置"
    fi
    if [ "$raw_env" = "default" ]; then
      die "git worktree 禁止使用 QY_ENV_NAME=default"
    fi
    if [ -z "$raw_proj" ]; then
      raw_proj="qiyegd-${raw_env}"
    fi
    if [ -z "$raw_env" ]; then
      if [ "$raw_proj" = "qiyegd" ]; then
        raw_env="default"
      else
        raw_env="${raw_proj#qiyegd-}"
      fi
    fi
    case "$raw_proj" in
      qiyegd | audit-*)
        die "git worktree 禁止操作保留项目 ${raw_proj}"
        ;;
    esac
  else
    if [ -z "$raw_env" ] && [ -z "$raw_proj" ]; then
      raw_env="default"
      raw_proj="qiyegd"
    elif [ -z "$raw_proj" ]; then
      if [ "$raw_env" = "default" ]; then
        raw_proj="qiyegd"
      else
        raw_proj="qiyegd-${raw_env}"
      fi
    elif [ -z "$raw_env" ]; then
      if [ "$raw_proj" = "qiyegd" ]; then
        raw_env="default"
      else
        raw_env="${raw_proj#qiyegd-}"
      fi
    fi
  fi

  case "$raw_proj" in
    *[!A-Za-z0-9_-]* | '')
      die "非法的 QY_COMPOSE_PROJECT：${raw_proj}（仅允许字母、数字、下划线与连字符）"
      ;;
  esac
  case "$raw_env" in
    *[!A-Za-z0-9_-]* | '')
      die "非法的 QY_ENV_NAME：${raw_env}（仅允许字母、数字、下划线与连字符）"
      ;;
  esac

  export QY_ENV_NAME="$raw_env"
  export QY_COMPOSE_PROJECT="$raw_proj"
  export QY_DB_DATABASE="${QY_DB_DATABASE:-qiyegd}"
}

# 校验目标 Compose 项目已有容器的 working_dir 标签与当前 $ROOT 一致
check_project_working_dir() {
  docker info >/dev/null 2>&1 || return 0
  local cids cid wd
  cids="$(docker ps -aq --filter "label=com.docker.compose.project=${QY_COMPOSE_PROJECT}" 2>/dev/null || true)"
  [ -n "$cids" ] || return 0
  for cid in $cids; do
    wd="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid" 2>/dev/null || true)"
    if [ "$wd" != "$ROOT" ]; then
      die "Compose 项目 ${QY_COMPOSE_PROJECT} 已有容器属于目录 ${wd}，与当前工作区 ${ROOT} 不符，拒绝操作"
    fi
  done
}

validate_port() {
  local name="$1" port="$2"
  case "$port" in
    '' | *[!0-9]*) die "端口 ${name} 非法：${port}" ;;
  esac
  if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    die "端口 ${name} 超出范围（1-65535）：${port}"
  fi
}

# 返回 0 表示端口可用（未占用或仅被当前项目自身容器占用）；返回 1 并输出占用描述表示冲突
port_busy_reason() {
  local port="$1"
  local name proj ports owned_by_self=0
  if docker info >/dev/null 2>&1; then
    while IFS=$'\t' read -r name proj ports; do
      [ -n "$name" ] || continue
      case ", ${ports}," in
        *":${port}->"* | *" ${port}->"*)
          if [ "$proj" = "$QY_COMPOSE_PROJECT" ]; then
            owned_by_self=1
          else
            printf '容器 %s（项目 %s）' "$name" "${proj:-未知}"
            return 1
          fi
          ;;
      esac
    done <<<"$(docker ps --format '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Ports}}' 2>/dev/null || true)"
  fi
  if [ "$owned_by_self" -eq 0 ]; then
    if perl -MIO::Socket::INET -e 'my $s=IO::Socket::INET->new(PeerAddr=>"127.0.0.1",PeerPort=>shift,Proto=>"tcp",Timeout=>1); exit($s?0:1)' "$port" 2>/dev/null; then
      printf '宿主机或外部进程（127.0.0.1:%s）' "$port"
      return 1
    fi
  fi
  return 0
}

upsert_devenv_env() {
  local key="$1" val="$2" tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/devenv-env.XXXXXX")"
  if [ -f "$DEVENV_ENV_FILE" ]; then
    awk -v k="$key" -v v="$val" '
      BEGIN { done = 0 }
      $0 ~ "^(export[[:space:]]+)?" k "=" {
        if (!done) { print k "=" v; done = 1 }
        next
      }
      { print }
      END { if (!done) print k "=" v }
    ' "$DEVENV_ENV_FILE" >"$tmp"
  else
    printf '%s=%s\n' "$key" "$val" >"$tmp"
  fi
  mv "$tmp" "$DEVENV_ENV_FILE"
}

port_in_list() {
  local needle="$1" item
  shift
  for item in "$@"; do
    [ "$item" = "$needle" ] && return 0
  done
  return 1
}

# 解析并校验 4 个宿主机端口；支持 QY_DYNAMIC_PORTS=1 自动分配并持久化至 .devenv.env
resolve_ports() {
  local spec var def r_start r_end val reason cand assigned=0
  local chosen=()
  local specs=(
    "QY_MYSQL_PORT:13307:23307:23399"
    "QY_REDIS_PORT:16379:26379:26479"
    "QY_API_PORT:7001:17001:17099"
    "QY_WEB_PORT:8088:18088:18188"
  )
  for spec in "${specs[@]}"; do
    IFS=: read -r var def r_start r_end <<<"$spec"
    eval "val=\"\${${var}:-}\""
    if [ -z "$val" ] && [ "${QY_DYNAMIC_PORTS:-0}" = "1" ]; then
      cand="$r_start"
      while [ "$cand" -le "$r_end" ]; do
        if ! port_in_list "$cand" "${chosen[@]+"${chosen[@]}"}" && port_busy_reason "$cand" >/dev/null; then
          val="$cand"
          assigned=1
          break
        fi
        cand=$((cand + 1))
      done
      [ -n "$val" ] || die "无法在 ${r_start}-${r_end} 为 ${var} 分配空闲端口"
    else
      [ -n "$val" ] || val="$def"
      validate_port "$var" "$val"
      if port_in_list "$val" "${chosen[@]+"${chosen[@]}"}"; then
        die "端口 ${val}（${var}）与其他服务端口重复"
      fi
      if ! reason="$(port_busy_reason "$val")"; then
        die "端口 ${val}（${var}）已被 ${reason} 占用；请指定空闲端口或设置 QY_DYNAMIC_PORTS=1"
      fi
    fi
    eval "export ${var}=\"\$val\""
    chosen+=("$val")
  done

  if [ "$assigned" -eq 1 ]; then
    upsert_devenv_env QY_ENV_NAME "$QY_ENV_NAME"
    upsert_devenv_env QY_COMPOSE_PROJECT "$QY_COMPOSE_PROJECT"
    upsert_devenv_env QY_MYSQL_PORT "$QY_MYSQL_PORT"
    upsert_devenv_env QY_REDIS_PORT "$QY_REDIS_PORT"
    upsert_devenv_env QY_API_PORT "$QY_API_PORT"
    upsert_devenv_env QY_WEB_PORT "$QY_WEB_PORT"
    log "已分配动态端口并写入 ${DEVENV_ENV_FILE}：mysql=${QY_MYSQL_PORT}, redis=${QY_REDIS_PORT}, api=${QY_API_PORT}, web=${QY_WEB_PORT}"
  fi
}

in_dev() { "${COMPOSE[@]}" exec -T dev bash -lc "$*"; }

# 宿主机只需要 colima、docker 命令行与 compose 插件；缺少时给出明确提示，而不是抛出一串原始报错。
# compose 插件的检查固定用 default 上下文：本项目的上下文在虚拟机创建之前还不存在。
require_host_tools() {
  command -v colima >/dev/null 2>&1 || die "未找到 colima。请先安装，例如：brew install colima docker docker-compose"
  command -v docker >/dev/null 2>&1 || die "未找到 docker 命令行。请先安装，例如：brew install docker docker-compose"
  DOCKER_CONTEXT=default docker compose version >/dev/null 2>&1 \
    || die "未找到 docker compose 插件。用 Homebrew 安装 docker-compose 之后，还要按它的安装提示把插件目录写入 ~/.docker/config.json 的 cliPluginsExtraDirs"
}

profile_exists() {
  colima list 2>/dev/null | awk -v profile="$PROFILE" 'NR > 1 && $1 == profile { found = 1 } END { exit found ? 0 : 1 }'
}

# 虚拟机在运行则直接返回；已存在但停止时原样启动；不存在时按规格创建。
# 全程带 --activate=false，不切换宿主机的全局 docker context。
ensure_vm() {
  require_host_tools
  if colima status --profile "$PROFILE" >/dev/null 2>&1; then
    return 0
  fi
  if profile_exists; then
    log "启动已有的 colima profile ${PROFILE}（不切换全局 docker context）"
    colima start --profile "$PROFILE" --activate=false
  else
    log "首次创建 colima profile ${PROFILE}：${VM_CPU} 核、${VM_MEMORY}GiB 内存、${VM_DISK}GiB 磁盘（不切换全局 docker context）"
    colima start --profile "$PROFILE" --cpu "$VM_CPU" --memory "$VM_MEMORY" --disk "$VM_DISK" --activate=false
  fi
  docker context inspect "$DOCKER_CONTEXT" >/dev/null 2>&1 \
    || die "colima 已启动，但找不到 docker context ${DOCKER_CONTEXT}；请检查 colima start 的输出"
}

ensure_infra() {
  ensure_vm
  check_project_working_dir
  resolve_ports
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

# E2E compose 命令在初始化隔离变量后由主入口组装
# 首次运行在 e2e 容器内安装依赖（node_modules 位于命名卷）；浏览器已内置于官方镜像。
# colima 的挂载目录不会把宿主机上的文件变更通知传进容器，web 里的 vite 收不到修改事件，会一直提供启动时缓存的旧模块
# （计划 003 U7 实测：源码已改，vite 仍返回 U6 之前的版本）。所以每次运行 E2E 前重启 web，让浏览器拿到磁盘上的最新代码
e2e_prepare() {
  "${COMPOSE[@]}" up -d web >/dev/null
  "${COMPOSE[@]}" restart web >/dev/null
  "${E2E[@]}" run --rm -T e2e sh -c 'test -d node_modules/@playwright/test || npm ci --no-audit --no-fund'
}

# 从 playwright 参数中取出 --project 的值（支持 --project=name 与 --project name）；没有则输出空串
e2e_project_arg() {
  local arg prev=""
  for arg in "$@"; do
    case "$arg" in
      --project=*)
        printf '%s' "${arg#--project=}"
        return
        ;;
    esac
    if [ "$prev" = "--project" ]; then
      printf '%s' "$arg"
      return
    fi
    prev="$arg"
  done
}

e2e_run() {
  local project evidence_env=()
  project="$(e2e_project_arg "$@")"
  if [ -z "$project" ]; then
    # 默认只跑 chromium，保持门禁的耗时与行为不变
    set -- --project=chromium "$@"
    project=chromium
  fi
  # 截图文件名不含引擎名：非 chromium 的截图写到未入库的目录，避免覆盖已入库的 Chromium 证据；
  # 非默认环境下默认写到 evidence-${QY_ENV_NAME}，避免污染已跟踪截图目录；
  # 调用方显式设置 E2E_EVIDENCE_DIR 时以其为准
  if [ -z "${E2E_EVIDENCE_DIR:-}" ]; then
    if [ "$QY_ENV_NAME" != "default" ]; then
      if [ "$project" = chromium ]; then
        evidence_env=(-e "E2E_EVIDENCE_DIR=/workspace/e2e/test-results/evidence-${QY_ENV_NAME}")
      else
        evidence_env=(-e "E2E_EVIDENCE_DIR=/workspace/e2e/test-results/evidence-${QY_ENV_NAME}-${project}")
      fi
    elif [ "$project" != chromium ]; then
      evidence_env=(-e "E2E_EVIDENCE_DIR=/workspace/e2e/test-results/evidence-${project}")
    fi
  fi
  e2e_prepare
  "${E2E[@]}" run --rm -T ${evidence_env[@]+"${evidence_env[@]}"} e2e npx playwright test tests/ticket-flow.spec.ts "$@"
}

# 三个引擎依次串行运行同一组用例；全部跑完后，任一引擎失败即整体失败
e2e_cross() {
  local project failed=""
  for project in chromium firefox webkit; do
    log "== E2E：$project =="
    e2e_run --project="$project" "$@" || failed+=" $project"
  done
  [ -z "$failed" ] || die "e2e:cross 失败的引擎：$failed"
  log "e2e:cross 三个引擎全部通过"
}

crash_test() {
  local phases="cd /workspace/backend && pnpm exec tsx test/acceptance/recovery-phases.ts"
  local out ticket started_at with_browser=false observer_pid="" observer_status=0
  local signal_rel="e2e/observer"
  if [ "$QY_ENV_NAME" != "default" ]; then
    signal_rel="e2e/test-results/observer-${QY_ENV_NAME}"
  fi
  local signal_dir="$ROOT/${signal_rel}"
  [ "${1:-}" = "--with-browser" ] && with_browser=true
  app_built || die "后端尚未构建，先运行 scripts/devenv.sh build"
  "${COMPOSE[@]}" up -d api worker >/dev/null
  in_dev "$phases assert-worker online 30000"

  if $with_browser; then
    e2e_prepare
    rm -rf "$signal_dir" && mkdir -p "$signal_dir"
    log "后台启动浏览器观察用例（日志：${signal_rel}/observer.log）"
    "${E2E[@]}" run --rm -T -e "E2E_SIGNAL_DIR=/workspace/${signal_rel}" e2e \
      npx playwright test tests/worker-restart.spec.ts --project=chromium --output="${signal_rel#e2e/}/artifacts" >"$signal_dir/observer.log" 2>&1 &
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
    [ "$observer_status" -eq 0 ] || die "浏览器观察用例失败（退出码 ${observer_status}）"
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

# worker SIGTERM 实验（计划 003 U12，KTD13）：宿主负责发信号、停止与启动 worker，dev 容器内的阶段脚本负责业务操作与断言
SIGTERM_PHASES="cd /workspace/backend && pnpm exec tsx test/acceptance/sigterm-phases.ts"

# 恢复 worker 的重启策略并确保它在运行，复位模拟云模式与开通队列（幂等）
sigterm_restore() {
  local cid status=0
  cid="$(worker_container)"
  if [ -n "$cid" ]; then
    docker update --restart=unless-stopped "$cid" >/dev/null || status=1
    if [ "$(docker inspect -f '{{.State.Running}}' "$cid")" != "true" ]; then "${COMPOSE[@]}" start worker >/dev/null || status=1; fi
  fi
  in_dev "$SIGTERM_PHASES reset" || {
    log "模拟云模式或开通队列复位失败，请运行 scripts/devenv.sh sigterm-test reset"
    status=1
  }
  return "$status"
}

sigterm_cleanup() {
  local status=$?
  trap - EXIT INT TERM
  sigterm_restore || status=1
  exit "$status"
}

# 等 worker 容器停止，最多 $2 秒；输出从 $3（毫秒时间戳）起算的耗时，超时返回非零
sigterm_wait_stopped() {
  local cid="$1" limit="$2" since="$3"
  for _ in $(seq 1 $((limit * 2))); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$cid")" = "false" ]; then
      echo $(($(now_ms) - since))
      return 0
    fi
    sleep 0.5
  done
  return 1
}

# 从阶段输出中取出 KEY=VALUE 的值
phase_value() { sed -n "s/^$1=//p" <<<"$2"; }

# 场景一：开通进行中发送 SIGTERM。Nest 执行完关闭钩子后会向自身重发 SIGTERM，进程因信号结束，
# tini 下退出码为 143（128+15）；被强杀才会是 137。断言 30 秒内结束、退出码 143、关闭日志与心跳键删除
sigterm_graceful() {
  local out ticket worker_id cid since started elapsed exit_code shutdown_log
  log "== sigterm-test 场景一：开通进行中发送 SIGTERM =="
  out="$(in_dev "$SIGTERM_PHASES prepare")" || die "prepare 失败：$out"
  printf '%s\n' "$out"
  ticket="$(phase_value TICKET_ID "$out")"
  worker_id="$(phase_value WORKER_ID "$out")"
  cid="$(worker_container)"
  docker update --restart=no "$cid" >/dev/null
  since="$(in_dev 'date -u +%Y-%m-%dT%H:%M:%SZ')"
  started="$(now_ms)"
  docker kill -s TERM "$cid" >/dev/null
  elapsed="$(sigterm_wait_stopped "$cid" 30 "$started")" || die "worker 未在 30 秒内退出"
  exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$cid")"
  log "[obs] SIGTERM 后 ${elapsed}ms 退出，退出码 ${exit_code}（单次观测）"
  [ "$exit_code" = 143 ] || die "期望退出码 143（执行完关闭钩子后因重发的 SIGTERM 结束），实际 ${exit_code}"
  in_dev "$SIGTERM_PHASES assert-heartbeat-gone $worker_id"
  shutdown_log="$(docker logs --since "$since" "$cid" 2>&1 | grep -E 'event=(reconcile\.stopped|attempt\.(failed|succeeded)|retry\.scheduled)' || true)"
  printf '%s\n' "$shutdown_log" | sed 's/^/[sigterm][worker 日志] /'
  grep -q 'event=reconcile.stopped' <<<"$shutdown_log" || die "worker 日志里没有 reconcile.stopped，关闭钩子未执行完"
  log "worker 已重新启动：$(start_worker)"
  in_dev "$SIGTERM_PHASES verify graceful $ticket"
}

# 场景二：docker stop -t 1，宽限期不足以等进行中的尝试结束，被强杀（退出码 137）；重新拉起后靠租约过期与对账收敛
sigterm_forced() {
  local out ticket worker_id cid started elapsed exit_code
  log "== sigterm-test 场景二：docker stop -t 1（宽限不足被强杀）后重新拉起 =="
  out="$(in_dev "$SIGTERM_PHASES prepare")" || die "prepare 失败：$out"
  printf '%s\n' "$out"
  ticket="$(phase_value TICKET_ID "$out")"
  worker_id="$(phase_value WORKER_ID "$out")"
  cid="$(worker_container)"
  docker update --restart=no "$cid" >/dev/null
  started="$(now_ms)"
  docker stop -t 1 "$cid" >/dev/null
  elapsed="$(sigterm_wait_stopped "$cid" 30 "$started")" || die "worker 未能停止"
  exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$cid")"
  log "[obs] docker stop -t 1 后 ${elapsed}ms 停止，退出码 ${exit_code}（单次观测）"
  [ "$exit_code" = 137 ] || die "宽限 1 秒不足以等进行中的尝试结束，期望被强杀（退出码 137），实际 ${exit_code}"
  in_dev "$SIGTERM_PHASES observe-heartbeat $worker_id"
  log "worker 已重新启动：$(start_worker)"
  in_dev "$SIGTERM_PHASES verify forced $ticket"
}

sigterm_test() {
  local mode="${1:-all}"
  case "$mode" in
    reset)
      sigterm_restore
      return
      ;;
    graceful | forced | all) ;;
    *) die "未知场景：${mode}（可选 graceful、forced、all、reset）" ;;
  esac
  app_built || die "后端尚未构建，先运行 scripts/devenv.sh build"
  log "若本脚本被强杀（kill -9），请运行 scripts/devenv.sh sigterm-test reset 收尾"
  "${COMPOSE[@]}" up -d api worker >/dev/null
  trap sigterm_cleanup EXIT
  trap 'exit 130' INT TERM
  in_dev "$SIGTERM_PHASES assert-online"
  if [ "$mode" != forced ]; then sigterm_graceful; in_dev "$SIGTERM_PHASES assert-online"; fi
  if [ "$mode" != graceful ]; then sigterm_forced; fi
  log "sigterm-test $mode 全部通过"
}

# Redis 故障注入（计划 002 U2/KTD6）：宿主负责注入与复位故障，dev 容器内的阶段脚本负责业务操作、观测与断言
REDIS_FAULT_PHASES="cd /workspace/backend && pnpm exec tsx test/acceptance/redis-fault-phases.ts"
# 注入 acl 故障前读出的 default 用户规则（含口令哈希），只保存在本进程内存中，不输出
REDIS_ACL_BEFORE=""

now_ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'; }

# 口令经 REDISCLI_AUTH 传入 redis 容器，不出现在 redis-cli 参数与输出中
redis_cli() { "${COMPOSE[@]}" exec -T -e REDISCLI_AUTH="${QY_REDIS_PASSWORD:-qiyegd_dev_redis}" redis redis-cli "$@"; }

redis_default_acl() { redis_cli ACL LIST | tr -d '\r' | grep '^user default ' || true; }

redis_wait_healthy() {
  for _ in $(seq 1 60); do
    [ "$(redis_cli PING 2>/dev/null | tr -d '\r')" = "PONG" ] && return 0
    sleep 0.5
  done
  return 1
}

# 把 default 用户还原为注入前读出的完整规则：先撤销 -@scripting，仍不一致时按原规则整体重设，最后逐字比对
redis_acl_restore() {
  [ -n "$REDIS_ACL_BEFORE" ] || return 0
  local current
  current="$(redis_default_acl)"
  if [ "$current" != "$REDIS_ACL_BEFORE" ]; then
    redis_cli ACL SETUSER default +@scripting >/dev/null
    current="$(redis_default_acl)"
  fi
  if [ "$current" != "$REDIS_ACL_BEFORE" ]; then
    local rules="${REDIS_ACL_BEFORE#user default }"
    # shellcheck disable=SC2086 # 规则需要按空格拆成多个参数
    redis_cli ACL SETUSER default reset $rules >/dev/null
    current="$(redis_default_acl)"
  fi
  if [ "$current" != "$REDIS_ACL_BEFORE" ]; then
    log "ACL 复位后与注入前不一致，请手动检查 default 用户"
    return 1
  fi
  REDIS_ACL_BEFORE=""
  log "ACL 已复位：default 用户规则与注入前逐字一致"
}

redis_fault_inject() {
  case "$1" in
    stop) "${COMPOSE[@]}" stop redis >/dev/null ;;
    pause) "${COMPOSE[@]}" pause redis >/dev/null ;;
    acl)
      REDIS_ACL_BEFORE="$(redis_default_acl)"
      [ -n "$REDIS_ACL_BEFORE" ] || die "读不到 default 用户的 ACL 规则"
      redis_cli ACL SETUSER default -@scripting >/dev/null
      ;;
  esac
}

redis_fault_recover() {
  case "$1" in
    stop) "${COMPOSE[@]}" start redis >/dev/null ;;
    pause) "${COMPOSE[@]}" unpause redis >/dev/null ;;
    acl) redis_acl_restore ;;
  esac
  redis_wait_healthy || die "Redis 未能在 30 秒内恢复"
}

redis_paused() {
  local cid
  cid="$("${COMPOSE[@]}" ps -aq redis)"
  [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Paused}}' "$cid")" = "true" ]
}

# 退出时（含失败与中断）复位：恢复 Redis、还原 ACL、复位模拟云模式与开通队列
redis_fault_cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if redis_paused; then "${COMPOSE[@]}" unpause redis >/dev/null || true; fi
  "${COMPOSE[@]}" start redis >/dev/null 2>&1 || true
  if ! redis_wait_healthy; then
    log "Redis 未恢复，请手动执行：DOCKER_CONTEXT=${DOCKER_CONTEXT} docker compose -p ${QY_COMPOSE_PROJECT} unpause redis 或 start redis"
    exit 1
  fi
  redis_acl_restore || status=1
  in_dev "$REDIS_FAULT_PHASES reset" || {
    log "模拟云模式或开通队列复位失败，请手动执行：scripts/devenv.sh redis-fault-test reset"
    status=1
  }
  exit "$status"
}

# 脚本被强杀后的手动复位：注入前的规则已丢失，只能撤销本脚本加的 -@scripting
redis_fault_reset() {
  if redis_paused; then "${COMPOSE[@]}" unpause redis >/dev/null; fi
  "${COMPOSE[@]}" start redis >/dev/null
  redis_wait_healthy || die "Redis 未能在 30 秒内恢复"
  redis_cli ACL SETUSER default +@scripting >/dev/null
  log "default 用户当前规则：$(redis_default_acl | sed -E 's/#[0-9a-f]+/#<口令哈希>/g')"
  in_dev "$REDIS_FAULT_PHASES reset"
}

service_restart_counts() {
  local svc cid out=""
  for svc in api worker; do
    cid="$("${COMPOSE[@]}" ps -q "$svc")"
    [ -n "$cid" ] || die "$svc 容器未在运行"
    out+="$svc 重启 $(docker inspect -f '{{.RestartCount}}' "$cid") 次、启动于 $(docker inspect -f '{{.State.StartedAt}}' "$cid")；"
  done
  printf '%s' "$out"
}

redis_fault_round() {
  local mode="$1" before after fault_at recovered_at
  log "== Redis 故障注入：$mode =="
  in_dev "$REDIS_FAULT_PHASES assert-online"
  before="$(service_restart_counts)"
  in_dev "$REDIS_FAULT_PHASES prepare $mode"
  redis_fault_inject "$mode"
  fault_at="$(now_ms)"
  log "已注入故障：$mode"
  in_dev "$REDIS_FAULT_PHASES act $mode"
  # stop / pause 下保持故障，覆盖对账候选达到最小年龄后的至少一个对账周期，观察行锁持有情况
  if [ "$mode" != acl ]; then in_dev "$REDIS_FAULT_PHASES sample-locks 30000"; fi
  redis_fault_recover "$mode"
  recovered_at="$(now_ms)"
  log "[obs] 故障持续 $((recovered_at - fault_at))ms 后已复位（单次观测）"
  in_dev "$REDIS_FAULT_PHASES verify $mode"
  after="$(service_restart_counts)"
  [ "$before" = "$after" ] || die "故障期间 api 或 worker 发生了重启：$before → $after"
  log "[obs] api 与 worker 未重启：$after"
  log "Redis 故障注入 $mode 通过"
}

container_health() { docker inspect -f '{{.State.Health.Status}}' "$1"; }

# 从宿主机请求就绪接口：输出“HTTP 状态 用时秒数”，连不上时为“000 5”
readyz_probe() { curl -s -o /dev/null -m 5 -w '%{http_code} %{time_total}' "http://127.0.0.1:${QY_API_PORT:-7001}/api/readyz" || printf '000 5'; }

# 等 api 与 worker 都显示 healthy，最多 $1 秒
wait_both_healthy() {
  local api="$1" worker="$2" limit="$3" a w
  for _ in $(seq 1 "$limit"); do
    a="$(container_health "$api")"
    w="$(container_health "$worker")"
    [ "$a" = healthy ] && [ "$w" = healthy ] && return 0
    sleep 1
  done
  log "等待超时：api=${a}，worker=${w}"
  return 1
}

# health 模式（计划 003 U12，KTD12）：挂起 Redis 60 秒，从宿主机观察 /api/readyz 与两个容器的健康状态，恢复后再观察。
# 判定：挂起后首次就绪检查 3 秒内返回 503；api 约 30 秒内 unhealthy（3 次失败，留 5 秒余量按 35 秒判）；
# worker 50 秒内 unhealthy（心跳文件 30 秒未更新加两个检查周期，再留余量）；恢复后三者都在 30 秒内转回正常
redis_fault_health() {
  local api worker before after t0 t1 now code secs a w api_down="" worker_down="" ready_up="" api_up="" worker_up=""
  api="$("${COMPOSE[@]}" ps -q api)"
  worker="$(worker_container)"
  log "== Redis 故障注入：health（挂起 60 秒，观察就绪接口与容器健康状态） =="
  wait_both_healthy "$api" "$worker" 90 || die "注入前 api 与 worker 应都为 healthy"
  before="$(service_restart_counts)"
  redis_fault_inject pause
  t0="$(now_ms)"
  log "已挂起 Redis"
  read -r code secs <<<"$(readyz_probe)"
  log "[obs] 挂起后首次 /api/readyz：HTTP ${code}，用时 ${secs}s（单次观测）"
  [ "$code" = 503 ] || die "挂起后 /api/readyz 应返回 503，实际 HTTP ${code}"
  awk "BEGIN { exit !(${secs} < 3) }" || die "挂起后 /api/readyz 应在 3 秒内答复，实际 ${secs}s"
  while :; do
    now="$(now_ms)"
    [ $((now - t0)) -ge 60000 ] && break
    a="$(container_health "$api")"
    w="$(container_health "$worker")"
    [ -z "$api_down" ] && [ "$a" = unhealthy ] && api_down=$((now - t0))
    [ -z "$worker_down" ] && [ "$w" = unhealthy ] && worker_down=$((now - t0))
    sleep 1
  done
  log "[obs] 挂起后 api 在 ${api_down:-未出现} ms、worker 在 ${worker_down:-未出现} ms 显示 unhealthy（轮询间隔 1 秒，单次观测）"
  [ -n "$api_down" ] && [ "$api_down" -le 35000 ] || die "api 应在约 30 秒内显示 unhealthy，实际 ${api_down:-未出现}"
  [ -n "$worker_down" ] && [ "$worker_down" -le 50000 ] || die "worker 应在 50 秒内显示 unhealthy，实际 ${worker_down:-未出现}"
  redis_fault_recover pause
  t1="$(now_ms)"
  log "已恢复 Redis（挂起共 $((t1 - t0))ms）"
  while :; do
    now="$(now_ms)"
    [ -n "$ready_up" ] && [ -n "$api_up" ] && [ -n "$worker_up" ] && break
    [ $((now - t1)) -ge 60000 ] && break
    if [ -z "$ready_up" ]; then
      read -r code secs <<<"$(readyz_probe)"
      [ "$code" = 200 ] && ready_up=$(($(now_ms) - t1))
    fi
    [ -z "$api_up" ] && [ "$(container_health "$api")" = healthy ] && api_up=$((now - t1))
    [ -z "$worker_up" ] && [ "$(container_health "$worker")" = healthy ] && worker_up=$((now - t1))
    sleep 1
  done
  log "[obs] 恢复后 /api/readyz 在 ${ready_up:-未出现} ms 返回 200，api 在 ${api_up:-未出现} ms、worker 在 ${worker_up:-未出现} ms 转回 healthy（单次观测）"
  for value in "$ready_up" "$api_up" "$worker_up"; do
    [ -n "$value" ] && [ "$value" -le 30000 ] || die "恢复后就绪接口与两个容器都应在 30 秒内转回正常"
  done
  after="$(service_restart_counts)"
  [ "$before" = "$after" ] || die "故障期间 api 或 worker 发生了重启：$before → $after"
  log "[obs] api 与 worker 未重启：$after"
  log "Redis 故障注入 health 通过"
}

redis_fault_test() {
  local mode="${1:-all}" m
  app_built || die "后端尚未构建，先运行 scripts/devenv.sh build"
  case "$mode" in
    reset)
      redis_fault_reset
      return
      ;;
    stop | pause | acl | all | health) ;;
    *) die "未知故障模式：${mode}（可选 stop、pause、acl、all、health、reset）" ;;
  esac
  log "若本脚本被强杀（kill -9），请运行 scripts/devenv.sh redis-fault-test reset 手动复位"
  "${COMPOSE[@]}" up -d api worker >/dev/null
  trap redis_fault_cleanup EXIT
  trap 'exit 130' INT TERM
  if [ "$mode" = all ]; then
    for m in stop pause acl; do redis_fault_round "$m"; done
  elif [ "$mode" = health ]; then
    redis_fault_health
  else
    redis_fault_round "$mode"
  fi
  log "redis-fault-test $mode 全部通过"
}

# 多 worker 副本验证（计划 002 U8/KTD8）：宿主负责扩缩副本与 kill -9，dev 容器内的阶段脚本负责业务操作与断言。
# 不复用单副本假设的 worker_container / stop_worker_hard
MULTI_WORKER_PHASES="cd /workspace/backend && pnpm exec tsx test/acceptance/multi-worker-phases.ts"
# kill 组里在后台运行的 prepare 阶段：进程号与它的输出文件（宿主机临时文件）
MULTI_WORKER_PREP_PID=""
MULTI_WORKER_PREP_OUT=""

running_worker_ids() { "${COMPOSE[@]}" ps -q worker; }

scale_workers() { "${COMPOSE[@]}" up -d --no-recreate --scale "worker=$1" worker >/dev/null; }

# 退出时（含失败与中断）收尾：只留一个运行中的 worker，所有 worker 容器恢复重启策略，模拟云模式与队列复位
multi_worker_cleanup() {
  local status=$? cid
  trap - EXIT INT TERM
  if [ -n "$MULTI_WORKER_PREP_PID" ]; then kill "$MULTI_WORKER_PREP_PID" 2>/dev/null || true; fi
  if [ -n "$MULTI_WORKER_PREP_OUT" ]; then rm -f "$MULTI_WORKER_PREP_OUT"; fi
  # 先移除已停止的副本，否则缩容时 compose 可能保留它而移除运行中的那个
  for cid in $("${COMPOSE[@]}" ps -aq --status exited worker 2>/dev/null); do docker rm -f "$cid" >/dev/null || true; done
  scale_workers 1 || status=1
  for cid in $("${COMPOSE[@]}" ps -aq worker); do docker update --restart=unless-stopped "$cid" >/dev/null || status=1; done
  if [ "$(running_worker_ids | wc -l | tr -d ' ')" != 1 ]; then
    log "收尾后运行中的 worker 不是恰好 1 个，请运行 scripts/devenv.sh ps 检查"
    status=1
  fi
  in_dev "$MULTI_WORKER_PHASES reset" || {
    log "模拟云模式或队列复位失败，请在后台“参数配置”中把模拟云模式改回 success，并重启 api 与 worker"
    status=1
  }
  exit "$status"
}

# 把各副本自 $1（RFC3339）以来的日志加上主机名前缀写进 dev 容器，供 verify control 核对租约竞争的跳过记录
multi_worker_collect_logs() {
  local cid host
  for cid in $(running_worker_ids); do
    host="$(docker inspect -f '{{.Config.Hostname}}' "$cid")"
    docker logs --since "$1" "$cid" 2>&1 | sed "s/^/${host} /"
  done | "${COMPOSE[@]}" exec -T dev sh -c 'cat > /tmp/multi-worker-worker.log'
}

multi_worker_control() {
  local since
  log "== 多副本对照组：任务丢失、租约竞争、并发审批三个子场景，不杀进程 =="
  # 用容器内的时钟取起点：宿主机与虚拟机的时钟可能有偏差
  since="$(in_dev 'date -u +%Y-%m-%dT%H:%M:%SZ')"
  in_dev "$MULTI_WORKER_PHASES prepare control"
  multi_worker_collect_logs "$since"
  in_dev "$MULTI_WORKER_PHASES verify control"
}

# 后台 prepare 阶段已经输出的被杀副本主机名（还没输出时为空）
multi_worker_kill_host() { awk -F= '/^KILL_HOST=/ { print $2; exit }' "$MULTI_WORKER_PREP_OUT"; }

multi_worker_kill_round() {
  local round="$1" attempt kill_host cid target rc delay phase
  # 两个副本共 8 个执行槽，timeout 模式下每次首次尝试约 5 秒，20 张工单分三批开始。
  # 三轮的 kill 依次落在三批上（审批完成后的毫秒数），第四轮起循环
  case $(((round - 1) % 3)) in
    0) delay=0 phase="第一批首次尝试执行中，其余排队" ;;
    1) delay=5500 phase="第二批首次尝试执行中，第一批在退避等待" ;;
    *) delay=10500 phase="第三批首次尝试执行中，第一批已开通、第二批在退避等待" ;;
  esac
  for attempt in 1 2 3; do
    log "== 多副本 kill 组第 $round 轮（第 $attempt 次尝试）：审批后约 ${delay}ms 选定副本，预期落在${phase} =="
    scale_workers 2
    in_dev "$MULTI_WORKER_PHASES assert-worker-count 2"

    # prepare 输出 KILL_HOST 之后原地等待 kill 标记，期间模拟云保持 timeout 模式；这里一拿到主机名就动手
    : >"$MULTI_WORKER_PREP_OUT"
    in_dev "$MULTI_WORKER_PHASES prepare kill $delay" >"$MULTI_WORKER_PREP_OUT" 2>&1 &
    MULTI_WORKER_PREP_PID=$!
    kill_host="$(multi_worker_kill_host)"
    while [ -z "$kill_host" ] && kill -0 "$MULTI_WORKER_PREP_PID" 2>/dev/null; do
      sleep 0.2
      kill_host="$(multi_worker_kill_host)"
    done
    # 进程可能在上一次读取之后才写出主机名并退出，退出后再读一次；仍然为空就是 prepare 自己失败了
    [ -n "$kill_host" ] || kill_host="$(multi_worker_kill_host)"
    if [ -z "$kill_host" ]; then
      rc=0
      wait "$MULTI_WORKER_PREP_PID" || rc=$?
      MULTI_WORKER_PREP_PID=""
      cat "$MULTI_WORKER_PREP_OUT"
      die "prepare kill 没有给出要杀的副本（退出码 ${rc}）"
    fi

    target=""
    for cid in $(running_worker_ids); do
      if [ "$(docker inspect -f '{{.Config.Hostname}}' "$cid")" = "$kill_host" ]; then target="$cid"; fi
    done
    [ -n "$target" ] || die "找不到主机名为 $kill_host 的 worker 副本"
    docker update --restart=no "$target" >/dev/null
    docker exec "$target" sh -c 'kill -9 $(pgrep -f "node dist/worker.js")' || true
    "${COMPOSE[@]}" exec -T dev touch /tmp/multi-worker.killed
    rc=0
    wait "$MULTI_WORKER_PREP_PID" || rc=$?
    MULTI_WORKER_PREP_PID=""
    cat "$MULTI_WORKER_PREP_OUT"
    log "已对副本 $kill_host 执行 kill -9（自动重启已关闭）"

    if [ "$rc" -eq 0 ]; then
      in_dev "$MULTI_WORKER_PHASES verify kill $kill_host"
      docker rm -f "$target" >/dev/null
      log "kill 组第 $round 轮通过"
      return 0
    fi
    [ "$rc" -eq 3 ] || die "prepare kill 失败（退出码 ${rc}）"
    # 作废：杀到的副本没有遗留执行中的尝试，或超出了 timeout 模式的时间预算。这一次不计入通过，等它收敛后重来
    log "本次实验作废，等这一批工单收敛后重来"
    in_dev "$MULTI_WORKER_PHASES verify void"
    docker rm -f "$target" >/dev/null
  done
  die "kill 组第 $round 轮连续 3 次实验都作废"
}

multi_worker_test() {
  local rounds="${1:-3}" round
  app_built || die "后端尚未构建，先运行 scripts/devenv.sh build"
  # reset：只做收尾（恢复单副本与重启策略，复位模拟云与队列），供本脚本被强杀之后手动调用
  if [ "$rounds" = reset ]; then multi_worker_cleanup; fi
  case "$rounds" in
    '' | *[!0-9]*) die "用法：scripts/devenv.sh multi-worker-test [kill 组轮数|reset]" ;;
  esac
  log "若本脚本被强杀（kill -9），请运行 scripts/devenv.sh multi-worker-test reset 收尾"
  "${COMPOSE[@]}" up -d api >/dev/null
  trap multi_worker_cleanup EXIT
  trap 'exit 130' INT TERM
  MULTI_WORKER_PREP_OUT="$(mktemp "${TMPDIR:-/tmp}/${QY_COMPOSE_PROJECT}-multi-worker.XXXXXX")"
  scale_workers 2
  in_dev "$MULTI_WORKER_PHASES assert-worker-count 2"
  multi_worker_control
  for round in $(seq 1 "$rounds"); do multi_worker_kill_round "$round"; done
  log "multi-worker-test 全部通过：对照组 1 轮，kill 组 $rounds 轮"
}

usage() {
  cat <<'EOF'
用法：scripts/devenv.sh <子命令>

环境
  setup         一键初始化：启动 VM 与基础服务 → 安装依赖 → 生成 env → 构建 → 迁移 → 演示数据 → 启动应用
  vm            启动本项目的 colima 虚拟机；不存在时按 4 核、6GiB 内存、40GiB 磁盘创建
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
  redis-fault-test [stop|pause|acl|all|health|reset]
                Redis 停机 / 挂起 / 撤销脚本权限的故障注入（默认 all，退出前自动复位）；stop 与 pause 另断言故障期间
                已注销的令牌拿不到成功响应；health 挂起 Redis 60 秒，观察 /api/readyz 与 api、worker 的容器健康状态
                及恢复（不在 all 中）；reset 用于脚本被强杀后的手动复位
  sigterm-test [graceful|forced|all|reset]
                开通进行中停止 worker：graceful 发送 SIGTERM，宽限期内完成关闭钩子；forced 用 docker stop -t 1
                （宽限不足被强杀）后重新拉起，靠租约过期与对账收敛（默认 all，退出前自动复位）
  multi-worker-test [轮数|reset]
                两个 worker 副本并存时的验证：对照组（任务丢失、租约竞争、并发审批），kill 组（默认 3 轮，依次落在三批任务上）
                kill -9 持有执行中尝试的副本；没杀到执行中的尝试或超出时间上限时该次作废重来；退出前恢复为单副本；
                reset 用于脚本被强杀后的手动收尾
  e2e [参数]    浏览器 E2E（Playwright 容器，参数透传给 playwright test）；不带 --project 时只跑 chromium
  e2e:cross [参数]
                依次在 chromium、firefox、webkit 上串行运行同一组 E2E；非 chromium 的截图写到 e2e/test-results/evidence-<引擎>
  fe:check      前端类型检查 + 项目自有目录 lint + 单测 + 构建（scripts/checks/fe-check.sh，与 CI 共用）
  lint          后端项目自有目录 lint，以及前后端全量 lint 与基线比较（scripts/checks/，与 CI 共用）
  audit         前后端依赖漏洞检查：只拦截高危与严重，与 scripts/checks/baselines/ 中的基线比较（需联网）

演示
  demo [--reset]  用真实 API 生成状态各异的演示工单（--reset 先清空工单数据）

环境变量（可选）
  QY_ENV_NAME         环境标识符（主仓库默认 default；git worktree 必须显式指定非 default 值）
  QY_COMPOSE_PROJECT  Compose 项目名（默认按 QY_ENV_NAME 派生：default->qiyegd，否则 qiyegd-<env>）
  QY_MYSQL_PORT       MySQL 宿主机绑定端口（默认 13307）
  QY_REDIS_PORT       Redis 宿主机绑定端口（默认 16379）
  QY_API_PORT         API 宿主机绑定端口（默认 7001）
  QY_WEB_PORT         Web 宿主机绑定端口（默认 8088）
  QY_DYNAMIC_PORTS    设为 1 时自动探测空闲端口并写入 .devenv.env
  QY_DB_DATABASE      MySQL 库名（默认 qiyegd）
  QY_COLIMA_PROFILE   colima profile 名，默认 qiyegd
  QY_VM_CPU、QY_VM_MEMORY、QY_VM_DISK
                      首次创建虚拟机时的核数、内存（GiB）、磁盘（GiB），默认 4、6、40；已存在的虚拟机不受影响
EOF
}

cmd="${1:-help}"
[ $# -gt 0 ] && shift

if [ "$cmd" != "help" ] && [ "$cmd" != "-h" ] && [ "$cmd" != "--help" ]; then
  load_devenv_env
  PROFILE="${QY_COLIMA_PROFILE:-qiyegd}"
  # 始终指向本项目的虚拟机，不沿用调用方环境里的 DOCKER_CONTEXT，避免误操作别的 docker 环境
  export DOCKER_CONTEXT="colima-${PROFILE}"
  VM_CPU="${QY_VM_CPU:-4}"
  VM_MEMORY="${QY_VM_MEMORY:-6}"
  VM_DISK="${QY_VM_DISK:-40}"
  init_isolation
  if [ "$QY_ENV_NAME" = "production" ]; then
    case "$cmd" in
      demo | crash-test | redis-fault-test | sigterm-test | multi-worker-test)
        die "QY_ENV_NAME=production 时禁止执行 ${cmd}"
        ;;
    esac
  fi
  COMPOSE=(docker compose -p "$QY_COMPOSE_PROJECT" -f "$ROOT/docker-compose.yml")
  E2E=(docker compose -p "$QY_COMPOSE_PROJECT" -f "$ROOT/docker-compose.yml" --profile e2e)
  if [ "$cmd" != "vm" ]; then
    check_project_working_dir
  fi
fi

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
    log "完成（环境 ${QY_ENV_NAME}，项目 ${QY_COMPOSE_PROJECT}）：前端 http://127.0.0.1:${QY_WEB_PORT:-8088} ，API http://127.0.0.1:${QY_API_PORT:-7001}/api ，Swagger http://127.0.0.1:${QY_API_PORT:-7001}/api-docs"
    ;;
  test) in_dev "cd /workspace/backend && pnpm test" ;;
  test:int) in_dev "cd /workspace/backend && pnpm test:integration" ;;
  # 上游前端 lint 基线本身不为零（未改动的上游文件），这里只对本次新增/修改的前端文件做 lint
  fe:check) in_dev "bash /workspace/scripts/checks/fe-check.sh" ;;
  lint) in_dev "bash /workspace/scripts/checks/be-lint.sh && bash /workspace/scripts/checks/lint-baseline.sh backend && bash /workspace/scripts/checks/lint-baseline.sh frontend" ;;
  audit) in_dev "status=0; bash /workspace/scripts/checks/audit-baseline.sh backend || status=1; bash /workspace/scripts/checks/audit-baseline.sh frontend || status=1; exit \$status" ;;
  acceptance) in_dev "cd /workspace/backend && pnpm test:acceptance" ;;
  crash-test) crash_test "$@" ;;
  redis-fault-test) redis_fault_test "$@" ;;
  sigterm-test) sigterm_test "$@" ;;
  multi-worker-test) multi_worker_test "$@" ;;
  e2e) e2e_run "$@" ;;
  e2e:cross) e2e_cross "$@" ;;
  demo) in_dev "cd /workspace/backend && NODE_ENV=development pnpm demo:flow $*" ;;
  help | -h | --help) usage ;;
  *)
    usage
    die "未知子命令：${cmd}"
    ;;
esac
