# Phase 3 环境隔离验证报告（T3-VERIFY）

- **任务 ID**：`T3-VERIFY`
- **结论**：**PASS**（环境 B `qiyegd-iso-b` 的启动、标记数据写入、Redis 故障停止/恢复/移除与 `down -v` 销毁均完全隔离，未对隔离栈 `qiyegd-int`、主仓库默认栈 `qiyegd` 及审计栈 `audit-qiyegd-20261129` 产生任何影响；`scripts/devenv.sh` 护栏按预期拦截未隔离或越权操作；临时容器、数据卷与 worktree 已彻底清理）
- **基线 SHA**：`4f6d0478bfdf508df2bcef8f33fd26ddabedb6cb`（分支 `feat/engineering-delivery`）
- **验证工作区**：
  - 集成工作区：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration`
  - 临时验证 worktree（已清理）：`/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/env-b`（`detached HEAD @ 4f6d047`）
- **运行时环境**：`DOCKER_CONTEXT=colima-qiyegd`（4 vCPU / 5910 MiB 内存；验证前可用内存 1293 MiB，为控制内存占用，环境 B 仅拉起 `mysql` 与 `redis`）

---

## 1. 验证前基线快照

### 1.1 容器基线（全量 `docker ps -a`）

执行命令（退出码 `0`）：

```bash
export DOCKER_CONTEXT=colima-qiyegd
docker ps -a --format '{{.Names}}' | sort | while read -r name; do
  docker inspect -f '{{.Name}} | ID={{.Id}} | StartedAt={{.State.StartedAt}} | RestartCount={{.RestartCount}} | Status={{.State.Status}}' "$name"
