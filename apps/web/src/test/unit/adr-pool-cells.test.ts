import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { laneLedger, realAdrDir, repoRoot } from "../helpers/adr-guard-fixtures.js";
import { adrDigitsOf } from "../helpers/adr-guard-types.js";
import {
  checkPoolCells,
  checkRepositoryPoolCells,
  parsePoolCells,
  type PoolCellRow,
} from "../helpers/adr-pool-cells.js";
import { readDirectoryEntries, readTextFile } from "../helpers/adr-source-references.js";

/**
 * ADR guard — the **pool mirror**: the reserved-range table's `Next free` cells
 * that publish the shared ADR pool's cursor (`apps/web/src/test/helpers/
 * adr-pool-cells.ts`).
 *
 * **Why this exists.** The `1026` pool-draw record is a **pool draw** of `1026`.
 * Its §Number and its ledger note both said the four pool-mirror `Next free`
 * cells advance `1026` -> `1027`, but the pin's docs commit carried
 * `docs/adr/README.md` verbatim and no cell moved: at that trunk the four cells
 * still read `1026` while the `1026` record existed, so the pool's published next
 * value was a number already consumed. `docs/CONVENTIONS.md` §9.1 G7's merge gate
 * reads those cells as the pool state. **No `adr-*` guard read them** — the
 * ten-plus specs parse the ledger rows and the reserved ranges, but a
 * `Next free` cell was only ever read as a *cell-shaped* thing
 * (`adr-lane-ranges.test.ts` pins that a lone "next free" cell is not a range),
 * so every guard stayed green on that tree (`481 passed (481)`) and would have
 * stayed green on the next drift.
 *
 * **The two rules pinned here.**
 *
 *   1. **Agreement** — every pool-shaped row carries the **same** value (one
 *      pool, one cursor). The agreed value is the rows' **maximum**: a cursor
 *      only moves forward, so a cell below the maximum is the one a partial edit
 *      left behind, and the maximum is what the next draw reads.
 *   2. **No lag** — that agreed value is **strictly greater** than the highest
 *      `ADR-NNNN-*.md` number in `docs/adr/` (`V > max(records)`), i.e. it is the
 *      *next* free number, not a consumed one. Rule 2 is exactly what the drift
 *      violated (`1026 > 1026` is false); rule 1 is what a partial edit violates.
 *
 * **The selector is structural** — a reserved-range row whose `Next free` value
 * is **greater than its closed range end**, plus the open-ended
 * `unallocated (future lanes)` row (`` `0799`+ (20 per lane, in order) ``). No
 * holder name and no line number is hardcoded: the table re-orders and grows,
 * and a new lane row drawn inside its own block is not pool-shaped.
 *
 * **Assumptions resolved here** (flagged in the handoff):
 *   - The **agreed cursor is the maximum**, not a majority and not the first
 *     row: the report must not depend on row order, and a cursor only moves
 *     forward, so the maximum is the value the next draw reads. A row *above*
 *     the others therefore reports the others as laggards, not itself.
 *   - **Rule 2 reports one issue per row carrying the cursor.** Each such cell
 *     is a published number a reader copies, and naming all of them is what
 *     turns the failure into the list of cells to edit. A row *below* the cursor
 *     is rule 1's report and is not repeated as a lag, so one partial edit
 *     yields one class of failure.
 *   - **The census is four rows** at this base (`3c7e60fb`) — a count, not a list
 *     of holders or line numbers. It is pinned because a selector that read only
 *     the open-ended row would satisfy both rules vacuously.
 *   - **No ADR number is minted for this guard** (`Consumes: none`, card
 *     `t_cc17cc8b`): the invariant is tabulated once — row (x) of `0302`'s
 *     `## Decision` table — and its contract is §14 of that record. This docblock
 *     and the module docblock state the _why_ and the structural selector;
 *     neither is a second home for the list, and neither restates how many
 *     guards there are.
 */

/**
 * One `readFileSync` call site for the real ledger — the security preset flags
 * every non-literal `fs` path, so the real-tree pins share this reader instead of
 * each reaching for the file (precedent: `adr-lane-ranges.test.ts`).
 */
const readAdrReadme = (): string => readTextFile(join(realAdrDir, "README.md"));

/**
 * The real `docs/adr/` record numbers, derived from the tree with the shipped
 * name parser: the spec's own reading of `max(record numbers)`, so the expectation
 * is never fossilised at today's highest record. The next ADR minted and the
 * cell advance that must accompany it land in one commit and keep this green.
 */
