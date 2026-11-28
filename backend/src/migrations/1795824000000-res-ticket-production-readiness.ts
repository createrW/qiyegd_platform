import { MigrationInterface, QueryRunner } from 'typeorm'

/**
 * 计划 003 的表结构：轮次额度与到期时间（KTD3、KTD6）、审批队列排序索引（KTD7）、对账器的逐行状态（KTD8）。
 * 新列都有默认值或允许为空，旧代码在新表结构上照常运行。列定义与实体逐字一致，保证 schema:log 对这些表无差异。
 * down 先删索引再删列。
 */
export class ResTicketProductionReadiness1795824000000 implements MigrationInterface {
  name = 'ResTicketProductionReadiness1795824000000'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE \`res_ticket\` ADD \`round_credit\` int NOT NULL COMMENT '轮次额度：有效上限等于配置的轮次上限加本列' DEFAULT '0'`)
    await queryRunner.query(`ALTER TABLE \`res_ticket\` ADD \`expires_at\` datetime(3) NULL COMMENT '到期时间：开通成功时间加申请天数'`)
    await queryRunner.query(`ALTER TABLE \`res_ticket_execution\` ADD \`requeue_count\` int NOT NULL COMMENT '对账器补投次数' DEFAULT '0'`)
    await queryRunner.query(`ALTER TABLE \`res_ticket_execution\` ADD \`reconcile_failures\` int NOT NULL COMMENT '对账连续失败次数，达到上限后暂停对账' DEFAULT '0'`)
    await queryRunner.query(`ALTER TABLE \`res_ticket_execution\` ADD \`last_reconciled_at\` datetime(3) NULL COMMENT '最近一次对账检查时间'`)
    await queryRunner.query(`CREATE INDEX \`idx_res_ticket_dept_status_submitted\` ON \`res_ticket\` (\`applicant_dept_id\`, \`status\`, \`submitted_at\`, \`id\`)`)
    await queryRunner.query(`CREATE INDEX \`idx_res_ticket_status_expires\` ON \`res_ticket\` (\`status\`, \`expires_at\`)`)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX \`idx_res_ticket_status_expires\` ON \`res_ticket\``)
    await queryRunner.query(`DROP INDEX \`idx_res_ticket_dept_status_submitted\` ON \`res_ticket\``)
    await queryRunner.query(`ALTER TABLE \`res_ticket_execution\` DROP COLUMN \`last_reconciled_at\``)
    await queryRunner.query(`ALTER TABLE \`res_ticket_execution\` DROP COLUMN \`reconcile_failures\``)
    await queryRunner.query(`ALTER TABLE \`res_ticket_execution\` DROP COLUMN \`requeue_count\``)
    await queryRunner.query(`ALTER TABLE \`res_ticket\` DROP COLUMN \`expires_at\``)
    await queryRunner.query(`ALTER TABLE \`res_ticket\` DROP COLUMN \`round_credit\``)
  }
}
