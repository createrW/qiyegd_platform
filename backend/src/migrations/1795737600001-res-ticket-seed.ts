import { MigrationInterface, QueryRunner } from 'typeorm'

/**
 * 资源工单的结构性种子（任何环境都需要）：角色、菜单与按钮权限、角色菜单关系、mock 模式参数。
 * 演示部门与演示账号不在这里写入，由 scripts/seed-demo.ts 在非生产环境写入（KTD15）。
 * 全部使用固定 id 并可重复执行。
 */
const ROLE_IDS = [100, 101, 102]
const MENU_IDS = [200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210]

/** [id, parent_id, path, name, permission, type(0 目录/1 菜单/2 按钮), icon, order_no, component, keep_alive, show] */
type MenuRow = [number, number | null, string | null, string, string | null, number, string, number, string | null, number, number]

const MENUS: MenuRow[] = [
  [200, null, '/resource-ticket', '资源工单', null, 0, 'ant-design:cloud-server-outlined', 10, '', 0, 1],
  [201, 200, '/resource-ticket/my', '我的申请', 'res:ticket:list', 1, 'ant-design:file-add-outlined', 1, 'resource-ticket/my/index', 0, 1],
  [202, 201, null, '新建申请', 'res:ticket:create', 2, '', 1, null, 0, 1],
  [203, 201, null, '编辑与撤回', 'res:ticket:update', 2, '', 2, null, 0, 1],
  [204, 201, null, '重试开通', 'res:ticket:retry', 2, '', 3, null, 0, 1],
  [205, 201, null, '查看详情', 'res:ticket:read', 2, '', 4, null, 0, 1],
  [206, 200, '/resource-ticket/approval', '审批队列', 'res:ticket:approval', 1, 'ant-design:audit-outlined', 2, 'resource-ticket/approval/index', 0, 1],
  [207, 206, null, '审批', 'res:ticket:approve', 2, '', 1, null, 0, 1],
  [208, 200, '/resource-ticket/track', '工单追踪', 'res:ticket:track', 1, 'ant-design:file-search-outlined', 3, 'resource-ticket/track/index', 0, 1],
  [209, 208, null, '导出', 'res:ticket:export', 2, '', 1, null, 0, 1],
  [210, 200, '/resource-ticket/detail', '工单详情', 'res:ticket:read', 1, 'ant-design:profile-outlined', 9, 'resource-ticket/detail/index', 0, 0],
]

/** 角色 -> 菜单（员工、主管、审计员）；主管同时绑定员工角色，菜单取并集 */
const ROLE_MENUS: Record<number, number[]> = {
  100: [200, 201, 202, 203, 204, 205, 210],
  101: [200, 206, 207, 208, 209, 210],
  102: [200, 205, 208, 209, 210],
}

export class ResTicketSeed1795737600001 implements MigrationInterface {
  name = 'ResTicketSeed1795737600001'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'INSERT IGNORE INTO `sys_role` (`id`, `value`, `name`, `remark`, `status`, `default`) VALUES '
      + '(100, \'res_employee\', \'资源申请-员工\', \'可提交与跟踪本人的资源申请\', 1, 0), '
      + '(101, \'res_manager\', \'资源申请-部门主管\', \'审批本部门他人申请，查看与导出本部门工单\', 1, 0), '
      + '(102, \'res_auditor\', \'资源申请-审计员\', \'只读查看并导出全部工单与审计时间线\', 1, 0)',
    )

    for (const menu of MENUS) {
      await queryRunner.query(
        'INSERT IGNORE INTO `sys_menu` (`id`, `parent_id`, `path`, `name`, `permission`, `type`, `icon`, `order_no`, `component`, `keep_alive`, `show`, `status`, `is_ext`, `ext_open_mode`, `active_menu`) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 1, NULL)',
        menu,
      )
    }

    for (const [roleId, menuIds] of Object.entries(ROLE_MENUS)) {
      for (const menuId of menuIds)
        await queryRunner.query('INSERT IGNORE INTO `sys_role_menus` (`role_id`, `menu_id`) VALUES (?, ?)', [Number(roleId), menuId])
    }

    await queryRunner.query(
      'INSERT INTO `sys_config` (`key`, `name`, `value`, `remark`) '
      + 'SELECT \'res_mock_cloud_mode\', \'资源工单-模拟开通模式\', \'success\', \'success / fail / timeout / flaky，仅本地演示使用\' FROM DUAL '
      + 'WHERE NOT EXISTS (SELECT 1 FROM `sys_config` WHERE `key` = \'res_mock_cloud_mode\')',
    )
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const roles = ROLE_IDS.join(', ')
    const menus = MENU_IDS.join(', ')
    // 上游 sys_user_roles 对 sys_role 的外键不级联：先解除所有用户与这些角色的绑定
    await queryRunner.query(`DELETE FROM \`sys_user_roles\` WHERE \`role_id\` IN (${roles})`)
    await queryRunner.query(`DELETE FROM \`sys_role_menus\` WHERE \`role_id\` IN (${roles}) OR \`menu_id\` IN (${menus})`)
    await queryRunner.query(`DELETE FROM \`sys_menu\` WHERE \`id\` IN (${menus}) ORDER BY \`id\` DESC`)
    await queryRunner.query(`DELETE FROM \`sys_role\` WHERE \`id\` IN (${roles})`)
    await queryRunner.query('DELETE FROM `sys_config` WHERE `key` = \'res_mock_cloud_mode\'')
  }
}
