import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { clientIpFor } from "./client-ip";
import { E2E_BASE_URL } from "./ports";

/**
 * E1 — an admin runs the rollup for a day and the dashboard reflects it
 * (OP-152, contract §9.11; OP-139's `analytics-rollup` job).
 *
 * The integration suite seeds `analyticsDaily` rows directly, which proves the
 * reads but never the writer: a dashboard that renders hand-written rollups is
 * a dashboard nobody can build. So this journey closes the loop over a real
 * `next start` server:
 *
 *   1. a brand-new organizer signs up, binds a phone (so the account is
 *      complete, the `user:complete` guard on the events route) and publishes
 *      an event — real content for the rollup to count;
 *   2. a brand-new platform admin signs up, takes the e2e-only platform-role
 *      grant, binds a phone and confirms a second factor, so §9.1's label
 *      admits it;
 *   3. the admin triggers `POST /api/v1/admin/analytics/rollup?date=…` for
 *      **today's IST day key** and gets the job's own `scanned` count;
 *   4. `GET /api/v1/admin/analytics/overview` over a two-day window answers
 *      `eventsCreated.current >= 1`.
 *
 * Why the trigger is an **admin** route and not the cron route: the e2e
 * launcher mints `CRON_SECRET` per run and keeps it out of the spec's reach
 * (`internal-cron.spec.ts` pins that the wrong secret is `401`), so the only
 * caller that can run the job through the deployed surface is an admin. The
 * window spans yesterday and today because the rollup buckets on the IST
 * calendar day and a run that crosses IST midnight must not flake.
 *
 * The admin prerequisite chain is the shipped e2e seam (see
 * `admin-platform-settings.spec.ts`): `/api/v1/test-support/**` answers `200`
 * in `e2e` and `404` in production.
 */

/** A unique client IP, so this spec's OTP traffic never shares a rate bucket. */
const CLIENT_IP = clientIpFor("admin-platform-analytics.spec.ts");

/** The reason the admitted admin mutation carries (§9.1). */
const REASON = "Re-run today's platform rollup so the dashboard is current.";

/** The rollup's §10.2 result, as far as this spec reads it. */
interface CronResultBody {
  readonly scanned: number;
  readonly affected: number;
  readonly details?: { readonly dateKey?: string };
}

/** The overview body, as far as this spec reads it. */
interface OverviewBody {
  readonly metrics: Record<
    string,
    { readonly current: number; readonly deltaPercent: number | null }
  >;
}

/**
 * Today's `YYYY-MM-DD` key in Asia/Kolkata — the calendar the rollup buckets on.
 *
 * @returns The IST day key, e.g. `"2026-12-06"`.
 */
function istToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
}

/**
 * The day key `offset` days from `dayKey`.
 *
 * @param dayKey - The `YYYY-MM-DD` to move from.
 * @param offset - Whole days; negative moves back.
 * @returns The shifted key.
 */
function shiftDay(dayKey: string, offset: number): string {
  const base = Date.parse(`${dayKey}T00:00:00.000Z`);
  return new Date(base + offset * 86_400_000).toISOString().slice(0, 10);
}

/** A fresh Indian mobile number, unique per run. */
function uniquePhone(stamp: string): string {
  return `+91${String(100000000 + (parseInt(stamp.replace(/-/g, "").slice(0, 9), 16) % 900000000))}`;
}

