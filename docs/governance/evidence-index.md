# 证据索引（Evidence Index）

| 证据类别 | 路径 | 说明 | 状态 |
| --- | --- | --- | --- |
| Phase 1 调研报告 | `docs/governance/reports/phase1-architect.md`、`phase1-security.md`、`phase1-sre.md`、`phase1-qa.md` | 四专家基线调研与逐行发现 | 已生成 |
| ADR-001 | `docs/architecture/adr-001-product-route-and-contracts.md` | 路线 A/B 对比、选型依据、初始评分、工期估算 | 已生成 |
| 冻结契约与 DoD | `docs/governance/contracts.md` | 业务不变量、安全/并发/隔离/部署契约 | 已生成 |
| Phase 3 隔离证据 | `docs/governance/reports/phase3-isolation.md` | A/B 多环境与端口隔离无串扰实测（PASS） | 已生成（ACCEPTED） |
| Phase 5 门禁报告 | `docs/governance/reports/phase5-gate.md` | 12/12 项自动化门禁与故障演练复审通过 | 已生成（ACCEPTED） |
| Phase 7 生产恢复演练 | `docs/governance/reports/phase7-prod-recovery.md` | 生产 Docker/Nginx 冷启动、加密外部开通与 SHA-256 备份恢复演练 | 已生成（ACCEPTED） |
| Phase 7 指标报告 | `docs/validation/2026-12-01-engineering-metrics-report.md` | 并发 1/5/10 幂等提交与异步开通端到端 P50/P95、RPS 与内存实测 | 已生成（ACCEPTED） |
| 免费云调研报告 | `docs/operations/cloud-deployment-research.md` | 2026-12-01 官方条款、Upstash 命令消耗测算与成本边界 | 已生成（ACCEPTED） |
| 上线前置清单（U15） | `docs/operations/pre-launch-checklist.md` | 计划 003 U15 补齐 + 运维 Runbook | 已生成（ACCEPTED） |
| 架构与恢复图 | `docs/architecture/diagrams/*.mmd` | 系统架构、请求开通时序、故障恢复 Mermaid 图表 | 已生成（ACCEPTED） |
| Demo 与讲解 | `docs/deliverables/demo-walkthrough.md`、`demo-terminal-session.txt` | 合成数据 Demo 过程、8 张刷新截图、脱敏终端回放与 2-3 分钟讲解 | 已生成（ACCEPTED） |
| `resume_shine` | `docs/deliverables/resume-shine.md` | 三分类严谨台账与三角色英文简历 bullet（严格对齐实测证据） | 已生成（ACCEPTED） |
| Phase 8 最终签收 | `docs/governance/reports/phase8-signoff.md` | 独立 QA 零上下文复审最终签收结论（`APPROVED`） | 已生成（ACCEPTED） |
