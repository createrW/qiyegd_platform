#!/usr/bin/env bash
# 企业资源申请与工单中台 —— 生产/演示环境部署、迁移回滚与备份恢复脚本
#
# 用法：
#   scripts/deploy.sh --project <name> --env <demo|prod> [--env-file <path>] <subcommand> [options]
#
# 子命令：
#   up                                  校验配置与端口后构建并启动服务
#   down [--volumes]                    停止并清理当前项目容器（默认保留数据卷）
#   ps                                  查看当前项目容器状态
#   migrate                             执行一次性 TypeORM migration:run
#   rollback --confirm-rollback         回退最近一次迁移（需显式确认）
#   backup                              备份 MySQL（mysqldump+gzip+sha256）与 Redis 快照至 .artifacts/backups/<project>/<timestamp>/
#   restore --backup-dir <dir>          校验 SHA-256 后恢复 MySQL，并核对核心表行数与 migrations 版本
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="$ROOT/deploy/docker-compose.prod.yml"
PROFILE="${QY_COLIMA_PROFILE:-qiyegd}"

PROJECT=""
DEPLOY_ENV=""
ENV_FILE=""
SUBCOMMAND=""
CONFIRM_ROLLBACK=0
BACKUP_DIR=""
RESTORE_REDIS=0
DOWN_VOLUMES=0

log() { printf '\033[36m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[deploy]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31m[deploy]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法：
  scripts/deploy.sh --project <name> --env <demo|prod> [--env-file <path>] <subcommand> [options]

必选参数：
  --project <name>        Compose 项目名（禁止使用保留名：qiyegd、qiyegd-int、audit-*、default）
  --env <demo|prod>       部署环境类型（demo 或 prod）

可选参数：
  --env-file <path>       环境变量文件路径（默认 <repo>/deploy/.env.<env>）
  --confirm-rollback      仅 rollback 子命令使用，显式确认执行 migration:revert
  --backup-dir <path>     仅 restore 子命令使用，指定备份目录路径
  --restore-redis         仅 restore 子命令使用，同时恢复备份目录中的 Redis 快照（会短暂重启 redis/api/worker）
  --volumes               仅 down 子命令使用，连同命名卷一并清理
  -h, --help              显示帮助

子命令：
  up | down | ps | migrate | rollback | backup | restore
EOF
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --project)
        [ $# -ge 2 ] || die "--project 缺少参数值"
        PROJECT="$2"
        shift 2
        ;;
      --project=*)
        PROJECT="${1#--project=}"
        shift
        ;;
      --env)
        [ $# -ge 2 ] || die "--env 缺少参数值"
        DEPLOY_ENV="$2"
        shift 2
        ;;
      --env=*)
        DEPLOY_ENV="${1#--env=}"
        shift
        ;;
      --env-file)
        [ $# -ge 2 ] || die "--env-file 缺少参数值"
        ENV_FILE="$2"
        shift 2
        ;;
      --env-file=*)
        ENV_FILE="${1#--env-file=}"
        shift
        ;;
      --confirm-rollback)
        CONFIRM_ROLLBACK=1
        shift
        ;;
      --backup-dir)
        [ $# -ge 2 ] || die "--backup-dir 缺少参数值"
        BACKUP_DIR="$2"
        shift 2
        ;;
      --backup-dir=*)
        BACKUP_DIR="${1#--backup-dir=}"
        shift
        ;;
      --restore-redis)
        RESTORE_REDIS=1
        shift
        ;;
      --volumes)
        DOWN_VOLUMES=1
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      up | down | ps | migrate | rollback | backup | restore)
        [ -z "$SUBCOMMAND" ] || die "重复的子命令：${1}"
        SUBCOMMAND="$1"
        shift
        ;;
      *)
        die "未知参数或子命令：${1}（运行 --help 查看用法）"
        ;;
    esac
  done

  [ -n "$PROJECT" ] || die "必须指定 --project <name>"
  [ -n "$DEPLOY_ENV" ] || die "必须指定 --env <demo|prod>"
  [ -n "$SUBCOMMAND" ] || die "必须指定子命令：up | down | ps | migrate | rollback | backup | restore"

  case "$DEPLOY_ENV" in
    demo | prod) ;;
    *) die "--env 仅支持 demo 或 prod，当前为：${DEPLOY_ENV}" ;;
  esac

  case "$PROJECT" in
    *[!A-Za-z0-9_-]* | '')
      die "非法的 --project 名称：${PROJECT}（仅允许字母、数字、下划线与连字符）"
      ;;
  esac

  # 严格拒绝开发栈、集成栈与审计栈保留项目名
  case "$PROJECT" in
    qiyegd | qiyegd-int | default | audit-*)
      die "禁止使用保留项目名 ${PROJECT}（会碰撞运行中的开发/集成/审计栈）"
      ;;
  esac

  if [ -z "$ENV_FILE" ]; then
    ENV_FILE="$ROOT/deploy/.env.${DEPLOY_ENV}"
  elif [ "${ENV_FILE#/}" = "$ENV_FILE" ]; then
    ENV_FILE="$ROOT/$ENV_FILE"
  fi
  [ -f "$ENV_FILE" ] || die "找不到环境文件：${ENV_FILE}（可参考 deploy/.env.prod.example 创建）"
  [ -f "$COMPOSE_FILE" ] || die "找不到生产编排文件：${COMPOSE_FILE}"
}

