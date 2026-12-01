#!/usr/bin/env bash
# 在 dev 容器内幂等生成本机隔离环境用的 env 文件。
# 生成的文件都被 gitignore，包含随机密钥；已存在时不覆盖，避免冲掉手工调整。
set -euo pipefail

cd /workspace

rand() {
  node -e "process.stdout.write(require('node:crypto').randomBytes(${1:-36}).toString('base64url'))"
}

: "${QY_DB_PASSWORD:?需要在 compose 中为 dev 服务注入 QY_DB_PASSWORD}"
: "${QY_REDIS_PASSWORD:?需要在 compose 中为 dev 服务注入 QY_REDIS_PASSWORD}"

be_env=backend/.env.development
if [ -f "$be_env" ]; then
  echo "[bootstrap] 已存在 ${be_env}，跳过"
else
  cat >"$be_env" <<EOF
# 由 devenv/bootstrap.sh 生成，仅用于本机隔离环境（colima profile qiyegd）；含随机密钥，勿提交。
LOGGER_LEVEL = debug

JWT_SECRET = $(rand 36)
JWT_EXPIRE = 86400
REFRESH_TOKEN_SECRET = $(rand 36)
REFRESH_TOKEN_EXPIRE = 2592000

SWAGGER_ENABLE = true
SWAGGER_PATH = api-docs
SWAGGER_VERSION = 1.0

DB_HOST = mysql
DB_PORT = 3306
DB_DATABASE = ${QY_DB_DATABASE:-qiyegd}
DB_USERNAME = root
DB_PASSWORD = ${QY_DB_PASSWORD}
DB_SYNCHRONIZE = false
DB_LOGGING = ["error"]

REDIS_HOST = redis
REDIS_PORT = 6379
REDIS_PASSWORD = ${QY_REDIS_PASSWORD}
REDIS_DB = 0

SMTP_HOST =
SMTP_PORT = 465
SMTP_USER =
SMTP_PASS =

DEMO_MODE = false
IS_DEMO = false

# 本地隔离环境放宽全局限流（上游默认 20 次/60 秒，vite 代理使所有浏览器请求同源同 IP）
THROTTLE_LIMIT = 600
THROTTLE_TTL_MS = 60000

# 模拟云厂商接口：仅在本地开启；worker 通过服务名访问 api 进程中的 mock 接口
MOCK_CLOUD_ENABLED = true
MOCK_CLOUD_TOKEN = $(rand 36)
MOCK_CLOUD_BASE_URL = http://api:7001
EOF
  echo "[bootstrap] 已生成 $be_env"
fi

fe_env=frontend/.env.development.local
if [ -f "$fe_env" ]; then
  echo "[bootstrap] 已存在 ${fe_env}，跳过"
else
  cat >"$fe_env" <<'EOF'
# 由 devenv/bootstrap.sh 生成：vite dev server 在容器内把 /api 代理到 compose 中的 api 服务。
VITE_API_PROXY_TARGET = http://api:7001
VITE_MOCK_IN_PROD = false
EOF
  echo "[bootstrap] 已生成 $fe_env"
fi
