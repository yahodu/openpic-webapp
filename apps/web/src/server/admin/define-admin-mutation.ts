import type { ClientSession } from "mongodb";
import type { z } from "zod";

import { getAuth } from "@/server/auth";
import { evaluateAuth, resolvePrincipal } from "@/server/auth/guards";
import { adminAuditActor, writeAuditLog } from "@/server/audit/audit-log";
import { getDb } from "@/server/db/mongo";
import { withTransaction } from "@/server/db/transaction";
import {
  defineRoute,
  type RouteHandler,
  type RouteStage,
  type RouteStageContext,
} from "@/server/http/define-route";
import { appError } from "@/server/http/errors";
import { requestLogger } from "@/server/logging";
import { systemClock } from "@/server/runtime/clock";

import { redactAuditSnapshot } from "./audit-redactor";
import { withAdminRosterLock } from "./last-admin";
import { validateAdminReason } from "./reason";

/**
 * `defineAdminMutation` — the one shape an admin mutation takes (OP-143 §3,
 * contract §9.1, ADR-1006 §D3).
 *
 * Every `/api/v1/admin/**` mutation owes three things together, and §9.1 makes
 * them a property of the **route shape** rather than of the handler it calls: the
 * `admin` auth label (platform role **and** a 2FA-verified session), the
 * `reason` gate for a destructive or financially material mutation, and one
 * `auditLogs` row written **inside the mutation's own transaction** so a later
 * failure leaves neither. The wrapper also owns the two operator lines: `warn
 * admin.denied` on a refusal and `info admin.mutation` with the action and
 * target on success.
 *
 * The declaration's `body` schema types the callbacks, so a route cannot drift
 * from the wire shape it validated.
 */

/** The audit target an admin mutation names; the invitation id, never an invitee. */
export interface AdminMutationTarget {
  readonly kind:
    | "user"
    | "subscription"
    | "invitation"
    | "tenant"
    | "plan"
    | "notification_type"
    | "notification_template"
    | "notification_dispatch"
    | "notification_suppression"
    | "pipeline"
    | "face_model"
    | "webhook_event"
    | "data_request";
  readonly id: string;
}

/** What a mutation returns: the wire body plus the redacted audit snapshots. */
export interface AdminMutationOutcome<TResponse> {
  readonly body: TResponse;
  readonly before?: Record<string, unknown>;
  readonly after?: Record<string, unknown>;
  /**
   * The audit target, when the mutation is the thing that creates it (an
   * invitation's id exists only after the insert). Defaults to the declaration's
   * {@link AdminMutationDeclaration.target}.
   */
  readonly target?: AdminMutationTarget;
  /** The wire status; `200` unless the mutation creates a resource (`201`). */
  readonly status?: number;
  /** Extra response headers (a `201` carries its `Location`). */
  readonly headers?: Record<string, string>;
  /** The audit action, when the mutation's own verb is finer than the declaration's. */
  readonly action?: `admin.${string}`;
}

/** What `mutate` is handed: the transaction, the validated body and the reason. */
export interface AdminMutationInput<TBody> {
  /** The transaction every write (and the audit row) must run in. */
  readonly session: ClientSession;
  /** The validated request body. */
  readonly body: TBody;
  /** The trimmed reason, or `null` when an optional reason was not supplied. */
  readonly reason: string | null;
  /** The acting admin's Better Auth user id. */
  readonly actor: string;
  /** The inbound request, so a `/{id}/…` route can name its path parameter. */
  readonly request: Request;
}

/** One admin mutation's declaration. */
export interface AdminMutationDeclaration<TBody, TResponse> {
  /** The pipeline template, `:param` style. */
  readonly route: string;
  /** The contract section the route implements (`"§9.2"`). */
  readonly section: string;
  /** The audit action, in the `admin.<domain>.<verb>` namespace. */
  readonly action: `admin.${string}`;
  /** Whether §9.1's `reason` is mandatory for this mutation. */
  readonly reason: "required" | "optional";
  /** The request body schema; its output type also types `target` and `mutate`. */
  readonly body: z.ZodType<TBody>;
  /** The response schema the handler's body is projected through. */
  readonly response: z.ZodType<TResponse>;
  /** The route's idempotency stage, when §0.9 requires one. */
  readonly idempotency?: RouteStage;
  /** The audit target, named from the validated body. */
  readonly target?: (input: { readonly body: TBody }) => AdminMutationTarget;
  /**
   * Serialise the guard-and-write pair with every other roster transition
   * (ADR-1007 §D9): two concurrent demotions must not both read the same
   * active-admin count.
   */
  readonly serialise?: boolean;
  /** The mutation and the snapshots it must be audited with. */
  readonly mutate: (input: AdminMutationInput<TBody>) => Promise<AdminMutationOutcome<TResponse>>;
}

