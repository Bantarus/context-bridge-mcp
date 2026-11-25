import { invalidParams } from "./errors.js";

// ─── Markdown tables as data (pure) ──────────────────────────────────────────
//
// A register is a markdown document with one table per heading. The heading
// names the table; the header row names the columns. The markdown stays the
// single source of truth: no sidecar to drift from it.

export interface Table {
  /** Text of the nearest heading above the table, formatting stripped. */
  heading: string;
  columns: string[];
  rows: Array<Record<string, string>>;
}

export interface Condition {
  column: string;
  op: "=" | "~";
  /** Any of these values matches. */
  values: string[];
}

export interface QueryOptions {
  table?: string;
  where?: Condition[];
  fields?: string[];
}

export interface QueryResult {
  table: string;
  columns: string[];
  count: number;
  rows: Array<Record<string, string>>;
}

/** Inline formatting off a cell or heading: `code`, **bold**, *italic*, escaped pipes. */
export function cleanCell(raw: string): string {
  return raw
    .replace(/\\\|/g, "|")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?!\w)/g, "$1$2")
    .trim();
}

/** Split a table line on unescaped pipes, dropping the outer ones. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && line[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
    } else cur += c;
  }
  cells.push(cur);
  const trimmed = line.trim();
  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells;
}

const isSeparator = (line: string) =>
  line.includes("-") && splitRow(line).every((c) => /^\s*:?-{3,}:?\s*$/.test(c));

export function parseTables(markdown: string): Table[] {
  const lines = markdown.split(/\r?\n/);
  const tables: Table[] = [];
  let heading = "";
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const h = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
    if (h) {
      heading = cleanCell(h[1]);
      continue;
    }
    if (!line.includes("|") || i + 1 >= lines.length || !isSeparator(lines[i + 1])) continue;
    const columns = splitRow(line).map(cleanCell);
    const rows: Table["rows"] = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].includes("|") && lines[j].trim() !== ""; j++) {
      const cells = splitRow(lines[j]).map(cleanCell);
      rows.push(Object.fromEntries(columns.map((c, k) => [c, cells[k] ?? ""])));
    }
    tables.push({ heading, columns, rows });
    i = j - 1;
  }
  return tables;
}

/** Comparison key: case- and accent-insensitive, whitespace collapsed. */
export function fold(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** `flux=Ardence` (equals) or `status~locked` (contains). Values are never split on commas. */
export function parseCondition(expr: string): Condition {
  const m = expr.match(/^([^=~]+?)\s*([=~])\s*(.*)$/s);
  if (!m || !m[1].trim()) {
    throw invalidParams(`where "${expr}" must look like "column=value" or "column~text" (contains)`);
  }
  return { column: m[1].trim(), op: m[2] as "=" | "~", values: [m[3].trim()] };
}

/**
 * Conditions from either form: expressions (`["flux=Ardence"]`) or an
 * object of exact matches (`{ flux: "Ardence" }`, a list means any of; a key
 * ending in "~" means contains).
 */
export function toConditions(where: unknown): Condition[] {
  if (where === undefined || where === null) return [];
  if (typeof where === "string") return [parseCondition(where)];
  if (Array.isArray(where)) return where.map((w) => parseCondition(String(w)));
  if (typeof where === "object") {
    return Object.entries(where as Record<string, unknown>).map(([key, v]) => {
      const contains = key.endsWith("~");
      const values = (Array.isArray(v) ? v : [v]).map((x) => String(x));
      return { column: contains ? key.slice(0, -1).trim() : key.trim(), op: contains ? "~" : "=", values };
    });
  }
  throw invalidParams("where must be an object, an expression or a list of expressions");
}

function selectTable(tables: Table[], name?: string): Table {
  const list = () => tables.map((t) => `"${t.heading || "(no heading)"}"`).join(", ");
  if (tables.length === 0) throw invalidParams("This document has no markdown tables");
  if (name === undefined) {
    if (tables.length === 1) return tables[0];
    throw invalidParams(`This document has ${tables.length} tables — pass table, one of: ${list()}`);
  }
  const want = fold(name);
  const exact = tables.filter((t) => fold(t.heading) === want);
  if (exact.length === 1) return exact[0];
  const prefixed = tables.filter((t) => fold(t.heading).startsWith(want));
  if (prefixed.length === 1) return prefixed[0];
  throw invalidParams(
    `${prefixed.length > 1 ? `Several tables match "${name}"` : `No table "${name}"`} — tables: ${list()}`
  );
}

function resolveColumn(table: Table, name: string): string {
  const hit = table.columns.find((c) => fold(c) === fold(name));
  if (!hit) {
    throw invalidParams(
      `Table "${table.heading}" has no column "${name}" — columns: ${table.columns.map((c) => `"${c}"`).join(", ")}`
    );
  }
  return hit;
}

export function queryTables(tables: Table[], opts: QueryOptions): QueryResult {
  const table = selectTable(tables, opts.table);
  const conditions = (opts.where ?? []).map((c) => ({ ...c, column: resolveColumn(table, c.column) }));
  const fields = opts.fields?.length ? opts.fields.map((f) => resolveColumn(table, f)) : table.columns;
  const rows = table.rows
    .filter((row) =>
      conditions.every((c) => {
        const cell = fold(row[c.column] ?? "");
        return c.values.some((v) => (c.op === "=" ? cell === fold(v) : cell.includes(fold(v))));
      })
    )
    .map((row) => Object.fromEntries(fields.map((f) => [f, row[f] ?? ""])));
  return { table: table.heading, columns: fields, count: rows.length, rows };
}
