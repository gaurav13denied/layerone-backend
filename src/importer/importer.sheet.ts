/**
 * Reads an uploaded .xlsx or .csv into plain rows. No database, no clock.
 *
 * An .xlsx is a zip of XML from someone else's machine, so it is not handed to
 * exceljs as it is. exceljs expands merged ranges, data validations, column
 * ranges and defined names one cell at a time, which lets a tiny file use up
 * all the server's memory. Instead:
 *  1. every part that is kept is unpacked here with a hard cap on the real
 *     unpacked size (the sizes the zip declares are not trusted);
 *  2. only the workbook list, styles (to recognise dates), shared texts and each
 *     sheet's cell data go into a fresh zip, and that is what exceljs reads.
 * Formulas are never calculated: only the value Excel saved with them is read.
 */
import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { inflateRawSync } from 'node:zlib';
import { parseCsv, unguard } from './importer.csv.js';

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const MAX_DATA_ROWS = 2000;
export const MAX_COLUMNS = 60;
export const MAX_UNPACKED_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 200;
export const MAX_SHEETS = 10;
export const MAX_CELLS = 100_000;
const MAX_ROW_TAGS = 10_000;
const MAX_CELL_CHARS = 4000;

/** A cell that cannot be used, with the reason. */
export interface BadCell {
  problem: string;
}
export type Cell = string | number | boolean | Date | BadCell;
export const isBad = (c: Cell): c is BadCell => typeof c === 'object' && !(c instanceof Date);

export interface SheetRow {
  /** The row number as the spreadsheet shows it. */
  row: number;
  cells: Cell[];
}
export interface Sheet {
  header: string[];
  rows: SheetRow[];
}

const bad = (message: string) => new BadRequestException(message);
const NOT_READABLE = 'This file could not be read. Save it again as .xlsx or CSV and retry.';
const NO_VALUE: BadCell = { problem: 'is a formula with no saved value: type the value itself' };

/* ---------- zip ---------- */

interface ZipEntry {
  name: string;
  method: number;
  packed: Buffer;
}

