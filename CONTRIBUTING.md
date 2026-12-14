# Contributing Guide

Thank you for your interest in improving the Cloud VM Request and Provisioning Platform. Please review [Scope and Known Limitations](README.md#scope-and-known-limitations) before proposing large feature additions.

## Reporting Bugs

Search [Issues](https://github.com/createrW/qiyegd_platform/issues) first to avoid duplicates. When opening a bug report, include:

- Reproduction steps, expected behavior, and actual behavior;
- Commit hash (`git rev-parse --short HEAD`) and host environment (macOS and Colima versions);
- Relevant logs from `scripts/devenv.sh logs api` or `scripts/devenv.sh logs worker` (strip any tokens or passwords before posting).

## Feature Proposals

Open an issue describing the concrete operational problem you want to solve and why the current workflow does not cover it. Because this project intentionally focuses on consistency, access control, and async reliability within a compact scope, proposals outside those boundaries may be declined.

## Local Development

Follow [Installation](README.md#installation) to bootstrap the Colima VM. All commands run inside containers through `scripts/devenv.sh`.

| Modified Area | How to Apply Changes |
| --- | --- |
| `frontend/src` | The `web` container runs Vite with HMR. If a change does not pick up, restart the container: `DOCKER_CONTEXT=colima-qiyegd docker compose restart web` |
| `backend/src` | Run `scripts/devenv.sh build` to recompile and restart `api` and `worker` |
| Database schema | Add a migration under `backend/src/migrations/` and run `scripts/devenv.sh migrate` |
| `backend/.env.development` | Run `scripts/devenv.sh build` after editing |

Engineering conventions:

- Keep modifications to upstream starter files in `backend/` and `frontend/` minimal and document why any upstream edit is necessary in your PR.
- Always write and compare lease/retry timestamps using MySQL database time rather than Node.js process clocks.
- Express state transitions as single conditional `UPDATE` statements and resolve `0`-row conflicts by inspecting current database state rather than check-then-act reads.

## Verification Requirements

Add or update tests whenever behavior changes, and run the suites matching the touched layers before opening a PR:

| Area Changed | Minimum Required Checks |
| --- | --- |
| Domain rules, config validation, pure helpers | `scripts/devenv.sh test` |
| Transactions, concurrency, idempotency, leases, reconciler, queues | `scripts/devenv.sh test:int` |
| HTTP endpoints, RBAC scoping, business codes | `scripts/devenv.sh acceptance` |
| Frontend pages, composables, and API client | `scripts/devenv.sh fe:check` and `scripts/devenv.sh e2e` |
| Any code change | `scripts/devenv.sh lint` (plus `scripts/devenv.sh audit` if dependencies or lockfiles changed) |
| `.github/workflows/` | `actionlint` plus a real run of any modified script under `scripts/checks/` |
| Worker execution & recovery | `scripts/devenv.sh crash-test` (plus `redis-fault-test` for Redis paths and `multi-worker-test` for lease/reconciler changes) |
| `scripts/devenv.sh` & `devenv/` | `/bin/bash -n scripts/devenv.sh` and exercise the modified subcommands |
| `deploy/` & `scripts/deploy.sh` | `/bin/bash -n scripts/deploy.sh` plus an isolated container build, migration, and backup/restore smoke test |
| `examples/` & `benchmark/` | `node --check examples/ticket-cli.mjs` and `node --check benchmark/run-metrics.mjs` |

### CI and Baselines

On pushes to `main` and pull requests, `.github/workflows/ci.yml` runs three jobs: `backend` (typecheck, unit tests, lint, MySQL/Redis integration tests), `frontend` (`fe-check.sh`, full lint baseline check, E2E TypeScript check), and `security` (dependency vulnerability audit and Gitleaks secret scan, also scheduled weekly).

Because upstream starter code carries pre-existing lint diagnostics and dependency advisories, full-repo lint and `pnpm audit` compare results against `scripts/checks/baselines/`, failing if any new file or new high/critical advisory appears outside the baseline or if any project-owned file reports a single error or warning.

## Commits and Pull Requests

1. Create a topic branch from `main` (`feat/...`, `fix/...`, `docs/...`).
2. Use Conventional Commits: `type(scope): concise summary` (`feat`, `fix`, `docs`, `test`, `refactor`, `chore`), for example:

   ```text
   fix(resource-ticket): cap Redis wait time on enqueue and reconciler requeue
   test(e2e): verify cross-browser ticket flow on Firefox and WebKit
   ```

3. Include what changed, why, and verification output in the PR description, along with screenshots for any UI updates.