done
```

| 栈 / 项目 | 容器名 | 容器 ID（前 12 位 / 完整） | StartedAt | RestartCount | 状态 | 宿主机端口 |
| --- | --- | --- | --- | --- | --- | --- |
| `qiyegd-int` | `qiyegd-int-api-1` | `d9a7e18734cc` (`d9a7e18734cc7aaba14c8c7ab80f539b2751ebe21b7d2d092c3ef2b530dd27b0`) | `2026-12-01T10:58:20.870408901Z` | `0` | `running` (healthy) | `127.0.0.1:17001->7001` |
| `qiyegd-int` | `qiyegd-int-dev-1` | `ddc275752e18` (`ddc275752e18379d8d795f5619bcc3bfc250ab3c2ab64796424c74e7066d0130`) | `2026-12-01T10:55:49.85803416Z` | `0` | `running` | - |
| `qiyegd-int` | `qiyegd-int-mysql-1` | `829ee218264e` (`829ee218264e9d5b8bddc8a136c1ab2e806c71585f60d5fb44ef32227c000a6d`) | `2026-12-01T10:55:34.13570629Z` | `0` | `running` (healthy) | `127.0.0.1:23307->3306` |
| `qiyegd-int` | `qiyegd-int-redis-1` | `f1aab536dfc9` (`f1aab536dfc9c1860e898f688b2887786cf74ac7433bf9fbbfaddd13eea79436`) | `2026-12-01T10:55:33.92511674Z` | `0` | `running` (healthy) | `127.0.0.1:26379->6379` |
| `qiyegd-int` | `qiyegd-int-web-1` | `af0bfb259139` (`af0bfb2591396587db37f8106b2d3e8aa74812e3606f35e821df3e202856a340`) | `2026-12-01T10:58:21.291240643Z` | `0` | `running` | `127.0.0.1:18088->8088` |
| `qiyegd-int` | `qiyegd-int-worker-1` | `b4a14ae0d5c1` (`b4a14ae0d5c1bab67cdec68fd64fec165871c27204c2db81e5d84ae1bf182b18`) | `2026-12-01T10:58:19.83261443Z` | `0` | `running` (healthy) | - |
| `qiyegd`（主栈） | `qiyegd-api-1` | `a320ca22171f` (`a320ca22171f3813525d45f980b02013b29b34dd39181002cfedecce7cafa86a`) | `2026-11-28T13:42:02.490072091Z` | `0` | `running` (healthy) | `127.0.0.1:7001->7001` |
| `qiyegd`（主栈） | `qiyegd-dev-1` | `a66edeb667c3` (`a66edeb667c3676de3537952e60c66a6dc6719f096c8dd35dfaf95fbcb77c018`) | `2026-11-27T23:56:35.722865375Z` | `0` | `running` | - |
| `qiyegd`（主栈） | `qiyegd-mysql-1` | `b48768b8dfc6` (`b48768b8dfc61a35f4b69f236856642b998979532f6ca0df6fa5714b2c7921c8`) | `2026-11-27T23:56:29.980416343Z` | `0` | `running` (healthy) | `127.0.0.1:13307->3306` |
| `qiyegd`（主栈） | `qiyegd-redis-1` | `130048e34dfc` (`130048e34dfc531c4c3ea2ed8eb44c1d23fd86429e3b9ebca0405da044057a4c`) | `2026-11-28T13:53:19.340071749Z` | `0` | `running` (healthy) | `127.0.0.1:16379->6379` |
| `qiyegd`（主栈） | `qiyegd-web-1` | `c19404287db7` (`c19404287db7e6cb49283d2239b6856c7d0e0bd44b446962c0548c92e175606e`) | `2026-11-28T13:03:59.695243282Z` | `0` | `running` | `127.0.0.1:8088->8088` |
| `qiyegd`（主栈） | `qiyegd-worker-10` | `63a805d3d37d` (`63a805d3d37d4fdd59cad800a03e46529e7188b3555327a2f9934a45a712042c`) | `2026-11-28T13:52:02.597371025Z` | `0` | `running` (healthy) | - |
| `audit-qiyegd-20261129` | `audit-qiyegd-20261129-dev-1` | `6e2b51387115` (`6e2b51387115af06c10de32e15fc8acfc63a1a0b6d52cf65ab2c16e2476819ab`) | `2026-11-29T09:22:56.167462731Z` | `0` | `running` | - |
| `audit-qiyegd-20261129` | `audit-qiyegd-20261129-mysql-1` | `6a2e83c1be79` (`6a2e83c1be797f4beb0846edca15b4391bfd4cc39da3d289f5ae2fb89158a5e9`) | `2026-11-29T09:22:40.576508808Z` | `0` | `running` (healthy) | - |
| `audit-qiyegd-20261129` | `audit-qiyegd-20261129-redis-1` | `a3cf5157408f` (`a3cf5157408ff867fb5c626141fa264dd262a9505497e84d87dde5ca4b08ade2`) | `2026-11-29T09:22:40.319587Z` | `0` | `running` (healthy) | - |

### 1.2 健康端点与数据基线

| 检查项 | 命令 | 退出码 | 基线输出 |
| --- | --- | --- | --- |
| `qiyegd-int` `/api/readyz` | `curl -s -w ' HTTP=%{http_code}\n' http://127.0.0.1:17001/api/readyz` | `0` | `{"status":"ok","checks":{"mysql":"up","redis":"up"}} HTTP=200` |
| `qiyegd`（主栈）`/api/readyz` | `curl -s -w ' HTTP=%{http_code}\n' http://127.0.0.1:7001/api/readyz` | `0` | `{"status":"ok","checks":{"mysql":"up","redis":"up"}} HTTP=200` |
| `qiyegd-int` MySQL `res_ticket` 行数 | `docker exec qiyegd-int-mysql-1 mysql -uroot -pqiyegd_dev_root -N -B -e "SELECT COUNT(*) FROM qiyegd.res_ticket;"` | `0` | `0` |
| `qiyegd-int` Redis `DBSIZE` | `docker exec -e REDISCLI_AUTH=qiyegd_dev_redis qiyegd-int-redis-1 redis-cli DBSIZE` | `0` | `10` |
| `qiyegd`（主栈）MySQL `res_ticket` 行数 | `docker exec qiyegd-mysql-1 mysql -uroot -pqiyegd_dev_root -N -B -e "SELECT COUNT(*) FROM qiyegd.res_ticket;"` | `0` | `516` |
| `qiyegd`（主栈）Redis `DBSIZE` | `docker exec -e REDISCLI_AUTH=qiyegd_dev_redis qiyegd-redis-1 redis-cli DBSIZE` | `0` | `402` |

---

## 2. 临时 Worktree 创建与护栏反例验证

### 2.1 创建临时 worktree `env-b`

```bash
git -C /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration worktree add --detach /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/env-b 4f6d047
```

- **退出码**：`0`
- **关键输出**：`HEAD is now at 4f6d047 feat(devenv): 参数化多环境隔离与防碰撞护栏，冻结路线B工程契约`

### 2.2 护栏拒绝测试（无 `.devenv.env`、保留名、工作区冲突、端口冲突）

