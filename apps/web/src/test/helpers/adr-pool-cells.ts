/**
 * ADR guard — the **pool mirror**, i.e. the reserved-range table's `Next free`
 * cells that publish the shared ADR pool's cursor.
 *
 * **Why this module exists.** ADR numbers are drawn per lane from the closed
 * ranges in `docs/adr/README.md` § "Reserved ranges", and the numbers above
 * every lane's block are drawn from the open-ended `unallocated (future lanes)`
 * pool. That pool has one cursor, and the table publishes it in **four mirror
 * cells**: the `board-wide / process (orchestrator)` row, the `OP-129 attendee
 * identity lane` row, the `OP-136 jobs lane` row and the pool row itself. The
 * `docs/CONVENTIONS.md` §9.1 G7 merge gate reads those cells as the pool state.
 *
 * Nothing read them. `adr-lane-ranges` parses the range cell of a row and
 * `adr-ledger-shape` reads the ADR index's rows; a `Next free` cell was only
 * ever read as a *cell-shaped* thing (`adr-lane-ranges.test.ts` pins that a lone
 * `Next free` cell is not a range). So the drift this module now catches
 * shipped: the `1026` pool-draw record is a **pool draw** of `1026`, its §Number
 * and its ledger note both said the four mirror cells advance `1026` -> `1027`,
 * and the pin's docs commit carried the README verbatim with no cell moved. At
 * that trunk the four cells still read `1026` while the `1026` record existed, so
 * the pool's published next value was a number already consumed. Every `adr-*`
 * guard was green on that tree (measured `481 passed (481)`), and the ten-plus
 * specs would have stayed green on the next one too.
 *
 * **The two rules.** Over the real ledger:
 *
 *   1. **Agreement** — every pool-shaped row carries the **same** value (one
 *      pool, one cursor). The agreed value is the **maximum** of the cells: a
 *      cursor only moves forward, so a cell below the maximum is the one that
 *      lagged a partial edit, and the maximum is what the next draw reads. This
 *      is order-independent — a re-ordered table reports the same rows.
 *   2. **No lag** — that agreed value is **strictly greater** than the highest
 *      `ADR-NNNN-*.md` number present in `docs/adr/` (`V > max(records)`), i.e.
 *      it is the *next* free number and not a consumed one. The drift above
 *      violated exactly this (`1026 > 1026` is false).
 *
 * **The selector is structural, not a list.** A *pool-shaped row* is a
 * reserved-range row whose `Next free` value is **greater than its closed range
 * end**, plus the open-ended `unallocated (future lanes)` row
 * (`` `0799`+ (20 per lane, in order) ``). A normal lane row — `0146`–`0179`
 * with `Next free` `0149`, or `0760`–`0779` with `Next free` `0779` — is not
 * pool-shaped and is not read, so the table can re-order and grow without
 * changing the selector. No holder name and no line number is hardcoded.
 *
 * Reports name the offending row's holder, its 1-based ledger line and the two
 * values, so a failure says which cell to edit.
 *
 * **Scope.** {@link parsePoolCells} and {@link checkPoolCells} are pure.
 * {@link checkRepositoryPoolCells} reads one tree and never writes. Only a
 * well-formed `ADR-NNNN-…md` name contributes a record number; a malformed name
 * is invariant (ii)'s report in `adr-numbering`, not a pool fact.
 *
 * @see docs/adr/README.md (the `### Reserved ranges` table)
 * @see apps/web/src/test/unit/adr-pool-cells.test.ts
 * @see apps/web/src/test/helpers/adr-lane-ranges.ts
 */

import { join } from "node:path";

import { adrDigitsOf, IN_SCOPE_ADR_NAME_PATTERN } from "./adr-guard-types.js";
import { readDirectoryEntries, readTextFile } from "./adr-source-references.js";

/** The ledger, repo-relative, as every report about it names it. */
const ADR_LEDGER_PATH = "docs/adr/README.md";

/**
 * A `Next free` cell: exactly one backticked four-digit number. Annotated
 * cells (`… (drawn by OP-1026)`) are not read — the cell is one number.
 */
