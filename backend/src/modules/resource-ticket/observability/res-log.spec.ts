import { runInNewContext } from 'node:vm'

import { Logger } from '@nestjs/common'

import { errorClassOf, formatResLog, ResLog, ResLogFields } from './res-log'

describe('结构化日志（计划 003 KTD10）', () => {
  it('固定字段按约定顺序输出，与传入顺序无关', () => {
    const line = formatResLog('attempt.failed', {
      final: false,
      durationMs: 5003,
      errorCode: 'PROVIDER_TIMEOUT',
      attemptNo: 2,
      executionId: 34,
      ticketId: 12,
    })
    expect(line).toBe('event=attempt.failed ticketId=12 executionId=34 attemptNo=2 errorCode=PROVIDER_TIMEOUT durationMs=5003 final=false')
  })

  it('固定字段之后，其余字段按字母序附在后面', () => {
    expect(formatResLog('reconcile.scan', { scanned: 3, aborted: false, healthy: 2, requeued: 1, ticketId: 7 }))
      .toBe('event=reconcile.scan ticketId=7 aborted=false healthy=2 requeued=1 scanned=3')
  })

  it('值为 undefined 的字段不输出，null 输出为 null', () => {
    expect(formatResLog('job.stalled', { jobId: 'exec-9', executionId: undefined, httpStatus: null }))
      .toBe('event=job.stalled httpStatus=null jobId=exec-9')
  })

  it('值含空格、等号、双引号、反斜杠或换行时加引号并转义，结果仍是单行', () => {
    const line = formatResLog('process.crash', { reason: 'lease held', state: 'a=b', errorMessage: 'say "hi" at C:\\tmp\nnext line' })
    expect(line).toBe('event=process.crash errorMessage="say \\"hi\\" at C:\\\\tmp\\nnext line" reason="lease held" state="a=b"')
    expect(line).not.toContain('\n')
  })

  it('空字符串输出为一对引号；超过 200 字符的字符串被截断', () => {
    expect(formatResLog('e', { reason: '' })).toBe('event=e reason=""')
    const long = formatResLog('e', { reason: 'x'.repeat(300) })
    expect(long).toBe(`event=e reason=${'x'.repeat(200)}…`)
  })

  it('只输出白名单字段：申请人、用途说明、口令与令牌即使传入也不出现', () => {
    const fields = { ticketId: 1, applicantName: '张三', purpose: '联调用', password: 'p@ss', token: 'eyJabc' } as unknown as ResLogFields
    const line = formatResLog('attempt.started', fields)
    expect(line).toBe('event=attempt.started ticketId=1')
    for (const secret of ['张三', '联调用', 'p@ss', 'eyJabc', 'password', 'token', 'purpose'])
      expect(line).not.toContain(secret)
  })

  it('来源类名写在末尾的 src', () => {
    expect(formatResLog('attempt.started', { ticketId: 1 }, 'ProvisionExecutorService'))
      .toBe('event=attempt.started ticketId=1 src=ProvisionExecutorService')
  })

  it('errorClassOf 只给出错误名与错误码，不含错误原文', () => {
    expect(errorClassOf(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:6379'), { code: 'ECONNREFUSED' }))).toBe('Error:ECONNREFUSED')
    expect(errorClassOf(new TypeError('boom'))).toBe('TypeError')
    expect(errorClassOf('just a string')).toBe('string')
    // 别的执行上下文抛出的错误（例如 Node 内置模块在 Jest 沙箱里抛出的）同样能识别
    expect(errorClassOf(runInNewContext('Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })'))).toBe('Error:ENOENT')
    expect(errorClassOf(null)).toBe('object')
  })

  describe('经 Nest Logger 输出的 ResLog', () => {
    afterEach(() => jest.restoreAllMocks())

    it('三个级别分别经 Nest Logger 的 log、warn、error 输出同一格式的单行', () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      const resLog = new ResLog('Sample')

      resLog.info('a.info', { ticketId: 1 })
      resLog.warn('a.warn', { ticketId: 2 })
      resLog.error('a.error', { ticketId: 3 })

      expect(log).toHaveBeenCalledWith('event=a.info ticketId=1 src=Sample')
      expect(warn).toHaveBeenCalledWith('event=a.warn ticketId=2 src=Sample')
      expect(error).toHaveBeenCalledWith('event=a.error ticketId=3 src=Sample')
    })
  })
})