在 `/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/env-b` 下执行以下反例：

| 反例场景 | 实际执行命令 | 退出码 | 观测输出摘要 | 结果 |
| --- | --- | --- | --- | --- |
| Worktree 无 `.devenv.env` 且无变量 | `bash scripts/devenv.sh ps` | `1` | `[devenv] 当前目录为 git worktree（.../env-b），禁止回落到默认 qiyegd 环境。请设置非 default 的 QY_ENV_NAME / QY_COMPOSE_PROJECT，或在 .../env-b/.devenv.env 中配置` | 拦截生效 |
| Worktree 显式指定 `QY_ENV_NAME=default` | `env -u QY_COMPOSE_PROJECT QY_ENV_NAME=default bash scripts/devenv.sh ps` | `1` | `[devenv] git worktree 禁止使用 QY_ENV_NAME=default` | 拦截生效 |
| Worktree 指定保留项目 `qiyegd` | `env -u QY_ENV_NAME QY_COMPOSE_PROJECT=qiyegd bash scripts/devenv.sh ps` | `1` | `[devenv] git worktree 禁止操作保留项目 qiyegd` | 拦截生效 |
| Worktree 指定保留项目 `audit-*` | `env -u QY_ENV_NAME QY_COMPOSE_PROJECT=audit-qiyegd-20261129 bash scripts/devenv.sh ps` | `1` | `[devenv] git worktree 禁止操作保留项目 audit-qiyegd-20261129` | 拦截生效 |
| Worktree 跨工作区复用 `qiyegd-int` | `env -u QY_ENV_NAME QY_COMPOSE_PROJECT=qiyegd-int bash scripts/devenv.sh ps` | `1` | `[devenv] Compose 项目 qiyegd-int 已有容器属于目录 .../integration，与当前工作区 .../env-b 不符，拒绝操作` | 拦截生效 |
| `production` 禁跑破坏性测试 | `env -u QY_COMPOSE_PROJECT QY_ENV_NAME=production bash scripts/devenv.sh crash-test` | `1` | `[devenv] QY_ENV_NAME=production 时禁止执行 crash-test` | 拦截生效 |
| 端口冲突拦截（复用 `qiyegd-int` 端口 `23307`） | `QY_MYSQL_PORT=23307 bash scripts/devenv.sh up` | `1` | `[devenv] 端口 23307（QY_MYSQL_PORT）已被 容器 qiyegd-int-mysql-1（项目 qiyegd-int） 占用；请指定空闲端口或设置 QY_DYNAMIC_PORTS=1` | 拦截生效 |
| 端口冲突拦截（复用主栈端口 `13307`） | `QY_MYSQL_PORT=13307 bash scripts/devenv.sh up` | `1` | `[devenv] 端口 13307（QY_MYSQL_PORT）已被 容器 qiyegd-mysql-1（项目 qiyegd） 占用；请指定空闲端口或设置 QY_DYNAMIC_PORTS=1` | 拦截生效 |

### 2.3 配置 `env-b/.devenv.env` 并校验 `.gitignore`

写入 `/Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/env-b/.devenv.env`：

```ini
QY_ENV_NAME=isob
QY_COMPOSE_PROJECT=qiyegd-iso-b
QY_MYSQL_PORT=33307
QY_REDIS_PORT=36379
QY_API_PORT=27001
QY_WEB_PORT=28088
```

- `git status --short`（退出码 `0`）：无输出（`.devenv.env` 已被 `.gitignore` 正确忽略）。
- `bash scripts/devenv.sh ps`（退出码 `0`）：仅返回空白表头，未误读取 `qiyegd` 或 `qiyegd-int`。

---

## 3. 环境 B（`qiyegd-iso-b`）运行、写数与故障注入隔离验证

### 3.1 启动 `qiyegd-iso-b` 的 `mysql` 与 `redis`

```bash
cd /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/env-b
export DOCKER_CONTEXT=colima-qiyegd
docker compose -p qiyegd-iso-b --env-file .devenv.env -f docker-compose.yml up -d --wait mysql redis
bash scripts/devenv.sh ps
docker volume ls --format '{{.Name}}' | grep '^qiyegd-iso-b' | sort
```

