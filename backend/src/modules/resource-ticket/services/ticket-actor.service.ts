import { Injectable } from '@nestjs/common'
import { InjectEntityManager } from '@nestjs/typeorm'
import { EntityManager } from 'typeorm'

import { BusinessException } from '~/common/exceptions/biz.exception'
import { ErrorEnum } from '~/constants/error-code.constant'

import { TicketActor } from '../domain/ticket-scope'

interface ActorRow {
  id: number
  username: string
  nickname: string | null
  status: number
  dept_id: number | null
  dept_name: string | null
}

/**
 * 调用者解析（KTD2）：每次请求都从数据库读取当前部门；角色优先使用 RbacGuard 已写入的
 * 数据库当前角色，缺失时（例如非 HTTP 调用）回查 sys_user_roles，口径与上游一致。
 * 不从 JWT 读取部门，角色撤销与部门调动立即生效。
 */
@Injectable()
export class TicketActorService {
  constructor(@InjectEntityManager() private readonly em: EntityManager) {}

  async resolve(authUser: Pick<IAuthUser, 'uid' | 'roles'>): Promise<TicketActor> {
    const rows: ActorRow[] = await this.em.query(
      'SELECT u.id, u.username, u.nickname, u.status, u.dept_id, d.name AS dept_name '
      + 'FROM sys_user u LEFT JOIN sys_dept d ON d.id = u.dept_id WHERE u.id = ?',
      [authUser.uid],
    )
    const row = rows[0]
    if (!row || Number(row.status) !== 1)
      throw new BusinessException(ErrorEnum.INVALID_LOGIN)

    const roles = Array.isArray(authUser.roles) ? authUser.roles : await this.loadRoleValues(authUser.uid)
    return {
      uid: Number(row.id),
      name: row.nickname || row.username,
      deptId: row.dept_id === null ? null : Number(row.dept_id),
      deptName: row.dept_name,
      roles,
    }
  }

  private async loadRoleValues(uid: number): Promise<string[]> {
    const rows: { value: string }[] = await this.em.query(
      'SELECT r.value FROM sys_user_roles ur INNER JOIN sys_role r ON r.id = ur.role_id WHERE ur.user_id = ?',
      [uid],
    )
    return rows.map(r => r.value)
  }
}
