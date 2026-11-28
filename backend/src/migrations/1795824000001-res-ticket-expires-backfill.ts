import { MigrationInterface, QueryRunner } from 'typeorm'

/**
 * 计划 003 KTD6：给存量的开通成功工单回填到期时间。
 * 只处理到期时间为空的开通成功工单：取 finished_at 加申请天数；finished_at 为空时取该工单最早的开通成功事件时间。
 * 两者都没有时保持为空。只更新为空的行，所以可重复执行。
 *
 * down 把开通成功工单的到期时间全部置空，其中也包括新代码在开通时写入的值。新代码写入的规则与这里相同
 * （同一条更新里 finished_at 与到期时间都取数据库时钟），所以再次执行 up 会算出相同的值。
 */
export class ResTicketExpiresBackfill1795824000001 implements MigrationInterface {
  name = 'ResTicketExpiresBackfill1795824000001'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'UPDATE `res_ticket` t SET t.`expires_at` = DATE_ADD('
      + 'COALESCE(t.`finished_at`, (SELECT MIN(e.`created_at`) FROM `res_ticket_event` e WHERE e.`ticket_id` = t.`id` AND e.`event_type` = \'PROVISIONED\')), '
      + 'INTERVAL t.`duration_days` DAY) '
      + 'WHERE t.`status` = \'PROVISIONED\' AND t.`expires_at` IS NULL',
    )
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('UPDATE `res_ticket` SET `expires_at` = NULL WHERE `status` = \'PROVISIONED\'')
  }
}
