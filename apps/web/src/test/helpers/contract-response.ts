import { expect } from "vitest";

import { apiErrorSchema, findForbiddenFields } from "@openpic/contracts";
import type { NeverReturnProfile } from "@openpic/contracts";
import { SECURITY_HEADERS } from "@/server/http/respond";

/**
 * The shared never-return guard every integration response can run (OP-142 §3,
 * ADR-1005 D7).
 *
 * A spec that asserts a status and a body can still forget the §0.12 headers, or
 * never scan for a never-return field (§0.15). One call does both: the §0.12
 * header set the pipeline sends, the never-return scan over the body, and the
 * §0.6 envelope for a failure.
 *
 * The body is a required argument because this helper is synchronous and cannot
 * read a `Response` body; a body-less status (`204`, `304`) spells it
 * `undefined` explicitly.
 */

/** The statuses that must not carry a body (RFC 9110 §6.4.1). */
const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 304]);

/**
 * Assert one response obeys the contract's envelope, headers and never-return
 * rules.
 *
 * @param response - The response under test.
 * @param body - The parsed body the caller asserts on, or `undefined` for a
 *   body-less status.
 * @param profile - The §0.15 audience the response is projected for. An admin
 *   read is `"admin"` because that is the one profile `rawPayload` is
 *   legitimate for (the webhook inbox exists to serve it); every other profile,
 *   `externalRefs` and `_id` included, stays forbidden.
 * @throws An assertion error naming the drifted header, the offending field
 *   path or the non-envelope failure body.
 */
export function expectContractResponse(
  response: Response,
  body: unknown,
  profile: NeverReturnProfile = "default"
): void {
  const status = response.status;
  const bodyForbidden = NO_BODY_STATUSES.has(status);

  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // A null-body status carries no JSON, so the JSON content type is not
    // asserted; every other §0.12 header still applies.
    if (name === "content-type" && bodyForbidden) {
      continue;
    }
    expect(response.headers.get(name), `response is missing the §0.12 header ${name}`).toBe(value);
  }

  if (status >= 400 && body !== undefined) {
    const envelope = apiErrorSchema.safeParse(body);
    expect(
      envelope.success,
      `a ${String(status)} response must answer the §0.6 error envelope, received ${JSON.stringify(body)}`
    ).toBe(true);
    return;
  }

  if (bodyForbidden || body === undefined) {
    return;
  }

  expect(
    findForbiddenFields(body, profile),
    "the response body carries a never-return field (§0.15)"
  ).toEqual([]);
}
