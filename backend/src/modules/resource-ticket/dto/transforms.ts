import { ValidationArguments, ValidatorConstraint, ValidatorConstraintInterface } from 'class-validator'

/** 字符串去除首尾空白；非字符串原样透传，交给后续的 IsString 等校验器拦截 */
export function trimString({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.trim() : value
}

/**
 * 严格整数转换：从原始对象读取未经隐式转换的字段值（防止 enableImplicitConversion 把 true/false/[7]/"" 转成数字），
 * 仅接受有限整数或纯十进制整数字符串；布尔值、数组、null 与非整数原样透传给 @IsInt() 拒绝（422）。
 */
export function toStrictInt({ value, obj, key }: { value: unknown, obj?: Record<string, unknown>, key?: string }): unknown {
  const raw = obj && key && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : value
  if (raw === undefined)
    return undefined
  if (typeof raw === 'number')
    return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^[+-]?\d+$/.test(trimmed))
      return Number(trimmed)
    return raw
  }
  return raw
}

function parseDateBound(raw: string, bound: 'start' | 'end'): number {
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return bound === 'end'
      ? Date.parse(`${trimmed}T23:59:59.999Z`)
      : Date.parse(`${trimmed}T00:00:00.000Z`)
  }
  return Date.parse(trimmed)
}

/** 校验时间筛选区间不可反转（submittedFrom <= submittedTo）；单侧缺失或格式错误交由各自校验器处理 */
@ValidatorConstraint({ name: 'submittedRange', async: false })
export class SubmittedRangeConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const dto = args.object as { submittedFrom?: unknown, submittedTo?: unknown }
    if (typeof dto.submittedFrom !== 'string' || typeof dto.submittedTo !== 'string')
      return true
    const fromMs = parseDateBound(dto.submittedFrom, 'start')
    const toMs = parseDateBound(dto.submittedTo, 'end')
    if (Number.isNaN(fromMs) || Number.isNaN(toMs))
      return true
    return fromMs <= toMs
  }

  defaultMessage(): string {
    return '提交开始时间不能晚于结束时间'
  }
}