/** The zip's own table of contents, without unpacking anything. */
function zipEntries(file: Buffer): ZipEntry[] {
  let end = -1;
  for (let i = file.length - 22; i >= 0 && i >= file.length - 22 - 65535; i--) {
    if (file.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw bad(NOT_READABLE);
  const count = file.readUInt16LE(end + 10);
  let at = file.readUInt32LE(end + 16);
  if (count > MAX_ZIP_ENTRIES) throw bad('This workbook has too many parts. Copy the rows into a fresh template and retry.');
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw bad(NOT_READABLE);
    const flags = file.readUInt16LE(at + 8);
    const method = file.readUInt16LE(at + 10);
    const size = file.readUInt32LE(at + 20);
    const nameLength = file.readUInt16LE(at + 28);
    const local = file.readUInt32LE(at + 42);
    const name = file.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
    if (flags & 1) throw bad('Password-protected files cannot be imported');
    if (size === 0xffffffff || local === 0xffffffff || local + 30 > file.length || file.readUInt32LE(local) !== 0x04034b50) throw bad(NOT_READABLE);
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
    if (start + size > file.length) throw bad(NOT_READABLE);
    out.push({ name, method, packed: file.subarray(start, start + size) });
  }
  return out;
}

const KEEP = /^(\[Content_Types\]\.xml|_rels\/\.rels|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/sharedStrings\.xml|xl\/styles\.xml|xl\/worksheets\/[A-Za-z0-9_]+\.xml)$/;
const SHEET = /^xl\/worksheets\//;
const TOO_BIG = 'This workbook unpacks to more data than an import needs. Copy only the rows into a fresh template and retry.';

const occurrences = (text: string, tag: RegExp) => {
  let n = 0;
  tag.lastIndex = 0;
  while (tag.exec(text)) n++;
  return n;
};

/** The same workbook with nothing but what is needed to read its cells. */
export async function strippedWorkbook(file: Buffer): Promise<Buffer> {
  const entries = zipEntries(file).filter((e) => KEEP.test(e.name));
  if (!entries.some((e) => e.name === 'xl/workbook.xml')) throw bad('This is not an Excel workbook (.xlsx)');
  if (entries.filter((e) => SHEET.test(e.name)).length > MAX_SHEETS) throw bad(`A workbook can have at most ${MAX_SHEETS} sheets`);
  const out = new JSZip();
  let budget = MAX_UNPACKED_BYTES;
  let cells = 0;
  let rowTags = 0;
  for (const e of entries) {
    let data: Buffer;
    if (e.method === 0) data = e.packed;
    else if (e.method === 8) {
      try {
        data = inflateRawSync(e.packed, { maxOutputLength: Math.max(1, budget) });
      } catch (err) {
        throw bad((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? TOO_BIG : NOT_READABLE);
      }
    } else throw bad(NOT_READABLE);
    budget -= data.length;
    if (budget < 0) throw bad(TOO_BIG);
    let text = data.toString('utf8');
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw bad(NOT_READABLE);
    if (e.name === 'xl/workbook.xml') {
      text = text.replace(/<definedNames\b[^>]*\/>/g, '').replace(/<definedNames\b[\s\S]*?<\/definedNames>/g, '');
      if (/<definedName\b/.test(text)) throw bad(NOT_READABLE);
    } else if (SHEET.test(e.name)) {
      const open = text.indexOf('<sheetData');
      const close = text.lastIndexOf('</sheetData>');
      const sheetData = open >= 0 && close > open ? text.slice(open, close + '</sheetData>'.length) : '<sheetData/>';
      cells += occurrences(sheetData, /<c[\s/>]/g);
      rowTags += occurrences(sheetData, /<row[\s/>]/g);
      if (cells > MAX_CELLS || rowTags > MAX_ROW_TAGS) throw bad(`This workbook has too many cells. An import takes at most ${MAX_DATA_ROWS} rows.`);
      text =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${sheetData}</worksheet>`;
    }
    out.file(e.name, text);
  }
  return out.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}

/* ---------- cells ---------- */

/** What exceljs gives for a cell -> a plain value. Formulas give only their saved result. */
export function plainCell(value: unknown): Cell {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.length > MAX_CELL_CHARS ? { problem: 'is too long' } : value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? { problem: 'is not a readable date' } : value;
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if ('formula' in v || 'sharedFormula' in v) {
      return v.result === undefined || v.result === null || v.result === '' ? NO_VALUE : plainCell(v.result);
    }
    if (Array.isArray(v.richText)) return plainCell((v.richText as { text?: unknown }[]).map((r) => String(r.text ?? '')).join(''));
    if ('error' in v) return { problem: `shows the Excel error ${String(v.error)}` };
    if ('text' in v) return plainCell(v.text);
  }
  return { problem: 'holds something that cannot be read' };
}

const blank = (c: Cell) => c === '';

/** First non-empty row is the header; empty rows are skipped but keep their numbers. */
function toSheet(raw: SheetRow[]): Sheet {
  const filled = raw.filter((r) => r.cells.some((c) => !blank(c)));
  if (!filled.length) throw bad('The file is empty');
  const [head, ...rows] = filled;
  if (!rows.length) throw bad('The file has a header row but no data rows');
  if (rows.length > MAX_DATA_ROWS) throw bad(`An import takes at most ${MAX_DATA_ROWS} rows; this file has ${rows.length}. Split it into smaller files.`);
  return { header: head.cells.map((c) => (isBad(c) ? '' : String(c instanceof Date ? '' : c).trim())), rows };
}

async function readXlsx(file: Buffer, sheetName: string): Promise<Sheet> {
  const safe = await strippedWorkbook(file);
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(safe as never);
  } catch {
    throw bad(NOT_READABLE);
  }
  const wanted = sheetName.toLowerCase();
  const sheet = book.worksheets.find((w) => w.name.trim().toLowerCase() === wanted) ?? book.worksheets[0];
  if (!sheet) throw bad('The workbook has no sheet');
  const raw: SheetRow[] = [];
  let tooWide = false;
  sheet.eachRow({ includeEmpty: false }, (row, number) => {
    const cells: Cell[] = [];
    row.eachCell({ includeEmpty: false }, (cell, column) => {
      const value = plainCell(cell.value);
      if (column > MAX_COLUMNS) {
        if (!blank(value)) tooWide = true;
        return;
      }
      while (cells.length < column - 1) cells.push('');
      cells[column - 1] = value;
    });
    raw.push({ row: number, cells });
  });
  if (tooWide) throw bad(`A sheet can have at most ${MAX_COLUMNS} columns`);
  return toSheet(raw);
}

function readCsv(file: Buffer): Sheet {
  if (file.includes(0)) throw bad('This CSV is not plain UTF-8 text. In Excel use "Save as" and pick "CSV UTF-8".');
  let rows: { row: number; cells: string[] }[];
  try {
    rows = parseCsv(file.toString('utf8'), MAX_DATA_ROWS + 1, MAX_COLUMNS);
  } catch (e) {
    throw bad((e as Error).message);
  }
  return toSheet(
    rows.map((r) => ({
      row: r.row,
      cells: r.cells.map((text): Cell => {
        const t = text.trim();
        if (t.startsWith('=')) return { problem: 'starts with "=" like a formula: type the value itself' };
        return t.length > MAX_CELL_CHARS ? { problem: 'is too long' } : unguard(t);
      }),
    })),
  );
}

/** The type is decided from the bytes first; the name only tells a CSV from other text. */
export async function readSheet(file: { buffer?: Buffer; originalname?: string } | undefined, sheetName: string): Promise<Sheet> {
  const data = file?.buffer;
  if (!data?.length) throw bad('Choose a file to upload');
  if (data.length > MAX_IMPORT_BYTES) throw bad('An import file can be at most 2 MB');
  const name = (file?.originalname ?? '').toLowerCase();
  if (data.length > 4 && data.readUInt32LE(0) === 0x04034b50) return readXlsx(data, sheetName);
  if (data.length > 4 && data.readUInt32BE(0) === 0xd0cf11e0) throw bad('This is an old .xls (or a protected) workbook. Save it as .xlsx and retry.');
  if (name.endsWith('.csv')) return readCsv(data);
  throw bad('Upload an Excel (.xlsx) or CSV file');
}
