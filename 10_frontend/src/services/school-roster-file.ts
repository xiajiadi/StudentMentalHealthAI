/* global AbortSignal, File */

import { parseCsvRecords, readCsvText } from './csv-import'
import { SCHOOL_ROSTER_ROWS, type LocalRosterSheet } from './workspace-table'

export type RosterKind = 'student_roster' | 'staff_roster'
export type RosterWorksheet = LocalRosterSheet & { kind: RosterKind }
export type RosterAttachment = { file: File; kind: RosterKind; worksheets?: RosterWorksheet[] }
export type RosterInputRow = { cells: string[]; worksheet: string; line: number }

const STUDENT_ROSTER_PREFIX = '# psynova_student_roster_template_'
const STAFF_ROSTER_PREFIX = '# psynova_staff_roster_template_'
export const STUDENT_ROSTER_MARKER = STUDENT_ROSTER_PREFIX + 'v1'
export const STUDENT_ROSTER_COLUMNS = ['student_number', 'display_name', 'class_ref', 'grade_level']
export const STAFF_ROSTER_MARKER = STAFF_ROSTER_PREFIX + 'v1'
export const STAFF_ROSTER_COLUMNS = ['employee_ref', 'display_name', 'role', 'class_refs']
const rosterTemplates = {
  student_roster: { prefix: STUDENT_ROSTER_PREFIX, marker: STUDENT_ROSTER_MARKER, columns: STUDENT_ROSTER_COLUMNS },
  staff_roster: { prefix: STAFF_ROSTER_PREFIX, marker: STAFF_ROSTER_MARKER, columns: STAFF_ROSTER_COLUMNS },
}

export function rosterTemplateMarker(row: readonly string[] | undefined, prefix: string) {
  return row?.[0]?.startsWith(prefix) && row.slice(1).every((cell) => !cell) ? row[0] : undefined
}

function headerMatches(row: readonly string[] | undefined, columns: readonly string[]) {
  return columns.every((column, index) => row?.[index] === column)
    && !row?.slice(columns.length).some(Boolean)
}

function worksheetKind(row: readonly string[] | undefined): RosterKind | undefined {
  for (const kind of ['student_roster', 'staff_roster'] as const) {
    const { prefix, columns } = rosterTemplates[kind]
    if (rosterTemplateMarker(row, prefix) || headerMatches(row, columns)) return kind
  }
}

export async function readRosterWorksheets(file: File, signal: AbortSignal): Promise<RosterWorksheet[]> {
  const { readRosterXlsx } = await import('./workspace-workbook-client')
  const sheets = await readRosterXlsx(file, signal)
  return sheets.flatMap((sheet) => {
    const kind = worksheetKind(sheet.records[0])
    return kind ? [{ ...sheet, kind }] : []
  })
}

export async function readSchoolRosterCsv(file: File, signal: AbortSignal): Promise<string[][]> {
  if (!/\.csv$/i.test(file.name)) throw new Error('请选择 CSV 或 XLSX 名单')
  const text = await readCsvText(file)
  signal.throwIfAborted()
  return parseCsvRecords(text)
}

export async function identifyCsvRoster(file: File, signal: AbortSignal): Promise<RosterKind> {
  try {
    const text = await readCsvText(file)
    signal.throwIfAborted()
    const header = text.split(/\r\n|\r|\n/).find((line) => line.trim()) ?? ''
    if (header.trim().startsWith(STAFF_ROSTER_PREFIX)
      || worksheetKind(parseCsvRecords(header)[0]) === 'staff_roster') {
      return 'staff_roster'
    }
  } catch {
    signal.throwIfAborted()
    // Let the existing import workbench display its file validation error.
  }
  return 'student_roster'
}

export function rosterWorksheetRowCount(sheet: LocalRosterSheet): number {
  const header = rosterTemplateMarker(sheet.records[0], '# psynova_') ? 2 : 1
  return sheet.records.slice(header).filter((row) => row.some(Boolean)).length
}

export function collectRosterRows(sheets: readonly LocalRosterSheet[], kind: RosterKind): RosterInputRow[] {
  const { prefix, marker, columns } = rosterTemplates[kind]
  const result: RosterInputRow[] = []
  for (const { name, records } of sheets) {
    const version = rosterTemplateMarker(records[0], prefix)
    const label = name ? `「${name}」` : ''
    if (version && version !== marker) throw new Error(`${label}名单模板版本不受支持`)
    const header = version ? 1 : 0
    if (!headerMatches(records[header], columns)) throw new Error(`${label}名单模板列不匹配`)
    for (let index = header + 1; index < records.length; index += 1) {
      const cells = records[index]!
      if (cells.some(Boolean)) result.push({ cells, worksheet: name, line: index + 1 })
    }
  }
  if (!result.length || result.length > SCHOOL_ROSTER_ROWS) throw new Error('所选名单合计须包含 1 到 3000 条记录')
  return result
}

export function rosterRowLabel(row: RosterInputRow | undefined, fallback: number): string {
  if (!row?.worksheet) return `第 ${fallback} 行`
  return `「${row.worksheet}」第 ${row.line} 行`
}