function realRecordNumbers(): number[] {
  return readDirectoryEntries(realAdrDir)
    .filter((entry) => entry.isFile())
    .flatMap((entry) => {
      const digits = adrDigitsOf(entry.name);
      return digits === null ? [] : [Number.parseInt(digits, 10)];
    });
}

/** A tree with a pool cursor one past today's highest record answers clean. */
const CLEAN_RECORDS: number[] = [1024, 1025, 1026];

describe("parsePoolCells — the repository's ledger", () => {
  it("selects the four pool-mirror rows of the real ledger, all carrying one value", () => {
    // Arrange — the measured census at `3c7e60fb`: the `board-wide / process`,
    // `OP-129 attendee identity` and `OP-136 jobs` lanes (their `Next free` has
    // passed their closed range end) and the open-ended pool row. A count by
    // kind, never a list of holders or lines.
    // Act
    const rows: PoolCellRow[] = parsePoolCells(readAdrReadme());

    // Assert
    expect(rows).toHaveLength(4);
    expect(rows.filter((row) => row.kind === "closed")).toHaveLength(3);
    expect(rows.filter((row) => row.kind === "open-ended")).toHaveLength(1);
    expect(new Set(rows.map((row) => row.value)).size).toBe(1);
  });

  it("keeps document order and 1-based ledger lines across the table", () => {
    // Arrange — a normal lane row between two pool rows: the parser must not
    // renumber, and only the pool rows may come back.
    const markdown = laneLedger([
      "| board-wide / process (orchestrator) | `0300`–`0319` | `1027` |", // line 5
      "| OP-96 notifications follow-up       | `0146`–`0179` | `0149` |", // line 6
      "| unallocated (future lanes)          | `0799`+ (20 per lane, in order) | `1027` |", // line 7
    ]);

    // Act
    const rows = parsePoolCells(markdown);

    // Assert
    expect(rows.map((row) => row.line)).toEqual([5, 7]);
    expect(rows.map((row) => row.holder)).toEqual([
      "board-wide / process (orchestrator)",
      "unallocated (future lanes)",
    ]);
  });

  it("includes the open-ended unallocated (future lanes) row", () => {
    // Arrange — the pool cell is `` `0799`+ (20 per lane, in order) ``: it has
    // no closed end, so it is pool-shaped whatever its `Next free` value is.
    const markdown = laneLedger([
      "| unallocated (future lanes) | `0799`+ (20 per lane, in order) | `1027` |",
    ]);

    // Act
    const rows = parsePoolCells(markdown);

    // Assert
    expect(rows).toEqual([
      {
        holder: "unallocated (future lanes)",
        line: 5,
        kind: "open-ended",
        rangeEnd: null,
        value: 1027,
      },
    ]);
  });

  it.each<[string, string]>([
    ["the en dash (U+2013)", "\u2013"],
    ["a plain hyphen", "-"],
  ])("parses a closed pool row separated by %s", (_label, separator) => {
    // Arrange — the same row shape `adr-lane-ranges` accepts, so the two guards
    // read one another's rows.
    const markdown = laneLedger([`| OP-136 jobs lane | \`0849\`${separator}\`0868\` | \`1027\` |`]);

    // Act
    const rows = parsePoolCells(markdown);

    // Assert
    expect(rows).toEqual([
      { holder: "OP-136 jobs lane", line: 5, kind: "closed", rangeEnd: 868, value: 1027 },
    ]);
  });

  it.each<[string, string]>([
    ["inside the block", "`0146`–`0179` | `0149`"],
    ["exactly at the block end", "`0760`–`0779` | `0779`"],
  ])("skips a lane row whose Next free is %s", (_label, cells) => {
    // Arrange — a normal lane publishes its own block, not the pool: `0149` is
    // inside `0146`–`0179`, and `0779` equals `0779`. Only a value **greater**
    // than the closed end makes a row a pool mirror.
    const markdown = laneLedger([`| OP-201 alpha lane | ${cells} |`]);

    // Act
    const rows = parsePoolCells(markdown);

    // Assert
    expect(rows).toEqual([]);
  });

  it("skips the header, the delimiter row and a row with no readable Next free cell", () => {
    // Arrange — the header's third cell is `Next free` and the delimiter's is
    // `---------`; neither is a backticked number. The last row carries an
    // annotated cell, not one number, so it is not read either.
    const markdown = laneLedger([
      "| OP-201 alpha lane | `0780` | `0781` |",
      "| OP-202 beta lane  | `0790`+ (20 per lane, in order) | `1027` (drawn by OP-1026) |",
    ]);

    // Act
    const rows = parsePoolCells(markdown);

    // Assert
    expect(rows).toEqual([]);
  });

  it("returns no row for an empty string", () => {
    // Act
    const rows = parsePoolCells("");

    // Assert
    expect(rows).toEqual([]);
  });
});