resolve_docker_context() {
  if [ -n "${DOCKER_CONTEXT:-}" ]; then
    return 0
  fi
  if command -v colima >/dev/null 2>&1 && docker context inspect "colima-${PROFILE}" >/dev/null 2>&1; then
    export DOCKER_CONTEXT="colima-${PROFILE}"
  fi
}

load_env_file_vars() {
  local line key val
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
  done <"$ENV_FILE"
}

is_placeholder() {
  case "$1" in
    '' | *'<REPLACE_WITH_'* ) return 0 ;;
    *) return 1 ;;
  esac
}

validate_env_config() {
  is_placeholder "${JWT_SECRET:-}" && die "JWT_SECRET 未设置或仍为占位符"
  is_placeholder "${REFRESH_TOKEN_SECRET:-}" && die "REFRESH_TOKEN_SECRET 未设置或仍为占位符"
  is_placeholder "${DB_PASSWORD:-}" && die "DB_PASSWORD 未设置或仍为占位符"
  is_placeholder "${REDIS_PASSWORD:-}" && die "REDIS_PASSWORD 未设置或仍为占位符"

  if [ "${#JWT_SECRET}" -lt 32 ] || [ "${#REFRESH_TOKEN_SECRET}" -lt 32 ]; then
    die "JWT_SECRET 与 REFRESH_TOKEN_SECRET 长度均不得少于 32 字符"
  fi

  if [ "$DEPLOY_ENV" = "prod" ]; then
    case "$(printf '%s' "${MOCK_CLOUD_ENABLED:-false}" | tr '[:upper:]' '[:lower:]')" in
      true | 1) die "prod 环境禁止开启 MOCK_CLOUD_ENABLED=true" ;;
    esac
    case "$(printf '%s' "${SWAGGER_ENABLE:-false}" | tr '[:upper:]' '[:lower:]')" in
      true | 1) die "prod 环境禁止开启 SWAGGER_ENABLE=true" ;;
    esac
    case "$(printf '%s' "${IS_DEMO:-false}" | tr '[:upper:]' '[:lower:]')" in
      true | 1) die "prod 环境禁止开启 IS_DEMO=true" ;;
    esac
    case "$(printf '%s' "${DEMO_MODE:-false}" | tr '[:upper:]' '[:lower:]')" in
      true | 1) die "prod 环境禁止开启 DEMO_MODE=true" ;;
    esac
    if [ "${RES_PROVIDER_DRIVER:-http}" = "http" ]; then
      is_placeholder "${RES_PROVIDER_BASE_URL:-}" && die "prod 环境 RES_PROVIDER_DRIVER=http 时必须设置有效的 RES_PROVIDER_BASE_URL"
      if is_placeholder "${RES_PROVIDER_TOKEN:-}" && is_placeholder "${RES_PROVIDER_TOKEN_ENC:-}"; then
        die "prod 环境必须提供 RES_PROVIDER_TOKEN 或 RES_PROVIDER_TOKEN_ENC"
      fi
    fi
  fi
}

check_project_working_dir() {
  docker info >/dev/null 2>&1 || return 0
  local cids cid wd expected_dir
  expected_dir="$ROOT/deploy"
  cids="$(docker ps -aq --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null || true)"
  [ -n "$cids" ] || return 0
  for cid in $cids; do
    wd="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid" 2>/dev/null || true)"
    if [ -n "$wd" ] && [ "$wd" != "$expected_dir" ] && [ "$wd" != "$ROOT" ]; then
      die "Compose 项目 ${PROJECT} 已有容器属于目录 ${wd}，与当前工作区 ${expected_dir} 不符，拒绝操作"
    fi
  done
}