const NEXT_FREE_CELL_PATTERN = /^`(\d{4})`$/u;

/**
 * A closed reserved range cell: two backticked four-digit numbers with `–`
 * (U+2013) or a plain `-` between them, spaces allowed either side. The same
 * shape `adr-lane-ranges` accepts, so the two guards read one another's rows.
 */
const CLOSED_RANGE_CELL_PATTERN = /^`(\d{4})`\s*[–-]\s*`(\d{4})`$/u;

/**
 * The open-ended pool cell, `` `0799`+ (20 per lane, in order) ``: a backticked
 * four-digit number, a `+`, then prose. Its range has no end, so it is always
 * pool-shaped.
 */
const OPEN_ENDED_RANGE_CELL_PATTERN = /^`(\d{4})`\+/u;

/**
 * How a pool-shaped row states its range: a closed pair whose end the cursor has
 * passed, or the open-ended pool cell.
 */
export type PoolCellKind = "closed" | "open-ended";

/**
 * Why a pool mirror disagrees with the pool, as a machine-readable code.
 *
 * `pool-cell-disagreement` — rule 1: the cell is below the agreed cursor, so it
 * published a number the pool has already moved past.
 * `pool-cell-lag` — rule 2: the agreed cursor is not greater than the highest
 * record number, so the pool published a number already consumed.
 */
export type PoolCellDefect = "pool-cell-disagreement" | "pool-cell-lag";

/** One pool-shaped row of the reserved-range table. */
export interface PoolCellRow {
  /** The first cell, trimmed verbatim, e.g. `"OP-136 jobs lane"`. */
  holder: string;

  /** 1-based line in the ledger, matching an editor's gutter. */
  line: number;

  /** Whether the row states a closed range or the open-ended pool cell. */
  kind: PoolCellKind;

  /** The closed range's last number; `null` for the open-ended pool row. */
  rangeEnd: number | null;

  /** The `Next free` cell, leading zeros dropped (`"1027"` -> `1027`). */
  value: number;
}

/**
 * One pool mirror that breaks a rule.
 *
 * The message names the row, its line and both values, so the failure alone says
 * which cell to edit: `OP-136 jobs lane (README line 76) reads \`1027\`, which is
 * not greater than the highest record number \`1027\` — the pool published a
 * consumed number`.
 */
export interface PoolCellIssue {
  /** One of {@link PoolCellDefect}. */
  code: PoolCellDefect;

  /** The offending row's holder, as `{@link PoolCellRow.holder}`. */
  holder: string;

  /** The offending row's 1-based ledger line. */
  line: number;

  /** The number the cell carries. */
  value: number;

  /**
   * The number the cell should not be below: the agreed cursor for
   * `pool-cell-disagreement`, the highest record number for `pool-cell-lag`.
   */
  expected: number;

  /** Human-readable, names the row, its line and both values. */
  message: string;
}

/** The report shape returned by {@link checkPoolCells}. */
export interface PoolCellReport {
  /** `true` exactly when pool-shaped rows were read and no issue was reported. */
  ok: boolean;

  /** The pool-shaped rows the selector found, in document order. */
  rows: PoolCellRow[];

  /** The agreed cursor — the maximum cell value; `null` when no row was read. */
  cursor: number | null;

  /** The highest `ADR-NNNN` number of the record set the rule was given. */
  highestRecord: number;

  /** Record numbers the rule evaluated, so "no issues" is never vacuous. */
  checkedRecords: number;

  /** The failing rows: disagreements first, then lags, each in document order. */
  issues: PoolCellIssue[];
}

/**
 * Split one markdown table line into its cells, or `null` when the line is not a
 * pipe row. The line must open and close with `|`; the two boundary empties are
 * dropped and every cell is trimmed. Deliberately simple (no escaped-pipe
 * handling): the reserved-range table's holders never carry a `|`, and a row
 * that did would fail this guard's own spec rather than pass silently.
 */
