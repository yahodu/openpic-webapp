import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The README is the repository's run book: a person who has never seen this
 * tree, or an agent woken on a fresh checkout with no prior context, is
 * expected to reach a serving API using nothing but this document. That claim
 * decays silently — a variable added to `.env.example` and never mentioned, a
 * script renamed under a README that still prints the old name, a link to a
 * document that moved, a prerequisite number that drifted from `package.json`.
 * None of those break the build, so nothing catches them.
 *
 * These pins are the mechanical half of the run book's contract. They read the
 * real tree (`readme-badges.test.ts` is the precedent) and never the network:
 *
 *   1. **Environment census, both directions.** Every key in `.env.example`
 *      appears in `README.md`, and the Configuration section names no
 *      `SCREAMING_SNAKE` token that `.env.example` does not carry. A guide that
 *      omits a knob is incomplete; a guide that invents one sends the reader to
 *      set a variable the process ignores.
 *   2. **The boot contract behind the guide.** A copy of `.env.example`
 *      validates through the real `getConfig()`, and the variables whose
 *      *absence* refuses to boot are exactly the ones the README's
 *      `Required to boot` paragraph lists. This is what makes the README's
 *      suite of "works locally" claims executable instead of aspirational:
 *      `apps/web/src/server/config/env.ts` caches its first parse, so each
 *      probe re-imports the module after `vi.resetModules()`.
 *   3. **Commands that exist.** Every `pnpm <name>` the guide prints resolves to
 *      a script in the root `package.json` (or is a package-manager builtin the
 *      guide is allowed to use), and the quickstart materialises a running
 *      server in the documented order — install, create the indexes, start,
 *      read the health endpoint.
 *   4. **Sections a consumer looks for**, **declared prerequisites** and
 *      **resolvable relative links**.
 *   5. **The value column of the variable reference.** Every row that prints a
 *      local value must print the value `.env.example` declares, a row that
 *      prints `—` must be one the file leaves blank, and every key the file
 *      carries must own a row — the census above only checks that a key is
 *      *named*, so a changed default would otherwise keep the README's stale
 *      value with every case green.
 *   6. **The workflow set.** The `.yml` names the README names must be exactly
 *      the files in `.github/workflows`, so adding, renaming or deleting a
 *      workflow reds here instead of leaving the guide quietly incomplete.
 *   7. **The coverage floors.** The numbers the Testing section states must be
 *      the `coverage.thresholds` `vitest.config.ts` enforces.
 *
 * The guide is a document, so the assertions are about text, but every text
 * assertion here is tied to a fact read from a code artifact (`package.json`,
 * `.env.example`, `env.ts`, the file system) rather than to a hand-copied
 * string. A future rewrite that keeps the repository's behaviour can reword
 * freely; a rewrite that drops a variable, renames a script, or links a file
 * that no longer exists reds here, and the failure message names what is
 * missing.
 *
 * Record: ADR-1027 (`docs/adr/ADR-1027-readme-run-guide-census.md`) decides that
 * the README carries the run guide and that these pins guard it.
 */

/** Absolute path of the repository root, resolved from this spec's location. */
const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The README under test, read once — every case asserts against this text. */
const README = readRepositoryFile("README.md");

/**
 * Read one repository file as UTF-8 text.
 *
 * @param relativePath - Path from the repository root.
 * @returns The file's contents.
 */
function readRepositoryFile(relativePath: string): string {
  return readFileSync(resolve(REPO_ROOT, relativePath), "utf8");
}

/**
 * Parse a dotenv-shaped file into its key/value pairs.
 *
 * Only `KEY=value` lines count; comments and blank lines are skipped, and the
 * value is taken verbatim after the first `=`. A file that yields no keys
 * throws, because every census below would otherwise pass vacuously.
 *
 * @param relativePath - Path from the repository root.
 * @returns The declared keys and their values.
 */
function envFileOf(relativePath: string): Record<string, string> {
  const values: Record<string, string> = {};

  for (const line of readRepositoryFile(relativePath).split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line.trim());
    const key = match?.at(1);
    const value = match?.at(2);
    if (key === undefined || value === undefined) {
      continue;
    }

    values[key] = value;
  }

  if (Object.keys(values).length === 0) {
    throw new Error(`${relativePath} declares no KEY=value lines`);
  }

  return values;
}

/** Every key `.env.example` carries — the census's source of truth. */
const ENV_EXAMPLE = envFileOf(".env.example");
const ENV_EXAMPLE_KEYS = Object.keys(ENV_EXAMPLE);

/**
 * Drop fenced code blocks from the source text.
 *
 * A heading or a link inside a fence renders as literal text, not as structure,
 * so the heading census and the link census read the document without them. An
 * unbalanced fence swallows the rest of the file, which makes those censuses
 * empty and fails them loudly instead of passing.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The same text with every fenced block removed.
 */
