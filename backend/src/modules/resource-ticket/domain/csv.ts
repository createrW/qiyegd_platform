/** UTF-8 BOM：让 Excel 正确识别中文 */
export const CSV_BOM = '﻿'

/** 这些字符一旦位于单元格首部或前导空白/控制符之后，可能被表格软件当作公式执行 */
const FORMULA_TRIGGER_CHARS = new Set(['=', '+', '-', '@', '\t', '\r'])

function hasDangerousFormulaPrefix(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    // 优先于空白判断：裸 \t 与 \r 本身就是触发字符
    if (FORMULA_TRIGGER_CHARS.has(ch))
      return true
    const code = text.charCodeAt(i)
    // 跳过前导 C0/C1 控制符、DEL 及 Unicode 空白字符
    if (code <= 0x20 || (code >= 0x7F && code <= 0x9F) || /\s/.test(ch))
      continue
    return false
  }
  return false
}

/** 每个单元格都用双引号包裹；内部引号加倍；危险前缀前置单引号 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined)
    return '""'
  let text = String(value)
  if (hasDangerousFormulaPrefix(text))
    text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers, ...rows].map(row => row.map(escapeCsvCell).join(','))
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`
}
