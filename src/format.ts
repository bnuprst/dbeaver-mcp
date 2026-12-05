import type { ResultSet } from "./drivers/types.js";

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max} chars)`;
}

/** Makes one value JSON-safe and short enough for a chat context. */
export function cell(value: unknown, maxChars: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return cut(value, maxChars);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  if (Buffer.isBuffer(value)) {
    const hex = value.subarray(0, Math.ceil(maxChars / 2)).toString("hex");
    return `\\x${hex}${value.length * 2 > hex.length ? `…(${value.length} bytes)` : ""}`;
  }
  // json/jsonb, arrays, intervals: keep structure when small, otherwise a cut string.
  const json = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  if (json === undefined) return cut(String(value), maxChars);
  return json.length <= maxChars ? JSON.parse(json) : cut(json, maxChars);
}

export interface FormatOptions {
  maxCellChars: number;
  maxRows: number;
}

/**
 * Compact JSON for the model: column list once, rows as arrays.
 * Much cheaper in tokens than an object per row on wide tables.
 */
export function formatResultSet(rs: ResultSet, opts: FormatOptions): string {
  const out: Record<string, unknown> = {
    columns: rs.columns.map((c) => `${c.name} (${c.type})`),
    rows: rs.rows.map((r) => r.map((v) => cell(v, opts.maxCellChars))),
    row_count: rs.rows.length,
  };
  if (rs.rowsAffected !== undefined && rs.command && !/^SELECT/i.test(rs.command)) {
    out.rows_affected = rs.rowsAffected;
    out.command = rs.command;
  }
  if (rs.truncated) {
    out.truncated = true;
    out.note = `Only the first ${opts.maxRows} rows are shown. Add WHERE/ORDER BY/LIMIT or aggregate to see what you need.`;
  }
  out.duration_ms = rs.durationMs;
  return JSON.stringify(out);
}

/** Turns rows into objects, for small catalog results where readability matters more. */
export function toObjects(rs: ResultSet, maxChars = 4000): Record<string, unknown>[] {
  return rs.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    rs.columns.forEach((c, i) => {
      const v = cell(row[i], maxChars);
      if (v !== null) obj[c.name] = v;
    });
    return obj;
  });
}