port_busy_reason() {
  local port="$1"
  local name proj ports owned_by_self=0
  if docker info >/dev/null 2>&1; then
    while IFS=$'\t' read -r name proj ports; do
      [ -n "$name" ] || continue
      case ", ${ports}," in
        *":${port}->"* | *" ${port}->"*)
          if [ "$proj" = "$PROJECT" ]; then
            owned_by_self=1
          else
            printf '容器 %s（项目 %s）' "$name" "${proj:-未知}"
            return 1
          fi
          ;;
      esac
    done <<<"$(docker ps --format '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Ports}}' 2>/dev/null || true)"
  fi
  if [ "$owned_by_self" -eq 0 ] && command -v perl >/dev/null 2>&1; then
    if perl -MIO::Socket::INET -e 'my $s=IO::Socket::INET->new(PeerAddr=>"127.0.0.1",PeerPort=>shift,Proto=>"tcp",Timeout=>1); exit($s?0:1)' "$port" 2>/dev/null; then
      printf '宿主机或外部进程（127.0.0.1:%s）' "$port"
      return 1
    fi
  fi
  return 0
}

check_ports_available() {
  local api_port="${QY_PROD_API_PORT:-18001}"
  local web_port="${QY_PROD_WEB_PORT:-18080}"
  local reason
  [ "$api_port" != "$web_port" ] || die "QY_PROD_API_PORT 与 QY_PROD_WEB_PORT 不能相同（${api_port}）"
  if ! reason="$(port_busy_reason "$api_port")"; then
    die "端口 ${api_port}（QY_PROD_API_PORT）已被 ${reason} 占用"
  fi
  if ! reason="$(port_busy_reason "$web_port")"; then
    die "端口 ${web_port}（QY_PROD_WEB_PORT）已被 ${reason} 占用"
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

sha256_verify() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$1"
  else
    shasum -a 256 -c "$1"
  fi
}

