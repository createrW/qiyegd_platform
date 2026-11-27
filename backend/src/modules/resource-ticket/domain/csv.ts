/** UTF-8 BOM：让 Excel 正确识别中文 */
export const CSV_BOM = '﻿'

/** 以这些字符开头的单元格可能被表格软件当作公式执行 */
const FORMULA_PREFIX = /^[=+\-@\t\r]/

/** 每个单元格都用双引号包裹；内部引号加倍；危险前缀前置单引号 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined)
    return '""'
  let text = String(value)
  if (FORMULA_PREFIX.test(text))
    text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers, ...rows].map(row => row.map(escapeCsvCell).join(','))
  return `${CSV_BOM}${lines.join('\r\n')}\r\n`
}
