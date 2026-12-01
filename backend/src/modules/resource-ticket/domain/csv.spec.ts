import { CSV_BOM, escapeCsvCell, toCsv } from './csv'

describe('生成 CSV', () => {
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

  it('前导空白或控制符后跟公式触发字符同样前置单引号，普通前导空白文本不被误伤', () => {
    expect(escapeCsvCell(' =1+1')).toBe('"\' =1+1"')
    expect(escapeCsvCell('   +CMD()')).toBe('"\'   +CMD()"')
    expect(escapeCsvCell('\n=1+1')).toBe('"\'\n=1+1"')
    expect(escapeCsvCell('\v@SUM(1)')).toBe('"\'\v@SUM(1)"')
    expect(escapeCsvCell('\f-1+1')).toBe('"\'\f-1+1"')
    expect(escapeCsvCell('\u0000=1+1')).toBe('"\'\u0000=1+1"')
    expect(escapeCsvCell('\u00A0=1+1')).toBe('"\'\u00A0=1+1"')
    expect(escapeCsvCell(' \r\n\tcmd')).toBe('"\' \r\n\tcmd"')

    expect(escapeCsvCell('  普通文本')).toBe('"  普通文本"')
    expect(escapeCsvCell('\n普通文本')).toBe('"\n普通文本"')
  })
})
