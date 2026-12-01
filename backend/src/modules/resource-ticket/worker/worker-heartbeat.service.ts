import { promises as fs } from 'node:fs'

import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown, Optional } from '@nestjs/common'
import Redis from 'ioredis'

import { InjectRedis } from '~/common/decorators/inject-redis.decorator'

import { errorClassOf, ResLog } from '../observability/res-log'
import { ResMetricsService } from '../observability/res-metrics.service'
import { QueueDepth, WorkerSnapshot } from '../ops/worker-snapshot'
import { ProvisionQueueService } from '../queue/provision-queue.service'
import { withRedisTimeout } from '../queue/redis-timeout'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import {
  WORKER_HEARTBEAT_KEY_PREFIX,
  WORKER_ID,
  WORKER_LAST_SEEN_KEY,
  WORKER_LAST_SEEN_TTL_SECONDS,
  WORKER_SNAPSHOT_KEY_PREFIX,
} from '../resource-ticket.constants'
import { ProvisionReconcilerService } from './provision-reconciler.service'

/** MULTI 被中止（exec 返回 null）或其中某条命令出错 */
class HeartbeatWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'HeartbeatWriteError'
  }
}

/**
 * worker 心跳（R20，计划 003 KTD12）：每 5 秒写带 15 秒过期的在线键，并刷新保留 24 小时的最近心跳时间；
 * 写 Redis 成功后才刷新容器内的心跳文件，worker 容器的健康检查以文件的更新时间判断进程是否活着。
 * - 每次写入受 Redis 等待上限约束；定时心跳在上一次未完成时跳过本次，Redis 不答复时不会堆积；
 * - ioredis 的 MULTI 在单条命令出错时不会拒绝，逐条检查 exec() 的结果，全部无错才算写成功；
 * - 启动时先删除遗留的心跳文件（同一容器重启后 /tmp 仍在），正常退出时删除在线键与心跳文件，页面立即显示离线。
 * - 同一个 MULTI 里写入 worker 快照（计划 003 KTD11）：队列深度与对账器最近的扫描统计；队列计数读取失败时快照的队列部分为 null，心跳照常。
 */
@Injectable()
export class WorkerHeartbeatService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new ResLog(WorkerHeartbeatService.name)
  private timer: NodeJS.Timeout | null = null
  private pending: Promise<void> | null = null

  constructor(
    @InjectRedis() private readonly redis: Redis,
    @Inject(WORKER_ID) private readonly workerId: string,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
    private readonly queue: ProvisionQueueService,
    private readonly reconciler: ProvisionReconcilerService,
    @Optional() private readonly metrics?: ResMetricsService,
  ) {}

  get heartbeatKey(): string {
    return `${WORKER_HEARTBEAT_KEY_PREFIX}${this.workerId}`
  }

  get snapshotKey(): string {
    return `${WORKER_SNAPSHOT_KEY_PREFIX}${this.workerId}`
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.removeHeartbeatFile()
    // 首次心跳是启动的一部分：失败即抛出，由启动流程记录并以 1 退出（计划 003 KTD13）
    await this.beat()
    this.timer = setInterval(() => void this.tick(), this.config.heartbeatIntervalMs)
    this.log.info('heartbeat.started', { workerId: this.workerId })
  }

  /** 定时心跳：上一次未完成就跳过本次；失败只记日志，心跳文件不刷新，健康检查会在 30 秒后看到 */
  async tick(): Promise<void> {
    if (this.pending) {
      this.log.warn('heartbeat.skipped', { workerId: this.workerId, reason: 'previous_pending' })
      return
    }
    this.pending = this.beat()
      .catch((error) => {
        this.log.warn('heartbeat.failed', { workerId: this.workerId, errorClass: errorClassOf(error) })
      })
      .finally(() => {
        this.pending = null
      })
    await this.pending
  }

  async beat(): Promise<void> {
    const now = String(Date.now())
    const snapshot = JSON.stringify(await this.snapshot(now))
    const results = await withRedisTimeout('heartbeat', this.config.redisOpTimeoutMs, () =>
      this.redis
        .multi()
        .set(this.heartbeatKey, now, 'EX', this.config.heartbeatTtlSeconds)
        .set(WORKER_LAST_SEEN_KEY, now, 'EX', WORKER_LAST_SEEN_TTL_SECONDS)
        .set(this.snapshotKey, snapshot, 'EX', this.config.heartbeatTtlSeconds)
        .exec())
    if (results === null)
      throw new HeartbeatWriteError('心跳事务被中止')
    const failed = results.find(([error]) => error)
    if (failed)
      throw new HeartbeatWriteError('心跳写入中有命令失败', { cause: failed[0] })
    await this.touchHeartbeatFile(now)
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer)
      clearInterval(this.timer)
    this.timer = null
    await this.removeHeartbeatFile()
    await withRedisTimeout('heartbeat_delete', this.config.redisOpTimeoutMs, () => this.redis.del(this.heartbeatKey, this.snapshotKey)).catch(() => undefined)
  }

  /** 快照内容；队列计数读取失败只记日志，快照的队列部分为 null */
  private async snapshot(now: string): Promise<WorkerSnapshot> {
    let queue: QueueDepth | null = null
    try {
      queue = await this.queue.jobCounts()
    }
    catch (error) {
      this.log.warn('heartbeat.queue_counts_failed', { workerId: this.workerId, errorClass: errorClassOf(error) })
    }
    const base: WorkerSnapshot = {
      workerId: this.workerId,
      at: new Date(Number(now)).toISOString(),
      queue,
      reconcile: this.reconciler.scanStats(),
    }
    if (this.metrics)
      base.metrics = this.metrics.workerSummary()
    return base
  }

  /** 写文件失败只记日志：心跳仍在 Redis 里生效，只是容器健康检查会把它判为不健康 */
  private async touchHeartbeatFile(content: string): Promise<void> {
    try {
      await fs.writeFile(this.config.heartbeatFile, content)
    }
    catch (error) {
      this.log.warn('heartbeat.file_failed', { workerId: this.workerId, op: 'write', errorClass: errorClassOf(error) })
    }
  }

  private async removeHeartbeatFile(): Promise<void> {
    try {
      await fs.rm(this.config.heartbeatFile, { force: true })
    }
    catch (error) {
      this.log.warn('heartbeat.file_failed', { workerId: this.workerId, op: 'remove', errorClass: errorClassOf(error) })
    }
  }
}