describe("checkPoolCells — rule 1, one pool one cursor", () => {
  it("reports the single cell a partial edit left behind, naming its line and both values", () => {
    // Arrange — three cells advanced to `1027`, one still `1026`: the drift a
    // hand edit of the README's most-edited table produces.
    const rows = parsePoolCells(
      laneLedger([
        "| board-wide / process (orchestrator) | `0300`–`0319` | `1027` |", // line 5
        "| OP-136 jobs lane                   | `0849`–`0868` | `1026` |", // line 6
        "| unallocated (future lanes)          | `0799`+ (20 per lane, in order) | `1027` |", // line 7
      ])
    );

    // Act
    const report = checkPoolCells(rows, CLEAN_RECORDS);

    // Assert
    expect(report.ok).toBe(false);
    expect(report.cursor).toBe(1027);
    expect(report.issues).toEqual([
      {
        code: "pool-cell-disagreement",
        holder: "OP-136 jobs lane",
        line: 6,
        value: 1026,
        expected: 1027,
        message:
          "OP-136 jobs lane (README line 6) reads `1026`, not the pool's agreed `1027` (one pool, one cursor)",
      },
    ]);
  });

  it("reports every laggard when most cells have already advanced", () => {
    // Arrange — two cells left at `1026`, one at `1027`: one issue per laggard,
    // in document order, so the failure lists every cell to edit.
    const rows = parsePoolCells(
      laneLedger([
        "| board-wide / process (orchestrator) | `0300`–`0319` | `1026` |", // line 5
        "| OP-136 jobs lane                   | `0849`–`0868` | `1027` |", // line 6
        "| unallocated (future lanes)          | `0799`+ (20 per lane, in order) | `1026` |", // line 7
      ])
    );

    // Act
    const report = checkPoolCells(rows, CLEAN_RECORDS);

    // Assert
    expect(report.issues.map((issue) => issue.code)).toEqual([
      "pool-cell-disagreement",
      "pool-cell-disagreement",
    ]);
    expect(report.issues.map((issue) => issue.line)).toEqual([5, 7]);
    expect(report.issues.map((issue) => issue.value)).toEqual([1026, 1026]);
    expect(report.issues.map((issue) => issue.expected)).toEqual([1027, 1027]);
  });

  it("reports no disagreement when every pool cell carries the agreed value", () => {
    // Arrange
    const rows = parsePoolCells(
      laneLedger([
        "| board-wide / process (orchestrator) | `0300`–`0319` | `1027` |",
        "| unallocated (future lanes)          | `0799`+ (20 per lane, in order) | `1027` |",
      ])
    );

    // Act
    const report = checkPoolCells(rows, CLEAN_RECORDS);

    // Assert
    expect(report.ok).toBe(true);
    expect(report.cursor).toBe(1027);
    expect(report.issues).toEqual([]);
  });
});