- **退出码**：`0`
- **新建资源**：
  - 网络：`qiyegd-iso-b_default`
  - 卷：`qiyegd-iso-b_mysql_data`、`qiyegd-iso-b_redis_data`
  - 容器：
    - `qiyegd-iso-b-mysql-1`：`Up 10 seconds (healthy)`，端口 `127.0.0.1:33307->3306/tcp`
    - `qiyegd-iso-b-redis-1`：`Up 10 seconds (healthy)`，端口 `127.0.0.1:36379->6379/tcp`

### 3.2 写入标记数据并核对跨环境数据隔离

在 `qiyegd-iso-b` 写入标记键值与测试表：

```bash
docker exec -e REDISCLI_AUTH=qiyegd_dev_redis qiyegd-iso-b-redis-1 redis-cli SET iso:verify:marker "env-b-only-20261201"
docker exec qiyegd-iso-b-mysql-1 mysql -uroot -pqiyegd_dev_root -e "
  CREATE TABLE qiyegd.iso_verify_marker (
    id INT PRIMARY KEY AUTO_INCREMENT,
    marker VARCHAR(64) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO qiyegd.iso_verify_marker (marker) VALUES ('env-b-only-20261201');
  SELECT id, marker FROM qiyegd.iso_verify_marker;
"
```

- **退出码**：Redis `0`（`OK`，`DBSIZE=1`）；MySQL `0`（返回 `1  env-b-only-20261201`）。
- **跨环境核对**：
  - `qiyegd-int-redis-1`：`GET iso:verify:marker` 为空，`DBSIZE=10`（未变）
  - `qiyegd-redis-1`：`GET iso:verify:marker` 为空，`DBSIZE=402`（未变）
  - `qiyegd-int-mysql-1`：查询 `information_schema.tables` 中 `iso_verify_marker` 数量为 `0`，`res_ticket=0`（未变）
  - `qiyegd-mysql-1`：查询 `information_schema.tables` 中 `iso_verify_marker` 数量为 `0`，`res_ticket=516`（未变）

### 3.3 环境 B 故障注入、恢复、容器移除与销毁卷验证

依次对 `qiyegd-iso-b` 执行 `stop redis`、`start redis`、`rm -sf redis`、`down -v`，并在每一步后核对 `qiyegd-int` 与 `qiyegd` 状态：

| 操作步骤 | 命令 | 退出码 | `qiyegd-iso-b` 状态 | `qiyegd-int` `/api/readyz` | `qiyegd-int` Redis `DBSIZE` / MySQL `res_ticket` | `qiyegd`（主栈）`/api/readyz` | `qiyegd-int-*` / `qiyegd-*` / `audit-*` 容器 ID / StartedAt / RestartCount |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 步骤 A：停止环境 B Redis | `docker compose -p qiyegd-iso-b --env-file .devenv.env -f docker-compose.yml stop redis` | `0` | `qiyegd-iso-b-redis-1` 为 `Exited (0)`；`mysql` 保持 healthy | `200` (`mysql:up, redis:up`) | `10` / `0` | `200` (`mysql:up, redis:up`) | 全部 `0` 变化 |
| 步骤 B：恢复环境 B Redis | `docker compose -p qiyegd-iso-b --env-file .devenv.env -f docker-compose.yml start redis` | `0` | `qiyegd-iso-b-redis-1` 重启，AOF 保留 `iso:verify:marker=env-b-only-20261201` | `200` (`mysql:up, redis:up`) | `10` / `0` | `200` (`mysql:up, redis:up`) | 全部 `0` 变化 |
| 步骤 C：强删环境 B Redis 容器 | `docker compose -p qiyegd-iso-b --env-file .devenv.env -f docker-compose.yml rm -sf redis` | `0` | `qiyegd-iso-b-redis-1` 已移除，仅剩 `qiyegd-iso-b-mysql-1` | `200` (`mysql:up, redis:up`) | `10` / `0` | `200` (`mysql:up, redis:up`) | 全部 `0` 变化 |
| 步骤 D：销毁环境 B 容器、网络与卷 | `docker compose -p qiyegd-iso-b --env-file .devenv.env -f docker-compose.yml down -v` | `0` | 容器 `0` 个、卷 `0` 个、网络已移除 | `200` (`mysql:up, redis:up`) | `10` / `0` | `200` (`mysql:up, redis:up`) | 全部 `0` 变化 |

---

## 4. 操作前后全量对比表

### 4.1 端点与数据对比

