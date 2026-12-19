/**
 * XLSX 导出共用件：表头加粗 + 列宽 + 浏览器下载
 * 使用浏览器入口，避免把 Node.js 归档工具带入页面。
 */
import writeXlsxFile from 'write-excel-file/browser'

/** 列声明：header 进表头行（加粗），width 为该列宽度（Excel 字符宽） */
export type XlsxColumn = { header: string; width: number }

/** 单元格值：导出只产出文本与数字（布尔/时间在调用点先格式化成中文与本地时间） */
export type XlsxValue = string | number

/**
 * 生成并下载 XLSX：首行表头（加粗），列宽由第二参数的 columns 逐列声明，其余行按列顺序取值。
 */
export async function downloadXlsx(
  sheetName: string,
  columns: readonly XlsxColumn[],
  rows: readonly XlsxValue[][],
  fileName: string,
): Promise<void> {
  const data = [
    columns.map((column) => ({ value: column.header, fontWeight: 'bold' as const })),
    ...rows.map((row) => row.map((value) => ({ value }))),
  ]
  await writeXlsxFile(
    data,
    { sheet: sheetName, columns: columns.map((column) => ({ width: column.width })) },
    {},
  ).toFile(fileName)
}
