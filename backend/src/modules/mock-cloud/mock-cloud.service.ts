import { randomBytes, randomInt } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import { Inject, Injectable, Logger } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'

import { isDuplicateEntry } from '~/modules/resource-ticket/utils/mysql-errors'
import { ParamConfigService } from '~/modules/system/param-config/param-config.service'

import { CreateInstanceDto } from './dto/create-instance.dto'
import { MockCloudInstanceEntity } from './entities/mock-cloud-instance.entity'
import { MockCloudRequestEntity } from './entities/mock-cloud-request.entity'
import {
  FLAKY_FAILURES_PER_KEY,
  MOCK_CLOUD_SETTINGS,
  MOCK_MODE_PARAM_KEY,
  MockCloudMode,
  MockCloudOutcome,
  MockErrorBody,
  MockInstanceBody,
} from './mock-cloud.constants'
import { MockCloudSettings } from './mock-cloud.settings'

export interface MockCloudResult {
  httpStatus: number
  body: MockInstanceBody | MockErrorBody
}

const VALID_MODES = new Set<string>(Object.values(MockCloudMode))

function newInstanceId(): string {
  return `i-${randomBytes(8).toString('hex')}`
}

function newPrivateIp(): string {
  return `10.${randomInt(0, 256)}.${randomInt(0, 256)}.${randomInt(2, 255)}`
}

function toBody(instance: MockCloudInstanceEntity, existing: boolean): MockInstanceBody {
  return {
    instanceId: instance.instanceId,
    privateIp: instance.privateIp,
    status: instance.status,
    spec: instance.spec,
    osImage: instance.osImage,
    idempotencyKey: instance.idempotencyKey,
    createdAt: instance.createdAt.toISOString(),
    existing,
  }
}

/**
 * 模拟云厂商（KTD10）：幂等键已存在时直接返回同一实例（不受模式影响）；否则按参数配置的模式
 * success / fail / timeout / flaky / unauthorized / unprocessable 处理。实例只在成功时落行，并发插入撞唯一键时回读。
 * 每次请求写一条请求日志，供测试与排障断言调用次数。
 */
@Injectable()
export class MockCloudService {
  private readonly logger = new Logger(MockCloudService.name)

  constructor(
    @InjectRepository(MockCloudInstanceEntity) private readonly instances: Repository<MockCloudInstanceEntity>,
    @InjectRepository(MockCloudRequestEntity) private readonly requests: Repository<MockCloudRequestEntity>,
    private readonly params: ParamConfigService,
    @Inject(MOCK_CLOUD_SETTINGS) private readonly settings: MockCloudSettings,
  ) {}

  async createInstance(dto: CreateInstanceDto): Promise<MockCloudResult> {
    const startedAt = Date.now()
    const mode = await this.currentMode()

    const existing = await this.instances.findOneBy({ idempotencyKey: dto.idempotencyKey })
    if (existing)
      return this.returnExisting(dto, mode, existing, startedAt)

    switch (mode) {
      case MockCloudMode.FAIL:
        return this.fail(dto, mode, startedAt)
      case MockCloudMode.FLAKY: {
        const failures = await this.requests.countBy({ idempotencyKey: dto.idempotencyKey, mode, outcome: MockCloudOutcome.FAILED })
        if (failures < FLAKY_FAILURES_PER_KEY)
          return this.fail(dto, mode, startedAt)
        return this.create(dto, mode, MockCloudOutcome.CREATED, startedAt)
      }
      case MockCloudMode.TIMEOUT:
        // 模拟“客户端已超时放弃、服务端仍完成开通”：延迟超过调用方超时后照常创建
        await sleep(this.settings.timeoutDelayMs)
        return this.create(dto, mode, MockCloudOutcome.TIMEOUT_CREATED, startedAt)
      case MockCloudMode.UNAUTHORIZED:
        return this.respondError(dto, mode, 401, { code: 'CREDENTIALS_INVALID', message: '模拟云：调用凭据无效或已过期（mode=unauthorized）' }, startedAt)
      case MockCloudMode.UNPROCESSABLE:
        return this.respondError(dto, mode, 422, { code: 'INVALID_PARAMETER', message: '模拟云：规格与镜像的组合不被接受（mode=unprocessable）' }, startedAt)
      default:
        return this.create(dto, mode, MockCloudOutcome.CREATED, startedAt)
    }
  }

  /** 读取模式参数；缺失或非法时按 success 处理并告警 */
  async currentMode(): Promise<MockCloudMode> {
    const raw = (await this.params.findValueByKey(MOCK_MODE_PARAM_KEY))?.trim().toLowerCase()
    if (raw && VALID_MODES.has(raw))
      return raw as MockCloudMode
    this.logger.warn(`参数 ${MOCK_MODE_PARAM_KEY} 的值 ${JSON.stringify(raw ?? null)} 无效，按 success 处理`)
    return MockCloudMode.SUCCESS
  }

  private async create(dto: CreateInstanceDto, mode: MockCloudMode, outcome: MockCloudOutcome, startedAt: number): Promise<MockCloudResult> {
    try {
      await this.instances.insert({
        idempotencyKey: dto.idempotencyKey,
        instanceId: newInstanceId(),
        ticketId: dto.ticketId ?? null,
        spec: dto.spec,
        osImage: dto.osImage,
        privateIp: newPrivateIp(),
        status: 'RUNNING',
        requestCount: 1,
      })
    }
    catch (error) {
      if (!isDuplicateEntry(error))
        throw error
      const concurrent = await this.instances.findOneByOrFail({ idempotencyKey: dto.idempotencyKey })
      return this.returnExisting(dto, mode, concurrent, startedAt)
    }
    const created = await this.instances.findOneByOrFail({ idempotencyKey: dto.idempotencyKey })
    return this.finish(dto, mode, outcome, { httpStatus: 200, body: toBody(created, false) }, startedAt)
  }

  private async returnExisting(dto: CreateInstanceDto, mode: MockCloudMode, instance: MockCloudInstanceEntity, startedAt: number): Promise<MockCloudResult> {
    await this.instances.increment({ id: instance.id }, 'requestCount', 1)
    return this.finish(dto, mode, MockCloudOutcome.EXISTING, { httpStatus: 200, body: toBody(instance, true) }, startedAt)
  }

  private async fail(dto: CreateInstanceDto, mode: MockCloudMode, startedAt: number): Promise<MockCloudResult> {
    return this.respondError(dto, mode, 503, { code: 'CAPACITY_UNAVAILABLE', message: `模拟云：资源池容量不足（mode=${mode}）` }, startedAt)
  }

  /** 失败响应：不落实例行，请求日志记为 FAILED 并带实际的 HTTP 状态 */
  private async respondError(dto: CreateInstanceDto, mode: MockCloudMode, httpStatus: number, error: MockErrorBody['error'], startedAt: number): Promise<MockCloudResult> {
    return this.finish(dto, mode, MockCloudOutcome.FAILED, { httpStatus, body: { error } }, startedAt)
  }

  private async finish(dto: CreateInstanceDto, mode: MockCloudMode, outcome: MockCloudOutcome, result: MockCloudResult, startedAt: number): Promise<MockCloudResult> {
    await this.requests.insert({
      idempotencyKey: dto.idempotencyKey,
      mode,
      outcome,
      httpStatus: result.httpStatus,
      latencyMs: Date.now() - startedAt,
    })
    return result
  }
}