| 目标环境 | 指标 | 验证前基线 | 验证后（`down -v` 清理后） | 变化说明 |
| --- | --- | --- | --- | --- |
| `qiyegd-int`（`17001/23307/26379/18088`） | `GET /api/readyz` | HTTP `200` (`mysql:up, redis:up`) | HTTP `200` (`mysql:up, redis:up`) | 完全一致 |
| `qiyegd-int` | MySQL `qiyegd.res_ticket` 行数 | `0` | `0` | 完全一致 |
| `qiyegd-int` | Redis `DBSIZE` | `10` | `10` | 完全一致（10 个键均未变化） |
| `qiyegd`（主栈，`7001/13307/16379/8088`） | `GET /api/readyz` | HTTP `200` (`mysql:up, redis:up`) | HTTP `200` (`mysql:up, redis:up`) | 完全一致 |
| `qiyegd`（主栈） | MySQL `qiyegd.res_ticket` 行数 | `516` | `516` | 完全一致 |
| `qiyegd`（主栈） | Redis `DBSIZE` | `402` | `401` | 运行中主栈 TTL 键自然过期减少 1 键；`iso:verify:marker` 从未出现，容器 ID/StartedAt/RestartCount 均未变 |
| `qiyegd-iso-b`（环境 B） | 容器 / 卷 / 网络数量 | `0` / `0` / `0` | `0` / `0` / `0` | 已全部清理 |

### 4.2 非环境 B 容器前后对比（ID / StartedAt / RestartCount）

验证后全量 `docker inspect` 核对，以下 15 个容器的完整 `ID`、`StartedAt`、`RestartCount` 与 `Status` 与第 1.1 节基线**逐字一致**：

| 容器名 | 容器 ID（前 12 位） | 验证前 → 验证后 `StartedAt` | 验证前 → 验证后 `RestartCount` | 状态 |
| --- | --- | --- | --- | --- |
| `qiyegd-int-api-1` | `d9a7e18734cc` | `2026-12-01T10:58:20.870408901Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-int-dev-1` | `ddc275752e18` | `2026-12-01T10:55:49.85803416Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-int-mysql-1` | `829ee218264e` | `2026-12-01T10:55:34.13570629Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-int-redis-1` | `f1aab536dfc9` | `2026-12-01T10:55:33.92511674Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-int-web-1` | `af0bfb259139` | `2026-12-01T10:58:21.291240643Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-int-worker-1` | `b4a14ae0d5c1` | `2026-12-01T10:58:19.83261443Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-api-1` | `a320ca22171f` | `2026-11-28T13:42:02.490072091Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-dev-1` | `a66edeb667c3` | `2026-11-27T23:56:35.722865375Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-mysql-1` | `b48768b8dfc6` | `2026-11-27T23:56:29.980416343Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-redis-1` | `130048e34dfc` | `2026-11-28T13:53:19.340071749Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-web-1` | `c19404287db7` | `2026-11-28T13:03:59.695243282Z` → 未变 | `0` → `0` | `running` |
| `qiyegd-worker-10` | `63a805d3d37d` | `2026-11-28T13:52:02.597371025Z` → 未变 | `0` → `0` | `running` |
| `audit-qiyegd-20261129-dev-1` | `6e2b51387115` | `2026-11-29T09:22:56.167462731Z` → 未变 | `0` → `0` | `running` |
| `audit-qiyegd-20261129-mysql-1` | `6a2e83c1be79` | `2026-11-29T09:22:40.576508808Z` → 未变 | `0` → `0` | `running` |
| `audit-qiyegd-20261129-redis-1` | `a3cf5157408f` | `2026-11-29T09:22:40.319587Z` → 未变 | `0` → `0` | `running` |

---

## 5. 清理核实与残留检查

执行临时 worktree 移除与残留检查：

```bash
git -C /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration worktree remove --force /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/env-b
git -C /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/integration worktree list
ls -la /Users/zy/Project/kaifa_1127/qiyegd_platform/.spec-first/workspace/
DOCKER_CONTEXT=colima-qiyegd docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' | sort
DOCKER_CONTEXT=colima-qiyegd docker volume ls --format '{{.Name}}' | sort
```

- `git worktree remove --force` 退出码：`0`。
- `git worktree list` 仅保留主仓、`codex-ckb-security` 与 `integration`，无 `env-b`。
- `.spec-first/workspace/` 下仅存 `integration` 目录。
- `docker ps -a` 与 `docker volume ls` 中均无任何 `qiyegd-iso-b` 容器或数据卷残留。
