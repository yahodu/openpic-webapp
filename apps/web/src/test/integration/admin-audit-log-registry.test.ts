import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ROUTE_REGISTRY } from "@/server/http/route-registry";
import type { HttpMethod } from "@/server/http/route-registry";

/**
 * Integration / contract — §9.9 is a **read-only** surface (OP-151 I5,
 * contract §9.9; ADR-1021).
 *
 * §9.9's one sentence is the whole security model: *"Read-only. No write,
 * update or delete endpoint exists, by design."* An audit ledger that any code
 * path can rewrite is not evidence, and the risk is not a handler someone writes
 * on purpose — it is a `DELETE /admin/audit-logs/{id}` added later for a
 * "cleanup" ticket, or a `PATCH` that lets an operator annotate a row. A prose
 * rule cannot stop that; a registry declaration plus the shipped tree-vs-registry
 * conformance gate (`route-registry-conformance.test.ts`) can: a mutating handler
 * on an audit-log path has to be *declared* here, and this file refuses to
 * declare one.
 *
 * Both halves are pinned because either alone is escapable:
 *
 *   - the **registry** half (declarative surface): exactly one
 *     `/api/v1/admin/audit-logs` entry, `GET` only, `admin`-labelled, §9.9, and
 *     no audit-log registration anywhere that names a mutating method;
 *   - the **tree** half (what actually ships): every `route.ts` under
 *     `apps/web/src/app` whose template contains `audit-log` exports nothing but
 *     `GET`, and the §9.9 module exists at the documented path.
 *
 * The tree half is green on arrival for the two pre-existing test-only readers
 * (`/api/v1/test-support/audit-logs`); it is a lock, not a driver. The registry
 * half is RED until the §9.9 route lands.
 */

/** The repository root, resolved from this file so it follows the worktree it runs in. */
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

/** The Next.js app directory the route files live under. */
const appDirectory = join(repoRoot, "apps", "web", "src", "app");

/** The handlers a `route.ts` may export (Next.js App Router route handlers). */
const HANDLER_EXPORT =
  /^export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm;

/** The methods that change state; an audit-log route may declare none of them. */
const MUTATING_METHODS: readonly string[] = ["POST", "PUT", "PATCH", "DELETE"];

/** The contract's own audit-log path. */
const AUDIT_LOG_PATH = "/api/v1/admin/audit-logs";

/** One exported handler set found on disk. */
interface RouteModuleOnDisk {
  /** The pipeline template, `:param` style. */
  readonly template: string;
  /** The handlers the module exports, sorted. */
  readonly methods: readonly HttpMethod[];
}

/**
 * Every `route.ts` under the app directory whose template names an audit log.
 *
 * Only a file named exactly `route.ts` is a route module; the `[param]` segments
 * become `:param` so the template matches the registry's spelling
 * (`routeTemplateFromFile` is the shipped converter, and is not re-implemented).
 *
 * @returns One entry per audit-log route module found on disk.
 */
function auditLogRouteModules(): RouteModuleOnDisk[] {
  const modules: RouteModuleOnDisk[] = [];

  for (const entry of readdirSync(appDirectory, { recursive: true, encoding: "utf8" })) {
    if (basename(entry) !== "route.ts") {
      continue;
    }
    const template = `/${entry
      .split("\\")
      .join("/")
      .replace(/\/route\.ts$/, "")
      .replace(/\[([^\]]+)\]/g, ":$1")}`;
    if (!template.includes("audit-log")) {
      continue;
    }
    const source = readFileSync(join(appDirectory, entry), "utf8");
    const methods = [
      ...new Set([...source.matchAll(HANDLER_EXPORT)].map((match) => match[1])),
    ].sort();
    modules.push({ template, methods: methods as readonly HttpMethod[] });
  }

  return modules;
}

describe("I5: the §9.9 audit-log surface is read-only", () => {
  it("I5: registers exactly one admin audit-log route, and it declares GET only", () => {
    const registrations = ROUTE_REGISTRY.filter((entry) => entry.route === AUDIT_LOG_PATH);

    expect(registrations).toHaveLength(1);
    expect(registrations.at(0)).toMatchObject({
      methods: ["GET"],
      auth: "admin",
      rateClass: "admin",
      section: "§9.9",
    });
  });

  it("I5: declares no mutating method on any audit-log registration", () => {
    const mutating = ROUTE_REGISTRY.filter(
      (entry) =>
        entry.route.includes("audit-log") &&
        entry.methods.some((method) => MUTATING_METHODS.includes(method))
    ).map((entry) => `${entry.route} ${entry.methods.join(",")}`);

    expect(mutating).toEqual([]);
  });

  it("I5: every audit-log route module on disk exports GET and nothing that mutates", () => {
    const modules = auditLogRouteModules();

    // The §9.9 module itself is one of them; the assertion is not vacuous.
    expect(modules.map((module) => module.template)).toContain(AUDIT_LOG_PATH);
    expect(
      modules
        .filter((module) => module.methods.some((method) => MUTATING_METHODS.includes(method)))
        .map((module) => `${module.template} ${module.methods.join(",")}`)
    ).toEqual([]);
    expect(modules.every((module) => module.methods.includes("GET"))).toBe(true);
  });
});
