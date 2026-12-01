# 贡献指南

感谢你愿意改进这个项目。这份指南说明怎样提问题、提建议，以及提交代码之前要做的事。项目的范围见 README 的[边界与已知限制](README.md#边界与已知限制)。

## 报告问题

先在 [Issues](https://github.com/createrW/qiyegd_platform/issues) 里搜一下有没有相同的问题，没有再新建，并附上：

- 复现步骤、期望结果与实际结果；
- 提交号（`git rev-parse --short HEAD`）与运行环境（macOS 与 colima 的版本）；
- 相关日志，例如 `scripts/devenv.sh logs api` 或 `scripts/devenv.sh logs worker` 的输出。贴出之前请去掉口令与令牌。

## 功能建议

同样在 Issues 提出。请说明要解决的场景，以及现在的做法为什么不够。这是一个范围有意收窄的 MVP，超出范围的建议不一定会被采纳。

## 本地开发

环境的搭建见 README 的[安装](README.md#安装)。所有命令都经 `scripts/devenv.sh` 在虚拟机的容器里执行，宿主机不安装 Node.js。

| 改动的位置 | 让改动生效的方式 |
| --- | --- |
| `frontend/src` | web 容器里运行的是 vite 开发服务器，保存后热更新。页面没有反映最新改动时，重启 web 容器：`DOCKER_CONTEXT=colima-qiyegd docker compose restart web` |
| `backend/src` | `scripts/devenv.sh build`，它会重新构建并重启 api 与 worker |
| 数据库结构 | 在 `backend/src/migrations/` 新增迁移文件，再执行 `scripts/devenv.sh migrate` |
| `backend/.env.development` | 改完执行 `scripts/devenv.sh build` |

约定：

- `backend/` 与 `frontend/` 里来自上游的文件尽量不改。确实需要修改时，在 PR 说明里写明原因。
- 时间的写入与比较以数据库时间为准，不用应用进程的时钟。
- 状态迁移用带条件的单条 `UPDATE` 完成，影响 0 行时按当前状态解释冲突，不要先查后改。

## 测试

改动行为时要补上对应层次的测试。提交之前至少运行与改动相关的那几层：

| 改动的内容 | 至少运行 |
| --- | --- |
| 领域规则、配置校验等纯函数 | `scripts/devenv.sh test` |
| 事务、并发、幂等、租约、对账、队列 | `scripts/devenv.sh test:int` |
| 接口行为、权限、业务码 | `scripts/devenv.sh acceptance` |
| 前端页面与接口封装 | `scripts/devenv.sh fe:check`，再加 `scripts/devenv.sh e2e` |
| 任何改动 | `scripts/devenv.sh lint`；改了依赖或锁文件时再加 `scripts/devenv.sh audit` |
| `.github/workflows/` | `DOCKER_CONTEXT=colima-qiyegd docker run --rm -v "$PWD:/repo:ro" -w /repo rhysd/actionlint:1.7.7`；改到的检查脚本要实际运行一次 |
| worker 的执行与恢复 | `scripts/devenv.sh crash-test`；涉及 Redis 时再加 `scripts/devenv.sh redis-fault-test`，涉及租约、对账或多副本时再加 `scripts/devenv.sh multi-worker-test` |
| `scripts/devenv.sh` 与 `devenv/` | `/bin/bash -n scripts/devenv.sh`，并实际运行改到的子命令 |
| `deploy/` 与 `scripts/deploy.sh` | `/bin/bash -n scripts/deploy.sh`，使用隔离项目名执行构建、迁移与备份恢复冒烟 |
| `examples/` 与 `benchmark/` | `node --check examples/ticket-cli.mjs` 与 `node --check benchmark/run-metrics.mjs` |

只跑一个测试文件或一个用例：

```bash
scripts/devenv.sh exec "cd backend && pnpm exec jest resource-ticket.config"
scripts/devenv.sh e2e -g "重复快速点击"
```

验收、崩溃恢复、故障注入、多副本验证与 E2E 共享模拟云模式等全局状态，只能串行运行。

### CI 与基线

PR 与推送到 `main` 时，`.github/workflows/ci.yml` 运行三个作业：`backend`（类型检查、单测、lint、集成测试）、`frontend`（`fe:check` 的同一套检查、全量 lint、E2E 代码类型检查）、`security`（依赖漏洞与 gitleaks 密钥扫描，另每周定时运行）。检查逻辑都在 `scripts/checks/`，本机的 `fe:check`、`lint`、`audit` 调用的是同一套脚本。

上游代码已有 lint 问题与依赖漏洞，所以全量 lint 与依赖漏洞检查按 `scripts/checks/baselines/` 中的基线比较：只拦基线之外新出现的问题，不代表基线里的问题已被接受。修掉问题后可以从基线里删掉对应行；新增或改动基线要单独提交，并在提交说明里写明原因（依赖漏洞基线用 `scripts/checks/audit-baseline.sh <backend|frontend> --update` 重写）。gitleaks 的放行规则在 `.gitleaks.toml`，只放行一处已核实的上游示例数据，不要为了让检查通过而扩大放行范围。

## 提交与 Pull Request

1. 从 `main` 拉出分支，分支名用 `feat/…`、`fix/…`、`docs/…` 开头。
2. 提交信息的格式是 `类型(范围): 中文摘要`，类型取 `feat`、`fix`、`docs`、`test`、`refactor`、`chore`。例如：

   ```text
   fix(resource-ticket): 入队与对账补投的 Redis 操作加等待上限
   test(e2e): Firefox 与 WebKit 跨浏览器 E2E
   ```

3. 执行过 `scripts/devenv.sh setup` 之后，每次提交会触发仓库的 pre-commit 钩子：在容器里对暂存的文件运行 lint-staged，并拒绝 shell 脚本里 `$变量名` 后面紧跟非 ASCII 字符的写法（macOS 自带的 bash 3.2 会解析错）。钩子要求虚拟机里的 dev 容器在运行。
4. 在 PR 说明里写清：改了什么、为什么改、怎么验证的（运行了哪些命令、结果如何）。涉及界面的改动请附截图。
5. 文档与代码一起改：行为变了，README 与 `docs/architecture/` 里对应的说法要同步；`docs/validation/` 里的测试报告只记录实际运行过的结果。
