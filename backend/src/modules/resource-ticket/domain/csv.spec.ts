import { CSV_BOM, escapeCsvCell, toCsv } from './csv'

describe('cSV 生成', () => {
  it('以 = + - @ 开头的单元格前置单引号，防止公式注入', () => {
    expect(escapeCsvCell('=SUM(A1)')).toBe('"\'=SUM(A1)"')
    expect(escapeCsvCell('+1')).toBe('"\'+1"')
    expect(escapeCsvCell('-1')).toBe('"\'-1"')
    expect(escapeCsvCell('@x')).toBe('"\'@x"')
  })

  it('以制表符或回车开头的单元格同样被转义', () => {
    expect(escapeCsvCell('\tcmd')).toBe('"\'\tcmd"')
    expect(escapeCsvCell('\rcmd')).toBe('"\'\rcmd"')
  })

  it('含逗号、换行、双引号的字段被双引号包裹且内部引号转义', () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"')
    expect(escapeCsvCell('第一行\n第二行')).toBe('"第一行\n第二行"')
    expect(escapeCsvCell('他说"好"')).toBe('"他说""好"""')
  })

  it('空值输出为空字符串，数字原样输出', () => {
    expect(escapeCsvCell(null)).toBe('""')
    expect(escapeCsvCell(undefined)).toBe('""')
    expect(escapeCsvCell(42)).toBe('"42"')
  })

  it('整体输出以 UTF-8 BOM 开头并用 CRLF 分行', () => {
    const csv = toCsv(['工单号', '用途'], [[1, '联调,环境'], [2, '=1+1']])
    expect(csv.startsWith(CSV_BOM)).toBe(true)
    expect(csv).toBe(`${CSV_BOM}"工单号","用途"\r\n"1","联调,环境"\r\n"2","'=1+1"\r\n`)
  })
})