function withoutFencedCodeBlocks(markdown: string): string {
  const kept: string[] = [];
  let inFence = false;

  for (const line of markdown.split("\n")) {
    if (/^\s{0,3}(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }

    if (!inFence) {
      kept.push(line);
    }
  }

  return kept.join("\n");
}

/**
 * The level-two headings of the README, in document order.
 *
 * @param markdown - Contents of `README.md`.
 * @returns Each `## ` heading's text, trimmed.
 */
function headingsOf(markdown: string): string[] {
  return [...withoutFencedCodeBlocks(markdown).matchAll(/^##[ \t]+(.+)$/gmu)].map(([, text = ""]) =>
    text.trim()
  );
}

/**
 * Extract every `SCREAMING_SNAKE` token written inside an inline code span.
 *
 * Variables are always quoted in this documentation, and the shape is what
 * distinguishes an environment variable from prose, so the census reads only
 * backticked tokens. Two leading characters are required so ordinary English
 * words cannot be mistaken for a key.
 *
 * @param markdown - Markdown fragment to scan.
 * @returns The distinct tokens, sorted.
 */
function backtickedEnvTokensOf(markdown: string): string[] {
  const tokens = new Set<string>();

  for (const match of markdown.matchAll(/`([A-Z][A-Z0-9_]{2,})`/gu)) {
    const token = match.at(1);
    if (token !== undefined) {
      tokens.add(token);
    }
  }

  return [...tokens].sort();
}

/**
 * Slice the README's Configuration section out of the document.
 *
 * The section runs from its `## ` heading to the next `## ` heading. A missing
 * heading throws: the census must not silently scan an empty string.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The Configuration section's markdown.
 */
function configurationSectionOf(markdown: string): string {
  const start = markdown.search(/^##[ \t]+.*Configuration.*$/mu);
  if (start === -1) {
    throw new Error("README.md has no `## … Configuration …` heading");
  }

  const rest = markdown.slice(start).split("\n");
  rest.shift();
  const nextHeading = rest.findIndex((line) => /^##[ \t]+/u.test(line));
  if (nextHeading === -1) {
    throw new Error("README.md's Configuration section is the last section in the document");
  }

  return rest.slice(0, nextHeading).join("\n");
}

/**
 * Return the README bullet that states what refuses to boot.
 *
 * The bullet is found by its phrase `Required to boot`, and the returned text is
 * that line plus its wrapped continuation lines — the slice stops at the next
 * bullet or blank line, so a neighbouring bullet's variables cannot leak into
 * the set the assertion compares. A missing bullet throws, so the assertion that
 * follows cannot compare against an empty set.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The bullet's markdown, continuation lines included.
 */
function requiredToBootParagraphOf(markdown: string): string {
  const lines = withoutFencedCodeBlocks(markdown).split("\n");
  const start = lines.findIndex((line) => /Required to boot/iu.test(line));
  const first = lines.at(start);

  if (start === -1 || first === undefined) {
    throw new Error(
      "README.md has no bullet carrying the phrase `Required to boot` — the boot contract must be stated in the Configuration section"
    );
  }

  const bullet = [first];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "" || /^\s*(?:[-*+]|\d+\.)\s/u.test(line)) {
      break;
    }

    bullet.push(line);
  }

  return bullet.join("\n");
}

/** One boot attempt against the real `getConfig()`. */
interface BootOutcome {
  /** `true` when the environment validated. */
  readonly booted: boolean;
  /** The key names `ConfigError` reported; empty when the environment booted. */
  readonly keys: readonly string[];
}

/**
 * Validate one environment through the application's real configuration module.
 *
 * `getConfig()` caches its first successful parse in module scope, so the module
 * is reset before every probe: without that, the second probe would read the
 * first probe's frozen config and every removal would look bootable. Every
 * `.env.example` key is stubbed to `undefined` first, so the ambient test
 * process cannot supply a value the probe deleted; `vi.unstubAllEnvs()` in the
 * file-level `afterEach` restores the process.
 *
 * @param env - The environment to validate, as the process would see it.
 * @returns Whether it booted, and the key names it refused on.
 */
async function bootWith(env: Readonly<Record<string, string>>): Promise<BootOutcome> {
  for (const key of ENV_EXAMPLE_KEYS) {
    vi.stubEnv(key, undefined);
  }
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }

  vi.resetModules();
  const { ConfigError, getConfig } = await import("@/server/config/env");

  try {
    getConfig();
    return { booted: true, keys: [] };
  } catch (error) {
    if (error instanceof ConfigError) {
      return { booted: false, keys: error.keys };
    }

    throw error;
  }
}

/**
 * Collect the strings the guide presents as commands.
 *
 * A command is text a reader copies, so only fenced-block bodies and inline code
 * spans count. Prose that mentions the package manager ("pnpm 11 through
 * Corepack") therefore cannot produce a command token.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The code bodies and spans, in document order.
 */
function codeFragmentsOf(markdown: string): string[] {
  const fragments: string[] = [...markdown.matchAll(/`([^`\n]+)`/gu)].map(([, body = ""]) => body);

  for (const match of markdown.matchAll(
    /^[ \t]{0,3}(?:```|~~~)[a-z]*\n([\s\S]*?)^[ \t]{0,3}(?:```|~~~)$/gmu
  )) {
    const body = match.at(1);
    if (body !== undefined) {
      fragments.push(body);
    }
  }

  return fragments;
}

/**
 * The `pnpm` sub-commands the guide prints.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The distinct sub-command names, sorted.
 */
function pnpmSubcommandsOf(markdown: string): string[] {
  const names = new Set<string>();

  for (const fragment of codeFragmentsOf(markdown)) {
    for (const match of fragment.matchAll(/(?:^|[\s;&|(])pnpm[ \t]+([a-z][a-z0-9:_-]*)/gmu)) {
      const name = match.at(1);
      if (name !== undefined) {
        names.add(name);
      }
    }
  }

  return [...names].sort();
}

/**
 * Package-manager builtins the guide may print instead of a repository script.
 *
 * Deliberately short and exact: this list exists so `pnpm install` and
 * `pnpm exec` are legal, not so an unknown command can be waved through.
 */
const PNPM_BUILTINS: readonly string[] = [
  "add",
  "dlx",
  "exec",
  "install",
  "outdated",
  "remove",
  "run",
  "update",
  "why",
];

/** The root manifest, read once. */
interface RootManifest {
  readonly scriptNames: readonly string[];
  /** The minimum Node.js major.minor `engines.node` requires, e.g. `22.12`. */
  readonly nodeMinimum: string;
  /** The pnpm major `packageManager` pins, e.g. `11`. */
  readonly pnpmMajor: string;
}

/**
 * Read the facts the guide must agree with out of the root `package.json`.
 *
 * @returns The script names and the declared toolchain versions.
 */
function rootManifestOf(): RootManifest {
  const manifest: unknown = JSON.parse(readRepositoryFile("package.json"));
  if (typeof manifest !== "object" || manifest === null) {
    throw new Error("package.json is not a JSON object");
  }

  const { engines, packageManager, scripts } = manifest as {
    readonly engines?: { readonly node?: string };
    readonly packageManager?: string;
    readonly scripts?: Record<string, string>;
  };

  const nodeMinimum = /(\d+\.\d+)/u.exec(engines?.node ?? "")?.at(1);
  if (nodeMinimum === undefined) {
    throw new Error("package.json declares no `engines.node` major.minor");
  }

  const pnpmMajor = /^pnpm@(\d+)\./u.exec(packageManager ?? "")?.at(1);
  if (pnpmMajor === undefined) {
    throw new Error("package.json declares no `packageManager: pnpm@<major>.<minor>…`");
  }

  return { scriptNames: Object.keys(scripts ?? {}), nodeMinimum, pnpmMajor };
}

/**
 * The relative link targets the README declares.
 *
 * Absolute URLs, anchor-only links and mail links are not repository paths, so
 * they are out of scope; everything else is resolved against the repository
 * root, with the URL encoding GitHub applies (`docs/API%20Contract.md`) decoded
 * and any `#anchor` suffix dropped.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The decoded repository-relative targets, sorted.
 */
function relativeLinkTargetsOf(markdown: string): string[] {
  const targets = new Set<string>();

  for (const match of withoutFencedCodeBlocks(markdown).matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/gu)) {
    const raw = match.at(1);
    if (raw === undefined || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(raw)) {
      continue;
    }

    targets.add(decodeURIComponent(raw.split("#").at(0) ?? ""));
  }

  return [...targets].sort();
}

/**
 * The section keywords a README of this shape must carry.
 *
 * A heading matches when its text contains the keyword, so emoji, "Getting
 * started" in place of "Quickstart" and other legitimate rewordings stay free —
 * the requirement is that the section exists, not that it is spelled one way.
 * `quickstart` and `getting started` are alternatives, merged below.
 */
const REQUIRED_SECTION_KEYWORDS: readonly (readonly string[])[] = [
  ["quickstart", "getting started"],
  ["configuration"],
  ["scripts"],
  ["testing"],
  ["deployment"],
  ["troubleshooting"],
  ["contributing"],
  ["security"],
  ["license"],
];

/**
 * The quickstart's commands, in the order a fresh clone needs them.
 *
 * Each entry is matched against the whole document; the case asserts both
 * presence and order, because `pnpm db:ensure-indexes` before
 * `pnpm install --frozen-lockfile` is not a working recipe even though both
 * commands appear.
 */
const QUICKSTART_STEPS: readonly string[] = [
  "pnpm install --frozen-lockfile",
  "pnpm db:ensure-indexes",
  "pnpm dev",
  "/api/v1/health",
];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("README environment-variable census", () => {
  it("names every variable the example environment file carries", () => {
    const missing = ENV_EXAMPLE_KEYS.filter((key) => !README.includes(`\`${key}\``));

    expect(
      missing,
      `README.md does not name these .env.example keys: ${missing.join(", ")}`
    ).toEqual([]);
  });

  it("names no variable in its Configuration section that the example file does not carry", () => {
    const carried = new Set(ENV_EXAMPLE_KEYS);
    const invented = backtickedEnvTokensOf(configurationSectionOf(README)).filter(
      (token) => !carried.has(token)
    );

    expect(
      invented,
      `README.md's Configuration section names tokens .env.example does not carry: ${invented.join(", ")}`
    ).toEqual([]);
  });
});

describe("README boot contract", () => {
  it("boots the configuration from an unmodified copy of the example environment file", async () => {
    const outcome = await bootWith(ENV_EXAMPLE);

    expect(
      outcome,
      `a copy of .env.example refuses to boot on: ${outcome.keys.join(", ")}`
    ).toEqual({ booted: true, keys: [] });
  });

  it("lists exactly the variables whose absence refuses to boot", async () => {
    const refusedWhenAbsent: string[] = [];

    for (const key of ENV_EXAMPLE_KEYS) {
      const withoutKey = { ...ENV_EXAMPLE };
      Reflect.deleteProperty(withoutKey, key);

      if (!(await bootWith(withoutKey)).booted) {
        refusedWhenAbsent.push(key);
      }
    }

    const documented = backtickedEnvTokensOf(requiredToBootParagraphOf(README));

    expect(
      documented,
      `variables whose absence refuses to boot: ${refusedWhenAbsent.sort().join(", ")}`
    ).toEqual(refusedWhenAbsent.sort());
  });
});

describe("README run instructions", () => {
  it("carries a section for each thing a reader of this repository looks for", () => {
    const headings = headingsOf(README).map((heading) => heading.toLowerCase());
    const missing = REQUIRED_SECTION_KEYWORDS.filter(
      (keywords) =>
        !headings.some((heading) => keywords.some((keyword) => heading.includes(keyword)))
    ).map((keywords) => keywords.join(" or "));

    expect(missing, `README.md has no section heading for: ${missing.join(", ")}`).toEqual([]);
  });

  it("prints only package commands that exist in package.json", () => {
    const manifest = rootManifestOf();
    const known = new Set([...manifest.scriptNames, ...PNPM_BUILTINS]);
    const unknown = pnpmSubcommandsOf(README).filter((name) => !known.has(name));

    expect(
      unknown,
      `README.md prints these pnpm sub-commands that are neither scripts nor builtins: ${unknown.join(", ")}`
    ).toEqual([]);
  });

  it("materialises a running server in the documented order", () => {
    const positions = QUICKSTART_STEPS.map((step) => README.indexOf(step));
    const absent = QUICKSTART_STEPS.filter((_, index) => (positions.at(index) ?? -1) === -1);

    expect(absent, `README.md never shows: ${absent.join(", ")}`).toEqual([]);

    const ordered = positions.every((position, index) => {
      if (index === 0) {
        return true;
      }

      const previous = positions.at(index - 1);
      return previous === undefined || position > previous;
    });
    expect(
      ordered,
      `README.md's quickstart steps are out of order: ${QUICKSTART_STEPS.map((step, index) => `${step}@${String(positions.at(index) ?? -1)}`).join(", ")}`
    ).toBe(true);
  });

  it("declares the Node.js and pnpm versions package.json requires", () => {
    const manifest = rootManifestOf();

    expect(
      README.includes(manifest.nodeMinimum),
      `README.md does not state the Node.js minimum \`${manifest.nodeMinimum}\` from package.json`
    ).toBe(true);
    expect(
      new RegExp(`pnpm\\s+${manifest.pnpmMajor}(?!\\d)`, "u").test(README),
      `README.md does not state the pnpm major \`${manifest.pnpmMajor}\` from package.json`
    ).toBe(true);
  });

  it("links only files that exist in the repository", () => {
    const missing = relativeLinkTargetsOf(README).filter(
      (target) => !existsSync(resolve(REPO_ROOT, target))
    );

    expect(missing, `README.md links these paths that do not exist: ${missing.join(", ")}`).toEqual(
      []
    );
  });
});

/** One markdown table: its header cells and its data rows, as arrays of cells. */
interface MarkdownTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

/**
 * Split one markdown table row into its trimmed cells.
 *
 * The leading and trailing pipes are structure, so they are dropped before the
 * split. A cell that carries a pipe of its own (an escaped `\|`) would be cut in
 * two, so the tables this census reads must not carry one: the value comparison
 * below then reds loudly instead of comparing half a row.
 *
 * @param row - One `| … |` table row.
 * @returns The row's cells, trimmed.
 */
function tableCellsOf(row: string): string[] {
  const trimmed = row.trim();
  const withoutLeading = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const withoutTrailing = withoutLeading.endsWith("|")
    ? withoutLeading.slice(0, -1)
    : withoutLeading;

  return withoutTrailing.split("|").map((cell) => cell.trim());
}

/**
 * Collect the markdown tables in one document.
 *
 * A table is a run of lines that each start with `|`: the first is the header,
 * the second the `---` separator, and the rest are data rows. Fenced code
 * blocks are dropped first, so a table-shaped example inside a fence cannot be
 * mistaken for a table the document asserts.
 *
 * @param markdown - Contents of `README.md`.
 * @returns Every table with at least one data row, in document order.
 */
function markdownTablesOf(markdown: string): MarkdownTable[] {
  const lines = withoutFencedCodeBlocks(markdown).split("\n");
  const tables: MarkdownTable[] = [];
  let start = 0;

  while (start < lines.length) {
    const head = lines.at(start);
    if (!head?.trim().startsWith("|")) {
      start += 1;
      continue;
    }

    const block: string[] = [];
    let cursor = start;
    while (cursor < lines.length) {
      const line = lines.at(cursor);
      if (!line?.trim().startsWith("|")) {
        break;
      }
      block.push(line);
      cursor += 1;
    }

    const headerRow = block[0];
    const dataRows = block.slice(2);
    if (headerRow !== undefined && dataRows.length > 0) {
      tables.push({
        header: tableCellsOf(headerRow),
        rows: dataRows.map((row) => tableCellsOf(row)),
      });
    }

    start = cursor;
  }

  return tables;
}

/** The cell a variable table prints when `.env.example` leaves the value blank. */
const NOT_SET_LOCALLY = "\u2014";

/** One row of a README variable table, as the value census reads it. */
interface VariableRow {
  /** The `SCREAMING_SNAKE` key the row's first cell names. */
  readonly key: string;
  /** The cell under a `Local value…` column, or `undefined` when its table has none. */
  readonly valueCell: string | undefined;
}

/**
 * Collect the rows of every variable table in the README.
 *
 * A table qualifies when its first header cell is `Variable` — that is what
 * separates the variable reference and the feature-flag table from the script
 * and workflow tables, whose first column is a command or a workflow name. A
 * row qualifies when its first cell is exactly one backticked `SCREAMING_SNAKE`
 * token, and its value cell is the one under a `Local value…` header, when the
 * table carries that column.
 *
 * @param markdown - Contents of `README.md`.
 * @returns Every qualifying row, in document order.
 */
function variableRowsOf(markdown: string): VariableRow[] {
  const rows: VariableRow[] = [];

  for (const table of markdownTablesOf(markdown)) {
    if (!/^variable$/iu.test(table.header.at(0) ?? "")) {
      continue;
    }

    const valueColumn = table.header.findIndex((cell) => /local value/iu.test(cell));

    for (const row of table.rows) {
      const key = /^`([A-Z][A-Z0-9_]{2,})`$/u.exec(row.at(0) ?? "")?.at(1);
      if (key === undefined) {
        continue;
      }

      rows.push({ key, valueCell: valueColumn === -1 ? undefined : row.at(valueColumn) });
    }
  }

  return rows;
}

/** The directory the repository keeps its workflow definitions in. */
const WORKFLOWS_DIRECTORY = ".github/workflows";

/**
 * The `*.yml` / `*.yaml` file names in `.github/workflows`.
 *
 * @returns The workflow file names as the file system holds them, sorted.
 */
function workflowFilesOnDisk(): string[] {
  return readdirSync(resolve(REPO_ROOT, WORKFLOWS_DIRECTORY))
    .filter((name) => /\.ya?ml$/u.test(name))
    .sort();
}

/**
 * Every `.yml` / `*.yaml` file name the README mentions.
 *
 * The token is the whole file name (`ci.yml`), read from the raw document so a
 * name inside a fenced example still counts. The CI badge's
 * `…/actions/workflows/ci.yml` link yields the same token, which is correct: it
 * names the workflow the badge reports.
 *
 * @param markdown - Contents of `README.md`.
 * @returns The distinct file names, sorted.
 */
function workflowNamesIn(markdown: string): string[] {
  return [
    ...new Set([...markdown.matchAll(/[A-Za-z0-9_.-]+\.ya?ml/gu)].map(([name = ""]) => name)),
  ].sort();
}

/** The Vitest configuration whose coverage floors the README quotes. */
const VITEST_CONFIG = "vitest.config.ts";

/** One `key: number` or `key: { … }` entry inside `coverage.thresholds`. */
const THRESHOLD_ENTRY = /(?:"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*(?:\{([^{}]*)\}|(\d+))/gu;

/** One `metric: number` pair inside a per-path threshold. */
const THRESHOLD_METRIC = /([A-Za-z]+)\s*:\s*(\d+)/gu;

/** One coverage threshold: the metric floors of one scope. */
interface CoverageThreshold {
  /** `global` for the top-level floors, else the config's per-path key. */
  readonly scope: string;
  /** Metric name → required percentage, e.g. `{ lines: 80, … }`. */
  readonly metrics: Readonly<Record<string, number>>;
}

/**
 * Return the text inside the brace block that follows `opener`.
 *
 * The scan is quote-aware and depth-counting, so the nested `include` array and
 * the per-path objects are carried along with the block and no regular
 * expression has to model them. A document whose shape no longer matches
 * throws with the block it could not find, so a restructured `vitest.config.ts`
 * reds this case instead of silently pinning nothing.
 *
 * @param source - TypeScript source to read.
 * @param opener - Pattern whose match ends with the block's `{`.
 * @param description - What the block is called, for the failure message.
 * @returns The block's inner text, braces excluded.
 */
function bracedBlockAfter(source: string, opener: RegExp, description: string): string {
  const match = opener.exec(source);
  if (!match?.[0].endsWith("{")) {
    throw new Error(`${VITEST_CONFIG} has no ${description}`);
  }

  const open = match.index + match[0].length - 1;
  let depth = 0;
  let quote: string | undefined;

  for (let cursor = open; cursor < source.length; cursor += 1) {
    const char = source.at(cursor);

    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, cursor);
      }
    }
  }

  throw new Error(`${VITEST_CONFIG}'s ${description} is not brace-balanced`);
}

