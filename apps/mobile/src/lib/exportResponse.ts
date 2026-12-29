/**
 * Local single-item export response validation. The wire schema and mapper
 * remain server-owned; this parser only checks JSON metadata and CSV shape
 * before a response can reach share/copy, preview or success analytics.
 */

import type { ExportBatchResponse } from "./apiCore";

const RESPONSE_KEYS = ["csv", "exported", "refused", "requires_manual_columns", "warnings"];
const ROW_KEYS = ["item_id", "row_index"];

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function stringArray(value: unknown): value is string[] {
  // JSON arrays cannot have holes. Reject a non-JSON sparse array as well so
  // test doubles or another caller cannot bypass a missing string element.
  return Array.isArray(value) &&
    Array.from(value).every(entry => typeof entry === "string");
}

/**
 * Parse exactly two logical CSV records (header + one data row). Record
 * delimiters may be CRLF or LF; CR/LF within quoted fields are preserved as
 * data. Quotes are permitted only at the start of a field and doubled
 * quotes are escapes. After a closing quote only comma/EOL/EOF is valid.
 * A single terminal newline is a record terminator, not another row;
 * an additional blank line is an extra record and is refused.
 *
 * Do not split by lines or commas: the server's writer legitimately quotes
 * multi-line descriptions, commas and embedded quotes. This is a shape
 * check, not a marketplace-header or a cell-content verifier.
 */
function hasHeaderAndSingleDataRow(csv: string): boolean {
  if (!csv.length || csv.includes("\0")) return false;

  type FieldState = "start" | "unquoted" | "quoted" | "afterQuote";
  let state: FieldState = "start";
  let field = "";
  let row: string[] = [];
  const records: string[][] = [];
  let recordStarted = false;

  const endField = () => {
    row.push(field);
    field = "";
    state = "start";
  };
  const endRecord = (): boolean => {
    endField();
    records.push(row);
    row = [];
    recordStarted = false;
    return records.length <= 2;
  };

  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (state === "quoted") {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          state = "afterQuote";
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === ",") {
      endField();
      recordStarted = true;
    } else if (ch === "\r" || ch === "\n") {
      // The shared writer emits CRLF. LF-only is tolerated structurally;
      // CR alone outside a quoted field is not a supported record delimiter.
      if (ch === "\r") {
        if (csv[i + 1] !== "\n") return false;
        i++;
      }
      if (!endRecord()) return false;
    } else if (ch === '"') {
      if (state !== "start") return false;
      state = "quoted";
      recordStarted = true;
    } else {
      if (state === "afterQuote") return false;
      state = "unquoted";
      field += ch;
      recordStarted = true;
    }
  }

  if (state === "quoted") return false;
  if (recordStarted && !endRecord()) return false;
  if (records.length !== 2) return false;

  const header = records[0]!;
  const data = records[1]!;
  const names = header.map(name => name.trim());
  return names.every(name => name.length > 0) &&
    new Set(names).size === names.length &&
    data.length === header.length &&
    data.some(cell => cell.trim().length > 0);
}

/** Current single-item request must reconcile one exported row, no refusals. */
export function isSingleItemExport(batch: unknown, requestedItemId: string): batch is ExportBatchResponse {
  if (typeof requestedItemId !== "string" || !requestedItemId ||
      !hasExactKeys(batch, RESPONSE_KEYS) || typeof batch.csv !== "string" ||
      !Array.isArray(batch.exported) || batch.exported.length !== 1 ||
      !Array.isArray(batch.refused) || batch.refused.length !== 0 ||
      !stringArray(batch.requires_manual_columns) || !stringArray(batch.warnings)) return false;
  const exported: unknown = batch.exported[0];
  // packages/shared/src/marketplaces/index.ts sets row_index = rows.length
  // BEFORE pushing the data row. The sole data row has index 0 (not 1).
  return hasExactKeys(exported, ROW_KEYS) &&
    exported.item_id === requestedItemId && exported.row_index === 0 &&
    hasHeaderAndSingleDataRow(batch.csv);
}