test.describe("an admin rolls up a day and the platform dashboard reflects it", () => {
  test("E1: a 2FA admin runs the rollup for today and the overview counts the event", async ({
    request,
  }) => {
    // 1. Real content for the rollup: an organizer publishes one event today.
    const organizerStamp = randomUUID();
    const organizerEmail = `e2e-op152-organizer-${organizerStamp}@example.com`;
    const organizerPhone = uniquePhone(organizerStamp);

    const organizerOtpSent = await request.post("/api/auth/email-otp/send-verification-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { email: organizerEmail, type: "sign-in" },
    });
    expect(organizerOtpSent.status()).toBe(200);

    const organizerOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(organizerEmail)}&channel=email`
    );
    const organizerCode = ((await organizerOtp.json()) as { code: string | null }).code;
    expect(typeof organizerCode).toBe("string");

    const organizerSignedIn = await request.post("/api/auth/sign-in/email-otp", {
      headers: { origin: E2E_BASE_URL },
      data: { email: organizerEmail, otp: organizerCode },
    });
    expect(organizerSignedIn.status()).toBe(200);

    const organizerPhoneSent = await request.post("/api/auth/phone-number/send-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { phoneNumber: organizerPhone },
    });
    expect(organizerPhoneSent.status()).toBe(200);

    const organizerPhoneOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(organizerPhone)}&channel=sms`
    );
    const organizerPhoneCode = ((await organizerPhoneOtp.json()) as { code: string | null }).code;
    expect(typeof organizerPhoneCode).toBe("string");

    const organizerPhoneVerified = await request.post("/api/auth/phone-number/verify", {
      headers: { origin: E2E_BASE_URL },
      data: { phoneNumber: organizerPhone, code: organizerPhoneCode },
    });
    expect(organizerPhoneVerified.status()).toBe(200);

    const now = Date.now();
    const createdEvent = await request.post("/api/v1/tenants/current/events", {
      headers: {
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
        "idempotency-key": randomUUID(),
      },
      data: {
        name: "E2E Analytics Wedding",
        description: "An event the platform rollup must count",
        startAt: new Date(now + 2 * 86_400_000).toISOString(),
        endAt: new Date(now + 3 * 86_400_000).toISOString(),
        displayTimeZone: "Asia/Kolkata",
        logoAssetId: null,
        watermarkAssetId: null,
        publish: true,
      },
    });
    expect(createdEvent.status()).toBe(201);

    // 2. A platform admin who can run the job: role grant, phone, second factor.
    const adminStamp = randomUUID();
    const adminEmail = `e2e-op152-admin-${adminStamp}@example.com`;
    const adminPhone = uniquePhone(adminStamp);

    const adminOtpSent = await request.post("/api/auth/email-otp/send-verification-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { email: adminEmail, type: "sign-in" },
    });
    expect(adminOtpSent.status()).toBe(200);

    const adminOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(adminEmail)}&channel=email`
    );
    const adminCode = ((await adminOtp.json()) as { code: string | null }).code;
    expect(typeof adminCode).toBe("string");

    const adminSignedIn = await request.post("/api/auth/sign-in/email-otp", {
      headers: { origin: E2E_BASE_URL },
      data: { email: adminEmail, otp: adminCode },
    });
    expect(adminSignedIn.status()).toBe(200);

    const bootstrap = await request.get("/api/v1/me");
    expect(bootstrap.status()).toBe(200);
    const bootstrapBody = (await bootstrap.json()) as { id: string; platformRole: string };
    expect(bootstrapBody.platformRole).toBe("client");

    const granted = await request.post("/api/v1/test-support/platform-role", {
      headers: {
        origin: E2E_BASE_URL,
        "x-requested-with": "XMLHttpRequest",
        "x-forwarded-for": CLIENT_IP,
      },
      data: { userId: bootstrapBody.id, platformRole: "admin" },
    });
    expect(granted.status()).toBe(200);

    const adminPhoneSent = await request.post("/api/auth/phone-number/send-otp", {
      headers: { origin: E2E_BASE_URL, "x-forwarded-for": CLIENT_IP },
      data: { phoneNumber: adminPhone },
    });
    expect(adminPhoneSent.status()).toBe(200);

    const adminPhoneOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(adminPhone)}&channel=sms`
    );
    const adminPhoneCode = ((await adminPhoneOtp.json()) as { code: string | null }).code;
    expect(typeof adminPhoneCode).toBe("string");

    const adminPhoneVerified = await request.post("/api/auth/phone-number/verify", {
      headers: { origin: E2E_BASE_URL },
      data: { phoneNumber: adminPhone, code: adminPhoneCode },
    });
    expect(adminPhoneVerified.status()).toBe(200);

    const enabled = await request.post("/api/auth/two-factor/enable", {
      headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
      data: {},
    });
    expect(enabled.status()).toBe(200);

    const twoFactorOtp = await request.get(
      `/api/v1/__test__/otp?contact=${encodeURIComponent(adminPhone)}&channel=sms`
    );
    const twoFactorCode = ((await twoFactorOtp.json()) as { code: string | null }).code;
    expect(typeof twoFactorCode).toBe("string");

    const confirmed = await request.post("/api/auth/two-factor/verify-otp", {
      headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
      data: { code: twoFactorCode },
    });
    expect(confirmed.status()).toBe(200);

    // 3. Run the rollup for today's IST day and read the job's own count.
    const dayKey = istToday();
    const rolledUp = await request.post(
      `/api/v1/admin/analytics/rollup?date=${encodeURIComponent(dayKey)}`,
      {
        headers: { origin: E2E_BASE_URL, "x-requested-with": "XMLHttpRequest" },
        data: { reason: REASON },
      }
    );
    expect(rolledUp.status()).toBe(200);
    const rollupBody = (await rolledUp.json()) as CronResultBody;
    expect(rollupBody.details?.dateKey).toBe(dayKey);
    expect(rollupBody.scanned).toBeGreaterThanOrEqual(1);

    // 4. The dashboard reflects the event the rollup just counted.
    const overview = await request.get(
      `/api/v1/admin/analytics/overview?from=${encodeURIComponent(shiftDay(dayKey, -1))}&to=${encodeURIComponent(dayKey)}`
    );
    expect(overview.status()).toBe(200);
    expect(overview.headers()["cache-control"]).toBe("private, max-age=60");
    const overviewBody = (await overview.json()) as OverviewBody;
    const eventsCreated = overviewBody.metrics.eventsCreated;
    if (eventsCreated === undefined) {
      throw new Error("the overview body carries no eventsCreated metric");
    }
    expect(eventsCreated.current).toBeGreaterThanOrEqual(1);
  });
});
