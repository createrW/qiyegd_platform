import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common'
import Redis from 'ioredis'

import { InjectRedis } from '~/common/decorators/inject-redis.decorator'

import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { WORKER_HEARTBEAT_KEY_PREFIX, WORKER_ID, WORKER_LAST_SEEN_KEY, WORKER_LAST_SEEN_TTL_SECONDS } from '../resource-ticket.constants'

/**
 * worker 心跳（R20）：每 5 秒写带 15 秒过期的在线键，同时刷新保留 24 小时的最近心跳时间；
 * 正常退出时删除在线键，使页面立即显示离线。
 */
@Injectable()
export class WorkerHeartbeatService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(WorkerHeartbeatService.name)
  private timer: NodeJS.Timeout | null = null

  constructor(
    @InjectRedis() private readonly redis: Redis,
    @Inject(WORKER_ID) private readonly workerId: string,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  get heartbeatKey(): string {
    return `${WORKER_HEARTBEAT_KEY_PREFIX}${this.workerId}`
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.beat()
    this.timer = setInterval(() => {
      this.beat().catch(error => this.logger.warn(`写入心跳失败：${(error as Error)?.message}`))
    }, this.config.heartbeatIntervalMs)
    this.logger.log(`心跳已启动：${this.heartbeatKey}（每 ${this.config.heartbeatIntervalMs}ms，过期 ${this.config.heartbeatTtlSeconds}s）`)
  }

  async beat(): Promise<void> {
    const now = String(Date.now())
    await this.redis
      .multi()
      .set(this.heartbeatKey, now, 'EX', this.config.heartbeatTtlSeconds)
      .set(WORKER_LAST_SEEN_KEY, now, 'EX', WORKER_LAST_SEEN_TTL_SECONDS)
      .exec()
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer)
      clearInterval(this.timer)
    this.timer = null
    await this.redis.del(this.heartbeatKey).catch(() => undefined)
  }
}