function tableCellsOf(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
    return null;
  }

  const parts = trimmed.split("|");
  if (parts.length < 4) {
    return null;
  }

  return parts.slice(1, -1).map((cell) => cell.trim());
}

/**
 * Parse the pool-shaped rows out of the reserved-range ledger's markdown.
 *
 * Row-shape based, not heading-scoped: a table row is the reservation, and the
 * heading carries a date that is edited more often than the row shape. A row is
 * read when its second cell is a closed `` `NNNN`–`NNNN` `` pair *or* the
 * open-ended `` `NNNN`+ … `` pool cell, and its third cell is a single
 * backticked four-digit `Next free` number. Of those, only a row whose value is
 * **greater than its closed range end**, or the open-ended row, is pool-shaped —
 * a normal lane row (`0146`–`0179` / `0149`, `0760`–`0779` / `0779`) publishes
 * its own block, not the pool. Everything else — the header, the `---`
 * delimiter, a lone-number range cell, a row with no readable `Next free` cell —
 * is skipped, never thrown on. Document order is preserved.
 *
 * @param markdown - The text of `docs/adr/README.md`, or any fragment of it.
 * @returns One entry per pool-shaped row; `[]` for text with none.
 * @example
 * ```ts
 * parsePoolCells("| OP-136 jobs lane | `0849`–`0868` | `1027` |");
 * // [{ holder: "OP-136 jobs lane", line: 1, kind: "closed", rangeEnd: 868, value: 1027 }]
 * ```
 */
export function parsePoolCells(markdown: string): PoolCellRow[] {
  const rows: PoolCellRow[] = [];

  for (const [index, line] of markdown.split("\n").entries()) {
    const cells = tableCellsOf(line);
    if (cells === null) {
      continue;
    }

    const holder = cells[0];
    const rangeCell = cells[1];
    const nextFreeCell = cells[2];
    if (holder === undefined || rangeCell === undefined || nextFreeCell === undefined) {
      continue;
    }

    const nextFreeMatch = NEXT_FREE_CELL_PATTERN.exec(nextFreeCell);
    if (nextFreeMatch === null) {
      continue;
    }
    const value = Number.parseInt(nextFreeMatch[1] ?? "", 10);

    const closedMatch = CLOSED_RANGE_CELL_PATTERN.exec(rangeCell);
    if (closedMatch !== null) {
      const rangeEnd = Number.parseInt(closedMatch[2] ?? "", 10);
      if (value > rangeEnd) {
        rows.push({ holder, line: index + 1, kind: "closed", rangeEnd, value });
      }
      continue;
    }

    if (OPEN_ENDED_RANGE_CELL_PATTERN.test(rangeCell)) {
      rows.push({ holder, line: index + 1, kind: "open-ended", rangeEnd: null, value });
    }
  }

  return rows;
}

/**
 * The disagreement message for one row that lags the pool's agreed cursor.
 *
 * @param row - The offending pool row.
 * @param cursor - The agreed cursor (the pool rows' maximum).
 */
function disagreementMessage(row: PoolCellRow, cursor: number): string {
  return `${row.holder} (README line ${String(row.line)}) reads \`${String(row.value)}\`, not the pool's agreed \`${String(cursor)}\` (one pool, one cursor)`;
}

/**
 * The lag message for one row whose cursor is not past the highest record.
 *
 * @param row - The offending pool row.
 * @param highestRecord - The highest `ADR-NNNN` number present in `docs/adr/`.
 */
function lagMessage(row: PoolCellRow, highestRecord: number): string {
  return `${row.holder} (README line ${String(row.line)}) reads \`${String(row.value)}\`, which is not greater than the highest record number \`${String(highestRecord)}\` — the pool published a consumed number`;
}

