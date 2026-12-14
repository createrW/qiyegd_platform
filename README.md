<h1 align="center">Cloud VM Request and Provisioning Platform</h1>

<p align="center">
  Self-service VM requests &rarr; department manager approval &rarr; async worker provisioning &rarr; live status &rarr; append-only audit trail<br/>
  Focused on <b>transactional consistency, server-enforced data scoping, and crash-safe async task execution</b> (NestJS + Vue 3)
</p>

<p align="center">
  <a href="https://github.com/createrW/qiyegd_platform/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/createrW/qiyegd_platform/actions/workflows/ci.yml/badge.svg"></a>&nbsp;
  <img alt="NestJS 11" src="https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white">&nbsp;
  <img alt="Fastify" src="https://img.shields.io/badge/Fastify-000000?logo=fastify&logoColor=white">&nbsp;
  <img alt="TypeORM 0.3" src="https://img.shields.io/badge/TypeORM-0.3-FE0803?logo=typeorm&logoColor=white">&nbsp;
  <img alt="MySQL 8.4" src="https://img.shields.io/badge/MySQL-8.4-4479A1?logo=mysql&logoColor=white">&nbsp;
  <img alt="Redis 7.4" src="https://img.shields.io/badge/Redis-7.4-FF4438?logo=redis&logoColor=white">&nbsp;
  <img alt="Bull 4.16" src="https://img.shields.io/badge/Bull-4.16-D22128">
  <br/>
  <img alt="Vue 3.5" src="https://img.shields.io/badge/Vue-3.5-4FC08D?logo=vuedotjs&logoColor=white">&nbsp;
  <img alt="Ant Design Vue 4.2" src="https://img.shields.io/badge/Ant%20Design%20Vue-4.2-0170FE?logo=antdesign&logoColor=white">&nbsp;
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white">&nbsp;
  <img alt="Playwright 1.65" src="https://img.shields.io/badge/Playwright-1.65-2EAD33?logo=playwright&logoColor=white">&nbsp;
  <img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-5FA04E?logo=nodedotjs&logoColor=white">&nbsp;
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/License-MIT-blue"></a>
</p>

<p align="center">
  <a href="#installation">Installation</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#engineering-design">Engineering Design</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#testing">Testing</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="#license">License</a>
</p>

<p align="center">
  <img src="docs/assets/readme/detail-provisioned.png" alt="Ticket Detail: status, request info, provisioned VM details, approval record, execution rounds, and attempts" width="94%">
</p>

## Overview

**What it does.** This platform turns "requesting a development or staging cloud VM" into a structured self-service workflow. An employee submits a request, their department manager approves or rejects it, an isolated background worker provisions the VM asynchronously, the requester tracks progress in real time, and an auditor inspects who did what and when across every step.

**Why it exists.** When teams handle VM requests through chat threads and spreadsheets, requests get provisioned twice, approvals drift out of sync with actual cloud state, silent failures go unnoticed, and post-incident audits have no reliable trail. Solving those failure modes comes down to three backend properties:

- **Transactional consistency** under duplicate submissions and concurrent manager approvals;
- **Server-enforced data scoping** across roles and departments;
- **Crash-safe async execution** across worker `kill -9` crashes, dropped queue messages, and Redis outages.

