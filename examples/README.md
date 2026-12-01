# 资源工单薄客户端示例（Node 22 零依赖 CLI）

[`ticket-cli.mjs`](./ticket-cli.mjs) 是一个仅使用 Node.js 22 内置模块（`node:crypto`、`node:util`、`node:readline/promises`、`node:fs/promises` 与全局 `fetch`）编写的薄客户端示例，不依赖任何第三方 npm 包，可在宿主机或隔离环境 `dev` 容器内直接运行。

## 设计约定

- **凭据与会话严格分离**：登录凭据（`--username` / `RES_USERNAME` 与交互输入/`RES_PASSWORD`）仅用于 `login` 换取会话令牌；业务接口调用一律使用 bearer 会话令牌（`--token` 或 `RES_API_TOKEN`）。
- **无硬编码口令**：脚本不包含任何默认真实密码。本地演示时建议通过环境变量 `RES_PASSWORD` 或终端交互输入。
- **幂等键显式传递**：`submit` 与 `demo-flow` 默认使用 `crypto.randomUUID()` 生成并显式提交 `clientRequestId`（也可通过 `--client-request-id` 指定 UUID 验证幂等重放）。
- **脱敏诊断与非零退出**：接口异常、参数错误或网络超时统一以退出码 `1` 结束，并在错误输出中剥离 `Authorization`、`Bearer` token 与口令原文。

## 快速开始（本地隔离环境）

1. 先确保隔离环境已启动（宿主机默认 API 端口 `7001`，若使用 `QY_DYNAMIC_PORTS=1` 请查看 `.devenv.env` 中的 `QY_API_PORT`）：

```bash
export RES_API_BASE="http://127.0.0.1:7001/api"
# 若在 .devenv.env 中分配了动态端口（例如 QY_API_PORT=17001），改为：
# export RES_API_BASE="http://127.0.0.1:17001/api"
```

2. 登录获取会话令牌（本地演示账号可在初始化开发库后查看 `backend/scripts/seed-demo.ts` 说明）：

```bash
# 方式 A：交互输入密码与图片验证码（可将验证码 SVG 导出到本地文件后查看）
export RES_USERNAME="a_emp1"
export RES_API_TOKEN="$(node examples/ticket-cli.mjs login --captcha-out captcha.svg)"

# 方式 B：已知 captchaId 与 4 位验证码时非交互登录（避免在命令历史中留存密码，建议通过 RES_PASSWORD 传入）
read -s -p "Password: " RES_PASSWORD && echo
export RES_PASSWORD
export RES_API_TOKEN="$(node examples/ticket-cli.mjs login --username a_emp1 --captcha-id <id> --verify-code <code>)"
```

3. 提交申请、查询详情与运维概览：

```bash
# 提交工单（自动生成 UUID v4 幂等键 clientRequestId）
node examples/ticket-cli.mjs submit \
  --spec small \
  --os-image ubuntu-24.04 \
  --days 7 \
  --purpose "CLI 示例：联调测试环境"

# 显式指定 clientRequestId 验证重复提交幂等
REQ_ID="$(node -e 'console.log(crypto.randomUUID())')"
node examples/ticket-cli.mjs submit --purpose "CLI 幂等验证环境" --client-request-id "$REQ_ID"
node examples/ticket-cli.mjs submit --purpose "CLI 幂等验证环境" --client-request-id "$REQ_ID"

# 查询工单详情
node examples/ticket-cli.mjs detail 1
node examples/ticket-cli.mjs detail --id 1 --json

# 查询运维概览（需管理员或审计员 token；ops-metrics 为同义别名）
RES_API_TOKEN="$ADMIN_OR_AUDITOR_TOKEN" node examples/ticket-cli.mjs ops-summary
RES_API_TOKEN="$ADMIN_OR_AUDITOR_TOKEN" node examples/ticket-cli.mjs ops-metrics --json
```

4. 串联完整演示流（`demo-flow`）：

```bash
# 仅申请人 token：提交 → 幂等重放 → 查询详情
node examples/ticket-cli.mjs demo-flow --token "$RES_API_TOKEN"

# 同时提供主管与管理员 token：提交 → 幂等重放 → 主管审批 → 轮询开通结果 → 运维概览
RES_APPROVER_TOKEN="$MGR_TOKEN" \
RES_OPS_TOKEN="$ADMIN_TOKEN" \
node examples/ticket-cli.mjs demo-flow --token "$RES_API_TOKEN"
```

## 语法检查

```bash
node --check examples/ticket-cli.mjs
```
