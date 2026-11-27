/** Undoes the apostrophe our CSV exports add in front of formula-looking text. */
export { unguard } from '../billing/billing.calc.js';

/**
 * CSV text to rows, keeping the row numbers a spreadsheet would show (blank
 * rows count, a quoted cell with line breaks is one row). Handles quotes,
 * doubled quotes, CRLF and a BOM. Throws once a limit is passed.
 */
export function parseCsv(text: string, maxRows: number, maxColumns: number): { row: number; cells: string[] }[] {
  const src = text.replace(/^﻿/, '');
  const out: { row: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  const endCell = () => {
    cells.push(cell);
    cell = '';
    if (cells.length > maxColumns) throw new Error(`A file can have at most ${maxColumns} columns`);
  };
  const endRow = () => {
    endCell();
    if (cells.some((c) => c.trim() !== '')) {
      out.push({ row: line, cells });
      if (out.length > maxRows) throw new Error(`An import takes at most ${maxRows - 1} rows. Split the file into smaller ones.`);
    }
    cells = [];
    line++;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') endCell();
    else if (ch === '\n') endRow();
    else if (ch !== '\r') cell += ch;
  }
  if (quoted) throw new Error('The file has a quote that is never closed');
  if (cell !== '' || cells.length) endRow();
  return out;
}