describe("checkPoolCells — rule 2, the cursor never lags a consumed number", () => {
  it("reports the drift when the pool's agreed value equals the highest record number", () => {
    // Arrange — the measured `1026` drift shape: all four cells read `1026`
    // while the `1026` record exists, so the pool published a number already
    // consumed (`1026 > 1026` is false). This is the case that would have
    // caught it.
    const rows = parsePoolCells(
      laneLedger([
        "| board-wide / process (orchestrator) | `0300`–`0319` | `1026` |", // line 5
        "| OP-136 jobs lane                   | `0849`–`0868` | `1026` |", // line 6
        "| unallocated (future lanes)          | `0799`+ (20 per lane, in order) | `1026` |", // line 7
      ])
    );

    // Act
    const report = checkPoolCells(rows, [1024, 1025, 1026]);

    // Assert — one issue per row carrying the cursor, each naming row, line and
    // both values.
    expect(report.ok).toBe(false);
    expect(report.cursor).toBe(1026);
    expect(report.highestRecord).toBe(1026);
    expect(report.issues).toEqual([
      {
        code: "pool-cell-lag",
        holder: "board-wide / process (orchestrator)",
        line: 5,
        value: 1026,
        expected: 1026,
        message:
          "board-wide / process (orchestrator) (README line 5) reads `1026`, which is not greater than the highest record number `1026` — the pool published a consumed number",
      },
      {
        code: "pool-cell-lag",
        holder: "OP-136 jobs lane",
        line: 6,
        value: 1026,
        expected: 1026,
        message:
          "OP-136 jobs lane (README line 6) reads `1026`, which is not greater than the highest record number `1026` — the pool published a consumed number",
      },
      {
        code: "pool-cell-lag",
        holder: "unallocated (future lanes)",
        line: 7,
        value: 1026,
        expected: 1026,
        message:
          "unallocated (future lanes) (README line 7) reads `1026`, which is not greater than the highest record number `1026` — the pool published a consumed number",
      },
    ]);
  });

  it("reports nothing when the cursor is one past the highest record number", () => {
    // Arrange — the legal boundary: `1027` is the *next* free number after
    // `1026`, so strictly greater holds and the pool is clean.
    const rows = parsePoolCells(
      laneLedger(["| unallocated (future lanes) | `0799`+ (20 per lane, in order) | `1027` |"])
    );

    // Act
    const report = checkPoolCells(rows, [1025, 1026]);

    // Assert
    expect(report.ok).toBe(true);
    expect(report.highestRecord).toBe(1026);
    expect(report.issues).toEqual([]);
  });

  it("judges the lag on the agreed cursor, not on each row", () => {
    // Arrange — one cell behind the cursor (`1026`) and one at it (`1027`),
    // with every record below both: the laggard is rule 1's report and must not
    // also be reported as a lag, so one partial edit yields one class.
    const rows = parsePoolCells(
      laneLedger([
        "| board-wide / process (orchestrator) | `0300`–`0319` | `1026` |",
        "| unallocated (future lanes)          | `0799`+ (20 per lane, in order) | `1027` |",
      ])
    );

    // Act
    const report = checkPoolCells(rows, [1024]);

    // Assert
    expect(report.issues.map((issue) => issue.code)).toEqual(["pool-cell-disagreement"]);
    expect(report.issues.map((issue) => issue.line)).toEqual([5]);
  });
});

describe("checkPoolCells — non-vacuity", () => {
  it("is not ok for a ledger with no pool-shaped row", () => {
    // Arrange — a ledger of normal lane rows only: a selector that read nothing
    // must fail, not answer a vacuous green.
    const rows = parsePoolCells(
      laneLedger(["| OP-96 notifications follow-up | `0146`–`0179` | `0149` |"])
    );

    // Act
    const report = checkPoolCells(rows, CLEAN_RECORDS);

    // Assert
    expect(report.rows).toEqual([]);
    expect(report.cursor).toBeNull();
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(false);
  });

  it("refuses a record set with no numbers", () => {
    // Arrange — a lag rule over an empty record set can never fail, so it must
    // throw instead of reporting clean.
    const rows = parsePoolCells(
      laneLedger(["| unallocated (future lanes) | `0799`+ (20 per lane, in order) | `1027` |"])
    );

    // Act / Assert
    expect(() => checkPoolCells(rows, [])).toThrow("at least one ADR record number");
  });
});

describe("checkRepositoryPoolCells — the real tree", () => {
  it("reports the repository's pool mirror clean, its cursor above every record", () => {
    // Arrange — derived from the tree, never fossilised: the next ADR and the
    // cell advance that must accompany it land together, and this stays green.
    const recordNumbers = realRecordNumbers();
    const highestRecord = Math.max(...recordNumbers);

    // Act
    const report = checkRepositoryPoolCells(repoRoot);

    // Assert — the messages first, so a drift prints the rows, their lines and
    // both values instead of a bare `false`; then the census and rule 2.
    expect(report.issues.map((issue) => issue.message)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.rows).toHaveLength(4);
    expect(report.cursor).toBe(report.rows[0]?.value);
    expect(report.cursor ?? Number.NaN).toBeGreaterThan(highestRecord);
    expect(report.highestRecord).toBe(highestRecord);
    expect(report.checkedRecords).toBe(recordNumbers.length);
  });
});