/**
 * Apply the `admin` label, emitting the operator's `admin.denied` warn line.
 *
 * The decision comes from the shipped {@link evaluateAuth} table — this stage
 * only publishes the principal for the later stages and names the refusal on the
 * admin log. Exported so every admin route, read or write, reuses the one stage
 * rather than re-implementing the label (ADR-1007, consequences).
 */
export function adminAuthStage(): RouteStage {
  return async (ctx: RouteStageContext, request: Request): Promise<void> => {
    const principal = await resolvePrincipal(request, { auth: getAuth(), database: getDb() });
    const decision = evaluateAuth("admin", { principal, now: systemClock.now() });
    if (!decision.allowed) {
      requestLogger(request, { route: ctx.route }).warn("admin request denied", {
        event: "admin.denied",
        reason: decision.code,
      });
      throw appError(
        decision.code,
        decision.details === undefined ? {} : { details: decision.details }
      );
    }

    if (principal !== null && principal.kind === "user") {
      Object.assign(ctx, {
        principal: principal.userId,
        impersonatedBy: principal.impersonatedBy ?? null,
      });
    }
  };
}

/** Read and validate the declared `reason` from the validated body. */
function adminMutationReason(requirement: "required" | "optional", body: unknown): string | null {
  const supplied =
    typeof body === "object" && body !== null ? (body as { reason?: unknown }).reason : undefined;
  if (requirement === "optional" && supplied === undefined) {
    return null;
  }
  return validateAdminReason(supplied);
}

/**
 * Declare an admin mutation on the shared pipeline.
 *
 * @param declaration - Route template, auth/audit facts and the mutation itself.
 * @returns A `(request) => Promise<Response>` handler.
 */
export function defineAdminMutation<TBody, TResponse>(
  declaration: AdminMutationDeclaration<TBody, TResponse>
): RouteHandler {
  return defineRoute<TBody, TResponse>({
    route: declaration.route,
    body: declaration.body,
    response: declaration.response,
    auth: adminAuthStage(),
    ...(declaration.idempotency === undefined ? {} : { idempotency: declaration.idempotency }),
    handler: async (ctx) => {
      const body = ctx.body;
      const reason = adminMutationReason(declaration.reason, body);
      const actor = ctx.principal ?? "";

      const run = (): Promise<{
        body: TResponse;
        target: AdminMutationTarget;
        status: number | undefined;
        headers: Record<string, string> | undefined;
        action: `admin.${string}`;
      }> =>
        withTransaction(async (session) => {
          const result = await declaration.mutate({
            session,
            body,
            reason,
            actor,
            request: ctx.request,
          });
          const target = result.target ?? declaration.target?.({ body });
          if (target === undefined) {
            throw appError("internal_error", {
              message: "An admin mutation must name the audit target.",
            });
          }
          const action = result.action ?? declaration.action;

          await writeAuditLog(session, {
            actor: adminAuditActor(ctx.request.headers, actor),
            action,
            target,
            before: redactAuditSnapshot(result.before),
            after: redactAuditSnapshot(result.after),
            ...(reason === null ? {} : { reason }),
          });

          return {
            body: result.body,
            target,
            status: result.status,
            headers: result.headers,
            action,
          };
        });

      const outcome = declaration.serialise === true ? await withAdminRosterLock(run) : await run();

      requestLogger(ctx.request, { route: declaration.route }).info("admin mutation", {
        event: "admin.mutation",
        action: outcome.action,
        targetKind: outcome.target.kind,
        targetId: outcome.target.id,
      });

      return {
        body: outcome.body,
        ...(outcome.status === undefined ? {} : { status: outcome.status }),
        ...(outcome.headers === undefined ? {} : { headers: outcome.headers }),
      };
    },
  });
}