compose() {
  docker compose -p "$PROJECT" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

cmd_up() {
  validate_env_config
  check_project_working_dir
  check_ports_available
  compose config -q
  log "构建生产镜像并启动基础依赖（mysql/redis）..."
  compose build
  compose up -d mysql redis
  log "执行幂等数据库迁移，确保核心表结构就绪..."
  compose --profile migrate run --rm migrate
  log "启动项目 ${PROJECT}（env=${DEPLOY_ENV}, api=127.0.0.1:${QY_PROD_API_PORT:-18001}, web=127.0.0.1:${QY_PROD_WEB_PORT:-18080}）"
  compose up -d --no-build
  compose ps
}

cmd_down() {
  check_project_working_dir
  if [ "$DOWN_VOLUMES" -eq 1 ]; then
    warn "停止项目 ${PROJECT} 并移除命名卷"
    compose down -v --remove-orphans
  else
    log "停止项目 ${PROJECT}（保留数据卷）"
    compose down --remove-orphans
  fi
}

cmd_ps() {
  check_project_working_dir
  compose ps
}

cmd_migrate() {
  validate_env_config
  check_project_working_dir
  log "在项目 ${PROJECT} 执行数据库迁移 migration:run"
  compose --profile migrate run --rm migrate
}

cmd_rollback() {
  [ "$CONFIRM_ROLLBACK" -eq 1 ] || die "rollback 属于破坏性操作，必须显式传入 --confirm-rollback 才执行 migration:revert"
  validate_env_config
  check_project_working_dir
  warn "在项目 ${PROJECT} 执行最近一次迁移回退 migration:revert"
  compose --profile migrate run --rm migrate \
    sh -c 'npm_lifecycle_event=typeorm ./node_modules/.bin/typeorm -d ./dist/config/database.config.js migration:revert'
}

cmd_backup() {
  validate_env_config
  check_project_working_dir
  local ts target db_name mysql_cid redis_cid before_save after_save
  db_name="${DB_DATABASE:-qiyegd}"
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  target="$ROOT/.artifacts/backups/${PROJECT}/${ts}"
  mkdir -p "$target/redis"

  mysql_cid="$(compose ps -q mysql)"
  redis_cid="$(compose ps -q redis)"
  [ -n "$mysql_cid" ] || die "mysql 容器未运行，无法备份"
  [ -n "$redis_cid" ] || die "redis 容器未运行，无法备份"

  log "备份 MySQL 数据库 ${db_name} 到 ${target}/mysql.sql.gz"
  compose exec -T -e MYSQL_PWD="$DB_PASSWORD" mysql \
    mysqldump --single-transaction --routines --triggers -u"${DB_USERNAME:-root}" "$db_name" \
    | gzip -c >"$target/mysql.sql.gz"
  [ -s "$target/mysql.sql.gz" ] || die "MySQL 备份文件为空"

  log "触发 Redis BGSAVE 并归档持久化快照"
  before_save="$(compose exec -T -e REDISCLI_AUTH="$REDIS_PASSWORD" redis redis-cli LASTSAVE | tr -d '\r[:space:]')"
  compose exec -T -e REDISCLI_AUTH="$REDIS_PASSWORD" redis redis-cli BGSAVE >/dev/null
  for _ in $(seq 1 60); do
    after_save="$(compose exec -T -e REDISCLI_AUTH="$REDIS_PASSWORD" redis redis-cli LASTSAVE | tr -d '\r[:space:]')"
    if [ "$after_save" != "$before_save" ]; then
      break
    fi
    sleep 0.5
  done
  [ "$after_save" != "$before_save" ] || warn "Redis LASTSAVE 未在 30 秒内变化，仍继续导出当前 /data 快照"

  docker cp "${redis_cid}:/data/." "$target/redis/"
  ls "$target/redis" >/dev/null 2>&1 || die "Redis 快照目录为空"

  (
    cd "$target"
    find . -type f ! -name 'SHA256SUMS' ! -name 'manifest.txt' | sed 's|^\./||' | sort | while IFS= read -r f; do
      sha256_file "$f"
    done >SHA256SUMS
  )

  {
    printf 'project=%s\n' "$PROJECT"
    printf 'env=%s\n' "$DEPLOY_ENV"
    printf 'timestamp_utc=%s\n' "$ts"
    printf 'database=%s\n' "$db_name"
    printf 'git_head=%s\n' "$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  } >"$target/manifest.txt"

  log "备份完成：${target}"
  cat "$target/SHA256SUMS"
}

cmd_restore() {
  validate_env_config
  check_project_working_dir
  [ -n "$BACKUP_DIR" ] || die "restore 必须指定 --backup-dir <dir>"
  if [ "${BACKUP_DIR#/}" = "$BACKUP_DIR" ]; then
    BACKUP_DIR="$ROOT/$BACKUP_DIR"
  fi
  [ -d "$BACKUP_DIR" ] || die "备份目录不存在：${BACKUP_DIR}"
  [ -f "$BACKUP_DIR/SHA256SUMS" ] || die "缺少校验清单：${BACKUP_DIR}/SHA256SUMS"
  [ -f "$BACKUP_DIR/mysql.sql.gz" ] || die "缺少 MySQL 备份包：${BACKUP_DIR}/mysql.sql.gz"

  log "校验备份文件 SHA-256..."
  (cd "$BACKUP_DIR" && sha256_verify SHA256SUMS) || die "SHA-256 校验失败，拒绝恢复"

  local db_name mysql_cid redis_cid
  db_name="${DB_DATABASE:-qiyegd}"
  mysql_cid="$(compose ps -q mysql)"
  [ -n "$mysql_cid" ] || die "mysql 容器未运行，请先启动数据库容器"

  log "恢复 MySQL 数据库 ${db_name}..."
  gzip -dc "$BACKUP_DIR/mysql.sql.gz" | compose exec -T -e MYSQL_PWD="$DB_PASSWORD" mysql \
    mysql -u"${DB_USERNAME:-root}" "$db_name"

  if [ "$RESTORE_REDIS" -eq 1 ] && [ -d "$BACKUP_DIR/redis" ]; then
    redis_cid="$(compose ps -q redis)"
    [ -n "$redis_cid" ] || die "redis 容器未存在，无法恢复 Redis 快照"
    log "恢复 Redis 快照（临时停止 api/worker/redis 以保证持久化文件一致）..."
    compose stop api worker redis >/dev/null
    docker cp "$BACKUP_DIR/redis/." "${redis_cid}:/data/"
    compose start redis >/dev/null
    compose start api worker >/dev/null
  fi

  log "核验核心表行数与最新 migrations 版本："
  compose exec -T -e MYSQL_PWD="$DB_PASSWORD" mysql \
    mysql -u"${DB_USERNAME:-root}" "$db_name" -e "
      SELECT 'sys_user' AS tbl, COUNT(*) AS row_count FROM sys_user
      UNION ALL SELECT 'sys_dept', COUNT(*) FROM sys_dept
      UNION ALL SELECT 'res_ticket', COUNT(*) FROM res_ticket
      UNION ALL SELECT 'res_ticket_execution', COUNT(*) FROM res_ticket_execution
      UNION ALL SELECT 'res_ticket_attempt', COUNT(*) FROM res_ticket_attempt
      UNION ALL SELECT 'res_ticket_event', COUNT(*) FROM res_ticket_event
      UNION ALL SELECT 'migrations', COUNT(*) FROM migrations;
      SELECT id, timestamp, name FROM migrations ORDER BY id DESC LIMIT 5;
    "
  log "恢复与核验完成"
}

main() {
  parse_args "$@"
  resolve_docker_context
  load_env_file_vars
  export QY_PROD_PROJECT="$PROJECT"

  case "$SUBCOMMAND" in
    up) cmd_up ;;
    down) cmd_down ;;
    ps) cmd_ps ;;
    migrate) cmd_migrate ;;
    rollback) cmd_rollback ;;
    backup) cmd_backup ;;
    restore) cmd_restore ;;
  esac
}

main "$@"
