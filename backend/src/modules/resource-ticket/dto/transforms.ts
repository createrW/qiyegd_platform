/** 字符串去除首尾空白；非字符串原样透传，交给后续的 IsString 等校验器拦截 */
export function trimString({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? value.trim() : value
}
