// gas.mjs — a small in-memory Google Apps Script, enough to run talk-worker/bridge/*.gs in Node.
// (The talk app's own; the reading app has its own mock in tests/.)

import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

class Range {
  constructor(sheet, row, col, rows = 1, cols = 1) { Object.assign(this, { sheet, row, col, rows, cols }); }
  getValues() {
    const out = [];
    for (let r = 0; r < this.rows; r++) {
      const line = [];
      for (let c = 0; c < this.cols; c++) line.push(this.sheet.cell(this.row + r, this.col + c));
      out.push(line);
    }
    return out;
  }
  setValues(v) {
    if (v.length !== this.rows || v.some((l) => l.length !== this.cols)) throw new Error(`setValues: ${v.length}x${v[0] && v[0].length} into ${this.rows}x${this.cols}`);
    v.forEach((line, r) => line.forEach((x, c) => this.sheet.set(this.row + r, this.col + c, x)));
    return this;
  }
  setValue(x) { this.sheet.set(this.row, this.col, x); return this; }
  clearContent() {
    for (let r = 0; r < this.rows; r++) for (let c = 0; c < this.cols; c++) this.sheet.set(this.row + r, this.col + c, '');
    this.sheet.trim();
    return this;
  }
  setDataValidation(rule) { this.sheet.rules.push({ row: this.row, col: this.col, cols: this.cols, list: rule.list }); return this; }
  setFontWeight() { return this; }
  setBackground() { return this; }
}

class Sheet {
  constructor(name) { this.name = name; this.data = []; this.rules = []; }
  cell(r, c) { return (this.data[r - 1] || [])[c - 1] ?? ''; }
  set(r, c, x) {
    while (this.data.length < r) this.data.push([]);
    const row = this.data[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = x;
  }
  trim() {
    while (this.data.length && this.data[this.data.length - 1].every((x) => x === '')) this.data.pop();
  }
  getName() { return this.name; }
  getLastRow() { this.trim(); return this.data.length; }
  getLastColumn() { return Math.max(0, ...this.data.map((r) => { let n = r.length; while (n && r[n - 1] === '') n--; return n; })); }
  getRange(r, c, nr = 1, nc = 1) { return new Range(this, r, c, nr, nc); }
  getDataRange() { return new Range(this, 1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); }
  appendRow(row) { const r = this.getLastRow() + 1; row.forEach((x, i) => this.set(r, i + 1, x)); }
  setFrozenRows() {}
  setFrozenColumns() {}
  /** Test helper: the rows without the header. */
  rows() { return this.getDataRange().getValues().slice(1); }
}

class Spreadsheet {
  constructor() { this.sheets = new Map(); }
  getSheetByName(n) { return this.sheets.get(n) || null; }
  insertSheet(n) { const s = new Sheet(n); this.sheets.set(n, s); return s; }
  getUrl() { return 'https://docs.google.com/spreadsheets/d/TEST'; }
}

/** A fresh script with its own sheet. Returns { ctx, sheet(name), logs, props }. */
export function makeGas() {
  const book = new Spreadsheet();
  const props = new Map();
  const cache = new Map();
  const logs = [];
  const ctx = {
    SpreadsheetApp: {
      newDataValidation: () => {
        const r = { list: null };
        const b = { requireValueInList(list) { r.list = [...list]; return b; }, setAllowInvalid() { return b; }, build() { return r; } };
        return b;
      },
      getActiveSpreadsheet: () => book, getUi: () => ({ createMenu: () => ({ addItem() { return this; }, addToUi() {} }) })
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => props.set(k, String(v)) }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache.get(k) || null, put: (k, v) => cache.set(k, v) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { getUuid: () => randomUUID() },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ content: s, setMimeType() { return this; }, getContent() { return s; } }) },
    Logger: { log: (x) => logs.push(String(x)) },
    console
  };
  vm.createContext(ctx);
  const dir = new URL('../bridge/', import.meta.url);
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.gs')).sort()) vm.runInContext(readFileSync(new URL(f, dir), 'utf8'), ctx, { filename: f });
  return { ctx, sheet: (n) => book.getSheetByName(n), logs, props };
}

/** A fetch() for the server that answers like the deployed web app (doPost). */
export function bridgeFetch(gas, counter = { calls: 0, down: false }) {
  return async (url, init) => {
    counter.calls++;
    if (counter.down) throw new TypeError('fetch failed');
    const out = gas.ctx.doPost({ postData: { contents: init.body } });
    return new Response(out.getContent(), { status: 200 });
  };
}
