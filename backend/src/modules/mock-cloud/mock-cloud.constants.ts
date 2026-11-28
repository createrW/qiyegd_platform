/** 模拟云接口契约：api 进程提供，worker 的 provider 客户端调用（KTD10） */
export const MOCK_CLOUD_TOKEN_HEADER = 'x-mock-cloud-token'
export const MOCK_CLOUD_INSTANCES_PATH = '/api/mock-cloud/v1/instances'

/** 模式参数键：上游“参数配置”页面可直接修改 */
export const MOCK_MODE_PARAM_KEY = 'res_mock_cloud_mode'

export enum MockCloudMode {
  SUCCESS = 'success',
  FAIL = 'fail',
  TIMEOUT = 'timeout',
  FLAKY = 'flaky',
  /** 云厂商凭据失效：返回 401，worker 按配置类错误处理（计划 003 KTD4） */
  UNAUTHORIZED = 'unauthorized',
  /** 请求参数被云厂商判为非法：返回 422，同样是配置类错误 */
  UNPROCESSABLE = 'unprocessable',
}

export enum MockCloudOutcome {
  CREATED = 'CREATED',
  EXISTING = 'EXISTING',
  FAILED = 'FAILED',
  TIMEOUT_CREATED = 'TIMEOUT_CREATED',
}

/** flaky 模式下同一个键先失败的次数 */
export const FLAKY_FAILURES_PER_KEY = 2

/** 经校验后的模拟云设置（令牌长度已在模块初始化时检查） */
export const MOCK_CLOUD_SETTINGS = Symbol('MOCK_CLOUD_SETTINGS')

/** 模拟云实例的响应体 */
export interface MockInstanceBody {
  instanceId: string
  privateIp: string
  status: string
  spec: string
  osImage: string
  idempotencyKey: string
  createdAt: string
  /** 同一幂等键的实例已存在，本次未新建 */
  existing: boolean
}

export interface MockErrorBody {
  error: { code: string, message: string }
}
