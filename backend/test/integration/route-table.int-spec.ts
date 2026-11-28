/**
 * 计划 003 U13：越权表的完整性——控制器上的路由与访问方式必须和 test/support/route-table.ts 完全一致。
 * 新增或删除一条路由、改了权限码却没有更新越权表，这里都会失败（CI 会运行）。不需要数据库，只读 Nest 的装饰器元数据。
 */
import { RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'

import { ALLOW_ANON_KEY, PERMISSION_KEY, PUBLIC_KEY } from '~/modules/auth/auth.constant'
import { MockCloudController } from '~/modules/mock-cloud/mock-cloud.controller'
import { OpsController } from '~/modules/resource-ticket/ops/ops.controller'
import { TicketController } from '~/modules/resource-ticket/ticket.controller'

import { Access, ROLES, ROUTE_TABLE } from '../support/route-table'

/** 越权表覆盖的控制器：工单、运维概览与模拟云 */
const CONTROLLERS = [TicketController, OpsController, MockCloudController]

interface ControllerRoute {
  signature: string
  access: Access
}

const joinPath = (...parts: (string | undefined)[]) => parts.flatMap(part => (part ?? '').split('/')).filter(Boolean).join('/')

function accessOf(controller: object, handler: object): Access {
  if (Reflect.getMetadata(PUBLIC_KEY, handler) || Reflect.getMetadata(PUBLIC_KEY, controller))
    return { kind: 'public' }
  const permission = Reflect.getMetadata(PERMISSION_KEY, handler) ?? Reflect.getMetadata(PERMISSION_KEY, controller)
  if (permission)
    return { kind: 'permission', code: Array.isArray(permission) ? permission.join(',') : String(permission) }
  if (Reflect.getMetadata(ALLOW_ANON_KEY, handler) || Reflect.getMetadata(ALLOW_ANON_KEY, controller))
    return { kind: 'login' }
  // 没有任何访问声明：全局守卫会要求登录与权限，越权表里没有对应写法，这里显式暴露出来
  return { kind: 'login', code: '（未声明访问方式）' } as unknown as Access
}

function controllerRoutes(): ControllerRoute[] {
  return CONTROLLERS.flatMap((controller) => {
    const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string
    return Object.getOwnPropertyNames(controller.prototype)
      .filter(name => name !== 'constructor')
      .flatMap((name) => {
        const handler = controller.prototype[name]
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined
        if (path === undefined)
          return []
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number]
        return [{ signature: `${method} ${joinPath(prefix, path)}`, access: accessOf(controller, handler) }]
      })
  })
}

/** 越权表里模拟云写作 mock-token，在元数据上表现为 @Public（令牌头由控制器自己校验） */
const asMetadataAccess = (access: Access): Access => (access.kind === 'mock-token' ? { kind: 'public' } : access)

describe('越权表的完整性（计划 003 U13）', () => {
  const tableRoutes = ROUTE_TABLE.filter(route => route.source === 'controller')

  it('控制器上的路由与越权表完全一致，多一条或少一条都失败', () => {
    const actual = controllerRoutes().map(route => route.signature).sort()
    const expected = tableRoutes.map(route => `${route.method} ${joinPath(route.path)}`).sort()
    expect(actual).toEqual(expected)
    expect(new Set(expected).size).toBe(expected.length)
  })

  it('每条路由的访问方式（权限码、登录即可、公开）与越权表一致', () => {
    const byRoute = new Map(controllerRoutes().map(route => [route.signature, route.access]))
    for (const route of tableRoutes)
      expect({ route: route.key, access: byRoute.get(`${route.method} ${joinPath(route.path)}`) }).toEqual({ route: route.key, access: asMetadataAccess(route.access) })
  })

  it('越权表自身完整：每条路由对每个角色都有预期，带 :id 的工单路由都写了跨部门预期，key 不重复', () => {
    for (const route of ROUTE_TABLE) {
      expect(Object.keys(route.expect).sort()).toEqual([...ROLES].sort())
      if (route.path.includes(':id'))
        expect({ route: route.key, crossDept: route.crossDept }).toEqual({ route: route.key, crossDept: expect.any(String) })
    }
    expect(new Set(ROUTE_TABLE.map(route => route.key)).size).toBe(ROUTE_TABLE.length)
    // 除公开路由与模拟云外，匿名一律 401
    for (const route of ROUTE_TABLE.filter(item => item.access.kind !== 'public' && item.access.kind !== 'mock-token'))
      expect({ route: route.key, anonymous: route.expect.anonymous }).toEqual({ route: route.key, anonymous: 'unauthenticated' })
  })
})
