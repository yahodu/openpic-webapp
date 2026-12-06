import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clientIpFor } from "./client-ip";
import { E2E_BASE_URL } from "./ports";

/**
 * E1 — a platform tunable changes over the deployed surface and its consumer
 * answers the new number (OP-151, contract §9.10 + §7.2; ADR-1021).
 *
 * The integration suite proves the guards, the audit row and the cache drop by
 * calling route handlers in-process. This spec proves the same chain through a
 * real `next start` server, where the facts that matter are the ones a
 * handler-level call cannot show:
 *
 *   - the middleware accepts a `PATCH` with `If-Match` on a real session,
 *   - the ETag the `GET` published is the one the `PATCH` accepts,
 *   - and **the polled badge answers the new interval on its very next poll**,
 *     with no restart and no waiting for the read cache's TTL.
 *
 * That last point is the user story. `notifications.pollIntervalSeconds` is what
 * every client uses to decide how often to poll (§7.2); a settings write that
 * only updated the row would leave every live client on the old cadence for the
 * cache's lifetime, and nothing would say so.
 *
 * The admin prerequisites are the shipped e2e seams (see
 * `admin-audited-mutation.spec.ts`): a real email-OTP sign-in, the **test-only**
 * platform-role grant (no production route may hand out the role), a verified
 * phone and a confirmed second factor. `/api/v1/test-support/**` answers `200` in
 * `e2e` and `404` in production, which `admin-test-support-production.spec.ts`
 * pins separately.
 */

/** A unique client IP, so this spec's OTP traffic never shares a rate bucket. */
const CLIENT_IP = clientIpFor("admin-platform-settings.spec.ts");

/** The poll cadence the admin sets; §9.10 allows 10–300. */
const NEW_POLL_INTERVAL_SECONDS = 45;

/** The reason every admitted admin mutation carries (§9.1). */
const REASON = "Slow the badge poll while the notification backlog drains.";

/** The §7.2 badge body, as far as this spec reads it. */
interface UnreadCountBody {
  readonly unreadCount: number;
  readonly pollIntervalSeconds: number;
}

/** The §9.10 document, as far as this spec reads it. */
interface SettingsBody {
  readonly notifications: { readonly pollIntervalSeconds: number };
  readonly updatedAt: string;
  readonly updatedByUserId: string | null;
}

test.describe("an admin tunes a platform setting over the real HTTP surface", () => {
  test("E1: an admin updates pollIntervalSeconds and the unread-count read answers the new interval", async ({
    request,
  }) => {
    const stamp = randomUUID();
    const email = `e2e-op151-admin-${stamp}@example.com`;
    const phone = `+91${String(100000000 + (parseInt(stamp.replace(/-/g, "").slice(0, 9), 16) % 900000000))}`;

    // 1. Sign up with the email OTP handshake (real Better Auth flow).
    const sent = await request.post("/api/auth/email-otp/send-verification-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { email, type: "sign-in" },
    });
    expect(sent.status()).toBe(200);

    const emailOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(email)}&channel=email`
    );
    expect(emailOtp.status()).toBe(200);
    const emailCode = ((await emailOtp.json()) as { code: string | null }).code;
    expect(typeof emailCode).toBe("string");

    const signedIn = await request.post("/api/auth/sign-in/email-otp", {
      headers: { origin: E2E_BASE_URL },
      data: { email, otp: emailCode },
    });
    expect(signedIn.status()).toBe(200);

    const bootstrap = await request.get("/api/v1/me");
    expect(bootstrap.status()).toBe(200);
    const bootstrapBody = (await bootstrap.json()) as { id: string; platformRole: string };
    expect(bootstrapBody.platformRole).toBe("client");

    // 2. The e2e-only seam grants the platform role.
    const granted = await request.post("/api/v1/test-support/platform-role", {
      headers: {
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
        "x-forwarded-for": CLIENT_IP,
      },
      data: { userId: bootstrapBody.id, platformRole: "admin" },
    });
    expect(granted.status()).toBe(200);

    // 3. Complete the account: bind and verify a phone number.
    const phoneSent = await request.post("/api/auth/phone-number/send-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { phoneNumber: phone },
    });
    expect(phoneSent.status()).toBe(200);

    const phoneOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(phone)}&channel=sms`
    );
    expect(phoneOtp.status()).toBe(200);
    const phoneCode = ((await phoneOtp.json()) as { code: string | null }).code;
    expect(typeof phoneCode).toBe("string");

    const phoneVerified = await request.post("/api/auth/phone-number/verify", {
      headers: { origin: E2E_BASE_URL },
      data: { phoneNumber: phone, code: phoneCode },
    });
    expect(phoneVerified.status()).toBe(200);

    // 4. Enrol and confirm the second factor on this session.
    const enabled = await request.post("/api/auth/two-factor/enable", {
      headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
      data: {},
    });
    expect(enabled.status()).toBe(200);

    const twoFactorOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(phone)}&channel=sms`
    );
    expect(twoFactorOtp.status()).toBe(200);
    const twoFactorCode = ((await twoFactorOtp.json()) as { code: string | null }).code;
    expect(typeof twoFactorCode).toBe("string");

    const confirmed = await request.post("/api/auth/two-factor/verify-otp", {
      headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
      data: { code: twoFactorCode },
    });
    expect(confirmed.status()).toBe(200);

    const admin = await request.get("/api/v1/me");
    expect(admin.status()).toBe(200);
    expect((await admin.json()) as { platformRole: string }).toMatchObject({
      platformRole: "admin",
    });

    // 5. Read the settings (and the tag the patch must present).
    const readSettings = await request.get("/api/v1/admin/settings");
    expect(readSettings.status()).toBe(200);
    const settingsETag = readSettings.headers().etag;
    expect(typeof settingsETag).toBe("string");
    const settings = (await readSettings.json()) as SettingsBody;
    expect(Number.isInteger(settings.notifications.pollIntervalSeconds)).toBe(true);

    // 6. Warm the badge's settings cache the way any live client would, then
    //    change the tunable.
    const warmBadge = await request.get("/api/v1/me/notifications/unread-count");
    expect(warmBadge.status()).toBe(200);
    expect(
      Number.isInteger(((await warmBadge.json()) as UnreadCountBody).pollIntervalSeconds)
    ).toBe(true);

    const patched = await request.patch("/api/v1/admin/settings", {
      headers: {
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
        "if-match": settingsETag ?? "",
      },
      data: {
        reason: REASON,
        notifications: { pollIntervalSeconds: NEW_POLL_INTERVAL_SECONDS },
      },
    });
    expect(patched.status()).toBe(200);
    const patchedBody = (await patched.json()) as SettingsBody;
    expect(patchedBody.notifications.pollIntervalSeconds).toBe(NEW_POLL_INTERVAL_SECONDS);
    expect(patchedBody.updatedByUserId).toBe(bootstrapBody.id);

    // 7. The very next poll answers the new interval — no restart, no TTL wait.
    const badge = await request.get("/api/v1/me/notifications/unread-count");
    expect(badge.status()).toBe(200);
    const badgeBody = (await badge.json()) as UnreadCountBody;
    expect(badgeBody.pollIntervalSeconds).toBe(NEW_POLL_INTERVAL_SECONDS);
    expect(Number.isInteger(badgeBody.unreadCount)).toBe(true);
  });
});
