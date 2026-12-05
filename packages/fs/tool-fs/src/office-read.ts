/** Extract line-oriented workbook rows and Word body text from authorized provider bytes. */
import { FsError } from '@deepseek-ai/dsh-fs'

/** SheetJS lives in the package so the desktop runtime does not install a URL dependency. */
const SHEETJS = new URL('../vendor/xlsx/xlsx.mjs', import.meta.url)

interface OfficeCell {
  w?: string
  v?: unknown
  f?: string
}

interface OfficeBook {
  SheetNames: string[]
  Sheets: Record<string, Record<string, OfficeCell> | undefined>
}

/** Identify an Office format from its filename.
 * @param path Provider path, with either separator convention.
 * @returns The supported lowercase suffix, or undefined for ordinary reads.
 */
export function officeSuffix(path: string): string | undefined {
  return /\.(xlsx|xlsm|xlsb|xls|excel|ods|csv|cvs|tsv|docx|docm|doc)$/iu.exec(path)?.[1]?.toLowerCase()
}

async function readWorkbook(bytes: Uint8Array, suffix: string): Promise<Iterable<string>> {
  interface SheetJs {
    read: (data: Uint8Array | string, options: {
      type: string
      raw?: boolean
      FS?: string
      cellFormula?: boolean
    }) => OfficeBook
    utils: { decode_cell: (address: string) => { r: number; c: number } }
  }
  const { read, utils } = (await import(SHEETJS.href)).default as SheetJs
  let book: OfficeBook
  if (['csv', 'cvs', 'tsv'].includes(suffix)) {
    let source: string
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      source = new TextDecoder('utf-16le').decode(bytes)
    } else {
      try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      catch (_invalidUtf8) { source = new TextDecoder('gb18030', { fatal: true }).decode(bytes) }
    }
    book = read(source, { type: 'string', raw: true, FS: suffix === 'tsv' ? '\t' : ',' })
  } else {
    if (bytes[0] !== 0x50 && bytes[0] !== 0xd0 && bytes[0] !== 0x09) throw new Error('unrecognized workbook signature')
    book = read(bytes, { type: 'array', cellFormula: true })
  }
  function* rows() {
    for (const name of book.SheetNames) {
      yield 'Sheet ' + JSON.stringify(name) + '\n'
      const sheet = book.Sheets[name]
      if (sheet === undefined) continue
      // Visit populated cells only; an inflated worksheet dimension can include millions of empty rows.
      const cells = Object.keys(sheet).filter(key => /^[A-Z]+[1-9]\d*$/u.test(key))
        .map(address => ({ address, ...utils.decode_cell(address) }))
        .sort((a, b) => a.r - b.r || a.c - b.c)
      let row = -1
      for (const cell of cells) {
        if (row !== -1) yield cell.r === row ? '\t' : '\n'
        row = cell.r
        const value = sheet[cell.address]
        if (value === undefined) continue
        yield cell.address + '=' + JSON.stringify(value.w ?? value.v ?? (value.f ? '=' + value.f : ''))
      }
      if (row !== -1) yield '\n'
    }
  }
  return rows()
}

/** Extract model-readable text without executing document macros.
 * @param bytes Authorized file content.
 * @param suffix Lowercase suffix selected by officeSuffix.
 * @param path User-visible file path for decoder diagnostics.
 * @returns Extracted text chunks suitable for the ordinary read window.
 */
export async function readOfficeText(bytes: Uint8Array, suffix: string, path: string): Promise<Iterable<string>> {
  try {
    if (suffix.startsWith('doc')) {
      const { default: WordExtractor } = await import('word-extractor')
      const document = await new WordExtractor().extract(Buffer.from(bytes))
      return [document.getBody()]
    }
    return await readWorkbook(bytes, suffix)
  } catch (cause) {
    throw new FsError('cannot extract .' + suffix + ' content from "' + path + '": ' + (cause instanceof Error ? cause.message : String(cause)), 'FS_IO_ERROR', { cause })
  }
}