This project implements a deliberately scoped workflow to enforce those invariants end to end: each ticket provisions at most one VM instance, state transitions remain explainable at every step, and stalled executions converge automatically. See [Engineering Design](#engineering-design) for the mechanisms and [Testing](#testing) for the automated fault-injection suites that verify each invariant.

```mermaid
flowchart LR
  A(["Employee Submits Request"]) --> B{"Dept Manager Review"}
  B -. "Withdrawn by requester" .-> W(["Withdrawn"])
  B -- "Reject" --> R(["Rejected"])
  B -- "Approve" --> Q[["Provisioning Job Queued"]]
  Q --> X["Worker Calls Provider API"]
  X -- "Success" --> P(["Provisioned: Instance ID & Private IP"])
  X -- "Failed (max 3 attempts / round)" --> F(["Provisioning Failed: Error Recorded"])
  F -- "Manual Retry (max 3 rounds)" --> Q
  P & F & R & W --> T[("Append-Only Audit Timeline")]
```

> [!NOTE]
> **Scope**: Designed as a self-contained platform for small engineering teams (1 to 20 users), accompanied by a zero-dependency Node.js CLI client. Out of the box, it runs against an in-repo mock cloud provider with six fault-injection modes. It also supports switching to an external HTTP provisioning driver (with multi-key `kid`-versioned AES-256-GCM credential encryption and `SsrfGuard`), includes a standalone production Docker Compose stack, and ships a 1/5/10 concurrency benchmark script. See [Scope and Known Limitations](#scope-and-known-limitations) for full boundaries.

## Table of Contents

- [Overview](#overview) · [Features](#features)
- [Installation](#installation): [Prerequisites](#prerequisites) · [Quick Start](#quick-start) · [Configuration](#configuration) · [Verifying the Stack](#verifying-the-stack) · [Stopping and Cleanup](#stopping-and-cleanup)
- [Usage](#usage): [Demo Accounts](#demo-accounts) · [End-to-End Walkthrough](#end-to-end-walkthrough) · [Mock Cloud Fault Modes](#mock-cloud-fault-modes) · [CLI Commands](#cli-commands) · [HTTP API](#http-api)
- [Engineering Design](#engineering-design): [Core Concepts](#core-concepts) · [Consistency, Security, and Reliability](#consistency-security-and-reliability)
- [Architecture](#architecture): [Runtime Topology](#runtime-topology) · [State Machine](#state-machine) · [Execution and Reconciliation](#execution-and-reconciliation)
- [Testing](#testing)
- [Repository Layout](#repository-layout) · [Upstream Attribution](#upstream-attribution) · [Scope and Known Limitations](#scope-and-known-limitations) · [Documentation](#documentation)
- [Contributing](#contributing) · [License](#license) · [Acknowledgments](#acknowledgments)

## Features

- **Idempotent Request Submission**: Employees submit, edit, and withdraw VM requests, or duplicate rejected/withdrawn tickets into new requests. Rapid double-clicks or network retries with the same `clientRequestId` create only one ticket.
- **Optimistic-Locked Approvals**: Department managers approve or reject requests from other members of their own department (self-approval is blocked). Concurrent approvals from multiple managers resolve atomically so only one decision takes effect.
- **Async Provisioning & Bounded Retries**: Approved tickets are processed by a dedicated worker process. Transient failures retry automatically up to 3 times per round with exponential backoff (`3s`, `9s`), followed by optional manual retries up to 3 total rounds.
- **Live Progress & Attempt Telemetry**: The detail page polls automatically while active and displays the provisioned instance ID, private IP, expiration countdown, and per-attempt latency, error code, and worker ID.
- **Append-Only Audit Trail & CSV Export**: Every user action and worker state transition writes an audit event in the same database transaction. Auditors filter tickets by scope and export CSV snapshots with recorded export logs.
- **Server-Resolved RBAC & Data Scoping**: Three domain roles (Employee, Department Manager, Auditor) have their data scopes (`SELF`, `DEPT`, `ALL`) resolved strictly from the database on the server rather than trusting client parameters.
- **Crash & Outage Convergence**: After `kill -9` worker crashes, lost Bull jobs, or temporary Redis outages, DB-clock CAS leases and a periodic reconciler converge every ticket to a single provisioned VM or an explicit terminal failure.
- **Built-In Fault Injection**: The mock cloud provider supports `success` plus five fault modes (`fail`, `timeout`, `flaky`, `unauthorized`, `unprocessable`) switchable live from the admin UI.

## Installation

All builds, tests, and services run inside an **isolated Colima Linux VM** so you do not need to install Node.js, MySQL, or Redis on the host machine. All exposed ports bind strictly to `127.0.0.1`.

### Prerequisites

| Dependency | Purpose | Verified Version |
| --- | --- | --- |
| macOS | Host OS | Apple Silicon Mac |
| [colima](https://github.com/abiosoft/colima) | Isolated Linux VM runtime | 0.10 |
| Docker CLI & Compose plugin | Container orchestration | Compose 5.6 |
| Git | Source checkout | Any recent version |

All application runtimes live inside containers: Node.js 22, pnpm 10, MySQL 8.4, Redis 7.4, and the official Playwright 1.65 image for browser E2E tests. The VM defaults to 4 vCPUs, 6 GiB RAM, and 40 GiB disk.

### Quick Start

```bash
# 1. Install host tools (skip any already installed)
brew install colima docker docker-compose

# 2. Clone the repository
git clone https://github.com/createrW/qiyegd_platform.git
cd qiyegd_platform

# 3. Bootstrap the isolated VM, containers, migrations, and services
scripts/devenv.sh setup

# 4. (Optional) Seed 5 demo tickets covering every lifecycle state
scripts/devenv.sh demo --reset
```

After installing `docker-compose` via Homebrew, add its plugin directory to `cliPluginsExtraDirs` in `~/.docker/config.json` as instructed by Homebrew so `docker compose` is available. `setup` checks all prerequisites up front before making changes.

`setup` runs the full bootstrap sequence: creates the `qiyegd` Colima profile (without mutating your host's active Docker context) &rarr; builds the dev image and starts MySQL and Redis &rarr; installs backend and frontend dependencies &rarr; generates local `.env` files &rarr; compiles the backend &rarr; runs database migrations and seeds demo accounts &rarr; configures Git hooks &rarr; starts `api`, `worker`, and `web`. A clean cold start takes roughly 7 minutes depending on network and disk speed.

### Configuration

**Zero manual configuration is required for local runs.** `setup` generates two untracked environment files:

| File | Contents |
| --- | --- |
| `backend/.env.development` | Randomly generated JWT secrets and internal mock-cloud token, MySQL and Redis connection strings, mock-cloud toggle, and rate-limit thresholds |
| `frontend/.env.development.local` | Vite dev proxy target forwarding `/api` requests to the `api` container |

To customize settings:

- **VM resources** (applied on first VM creation): set `QY_VM_CPU`, `QY_VM_MEMORY`, `QY_VM_DISK`, or override the profile name with `QY_COLIMA_PROFILE` (e.g., `QY_VM_MEMORY=8 scripts/devenv.sh setup`).
- **Database & Redis passwords**: set `QY_DB_PASSWORD` and `QY_REDIS_PASSWORD` (defaults in `docker-compose.yml` are for local development only).
- **Application parameters**: edit `backend/.env.development` and run `scripts/devenv.sh build` to rebuild and restart `api` and `worker`.

<details>
<summary><b>Key Application Environment Variables</b></summary>

Default code values are shown in parentheses. `setup` overrides a few values in `backend/.env.development` (for example, raising `THROTTLE_LIMIT` to `600` for local testing).

| Variable | Description |
| --- | --- |
| `RES_TICKET_MAX_ROUNDS` (`3`) | Maximum provisioning rounds per ticket (initial round plus manual retries) |
| `RES_PROVISION_ATTEMPTS` (`3`), `RES_PROVISION_BACKOFF_MS` (`3000`) | Automatic attempts per round and exponential backoff base in milliseconds |
| `RES_PROVIDER_TIMEOUT_MS` (`5000`), `RES_PROVISION_LEASE_MS` (`7000`) | Provider HTTP call timeout and DB execution lease duration |
| `RES_QUEUE_LOCK_MS` (`15000`), `RES_QUEUE_STALLED_INTERVAL_MS` (`5000`) | Bull lock duration and stalled-job check interval |
| `RES_RECONCILE_INTERVAL_MS` (`15000`), `RES_RECONCILE_MIN_AGE_MS` (`20000`) | Reconciler scan interval and minimum execution age before scan eligibility |
| `RES_REDIS_OP_TIMEOUT_MS` (`3000`) | Upper bound on Redis enqueue and reconciler requeue waits (must be strictly less than lease duration) |
| `RES_RECONCILE_FAILURE_LIMIT` (`5`), `RES_REQUEUE_LIMIT` (`5`) | Consecutive reconciler failures before pausing scans for an execution; max requeues per round before marking failed |
| `RES_EXPIRY_WARNING_DAYS` (`3`) | Remaining days threshold at which provisioned VMs display an `Expiring Soon` badge |
| `RES_WORKER_STARTUP_TIMEOUT_MS` (`60000`), `RES_WORKER_HEARTBEAT_FILE` (`/tmp/res-worker-heartbeat`) | Max worker startup wait before exiting `1`, and the heartbeat file checked every 30s by container healthchecks |
| `RES_EXPORT_MAX_ROWS` (`5000`) | Maximum rows returned per CSV export |
| `MOCK_CLOUD_ENABLED` (`false`), `MOCK_CLOUD_TOKEN`, `MOCK_CLOUD_BASE_URL` (`http://api:7001`) | Mock cloud toggle, internal auth token (min 32 chars), and base URL; startup fails closed if enabled when `NODE_ENV=production` |
| `MOCK_CLOUD_TIMEOUT_DELAY_MS` (`6500`) | Response delay in `timeout` mode; constrained between provider timeout and `providerTimeout + backoffBase` |
| `RES_PROVIDER_DRIVER` (`mock`), `RES_PROVIDER_BASE_URL` | Provider driver selector: `mock` (in-repo simulator) or `http` (external HTTP provider guarded by `SsrfGuard`) |
| `RES_MASTER_KEYS`, `RES_PROVIDER_TOKEN_ENC`, `RES_PROVIDER_ALLOW_PRIVATE_CIDRS` | Multi-version (`kid`) AES-256-GCM master keys, encrypted provider token (`enc:v1:...`), and optional private CIDR allowlist (cloud metadata `169.254.0.0/16` is always blocked) |
| `RES_WORKER_CONCURRENCY` (`4`) | Concurrent Bull consumer slots per worker process |
| `RES_MAX_PENDING_PER_USER` (`50`), `RES_MAX_CONFIG_ERROR_CREDITS` (`3`) | Per-user `PENDING_APPROVAL` quota (returns code `2010` when exceeded) and max refunded rounds on provider config errors |
| `THROTTLE_LIMIT` (`20`), `THROTTLE_TTL_MS` (`60000`) | Global rate limit; ticket endpoints allow `max(300, THROTTLE_LIMIT)` requests per 60s |

Timing invariants (such as `providerTimeout < leaseDuration < queueLockDuration / 2`) are validated at startup. If any invariant is violated, both `api` and `worker` refuse to boot and report the exact rule violated.

</details>

### Verifying the Stack

```bash
scripts/devenv.sh ps    # mysql, redis, dev, api, worker, and web should all be running
```

| Endpoint | Description |
| --- | --- |
| `http://127.0.0.1:8088` | Web UI. Sign in with `a_emp1` / `Qy123456` (includes an image captcha on the sign-in form) |
| `http://127.0.0.1:7001/api-docs` | Backend Swagger / OpenAPI documentation |
| `http://127.0.0.1:7001/api/healthz` | Liveness probe: returns `200` when the HTTP server is responsive |
| `http://127.0.0.1:7001/api/readyz` | Readiness probe: returns `200` when both MySQL and Redis are reachable, otherwise `503` |

### Stopping and Cleanup

```bash
scripts/devenv.sh down                   # Stop and remove containers while preserving data volumes
colima stop --profile qiyegd             # Shut down the Linux VM (restarted automatically by `scripts/devenv.sh up`)
colima delete --profile qiyegd --data    # Delete the VM and all persisted volumes completely
```

## Usage

### Demo Accounts

All demo accounts share the password `Qy123456`.

> [!WARNING]
> Demo credentials are public and intended strictly for local development and testing. The seed script refuses to run unless `NODE_ENV` is explicitly `development` or `test`.

| Username | Department | Role | Permissions |
| --- | --- | --- | --- |
| `a_emp1`, `a_emp2` | Engineering Dept A | Employee | Submit, edit, withdraw, and view own tickets |
| `a_mgr` | Engineering Dept A | Employee + Dept Manager | Also approve/reject requests from other Dept A members and track Dept A tickets |
| `b_emp1` | Engineering Dept B | Employee | Same as Employee, scoped to Dept B |
| `b_mgr` | Engineering Dept B | Employee + Dept Manager | Same as Dept Manager, scoped to Dept B |
| `auditor` | Platform Audit | Auditor | Read-only access to all tickets across departments, CSV export, and export logs |

The upstream super-admin account (`admin` / `a123456`) remains available with `ALL` data scope: it can trigger manual retries, reset exhausted retry quotas with a mandatory audit reason, and switch mock cloud fault modes, while request submission and department approval remain restricted to employees and department managers.

### End-to-End Walkthrough

The screenshots below are captured from the demo dataset generated by `scripts/devenv.sh demo --reset`.

**1. Submit a VM request.** Sign in as `a_emp1`, navigate to **Cloud VM Tickets &rarr; My Requests**, click **New Request**, choose the instance size, OS image, and duration in days, enter a purpose, and submit.

![My Requests: New Request button and personal ticket list][shot-my]

<p align="center">
  <img src="docs/assets/readme/ticket-form.png" alt="New Request modal form" width="520">
</p>

**2. Approve as department manager.** Sign in as `a_mgr` (same department) and open **Approval Queue**. Only pending requests submitted by *other* members of Dept A appear here, ordered oldest-first with live waiting durations. Approving enqueues provisioning; rejecting requires a reason.

![Approval Queue: pending department requests ordered oldest-first][shot-approval]

**3. Inspect provisioning result and audit trail.** Once approved, the ticket transitions to `Provisioning` and then `Provisioned` after the worker completes. The detail view auto-refreshes to show the assigned instance ID, private IP, expiration countdown, per-attempt metrics (see the hero screenshot at the top), and the full audit timeline.

![Audit Event Timeline: from submission and approval to instance provisioning][shot-timeline-ok]

**4. Simulate provider failures and retry.** Sign in as `admin`, go to **System &rarr; Parameter Config**, set `res_mock_cloud_mode` to `fail`, and submit + approve a ticket. After 3 automatic attempts with exponential backoff, the ticket enters `Provisioning Failed` with error codes and attempt logs. Switch `res_mock_cloud_mode` back to `success` and click **Retry Provisioning** to start Round 2. Tickets default to a 3-round cap; once exhausted, the requester can click **Duplicate as New** to prefill a fresh ticket, or an administrator can click **Reset Rounds** with an audit reason to grant 3 additional rounds. Provider configuration errors (HTTP `401` / `403` / `422`) fail fast on Attempt 1 without consuming the user's retry quota.

![Failed Ticket Detail: error banner, Retry Provisioning button, and three failed attempts][shot-failed]

<details>
<summary>Expand audit timeline for a failed round: records each failed attempt and scheduled backoff timestamps (3s, 9s)</summary>

![Audit Event Timeline for a failed provisioning round][shot-timeline-failed]

</details>

**5. Audit tracking and CSV export.** Sign in as `auditor` and open **Ticket Tracker**. Filter across requester, department, status, and submission date; inspect current round, latest error, remaining days (`Expiring Soon` within 3 days, `Expired` past deadline), and live worker health in the top-right badge. Clicking **Export CSV** downloads a UTF-8 BOM CSV (hardened against spreadsheet formula injection) and records an entry under **Export History**.

![Ticket Tracker: auditor view across all departments][shot-track]

### Mock Cloud Fault Modes

Sign in as `admin` and update `res_mock_cloud_mode` under **System &rarr; Parameter Config**:

| Mode | Behavior |
| --- | --- |
| `success` | Creates and returns a VM instance immediately (default) |
| `fail` | Returns HTTP `503` to exercise automatic retries and manual round retries |
| `timeout` | Creates the instance after `6.5s` while the worker times out at `5s`; the next retry reuses the same idempotency key and retrieves the already-created instance |
| `flaky` | Fails the first 2 requests for a ticket and succeeds on the 3rd attempt |
| `unauthorized` | Returns HTTP `401` (simulated credential expiry): fails immediately on Attempt 1 without consuming the requester's retry round limit |
| `unprocessable` | Returns HTTP `422` (simulated invalid provider payload): handled identically to `unauthorized` |

Once an instance is created for a ticket's idempotency key, subsequent calls return that exact instance regardless of the active fault mode.

### CLI Commands

Environment management, builds, test suites, and fault-injection drills share a single entry point: `scripts/devenv.sh <subcommand> [args]`.

| Subcommand | Description |
| --- | --- |
| `setup` | Full one-command bootstrap (see [Quick Start](#quick-start)) |
| `up`, `down`, `ps` | Start services (booting the VM if stopped), stop and remove containers, or check container health |
| `logs [service]` | Tail logs for a specific service or all services |
| `exec "<cmd>"` | Execute an arbitrary command inside the `dev` container from the repository root |
| `build` | Rebuild the backend and restart `api` and `worker` |
| `migrate`, `seed` | Run schema + structural migrations and seed demo accounts, or seed demo accounts only |
| `demo [--reset]` | Drive real HTTP APIs to create 5 demo tickets (`--reset` clears existing ticket tables first) |
| `test`, `test:int`, `acceptance` | Run backend unit tests, MySQL/Redis integration tests, or live HTTP acceptance tests |
| `fe:check` | Run frontend TypeScript check, zero-warning lint on project directories, Vitest unit tests, and production bundle build |
| `lint` | Zero-warning lint on project-owned backend/frontend directories plus baseline comparison across upstream files |
| `audit` | Production dependency vulnerability check (`high` / `critical`) compared against `scripts/checks/baselines/` |
| `e2e [args]`, `e2e:cross` | Run Playwright E2E tests on Chromium (forwarding extra args), or sequentially across Chromium, Firefox, and WebKit |
| `crash-test [--with-browser]` | Verify `kill -9` worker crash recovery and dropped queue job reconciliation |
| `redis-fault-test [stop\|pause\|acl\|all\|health\|reset]` | Inject Redis outages (`stop`, `pause`, `acl` script revocation, or 60s `health` probe observation) |
| `sigterm-test [graceful\|forced\|all\|reset]` | Stop worker mid-provisioning via graceful `SIGTERM` or forced `docker stop -t 1` and verify lease reconciliation |
| `multi-worker-test [rounds\|reset]` | Run two concurrent worker replicas under lost jobs, lease contention, and 3 rounds of `kill -9` chaos |
| `help` | Print all subcommands and environment overrides |

Examples:

```bash
scripts/devenv.sh logs worker                    # Tail worker logs
scripts/devenv.sh e2e --project=firefox          # Run Playwright E2E suite on Firefox
scripts/devenv.sh redis-fault-test pause         # Inject a paused-Redis fault drill
scripts/devenv.sh exec "cd backend && pnpm exec jest resource-ticket.config"
```

> [!IMPORTANT]
> Acceptance tests, crash recovery, Redis fault drills, multi-worker drills, and Playwright E2E suites mutate shared runtime state (such as `res_mock_cloud_mode`) and must run sequentially rather than in parallel. Run `scripts/devenv.sh demo --reset` afterward if you want a clean demo dataset.

### HTTP API

Full interactive schemas are served via Swagger at `http://127.0.0.1:7001/api-docs`. All ticket endpoints sit under `/api/res/tickets` and require authentication; business errors follow the upstream envelope convention (`HTTP 200` with a domain business code).

| Method & Path | Description |
| --- | --- |
| `GET /meta` | Current user's submission eligibility, resolved data scope, max rounds, expiry warning threshold, and worker heartbeat status |
| `GET /mine`, `GET /approvals`, `GET /` | List own requests, department approval queue (oldest-first), or scoped ticket tracker |
| `GET /:id` | Full ticket detail: ticket state, approval record, execution rounds & attempts, and audit events |
| `POST /` | Submit a VM request (idempotent by `(applicantId, clientRequestId)`) |
| `PUT /:id`, `POST /:id/withdraw` | Edit or withdraw a pending request (requires matching `version`) |
| `POST /:id/approve`, `POST /:id/reject` | Approve or reject a department request (requires matching `version`) |
| `POST /:id/retry` | Trigger a manual retry round (requires `expectedRound`) |
| `POST /:id/reset-rounds` | Reset exhausted retry rounds (admin only; requires `version` and audit `reason`) |
| `GET /export`, `GET /export-logs` | Stream scoped CSV export and query export audit logs |
| `GET /api/res/ops/summary` | Operations summary (admin & auditor): counts by status, oldest pending wait, active/stalled rounds, recent failures, expiry counts, online workers, and queue depth |
| `GET /api/res/ops/metrics` | Runtime metrics snapshot (admin & auditor): submission/provisioning counters, latest reconciler stats, and API `rssBytes` / `heapUsedBytes` |

Sample submission payload:

```json
{
  "spec": "medium",
  "osImage": "ubuntu-24.04",
  "durationDays": 14,
  "purpose": "Staging VM for order service & payment webhook integration",
  "clientRequestId": "0b6f5f0e-3f3c-4b0e-9d67-2f0c1a7e5a11"
}
```

`spec` accepts `small` (`2 vCPU / 4 GiB`), `medium` (`4 vCPU / 8 GiB`), or `large` (`8 vCPU / 16 GiB`); `osImage` accepts `ubuntu-24.04`, `debian-12`, or `rocky-9`. Replaying the same `clientRequestId` with an identical payload returns the original ticket; reusing the same `clientRequestId` with a different payload returns business code `2007`.

<details>
<summary><b>Domain Business Codes</b></summary>

| Code | Meaning |
| --- | --- |
| `2001` | Ticket does not exist or caller lacks scope access (unified response prevents ticket ID enumeration) |
| `2002` | Ticket status has already changed |
| `2003` | Stale ticket `version` or `expectedRound` (optimistic concurrency conflict) |
| `2004` | Caller is not authorized for this action |
| `2005` | Self-approval is prohibited |
| `2006` | Maximum retry rounds reached |
| `2007` | Idempotency key (`clientRequestId`) reused with a different request payload |
| `2008` | Requester is not assigned to any department |
| `2009` | CSV export row count exceeds `RES_EXPORT_MAX_ROWS` |
| `2010` | Per-user `PENDING_APPROVAL` ticket quota reached |

</details>

## Engineering Design

### Core Concepts

| Concept | Definition |
| --- | --- |
| **Ticket** | A single VM provisioning lifecycle from initial request submission to terminal completion |
| **Execution Round** | Round 1 starts automatically upon approval; each manual retry opens a new round (default cap: 3 rounds per ticket) |
| **Attempt** | One concrete HTTP call to the cloud provider within an execution round (up to 3 automatic attempts per round) |
| **DB-Clock Lease** | An exclusive CAS ownership token with a DB-computed expiration timestamp acquired before calling the provider, guaranteeing at most one active executor per round |
| **Reconciler** | A periodic worker loop that scans MySQL for stalled rounds and either requeues missing Bull jobs or transitions exhausted rounds to `FAILED` |
| **Provider Driver** | Pluggable VM creation client: defaults to the in-repo mock cloud module (supporting idempotency keys and 6 modes) and supports an external `http` driver |
| **Worker** | Standalone consumer process running Bull job handlers, the reconciler loop, and Redis/file heartbeats |

### Consistency, Security, and Reliability

Every mechanism below is paired with repeatable automated tests or fault-injection scripts (see [Testing](#testing)).

| Concern | Mechanism | Verification |
| --- | --- | --- |
| **Broken Access Control / IDOR** | Data scope (`SELF`, `DEPT`, `ALL`) is resolved server-side from MySQL roles and department membership. Lists and CSV exports filter in SQL; detail reads and mutations verify scope before checking status. Out-of-scope and nonexistent IDs both return `2001`. | Route authorization matrix (`backend/test/support/route-table.ts`) verified across all 19 routes and 6 caller personas (103 cases in live HTTP acceptance) plus cross-department Playwright E2E probes. |
| **Duplicate Submissions** | Unique composite key `(applicant_id, client_request_id)` plus canonical payload SHA-256 hash: identical retries replay the original ticket; mutated payloads with a reused key fail with `2007`. | Integration & HTTP acceptance tests: 20 concurrent duplicate submits create exactly 1 ticket and 1 `SUBMITTED` audit event. |
| **Concurrent Approvals** | State transitions execute as single conditional `UPDATE ... WHERE status = ? AND version = ?` statements (`0` affected rows triggers conflict resolution against current DB state) backed by a unique approval constraint per ticket. | Integration & HTTP acceptance tests: 10 concurrent approvals mixed with 2 rejections from two managers let exactly 1 decision win. |
| **Duplicate Queue Jobs & Double Provisioning** | Three-layer defense: deterministic Bull `jobId` deduplication, DB-clock CAS lease acquisition with a unique token prior to provider calls, and per-ticket provider idempotency keys. | Acceptance & integration tests: duplicate job deliveries (same or distinct `jobId`) and two executors racing on the same round invoke the provider once and create 1 VM. |
| **Actionable Failures & Bounded Retries** | Every attempt persists latency, error code, and message. Transient errors backoff at `3s` and `9s` across 3 attempts per round, up to 3 rounds total; `4xx` provider config errors refund the round automatically. | HTTP acceptance & Playwright E2E: `fail` mode &rarr; inspect error &rarr; switch to `success` &rarr; manual retry &rarr; `Provisioned`. |
| **Worker Process Crashes** | MySQL is the source of truth and Bull is strictly a delivery channel: expired leases, Bull stalled-job recovery, and the reconciler converge unfinished work while marking interrupted attempts `INTERRUPTED`. | `crash-test`: `kill -9` on the active worker mid-flight converges every ticket to `Provisioned` with exactly 1 VM instance. |
| **Multi-Worker Replicas** | Multiple worker replicas run safely in parallel: CAS leases serialize provider calls per round, and the reconciler re-verifies candidates inside `SELECT ... FOR UPDATE` row locks so replicas never double-requeue. | `multi-worker-test`: 2 worker replicas under dropped jobs, concurrent approvals, and 3 rounds of `kill -9` chaos converge every ticket to 1 VM instance. |
| **Redis Outages & Lock Hold Time** | Post-commit enqueue and reconciler requeue enforce a bounded Redis wait (`3s` default). If Redis hangs, the reconciler aborts and rolls back its row lock instead of stalling MySQL connections. | `redis-fault-test` (`stop`, `pause`, `acl`): bounding Redis waits cut MySQL row-lock hold time during injected Redis pauses from `> 23s` to `~3.4–3.9s`. |
| **Clock Skew** | Lease acquisition, expiration checks, and `next_retry_at` timestamps use MySQL server time (`NOW(3)`) rather than Node.js wall clocks. | Integration test shifts the application clock forward by 10 minutes and verifies retry schedules still follow DB time. |
| **Misconfiguration Guardrails** | Startup fails closed if timing invariants are violated or if `MOCK_CLOUD_ENABLED=true` in `production`. | Unit tests with mutation checks verifying startup rejection on each violated invariant. |
| **Frontend Race Conditions & Accessibility** | Detail and list views track monotonic request sequence numbers and `AbortController` signals so stale responses never overwrite newer state; metadata retry preserves keyboard focus and announces state via `aria-live`. | 53 Vitest unit tests plus 14 Playwright E2E scenarios verified across Chromium, Firefox, and WebKit. |

## Architecture

### Runtime Topology

```mermaid
flowchart TB
  browser["Browser"] --> web["web<br/>Vue 3 + Ant Design Vue"]
  web -- "/api" --> api["api: NestJS + Fastify<br/>Ticket Commands & Queries"]
  worker["worker: Standalone Process<br/>Executor · Reconciler · Heartbeat"]
  api -- "Transactional Writes" --> mysql[("MySQL 8.4<br/>Source of Truth")]
  api -- "Post-Commit Enqueue" --> redis[("Redis 7.4<br/>Bull Queue · Heartbeats")]
  worker -- "Persist Outcomes" --> mysql
  worker -- "Consume Jobs" --> redis
  worker -- "HTTP + Idempotency Key" --> mock["Provider API (Mock Cloud / HTTP)<br/>Idempotent VM Provisioning"]
```

- **`api` only enqueues jobs; `worker` runs as a separate OS process** loading only configuration, MySQL, Redis, scheduling, and provisioning modules without upstream admin cron side effects.
- **MySQL is the authoritative state store; Redis/Bull is a best-effort transport.** Command transactions commit to MySQL *before* enqueuing to Bull. If enqueueing fails, a job is lost, or a worker dies, the reconciler heals execution state from MySQL.
- Tickets, approvals, execution rounds, individual attempts, and audit events are **persisted in normalized tables**, with state transitions and audit events committed atomically in the same transaction.

<details>
<summary><b>Database Schema: 8 Domain Tables</b></summary>

| Table | Responsibility | Key Constraint |
| --- | --- | --- |
| `res_ticket` | Ticket spec, requester/department snapshot, lifecycle status, `version`, active round, VM instance metadata, latest error | Unique `(applicant_id, client_request_id)` |
| `res_ticket_approval` | Manager approval decision, approver snapshot, comment | Unique `(ticket_id)` |
| `res_ticket_execution` | Execution round trigger, status, failure count, CAS lease token/expiry, `next_retry_at` | Unique `(ticket_id, round_no)` |
| `res_ticket_attempt` | Individual provider API call: worker ID, latency, error code/summary, provider instance ID | Unique `(execution_id, attempt_no)` |
| `res_ticket_event` | Immutable audit timeline entry: actor type, from/to status, structured JSON detail | Append-only (enforced in application layer) |
| `res_export_log` | CSV export audit record: user, resolved scope, filter snapshot, exported row count | — |
| `mock_cloud_instance` | Simulated cloud VM instances | Unique `(idempotency_key)` |
| `mock_cloud_request` | Simulated cloud request log: active fault mode, outcome, latency | — |

</details>

### State Machine

```mermaid
stateDiagram-v2
  [*] --> PENDING_APPROVAL: Submit
  PENDING_APPROVAL --> PENDING_APPROVAL: Edit (version + 1)
  PENDING_APPROVAL --> WITHDRAWN: Withdraw
  PENDING_APPROVAL --> REJECTED: Reject
  PENDING_APPROVAL --> PROVISIONING: Approve (create Round 1)
  PROVISIONING --> PROVISIONED: Attempt Succeeded
  PROVISIONING --> PROVISION_FAILED: Attempts Exhausted / Repeated Interrupts
  PROVISION_FAILED --> PROVISIONING: Manual Retry (max 3 rounds)
  PROVISIONED --> [*]
  REJECTED --> [*]
  WITHDRAWN --> [*]
```

- **Execution Round**: `QUEUED -> RUNNING -> (RETRY_WAIT -> RUNNING)* -> SUCCEEDED | FAILED`.
- **Execution Attempt**: `RUNNING -> SUCCEEDED | FAILED | INTERRUPTED`. Interrupted attempts (from worker crashes or lease takeovers) do not count as provider failures, though 3 cumulative interrupts in a single round fail the round so a poison job cannot loop forever.

### Execution and Reconciliation

```mermaid
sequenceDiagram
  participant Q as Bull Queue
  participant W as Worker Executor
  participant DB as MySQL
  participant M as Cloud Provider API
  Q->>W: Deliver job (jobId = exec-<roundId>)
  W->>DB: Lock round & verify ticket is still in active round
  W->>DB: Acquire DB-clock CAS lease (unique token) & insert attempt
  W->>M: Provision VM (idempotencyKey = ticket-<ticketId>, timeout = 5s)
  alt Succeeded
    W->>DB: Verify lease token, mark round & ticket PROVISIONED, append audit event
  else Failed (timeout / 5xx / 4xx)
    W->>DB: Verify lease token, record failed attempt, schedule retry or fail round
    W-->>Q: Throw on transient failure for exponential-backoff redelivery
  end
```

Every 15 seconds, the worker's reconciler scans non-terminal execution rounds older than `RES_RECONCILE_MIN_AGE_MS` whose lease is null or expired, locking one row at a time:

1. **Ticket moved on**: closes the stale execution round without touching the ticket.
2. **Interrupt limit (`3`) or attempt limit reached**: transitions both the execution round and ticket to `FAILED` / `PROVISION_FAILED`.
3. **Bull job still active/waiting/delayed**: leaves the healthy job untouched.
4. **Bull job missing or finished**: requeues the job with remaining attempt budget and appends an `EXECUTION_REQUEUED` audit event.

Because Redis queries inside step 3–4 enforce `RES_REDIS_OP_TIMEOUT_MS` (`3s`), a hung Redis connection triggers an immediate rollback of the current row transaction rather than holding MySQL row locks across an outage.

## Testing

All verification layers run through `scripts/devenv.sh <subcommand>`.

| Layer | Coverage | Scale | Subcommand |
| --- | --- | --- | --- |
| **Backend Unit Tests** | State machine, data scoping, allowed actions, retry rules, CSV formula escaping, config invariants, `SsrfGuard`, AES-256-GCM credential vault, external HTTP driver, metrics | 23 suites, 272 tests | `test` |
| **Backend Integration Tests** | Real MySQL 8.4 & Redis 7.4: concurrency races, idempotency, CAS leases, reconciler, Bull queues, mock cloud, rate limiting, security hardening | 12 suites, 157 tests | `test:int` |
| **Live HTTP Acceptance** | Black-box HTTP against running `api` + `worker`: 19-route RBAC matrix, concurrent submits/approvals, retries, duplicate deliveries, round resets, ops endpoints | 7 suites, 115 tests | `acceptance` |
| **Crash Recovery Drill** | `kill -9` on active worker mid-provisioning plus dropped Bull job recovery | 2 scenarios (`--with-browser` supported) | `crash-test` |
| **Redis Fault Injection** | Container `stop`, `pause`, `acl` Lua revocation, and 60s readiness probe recovery | 4 scenarios | `redis-fault-test` |
| **Graceful / Forced Shutdown** | `SIGTERM` drain vs. `docker stop -t 1` forced kill during active provisioning | 2 scenarios | `sigterm-test` |
| **Multi-Worker Chaos** | 2 concurrent worker replicas under lost jobs, lease races, concurrent approvals, and 3 rounds of `kill -9` | 1 control round + 3 kill rounds | `multi-worker-test` |
| **Frontend Unit Tests** | Business-code reactions, polling backoff, metadata focus/announcement recovery, out-of-order request cancellation, unmount cleanup | 7 files, 53 tests | `fe:check` |
| **Cross-Browser E2E** | Full request-to-VM flow, reload consistency, CSV export, cross-dept access denial, failure retry, double-click idempotency, metadata recovery, stale-response protection | 14 Playwright tests (Chromium / Firefox / WebKit) | `e2e` / `e2e:cross` |
| **Production Compose & Backup** | Standalone Nginx + non-root API/Worker images, fail-closed bad config checks, external HTTP provider stub, MySQL backup & restore drill | End-to-end smoke drill | `scripts/deploy.sh` |
| **Concurrency Benchmark** | Concurrency 1 / 5 / 10 idempotent submit p50/p95/RPS, async provisioning latency, and RSS/heap delta | `benchmark/run-metrics.mjs` | `node benchmark/run-metrics.mjs` |

- Test counts and observed recovery/lock-hold timings come from recorded runs in the [Hardening Test Report][doc-hardening-report], [Production Readiness Report][doc-prod-report], and [Engineering Metrics Report][doc-metrics-report].
- E2E tests read login captcha answers directly from Redis; production application code contains zero authentication bypass switches.
- All project-owned backend and frontend files enforce `0` lint errors and `0` warnings; pre-existing upstream lint diagnostics are isolated via `scripts/checks/baselines/`.

## Repository Layout

| Path | Contents |
| --- | --- |
| [`backend/`](backend) | NestJS 11 + Fastify backend (upstream `nest-admin` foundation plus resource-ticket modules) |
| [`backend/src/modules/resource-ticket/`](backend/src/modules/resource-ticket) | Core ticket domain: state machine, entities, command/query/export services, Bull producer, worker executor, reconciler, SSRF & AES-GCM security |
| [`backend/src/modules/mock-cloud/`](backend/src/modules/mock-cloud) | In-repo mock cloud provider with idempotency keys and 6 fault modes |
| [`backend/src/worker.ts`](backend/src/worker.ts) | Standalone background worker entry point |
| [`backend/src/migrations/`](backend/src/migrations) | Schema migrations and idempotent structural seed migrations |
| [`backend/test/`](backend/test) | MySQL/Redis integration suites, HTTP acceptance suites, and chaos/fault-injection scripts |
| [`frontend/`](frontend) | Vue 3.5 + Ant Design Vue 4.2 frontend |
| [`frontend/src/views/resource-ticket/`](frontend/src/views/resource-ticket) | My Requests, Approval Queue, Ticket Tracker, and Ticket Detail views & composables |
| [`frontend/src/api/resource-ticket/`](frontend/src/api/resource-ticket) | Typed API client and CSV blob response parser |
| [`e2e/`](e2e) | Playwright cross-browser E2E suites and screenshot generator |
| [`devenv/`](devenv), [`docker-compose.yml`](docker-compose.yml) | Isolated local development containers (supports multi-worktree port isolation) |
| [`deploy/`](deploy), [`scripts/deploy.sh`](scripts/deploy.sh) | Production container builds (Nginx + non-root API/Worker), compose stack, backup, and rollback scripts |
| [`examples/`](examples) | Zero-dependency Node.js 22 CLI client (`ticket-cli.mjs`) |
| [`benchmark/`](benchmark) | Concurrency 1/5/10 latency and memory benchmark runner (`run-metrics.mjs`) |
| [`scripts/devenv.sh`](scripts/devenv.sh) | Unified developer CLI for VM setup, builds, tests, and fault drills |
| [`docs/`](docs) | Architecture specs, ADRs, deployment checklists, validation reports, and walkthroughs |

## Upstream Attribution

This repository imports two MIT-licensed admin starters at pinned commits via `git subtree --squash` and builds the entire VM provisioning domain on top:

| Directory | Upstream Project | Pinned Commit |
| --- | --- | --- |
| `backend/` | [buqiyuan/nest-admin](https://github.com/buqiyuan/nest-admin) | `5b549e5` |
| `frontend/` | [buqiyuan/vue3-antdv-admin](https://github.com/buqiyuan/vue3-antdv-admin) | `6a112f4` |

- **Reused from upstream**: authentication & image captcha, RBAC guards, user/department/role/menu admin CRUD, system parameter config, TypeORM/Redis/Bull wiring, and Vue dynamic table/form scaffolding.
- **Upstream modifications**: minimal wiring across upstream files (module registration, domain error codes, configurable throttle thresholds, default English locale, and permission code types).
- **Built from scratch in this repo**: the entire `resource-ticket` and `mock-cloud` backend modules, standalone `worker` process & reconciler, database migrations, 4 Vue 3 ticket workflow views & composables, unit/integration/acceptance/Playwright E2E suites, chaos & Redis fault-injection harnesses, isolated Colima/Docker dev environment, and production deployment stack.

## Scope and Known Limitations

**Intentional Boundaries**

- Supports a single resource type (development cloud VM) and single-tier department manager approval; does not bill against live AWS/GCP accounts (the external `http` driver is verified against a controlled stub server).
- Benchmarked at concurrency 1 / 5 / 10 (30 requests per tier) for small internal engineering teams rather than high-RPS public traffic.
- Multi-worker chaos drills verify 2 worker replicas on a single host; multi-host distributed deployments have not been load-tested.
- Local `devenv.sh` orchestration is verified on Apple Silicon macOS with Colima, while GitHub Actions CI runs all build, lint, unit, integration, and security gates on Ubuntu 24.04 Linux runners.

**Known Technical Trade-offs**

- **At-most-once VM creation relies on provider idempotency keys.** Integrating a cloud API without native idempotency tokens requires adding lease renewal heartbeats or fencing tokens first.
- **Full Redis outage affects upstream auth middleware.** Upstream JWT/session checks read Redis on every request; the `3s` bounded wait specifically protects post-auth Bull enqueueing and worker reconciliation row locks.
- **Append-only audit events are enforced at the application layer** rather than via separate MySQL triggers or restricted DB roles.

## Documentation

Detailed engineering design docs, ADRs, and raw test/fault-injection logs live under [`docs/`](docs) (primarily authored in Chinese during initial development):

| Document | Contents |
| --- | --- |
| [Architecture Specification][doc-architecture] | Runtime topology, schema design, state machine, RBAC scoping, concurrency control, lease lifecycle, reconciler, and trade-offs |
| [MVP Implementation Plan][doc-mvp-plan] | Product requirements, key technical decisions, implementation units, and verification contracts |
| [Hardening Plan][doc-hardening-plan] | Bounded Redis waits, fault injection, multi-worker safety, and cross-browser E2E gates |
| [MVP Test Report][doc-mvp-report] | Initial unit, integration, acceptance, and E2E verification results |
| [Hardening Test Report][doc-hardening-report] | Before/after lock-hold measurements under Redis pauses, clean-VM bootstrap verification, and multi-worker `kill -9` logs |
| [Production Readiness Report][doc-prod-report] | Production container hardening, external HTTP driver, SSRF/AES-GCM checks, and backup/restore drills |
| [Engineering Metrics Report][doc-metrics-report] | Concurrency 1/5/10 p50/p95 latency, throughput, and memory footprint measurements |
| [Pre-Launch Checklist][doc-checklist] | Security, observability, and backup/recovery checklist |
| [Cloud Deployment Research][doc-cloud-research] | Free/low-cost cloud hosting evaluation and cost breakdown |
| [Demo Walkthrough][doc-demo] | Step-by-step UI fault-recovery and CLI replay guide |

## Contributing

Issues and Pull Requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for local development workflow, required verification suites per change area, and CI baseline rules.

1. Branch from `main` using `feat/...`, `fix/...`, or `docs/...`.
2. Add or update tests at the appropriate layer (`test`, `test:int`, `acceptance`, `fe:check`, `e2e`) and run the relevant checks via `scripts/devenv.sh`.
3. Follow Conventional Commits (`type(scope): summary`, e.g., `fix(resource-ticket): cap Redis wait time during reconciler requeue`).
4. Describe what changed, why, and which verification commands were run (attach screenshots for UI changes).

## License

Released under the [MIT License](LICENSE). Upstream starter licenses are preserved in `backend/LICENSE` and `frontend/LICENSE`.

## Acknowledgments

- [nest-admin](https://github.com/buqiyuan/nest-admin) — backend admin foundation (auth, RBAC, system config, and Bull wiring).
- [vue3-antdv-admin](https://github.com/buqiyuan/vue3-antdv-admin) — frontend admin foundation (layout, dynamic routing, schema forms, and tables).

Both upstream projects are published by buqiyuan under the MIT License.

[shot-my]: docs/assets/readme/my-tickets.png "My Requests"
[shot-approval]: docs/assets/readme/approval-queue.png "Approval Queue"
[shot-timeline-ok]: docs/assets/readme/timeline-provisioned.png "Audit Timeline (Provisioned)"
[shot-failed]: docs/assets/readme/detail-failed-retry.png "Failed Ticket Detail & Retry"
[shot-timeline-failed]: docs/assets/readme/detail-timeline.png "Audit Timeline (Failed Round)"
[shot-track]: docs/assets/readme/track-audit.png "Ticket Tracker (Auditor Scope)"

[doc-architecture]: docs/architecture/resource-ticket-architecture.md
[doc-mvp-plan]: docs/plans/2026-11-27-001-feat-resource-ticket-mvp-plan.md
[doc-hardening-plan]: docs/plans/2026-11-27-002-feat-resource-ticket-hardening-plan.md
[doc-mvp-report]: docs/validation/2026-11-27-resource-ticket-mvp-test-report.md
[doc-hardening-report]: docs/validation/2026-11-27-resource-ticket-hardening-test-report.md
[doc-prod-report]: docs/validation/2026-11-28-production-readiness-test-report.md
[doc-metrics-report]: docs/validation/2026-12-01-engineering-metrics-report.md
[doc-checklist]: docs/operations/pre-launch-checklist.md
[doc-cloud-research]: docs/operations/cloud-deployment-research.md
[doc-demo]: docs/deliverables/demo-walkthrough.md
