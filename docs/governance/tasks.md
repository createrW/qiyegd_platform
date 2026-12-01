# 任务 DAG 与文件所有权台账（Tasks Ledger）

状态流转：`TODO → READY → RUNNING → IMPLEMENTED → IN_REVIEW → VERIFIED → MERGED → ACCEPTED`

| 任务 ID | 阶段 | 角色 | 前置依赖 | 独占/允许修改范围 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **T1-ARCH** | Phase 1 | `architect-research` | Phase 0 | 只读调研 -> `docs/governance/reports/phase1-architect.md` | **ACCEPTED** |
| **T1-SEC** | Phase 1 | `security-engineer` | Phase 0 | `docs/governance/reports/phase1-security.md` | **ACCEPTED** |
| **T1-SRE** | Phase 1 | `sre-delivery` | Phase 0 | `docs/governance/reports/phase1-sre.md` | **ACCEPTED** |
| **T1-QA** | Phase 1 | `qa-eval-reviewer` | Phase 0 | `docs/governance/reports/phase1-qa.md` | **ACCEPTED** |
| **T2-ADR** | Phase 2 | 主控 | Phase 1 | `docs/architecture/adr-001-*`, `docs/governance/*` | **ACCEPTED** |
| **T3-ISO** | Phase 3 | `sre-delivery` | T2-ADR | `docker-compose.yml`, `scripts/devenv.sh`, `devenv/bootstrap.sh`, `devenv/git-hooks/pre-commit`, `.gitignore` | **MERGED** |
| **T3-VERIFY** | Phase 3 | `qa-eval-reviewer` | T3-ISO | `docs/governance/reports/phase3-isolation.md`（不改代码） | **ACCEPTED** |
| **T4-SEC** | Phase 4 | `security-engineer` | T3-VERIFY | `backend/src/modules/resource-ticket/security/*`, `backend/src/modules/resource-ticket/domain/csv.ts`, `csv.spec.ts` | **MERGED** |
| **T4-BE** | Phase 4 | `backend-concurrency` | T4-SEC（或契约接口就绪并行后集成） | `backend/src/modules/resource-ticket/worker/*`, `resource-ticket.config*`, `resource-ticket.module.ts`, `ops/res-metrics*`, `ops/ops.controller.ts`, `ticket.controller.ts`, `services/ticket-command.service.ts`, `domain/retry-policy*`, `backend/test/**` | **MERGED** |
| **T4-UX** | Phase 4 | `ux-integration` | T3-VERIFY | `frontend/src/views/resource-ticket/**`, `frontend/tests/**`, `examples/*` | **MERGED** |
| **T4-SRE** | Phase 4 | `sre-delivery` | T3-VERIFY | `deploy/**`, `scripts/deploy.sh`, `benchmark/*`, `docs/operations/pre-launch-checklist.md`, `docs/operations/cloud-deployment-research.md` | **MERGED** |
| **T5-GATE** | Phase 5–6 | `qa-eval-reviewer` | T4-* | 全门禁、反例与统一候选 SHA 复审 -> `docs/governance/reports/phase5-gate.md` | **ACCEPTED** |
| **T7-DELIVER** | Phase 7 | 主控 + `sre-delivery` + `ux-integration` | T5-GATE | 生产演练、备份恢复、实测 Metrics、图与 Demo、`resume_shine`、文档同步 | **ACCEPTED** |
| **T8-SIGNOFF** | Phase 8 | `qa-eval-reviewer` + 主控 | T7-DELIVER | 最终用户视角独立复查与签收 -> `docs/governance/reports/phase8-signoff.md` | **ACCEPTED** |