/**
 * Apply the pool mirror's two rules. Pure — it never touches the filesystem, so
 * a fixture ledger and a fixture record set exercise the same code the real
 * tree does.
 *
 * **Rule 1 (agreement).** The agreed cursor is the maximum cell value; one
 * `pool-cell-disagreement` issue per row below it. The maximum is used rather
 * than a majority or the first row so the report does not depend on row order,
 * and because a cursor only moves forward: a cell below the maximum is the cell
 * that did not advance.
 *
 * **Rule 2 (no lag).** When that agreed cursor is **not** greater than
 * `max(recordNumbers)`, one `pool-cell-lag` issue per row carrying the cursor —
 * each is a published number a reader would copy. Rows *below* the cursor are
 * already rule 1's report and are not repeated here, so a partial edit produces
 * one class of failure, not two.
 *
 * `ok` is `rows.length > 0 && issues.length === 0`: a ledger with no
 * pool-shaped row is a failure, never a vacuous pass.
 *
 * @param rows - The pool-shaped rows, normally from {@link parsePoolCells}.
 * @param recordNumbers - Every `ADR-NNNN` number present in `docs/adr/`.
 * @returns The report, with issues in document order per rule.
 * @throws If `recordNumbers` is empty — a rule about the highest record number
 * cannot pass vacuously on a record set it never read.
 * @example
 * ```ts
 * checkPoolCells(parsePoolCells(ledgerMarkdown), [1024, 1025, 1026]);
 * // cursor 1027 vs highest record 1026: { ok: true, issues: [] }
 * ```
 */
export function checkPoolCells(
  rows: readonly PoolCellRow[],
  recordNumbers: readonly number[]
): PoolCellReport {
  if (recordNumbers.length === 0) {
    throw new Error(
      "checkPoolCells needs at least one ADR record number: a lag rule over an empty record set proves nothing"
    );
  }

  const highestRecord = Math.max(...recordNumbers);
  const cursor = rows.length === 0 ? null : Math.max(...rows.map((row) => row.value));
  const issues: PoolCellIssue[] = [];

  if (cursor !== null) {
    for (const row of rows) {
      if (row.value < cursor) {
        issues.push({
          code: "pool-cell-disagreement",
          holder: row.holder,
          line: row.line,
          value: row.value,
          expected: cursor,
          message: disagreementMessage(row, cursor),
        });
      }
    }

    if (cursor <= highestRecord) {
      for (const row of rows) {
        if (row.value === cursor) {
          issues.push({
            code: "pool-cell-lag",
            holder: row.holder,
            line: row.line,
            value: row.value,
            expected: highestRecord,
            message: lagMessage(row, highestRecord),
          });
        }
      }
    }
  }

  return {
    ok: rows.length > 0 && issues.length === 0,
    rows: [...rows],
    cursor,
    highestRecord,
    checkedRecords: recordNumbers.length,
    issues,
  };
}

/**
 * Read one real working tree and apply {@link checkPoolCells} to it.
 *
 * The record numbers come from the `docs/adr/` entries that match the strict
 * `ADR-NNNN-slug.md` name — a malformed name carries no number to compare
 * against, and reporting it is `adr-numbering`'s job (invariant ii). The ledger
 * is read last, so a wrong root fails before a report exists: a missing
 * `docs/adr/README.md` throws (`ENOENT`) instead of sweeping nothing and
 * answering a vacuous green.
 *
 * @param root - Absolute path to the repository root.
 * @returns The report over the real ledger and the real records.
 * @throws If `docs/adr` or `docs/adr/README.md` cannot be read, or if the
 * directory carries no well-formed record at all.
 * @example
 * ```ts
 * checkRepositoryPoolCells(repoRoot);
 * // { ok: true, rows: 4, cursor: 1027, highestRecord: 1026, issues: [] }
 * ```
 */
export function checkRepositoryPoolCells(root: string): PoolCellReport {
  const adrDir = join(root, "docs/adr");
  const recordNumbers = readDirectoryEntries(adrDir)
    .filter((entry) => entry.isFile() && IN_SCOPE_ADR_NAME_PATTERN.test(entry.name))
    .flatMap((entry) => {
      const digits = adrDigitsOf(entry.name);
      return digits === null ? [] : [Number.parseInt(digits, 10)];
    });

  const rows = parsePoolCells(readTextFile(join(root, ADR_LEDGER_PATH)));

  return checkPoolCells(rows, recordNumbers);
}