/**
 * Read `coverage.thresholds` out of `vitest.config.ts`.
 *
 * The top-level floors (`lines`, `functions`, `branches`, `statements`) become
 * one `global` entry; a quoted key whose value is an object becomes a per-path
 * entry. Metric name → floor is read from the source, so no threshold number is
 * transcribed into this spec.
 *
 * @returns The global floors and every per-path floor.
 */
function coverageThresholdsOf(): CoverageThreshold[] {
  const coverage = bracedBlockAfter(
    readRepositoryFile(VITEST_CONFIG),
    /coverage\s*:\s*\{/u,
    "`coverage: { … }` block"
  );
  const thresholds = bracedBlockAfter(
    coverage,
    /thresholds\s*:\s*\{/u,
    "`coverage.thresholds: { … }` block"
  );

  const global = new Map<string, number>();
  const perPath: CoverageThreshold[] = [];

  for (const match of thresholds.matchAll(THRESHOLD_ENTRY)) {
    const scope = match.at(1) ?? match.at(2);
    if (scope === undefined) {
      continue;
    }

    const body = match.at(3);
    const floor = match.at(4);
    if (floor !== undefined) {
      global.set(scope, Number(floor));
      continue;
    }
    if (body === undefined) {
      continue;
    }

    const metrics = new Map<string, number>();
    for (const metric of body.matchAll(THRESHOLD_METRIC)) {
      const name = metric.at(1);
      const amount = metric.at(2);
      if (name !== undefined && amount !== undefined) {
        metrics.set(name, Number(amount));
      }
    }

    perPath.push({ scope, metrics: Object.fromEntries(metrics) });
  }

  if (global.size === 0 || perPath.length === 0) {
    throw new Error(
      `${VITEST_CONFIG}'s coverage.thresholds block parsed no global floor and no per-path floor`
    );
  }

  return [{ scope: "global", metrics: Object.fromEntries(global) }, ...perPath];
}

/**
 * The names the README may use for one threshold scope.
 *
 * The config keys are repository paths (`apps/web/src/server/domain/**`); the
 * guide names the same directories without the prefix, so both the path minus
 * its glob and its last two segments are accepted — a rewrite may name either.
 *
 * @param scope - One `coverage.thresholds` key.
 * @returns The tokens a paragraph may carry to name that scope.
 */
function scopeTokensOf(scope: string): string[] {
  const path = scope.replace(/\/?\*+$/u, "");
  const leaf = path.split("/").slice(-2).join("/");

  return path === leaf ? [path] : [path, leaf];
}

/** One clause of a coverage paragraph, with the paragraph it belongs to. */
interface CoverageClause {
  /** Index into the document's coverage paragraphs. */
  readonly paragraph: number;
  /** The clause's trimmed text. */
  readonly text: string;
}

/**
 * The paragraphs of the guide that state the coverage contract.
 *
 * The word `coverage` is the only marker of a coverage paragraph, so the scan
 * covers the Testing section's paragraph and not the document: a floor restated
 * anywhere else cannot satisfy a scope here.
 *
 * @param markdown - A README-shaped document.
 * @returns Each paragraph carrying the word `coverage`, in document order.
 */
function coverageParagraphsOf(markdown: string): string[] {
  return withoutFencedCodeBlocks(markdown)
    .split(/\n{2,}/u)
    .filter((paragraph) => /coverage/iu.test(paragraph));
}

/**
 * Split the guide's coverage paragraphs into the clauses a reader pairs a scope
 * with a floor in.
 *
 * A sentence boundary, a comma, a semicolon or a coordinating conjunction ends
 * a clause, so a floor stated in one clause cannot satisfy a scope named in a
 * sibling clause. A conjunction that names two scopes after a single floor
 * (`90%` for `server/domain` and `server/services`) still binds both scopes:
 * the second clause carries no floor of its own and inherits the one it is
 * coordinated with, which stays inside its own paragraph. Fenced examples are
 * dropped first, so a sample snippet cannot supply a floor.
 *
 * @param markdown - A README-shaped document.
 * @returns The trimmed clauses, in reading order, tagged with their paragraph.
 */
function coverageClausesOf(markdown: string): CoverageClause[] {
  return coverageParagraphsOf(markdown).flatMap((paragraph, index) =>
    paragraph
      .split(/(?<=[.;:,!?])\s+|\s+(?:and|but|while|whereas)\s+/u)
      .map((text) => ({ paragraph: index, text: text.trim() }))
      .filter((clause) => clause.text !== "")
  );
}

/**
 * Every percentage one clause states, as a number.
 *
 * The comparison is numeric, so a legitimate reformat of the same floor
 * (`80.0%`) does not red the pin.
 *
 * @param text - Prose to scan.
 * @returns The stated percentages, in reading order.
 */
function statedPercentagesOf(text: string): number[] {
  const percentages: number[] = [];

  for (const match of text.matchAll(/(\d[\d.]*)\s*%/gu)) {
    const amount = match.at(1);
    if (amount !== undefined) {
      percentages.push(Number(amount));
    }
  }

  return percentages;
}

describe("README variable-reference values", () => {
  it("states each variable's local value as .env.example declares it", () => {
    const rows = variableRowsOf(README);
    const listed = new Set(rows.map((row) => row.key));
    const unlisted = ENV_EXAMPLE_KEYS.filter((key) => !listed.has(key));

    expect(
      unlisted,
      `README.md's variable tables have no row for these .env.example keys: ${unlisted.join(", ")}`
    ).toEqual([]);

    const mismatched = rows.flatMap((row) => {
      const declared = ENV_EXAMPLE[row.key];
      if (row.valueCell === undefined) {
        return [];
      }
      if (row.valueCell === NOT_SET_LOCALLY) {
        return declared === undefined || declared === ""
          ? []
          : [`${row.key}: README.md prints ${NOT_SET_LOCALLY}, .env.example sets \`${declared}\``];
      }

      const stated = /^`(.*)`$/u.exec(row.valueCell)?.at(1) ?? row.valueCell;
      return declared === stated
        ? []
        : [
            `${row.key}: README.md prints \`${stated}\`, .env.example sets \`${declared ?? "nothing"}\``,
          ];
    });

    expect(
      mismatched,
      `README.md's variable values disagree with .env.example:\n  ${mismatched.join("\n  ")}`
    ).toEqual([]);
  });
});

describe("README workflow census", () => {
  it("names exactly the workflow files that live in .github/workflows", () => {
    const onDisk = workflowFilesOnDisk();
    const named = workflowNamesIn(README);

    const missing = onDisk.filter((name) => !named.includes(name));
    expect(
      missing,
      `README.md never names these .github/workflows files: ${missing.join(", ")}`
    ).toEqual([]);

    const phantom = named.filter(
      (name) => !onDisk.includes(name) && !existsSync(resolve(REPO_ROOT, name))
    );
    expect(
      phantom,
      `README.md names these workflow files that .github/workflows does not carry: ${phantom.join(", ")}`
    ).toEqual([]);
  });
});

/** The thresholds `vitest.config.ts` enforces: the global floor and each path's. */
const THRESHOLDS = coverageThresholdsOf();

/**
 * The top-level threshold, the one no path refines.
 *
 * @param thresholds - Every threshold the configuration declares.
 * @returns The `global` entry.
 */
function globalThresholdOf(thresholds: readonly CoverageThreshold[]): CoverageThreshold {
  const global = thresholds.find((threshold) => threshold.scope === "global");
  if (global === undefined) {
    throw new Error(`${VITEST_CONFIG}'s coverage.thresholds block declares no global floor`);
  }

  return global;
}

/** The floors that apply when no path refines them. */
const GLOBAL_THRESHOLD = globalThresholdOf(THRESHOLDS);

/** The thresholds that refine the global floors for one path. */
const PER_PATH_THRESHOLDS = THRESHOLDS.filter((threshold) => threshold.scope !== "global");

/**
 * The one floor a threshold requires of every metric.
 *
 * The probes below state a single number per scope, so a configuration whose
 * metrics disagree reds this helper instead of quietly pinning one floor while
 * the others drift.
 *
 * @param threshold - One threshold.
 * @returns The percentage it requires.
 */
function metricFloorOf(threshold: CoverageThreshold): number {
  const floors = new Set(Object.values(threshold.metrics));
  const [floor] = [...floors];

  if (floors.size !== 1 || floor === undefined) {
    throw new Error(
      `${VITEST_CONFIG}'s ${threshold.scope} scope requires a different floor per metric: ${[...floors].join(", ")}`
    );
  }

  return floor;
}

/** The global floor, as the guide states it. */
const GLOBAL_FLOOR = metricFloorOf(GLOBAL_THRESHOLD);

/**
 * The shortest name the guide may use for one threshold scope.
 *
 * @param scope - One `coverage.thresholds` key.
 * @returns Its last two segments, e.g. `server/domain`.
 */
function scopeLeafOf(scope: string): string {
  return scopeTokensOf(scope).at(-1) ?? scope;
}

/**
 * One coverage sentence in the guide's own shape: a global floor with the given
 * phrase, then one floor per per-path scope, each named by its leaf token.
 *
 * The floors are read from `vitest.config.ts` rather than transcribed, so a
 * changed floor moves the probes with it.
 *
 * @param globalPhrase - The scope wording that follows the global floor.
 * @param globalFloor - The global floor as the prose spells it, e.g. `80.0`.
 * @param renderScopeFloor - How one per-path floor is spelled.
 * @returns A paragraph of the shape the README's Testing section uses.
 */
function coverageParagraphOf(
  globalPhrase: string,
  globalFloor: string,
  renderScopeFloor: (floor: number) => string
): string {
  const perPath = PER_PATH_THRESHOLDS.map(
    (threshold) =>
      `${renderScopeFloor(metricFloorOf(threshold))}% for \`${scopeLeafOf(threshold.scope)}\``
  ).join(" and ");

  return `Coverage gates are ${globalFloor}% ${globalPhrase} and ${perPath}.`;
}

/** One coverage floor the guide fails to state, or to bind to its own scope. */
interface CoverageFinding {
  /** The `coverage.thresholds` key, or `global`. */
  readonly scope: string;
  /** The metric names that share the floor. */
  readonly metrics: readonly string[];
  /** The floor that is missing or unbound. */
  readonly floor: number;
}

/**
 * Group a threshold's metrics by the floor they share.
 *
 * @param threshold - One threshold.
 * @returns Floor → metric names, in the configuration's order.
 */
function metricsByFloorOf(threshold: CoverageThreshold): (readonly [number, readonly string[]])[] {
  const byFloor = new Map<number, string[]>();

  for (const [metric, floor] of Object.entries(threshold.metrics)) {
    byFloor.set(floor, [...(byFloor.get(floor) ?? []), metric]);
  }

  return [...byFloor.entries()];
}

/**
 * Project findings onto the `scope=floor` pairs a probe compares.
 *
 * @param findings - Findings from either census below.
 * @returns One `scope=floor` string per finding, in reading order.
 */
function scopeFloorsOf(findings: readonly CoverageFinding[]): string[] {
  return findings.map(({ scope, floor }) => `${scope}=${String(floor)}`);
}

/**
 * Render findings as the sorted, distinct `scope=floor` pairs a probe compares
 * when it asks *which* floors a paragraph gets wrong, not *how many clauses*
 * get them wrong.
 *
 * @param findings - Findings from either census below.
 * @returns One `scope=floor` string per distinct finding, sorted.
 */
function distinctScopeFloorsOf(findings: readonly CoverageFinding[]): string[] {
  return [...new Set(scopeFloorsOf(findings))].sort();
}

/**
 * Render findings as the messages the assertions print.
 *
 * @param findings - Findings from either census below.
 * @returns One human-readable line per finding.
 */
function describeFindings(findings: readonly CoverageFinding[]): string[] {
  return findings.map(
    ({ scope, metrics, floor }) =>
      `${scope} (${metrics.join(", ")}) sets ${String(floor)}% without stating it`
  );
}

/**
 * Every coverage floor the guide never states.
 *
 * A floor counts as stated when the paragraph that owns the scope carries it as
 * a number, so a legitimate respelling of the same floor (`80.0%`) passes while
 * a different number does not.
 *
 * @param markdown - A README-shaped document.
 * @param thresholds - The floors a guide must state.
 * @returns The floors no paragraph states.
 */
function unstatedCoverageFloorsIn(
  markdown: string,
  thresholds: readonly CoverageThreshold[]
): CoverageFinding[] {
  const paragraphs = withoutFencedCodeBlocks(markdown).split(/\n{2,}/u);
  const coverageParagraphs = paragraphs.filter((paragraph) => /coverage/iu.test(paragraph));
  const findings: CoverageFinding[] = [];

  for (const threshold of thresholds) {
    const stating =
      threshold.scope === "global"
        ? coverageParagraphs
        : paragraphs.filter((paragraph) =>
            scopeTokensOf(threshold.scope).some((token) => paragraph.includes(token))
          );

    for (const [floor, metrics] of metricsByFloorOf(threshold)) {
      if (!stating.some((paragraph) => statedPercentagesOf(paragraph).includes(floor))) {
        findings.push({ scope: threshold.scope, metrics, floor });
      }
    }
  }

  return findings;
}

/**
 * The percentages the clause at `index` states, or the ones it inherits.
 *
 * A clause with no percentage of its own (`` … and `server/services` ``)
 * inherits the floor of the clause it is coordinated with, which must live in
 * the same coverage paragraph. Index 0 has no sibling to inherit from, so the
 * guard is `index > 0` rather than a negative index — `Array#at` would resolve
 * `-1` from the end of the document.
 *
 * @param clauses - Every clause of the document's coverage paragraphs.
 * @param index - Position of the clause to read.
 * @returns The percentages the clause carries, in reading order.
 */
function floorsStatedAt(clauses: readonly CoverageClause[], index: number): number[] {
  const clause = clauses.at(index);
  const own = statedPercentagesOf(clause?.text ?? "");
  if (own.length > 0 || index === 0) {
    return own;
  }

  const previous = clauses.at(index - 1);
  if (previous === undefined || previous.paragraph !== clause?.paragraph) {
    return [];
  }

  return statedPercentagesOf(previous.text);
}

/**
 * Every coverage floor the guide states without binding it to its own scope.
 *
 * The global scope has no path to look for, so it is the scope of every clause
 * in a coverage paragraph that names no threshold path: a floor-carrying,
 * path-free clause binds it however the prose words the scope. `vitest.config.ts`
 * states its top-level floors the same way — without a path — so a rewrite may
 * call that scope whatever it likes.
 *
 * A clause that names a scope must state *only* a floor that scope requires, so
 * one clause per scope cannot excuse a sibling clause that states it wrongly:
 * whether the wrong number sits in the same paragraph or in a second paragraph
 * that also carries the word `coverage`, a path-free clause carrying anything
 * but the global floor and a path-naming clause carrying anything but its own
 * floor each red the census. A floor is a finding when no naming clause states
 * it *and* when a naming clause contradicts it, so a coverage paragraph may not
 * contradict a configured floor.
 *
 * @param markdown - A README-shaped document.
 * @param thresholds - The floors a guide must bind.
 * @returns The scope/floor pairs no clause carries correctly.
 */
function unboundCoverageFloorsIn(
  markdown: string,
  thresholds: readonly CoverageThreshold[]
): CoverageFinding[] {
  const clauses = coverageClausesOf(markdown);
  const pathTokens = thresholds
    .filter((threshold) => threshold.scope !== "global")
    .flatMap((threshold) => scopeTokensOf(threshold.scope));
  const findings: CoverageFinding[] = [];

  for (const threshold of thresholds) {
    const naming = clauses.flatMap((clause, index) => {
      const names =
        threshold.scope === "global"
          ? !pathTokens.some((token) => clause.text.includes(token))
          : scopeTokensOf(threshold.scope).some((token) => clause.text.includes(token));
      return names ? [index] : [];
    });
    const stated = naming.map((index) => floorsStatedAt(clauses, index));
    const groups = metricsByFloorOf(threshold);
    const required = new Set(groups.map(([floor]) => floor));

    for (const [floor, metrics] of groups) {
      const carried = stated.some((floors) => floors.includes(floor));
      const contradicted = stated.some((floors) => floors.some((amount) => !required.has(amount)));

      if (!carried || contradicted) {
        findings.push({ scope: threshold.scope, metrics, floor });
      }
    }
  }

  return findings;
}

describe("README coverage thresholds", () => {
  it("states the coverage floors vitest.config.ts enforces", () => {
    const unstated = describeFindings(unstatedCoverageFloorsIn(README, THRESHOLDS));

    expect(
      unstated,
      `README.md does not state these coverage floors from vitest.config.ts: ${unstated.join("; ")}`
    ).toEqual([]);
  });

  it("binds each coverage floor to a clause that names its own scope", () => {
    const unbound = describeFindings(unboundCoverageFloorsIn(README, THRESHOLDS));

    expect(
      unbound,
      `README.md states these coverage floors without binding them to their scope: ${unbound.join("; ")}`
    ).toEqual([]);
  });

  it("accepts a path-free clause that states the global floor", () => {
    const reworded = coverageParagraphOf(
      "for every file outside those directories",
      String(GLOBAL_FLOOR),
      String
    );

    expect(scopeFloorsOf(unboundCoverageFloorsIn(reworded, THRESHOLDS))).toEqual([]);
  });

  it("does not let a clause outside the coverage paragraph bind a floor", () => {
    const lying = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR + 1),
      String
    );
    const decoy = `Elsewhere the guide restates the contract: ${PER_PATH_THRESHOLDS.map(
      (threshold) =>
        `the \`${scopeLeafOf(threshold.scope)}\` gate is ${String(metricFloorOf(threshold))}%`
    ).join(" and ")}, while the whole of the included code is held to ${String(GLOBAL_FLOOR)}%.`;

    expect(scopeFloorsOf(unboundCoverageFloorsIn(`${lying}\n\n${decoy}`, THRESHOLDS))).toEqual([
      `global=${String(GLOBAL_FLOOR)}`,
    ]);
  });

  it("does not bind a floor that only a path-naming clause states to the global scope", () => {
    const perDirectory = `Coverage gates are set per directory: ${PER_PATH_THRESHOLDS.map(
      (threshold) => `${String(metricFloorOf(threshold))}% for \`${scopeLeafOf(threshold.scope)}\``
    ).join(" and ")}.`;

    expect(scopeFloorsOf(unboundCoverageFloorsIn(perDirectory, THRESHOLDS))).toEqual([
      `global=${String(GLOBAL_FLOOR)}`,
    ]);
  });

  it("does not accept a path-free clause that states a different global floor", () => {
    const wrong = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR + 1),
      String
    );

    expect(scopeFloorsOf(unboundCoverageFloorsIn(wrong, THRESHOLDS))).toEqual([
      `global=${String(GLOBAL_FLOOR)}`,
    ]);
  });

  it("accepts a decimal spelling of a floor it enforces", () => {
    const decimal = (floor: number): string => `${String(floor)}.0`;
    const paragraph = coverageParagraphOf(
      "for the whole of the included code",
      decimal(GLOBAL_FLOOR),
      decimal
    );

    expect(describeFindings(unstatedCoverageFloorsIn(paragraph, THRESHOLDS))).toEqual([]);
  });

  it("reds a stated floor that differs from the enforced one", () => {
    const paragraph = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR + 1),
      String
    );

    expect(scopeFloorsOf(unstatedCoverageFloorsIn(paragraph, THRESHOLDS))).toEqual([
      `global=${String(GLOBAL_FLOOR)}`,
    ]);
  });

  it("does not accept a restatement that leaves a path-free clause contradicting the global floor", () => {
    const lying = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR + 1),
      String
    );
    const excused = `${lying} The whole of the included code keeps ${String(GLOBAL_FLOOR)}%.`;

    expect(distinctScopeFloorsOf(unboundCoverageFloorsIn(excused, THRESHOLDS))).toEqual([
      `global=${String(GLOBAL_FLOOR)}`,
    ]);
  });

  it("does not accept a path-free clause that reads a different floor into the rest", () => {
    const lying = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR + 1),
      String
    );
    const excused = `${lying} Read ${String(GLOBAL_FLOOR)}% as the floor for everything else.`;

    expect(distinctScopeFloorsOf(unboundCoverageFloorsIn(excused, THRESHOLDS))).toEqual([
      `global=${String(GLOBAL_FLOOR)}`,
    ]);
  });

  it("does not accept a second coverage paragraph that re-gates the scopes at other floors", () => {
    const honest = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR),
      String
    );
    const second = `Our coverage policy: ${PER_PATH_THRESHOLDS.map(
      (threshold) =>
        `the \`${scopeLeafOf(threshold.scope)}\` gate is ${String(metricFloorOf(threshold) + 5)}%`
    ).join(" and ")}, while all other files are held to ${String(GLOBAL_FLOOR - 10)}%.`;
    const expected = [
      `global=${String(GLOBAL_FLOOR)}`,
      ...PER_PATH_THRESHOLDS.map(
        (threshold) => `${threshold.scope}=${String(metricFloorOf(threshold))}`
      ),
    ].sort();

    expect(
      distinctScopeFloorsOf(unboundCoverageFloorsIn(`${honest}\n\n${second}`, THRESHOLDS))
    ).toEqual(expected);
  });

  it("does not accept a path-naming clause that states a second floor for the same scope", () => {
    const doubled = `Coverage gates are ${String(GLOBAL_FLOOR)}% for the whole of the included code and ${PER_PATH_THRESHOLDS.map(
      (threshold) => {
        const floor = String(metricFloorOf(threshold));
        const leaf = scopeLeafOf(threshold.scope);
        return `${floor}% for \`${leaf}\` and ${String(Number(floor) + 5)}% for \`${leaf}\``;
      }
    ).join(" and ")}.`;
    const expected = PER_PATH_THRESHOLDS.map(
      (threshold) => `${threshold.scope}=${String(metricFloorOf(threshold))}`
    ).sort();

    expect(distinctScopeFloorsOf(unboundCoverageFloorsIn(doubled, THRESHOLDS))).toEqual(expected);
  });

  it("does not accept a decoy coverage paragraph beside a contradicting global floor", () => {
    const lying = coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR + 1),
      String
    );
    const decoy = `Our coverage policy restates the same contract: ${coverageParagraphOf(
      "for the whole of the included code",
      String(GLOBAL_FLOOR),
      String
    )}`;

    expect(
      distinctScopeFloorsOf(unboundCoverageFloorsIn(`${lying}\n\n${decoy}`, THRESHOLDS))
    ).toEqual([`global=${String(GLOBAL_FLOOR)}`]);
  });
});
