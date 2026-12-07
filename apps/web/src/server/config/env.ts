import { z } from "zod";

/**
 * Zod-validated environment configuration, read from `process.env` exactly once
 * and exposed as a deep-frozen object through `getConfig()`.
 *
 * Design notes (OP-70):
 *   - Importing this module is side-effect free; validation only happens the
 *     first time `getConfig()` is called.
 *   - A parse failure throws a `ConfigError` whose message lists the offending
 *     environment variable KEY NAMES ONLY — never their values.
 *   - Deploy configuration (this module) is distinct from runtime tunables
 *     (platformSettings, US-015).
 */

const APP_ENVS = ["development", "test", "e2e", "staging", "production"] as const;
export type AppEnv = (typeof APP_ENVS)[number];

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** The environments in which secrets must be at least `SECRET_MIN_LENGTH`. */
const STRICT_SECRET_ENVS: readonly string[] = ["staging", "production"];
const SECRET_MIN_LENGTH = 32;

/** Default provider selection when the variable is absent. */
const DEFAULT_PROVIDER = "memory";

/** Default Novu request timeout (ms) when `MESSAGE_TRANSPORT_TIMEOUT_MS` is unset or invalid. */
const DEFAULT_MESSAGE_TRANSPORT_TIMEOUT_MS = 10_000;

/** Public shape returned by `getConfig()`. */
export interface AppConfig {
  readonly app: {
    readonly env: AppEnv;
    readonly baseUrl: string;
    readonly port: number;
    readonly allowedOrigins: readonly string[];
  };
  readonly mongo: { readonly uri: string };
  readonly auth: { readonly secret: string };
  readonly internal: { readonly apiSecret: string };
  readonly cron: { readonly secret: string };
  readonly rateLimit: { readonly provider: string };
  readonly storage: { readonly provider: string };
  readonly queue: { readonly provider: string };
  readonly payments: { readonly provider: string };
  readonly transport: {
    readonly provider: string;
    readonly unsubscribeSigningSecret: string;
    /** Novu trigger/workflow API request timeout in milliseconds (OP-92). */
    readonly timeoutMs: number;
  };
  readonly logging: {
    readonly level: LogLevel;
    readonly transports: readonly string[];
    readonly pretty: boolean;
    readonly betterStackSourceToken: string | undefined;
    readonly betterStackIngestHost: string | undefined;
  };
  readonly media: {
    readonly signingSecretCurrent: string;
    readonly signingSecretPrevious?: string;
  };
}

/**
 * Connection-pool tunables for the Mongo client (OP-75, §1).
 *
 * These are deliberately *not* part of {@link AppConfig}: the validated
 * configuration shape is a frozen contract asserted by its own specs, whereas
 * pool sizing is an operational tuning knob with sane defaults. Every value is
 * still read from the environment, with a positive-integer guard so a typo in a
 * deployed value degrades to the default rather than breaking the pool.
 */
export interface MongoPoolConfig {
  readonly maxPoolSize: number;
  readonly serverSelectionTimeoutMS: number;
  readonly connectTimeoutMS: number;
  readonly socketTimeoutMS: number;
}

const DEFAULT_MONGO_POOL: MongoPoolConfig = {
  maxPoolSize: 10,
  serverSelectionTimeoutMS: 5_000,
  connectTimeoutMS: 10_000,
  socketTimeoutMS: 45_000,
};

/** Parse a positive integer, falling back to `fallback` for absent/invalid values. */
function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Read the Mongo pool tunables from the environment.
 *
 * @returns The pool size and timeouts, each defaulted when unset or invalid.
 */
export function getMongoPoolConfig(): MongoPoolConfig {
  return {
    maxPoolSize: positiveInteger(process.env.MONGODB_MAX_POOL_SIZE, DEFAULT_MONGO_POOL.maxPoolSize),
    serverSelectionTimeoutMS: positiveInteger(
      process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      DEFAULT_MONGO_POOL.serverSelectionTimeoutMS
    ),
    connectTimeoutMS: positiveInteger(
      process.env.MONGODB_CONNECT_TIMEOUT_MS,
      DEFAULT_MONGO_POOL.connectTimeoutMS
    ),
    socketTimeoutMS: positiveInteger(
      process.env.MONGODB_SOCKET_TIMEOUT_MS,
      DEFAULT_MONGO_POOL.socketTimeoutMS
    ),
  };
}

/**
 * The request header a trusted edge/proxy sets (and **overwrites**) with the
 * client's real IP (OP-85 follow-up, ADR-0024).
 *
 * `x-forwarded-for` is a comma-separated, client-writable list, so a client can
 * rotate or prepend to it to evade an IP-keyed limit. A platform/edge header
 * that the trusted fronting layer overwrites is a value the client cannot
 * forge. This knob names that header (e.g. `x-real-ip`, `cf-connecting-ip`);
 * when unset, the resolver keeps the documented dev/e2e fallback
 * (`x-forwarded-for` leftmost, then `x-real-ip`) — see `resolveClientIp`.
 *
 * Kept outside the frozen {@link AppConfig} shape (asserted by its own specs)
 * because it is deployment wiring, read directly from `process.env`.
 *
 * @returns The lowercased header name, or `undefined` when unset/blank.
 */
export function getTrustedClientIpHeader(): string | undefined {
  const value = process.env.TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase();
  return value === undefined || value === "" ? undefined : value;
}

interface ProviderSpec {
  readonly key: string;
  readonly values: readonly string[];
}

const PROVIDER_SPECS: readonly ProviderSpec[] = [
  { key: "RATE_LIMIT_PROVIDER", values: ["memory", "redis"] },
  { key: "STORAGE_PROVIDER", values: ["memory", "s3"] },
  { key: "QUEUE_PROVIDER", values: ["memory", "upstash"] },
  { key: "PAYMENT_PROVIDER", values: ["memory", "cashfree"] },
  { key: "MESSAGE_TRANSPORT", values: ["memory", "novu"] },
];

/** Required secrets subject to the >= 32 character rule in staging/production. */
const REQUIRED_SECRETS: readonly string[] = [
  "BETTER_AUTH_SECRET",
  "INTERNAL_API_SECRET",
  "CRON_SECRET",
  "UNSUBSCRIBE_SIGNING_SECRET",
  "MEDIA_SIGNING_SECRET_CURRENT",
];

/** The raw (still string) environment as it reaches the process. */
interface RawEnv {
  readonly APP_ENV: string | undefined;
  readonly APP_BASE_URL: string | undefined;
  readonly PORT: string | undefined;
  readonly ALLOWED_ORIGINS: string | undefined;
  readonly MONGODB_URI: string | undefined;
  readonly BETTER_AUTH_SECRET: string | undefined;
  readonly INTERNAL_API_SECRET: string | undefined;
  readonly CRON_SECRET: string | undefined;
  readonly UNSUBSCRIBE_SIGNING_SECRET: string | undefined;
  readonly MEDIA_SIGNING_SECRET_CURRENT: string | undefined;
  readonly MEDIA_SIGNING_SECRET_PREVIOUS: string | undefined;
  readonly LOG_LEVEL: string | undefined;
  readonly LOG_TRANSPORTS: string | undefined;
  readonly LOG_PRETTY: string | undefined;
  readonly BETTERSTACK_SOURCE_TOKEN: string | undefined;
  readonly LOG_INGEST_HOST: string | undefined;
  readonly RATE_LIMIT_PROVIDER: string | undefined;
  readonly RATE_LIMIT_UPSTASH_REST_URL: string | undefined;
  readonly RATE_LIMIT_UPSTASH_REST_TOKEN: string | undefined;
  readonly QUEUE_UPSTASH_REST_URL: string | undefined;
  readonly QUEUE_UPSTASH_REST_TOKEN: string | undefined;
  readonly RATE_LIMIT_SALT: string | undefined;
  readonly STORAGE_PROVIDER: string | undefined;
  readonly QUEUE_PROVIDER: string | undefined;
  readonly PAYMENT_PROVIDER: string | undefined;
  readonly MESSAGE_TRANSPORT: string | undefined;
  readonly MESSAGE_TRANSPORT_TIMEOUT_MS: string | undefined;
  readonly TRUSTED_CLIENT_IP_HEADER: string | undefined;
}

/** A missing/invalid configuration error naming only the offending keys. */
export class ConfigError extends Error {
  readonly keys: readonly string[];

  constructor(keys: readonly string[]) {
    super(`Invalid application configuration: ${keys.join(", ")}`);
    this.name = "ConfigError";
    this.keys = keys;
  }
}

const optionalString = z.string().optional();

const rawSchema = z.object({
  APP_ENV: z.string(),
  APP_BASE_URL: z.string(),
  PORT: optionalString,
  ALLOWED_ORIGINS: z.string(),
  MONGODB_URI: z.string(),
  BETTER_AUTH_SECRET: z.string(),
  INTERNAL_API_SECRET: z.string(),
  CRON_SECRET: z.string(),
  UNSUBSCRIBE_SIGNING_SECRET: z.string(),
  MEDIA_SIGNING_SECRET_CURRENT: z.string(),
  MEDIA_SIGNING_SECRET_PREVIOUS: optionalString,
  LOG_LEVEL: optionalString,
  LOG_TRANSPORTS: optionalString,
  LOG_PRETTY: optionalString,
  BETTERSTACK_SOURCE_TOKEN: optionalString,
  LOG_INGEST_HOST: optionalString,
  RATE_LIMIT_PROVIDER: optionalString,
  RATE_LIMIT_UPSTASH_REST_URL: optionalString,
  RATE_LIMIT_UPSTASH_REST_TOKEN: optionalString,
  RATE_LIMIT_SALT: optionalString,
  STORAGE_PROVIDER: optionalString,
  STORAGE_ENDPOINT: optionalString,
  STORAGE_REGION: optionalString,
  STORAGE_ACCESS_KEY_ID: optionalString,
  STORAGE_SECRET_ACCESS_KEY: optionalString,
  QUEUE_PROVIDER: optionalString,
  QUEUE_UPSTASH_REST_URL: optionalString,
  QUEUE_UPSTASH_REST_TOKEN: optionalString,
  PAYMENT_PROVIDER: optionalString,
  MESSAGE_TRANSPORT: optionalString,
  MESSAGE_TRANSPORT_TIMEOUT_MS: optionalString,
  TRUSTED_CLIENT_IP_HEADER: optionalString,
});

/** True for absolute http(s) URLs, which is what a base URL / origin must be. */
function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Split a comma-separated list, trimming whitespace and dropping empties. */
function splitList(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") {
    return fallback;
  }
  return value === "true";
}

function isStrictSecretEnv(appEnv: string | undefined): boolean {
  return appEnv !== undefined && STRICT_SECRET_ENVS.includes(appEnv);
}

const configSchema = rawSchema
  .superRefine((raw, ctx) => {
    const addIssue = (key: string): void => {
      ctx.addIssue({ code: "custom", message: key, path: [key] });
    };

    if (!(APP_ENVS as readonly string[]).includes(raw.APP_ENV)) {
      addIssue("APP_ENV");
    }

    // Production must never silently degrade the auth IP leg to the
    // client-writable `x-forwarded-for` fallback: the unforgeable edge header
    // the trusted fronting layer overwrites must be named explicitly
    // (OP-85 follow-up, ADR-0024/ADR-0032). The key is named, never its value.
    if (raw.APP_ENV === "production") {
      const trustedClientIpHeader = raw.TRUSTED_CLIENT_IP_HEADER;
      if (trustedClientIpHeader === undefined || trustedClientIpHeader.trim() === "") {
        addIssue("TRUSTED_CLIENT_IP_HEADER");
      }
    }

    if (!isAbsoluteHttpUrl(raw.APP_BASE_URL)) {
      addIssue("APP_BASE_URL");
    }

    const origins = splitList(raw.ALLOWED_ORIGINS);
    if (origins.length === 0 || !origins.every(isAbsoluteHttpUrl)) {
      addIssue("ALLOWED_ORIGINS");
    }

    if (
      !raw.MONGODB_URI.startsWith("mongodb://") &&
      !raw.MONGODB_URI.startsWith("mongodb+srv://")
    ) {
      addIssue("MONGODB_URI");
    }

    if (raw.LOG_LEVEL !== undefined && !(LOG_LEVELS as readonly string[]).includes(raw.LOG_LEVEL)) {
      addIssue("LOG_LEVEL");
    }

    if (
      raw.LOG_PRETTY !== undefined &&
      raw.LOG_PRETTY !== "" &&
      raw.LOG_PRETTY !== "true" &&
      raw.LOG_PRETTY !== "false"
    ) {
      addIssue("LOG_PRETTY");
    }

    if (raw.PORT !== undefined && !/^\d+$/.test(raw.PORT)) {
      addIssue("PORT");
    }

    const strict = isStrictSecretEnv(raw.APP_ENV);
    if (strict) {
      for (const key of REQUIRED_SECRETS) {
        const value = raw[key as keyof RawEnv];
        if (value !== undefined && value.length < SECRET_MIN_LENGTH) {
          addIssue(key);
        }
      }
      const previous = raw.MEDIA_SIGNING_SECRET_PREVIOUS;
      if (previous !== undefined && previous.length < SECRET_MIN_LENGTH) {
        addIssue("MEDIA_SIGNING_SECRET_PREVIOUS");
      }
    }

    for (const spec of PROVIDER_SPECS) {
      const value = raw[spec.key as keyof RawEnv] ?? DEFAULT_PROVIDER;
      if (!spec.values.includes(value)) {
        addIssue(spec.key);
      } else if (value === DEFAULT_PROVIDER && raw.APP_ENV === "production") {
        addIssue(spec.key);
      }
    }
  })
  .transform((raw): AppConfig => {
    const provider = (key: string): string => raw[key as keyof RawEnv] ?? DEFAULT_PROVIDER;

    return deepFreeze({
      app: {
        env: raw.APP_ENV as AppEnv,
        baseUrl: raw.APP_BASE_URL,
        port: raw.PORT === undefined || raw.PORT === "" ? 3000 : Number(raw.PORT),
        allowedOrigins: splitList(raw.ALLOWED_ORIGINS),
      },
      mongo: { uri: raw.MONGODB_URI },
      auth: { secret: raw.BETTER_AUTH_SECRET },
      internal: { apiSecret: raw.INTERNAL_API_SECRET },
      cron: { secret: raw.CRON_SECRET },
      rateLimit: { provider: provider("RATE_LIMIT_PROVIDER") },
      storage: { provider: provider("STORAGE_PROVIDER") },
      queue: { provider: provider("QUEUE_PROVIDER") },
      payments: { provider: provider("PAYMENT_PROVIDER") },
      transport: {
        provider: provider("MESSAGE_TRANSPORT"),
        unsubscribeSigningSecret: raw.UNSUBSCRIBE_SIGNING_SECRET,
        timeoutMs: positiveInteger(
          raw.MESSAGE_TRANSPORT_TIMEOUT_MS,
          DEFAULT_MESSAGE_TRANSPORT_TIMEOUT_MS
        ),
      },
      logging: {
        level: (raw.LOG_LEVEL ?? "info") as LogLevel,
        transports: raw.LOG_TRANSPORTS === undefined ? ["stdout"] : splitList(raw.LOG_TRANSPORTS),
        pretty: parseBoolean(raw.LOG_PRETTY, false),
        betterStackSourceToken: raw.BETTERSTACK_SOURCE_TOKEN,
        betterStackIngestHost: raw.LOG_INGEST_HOST,
      },
      media: {
        signingSecretCurrent: raw.MEDIA_SIGNING_SECRET_CURRENT,
        ...(raw.MEDIA_SIGNING_SECRET_PREVIOUS === undefined
          ? {}
          : { signingSecretPrevious: raw.MEDIA_SIGNING_SECRET_PREVIOUS }),
      },
    });
  });

/**
 * Resolve the current application environment without requiring the full
 * configuration to be valid.
 *
 * The HTTP pipeline must not turn a request into a 500 merely because the
 * process env is incomplete (e.g. in unit tests); this reads `APP_ENV`
 * directly and degrades to `development` for a missing or unknown value.
 *
 * @returns The app env name, never throwing.
 */
/** The environments where a `__test__`-prefixed surface may answer (`test`, `e2e`). */
const TEST_SURFACE_ENVS: ReadonlySet<AppEnv> = new Set<AppEnv>(["test", "e2e"]);

/**
 * Whether a test-only surface (`__test__` read-backs, the e2e log capture) is
 * reachable in an environment (OP-85, OP-142 §8).
 *
 * `development` is deliberately excluded: a developer's local server is often
 * reachable from a shared network or a CI tunnel, so "not test, not e2e" is
 * treated as untrusted.
 *
 * @param env - The validated deploy environment.
 * @returns `true` only for `test` and `e2e`.
 */
export function isTestSurfaceEnabled(env: AppEnv): boolean {
  return TEST_SURFACE_ENVS.has(env);
}

export function getAppEnv(): AppEnv {
  const raw = process.env.APP_ENV;
  return raw !== undefined && (APP_ENVS as readonly string[]).includes(raw)
    ? (raw as AppEnv)
    : "development";
}

/**
 * Whether Atlas vector search is enabled for this deployment (OP-76, §3).
 *
 * Atlas Search indexes are an opt-in, deployment-specific capability: the
 * bootstrap script reads this switch and skips vector-index creation unless it
 * is explicitly `true`. Like {@link getAppEnv} it is deliberately outside the
 * frozen {@link AppConfig} shape (which is asserted by its own specs) and reads
 * `process.env` directly, never throwing.
 *
 * @returns True only when `ATLAS_SEARCH_ENABLED` is exactly `"true"`.
 */
export function getAtlasSearchEnabled(): boolean {
  return parseBoolean(process.env.ATLAS_SEARCH_ENABLED, false);
}

/**
 * Runtime configuration for the rate-limit port (OP-79, contract §0.11).
 *
 * Kept outside the frozen {@link AppConfig} shape because it is operational
 * wiring (an Upstash URL/token pair and the identity-hashing salt) rather than
 * a deploy contract. The salt is read from `RATE_LIMIT_SALT` and, in every
 * environment including production, degrades to a stable development default
 * when the variable is unset, so local/e2e runs behave deterministically. An
 * operator should set a private value in production: the default is a public
 * constant, so hashed rate-limit identities can be matched against it.
 */
export interface RateLimitRuntimeConfig {
  /** The selected backend: `memory` or `redis`. */
  readonly provider: string;
  /** The Upstash REST URL, when the `redis` provider is selected. */
  readonly upstashUrl: string | undefined;
  /** The Upstash REST token, when the `redis` provider is selected. */
  readonly upstashToken: string | undefined;
  /** The salt mixed into every hashed rate-limit identity. */
  readonly salt: string;
}

/** Stable dev/e2e salt; production must set `RATE_LIMIT_SALT` explicitly. */
const DEFAULT_RATE_LIMIT_SALT = "openpic-dev-rate-limit-salt";

/** Default Better Auth session lifetime (7 days) when the env does not set one. */
const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

/**
 * Read the Better Auth session lifetime from the environment (OP-85 §3).
 *
 * Kept outside the frozen {@link AppConfig} shape (which is asserted by its own
 * specs) because it is an operational tuneable, not a deploy contract.
 *
 * @returns The session lifetime in seconds, defaulted when unset or invalid.
 */
export function getSessionTtlSeconds(): number {
  return positiveInteger(process.env.SESSION_TTL_SECONDS, DEFAULT_SESSION_TTL_SECONDS);
}

/** Default Novu API origin when `NOVU_BASE_URL` is unset. */
const DEFAULT_NOVU_BASE_URL = "https://api.novu.co";

/**
 * Runtime wiring for the Novu transport and the `scripts/novu` admin CLIs
 * (OP-92, ADR-0072).
 *
 * Kept outside the frozen {@link AppConfig} shape because it is operational
 * wiring (a vendor origin and an API key) rather than a deploy contract. The
 * adapter itself receives these values as options; this accessor is the single
 * place they are read from the environment, so no other module touches
 * `process.env` (the `no-restricted-properties` boundary).
 */
export interface NovuRuntimeConfig {
  /** The Novu API origin (no trailing slash). */
  readonly baseUrl: string;
  /** The Novu API key; an empty string means "not configured". */
  readonly apiKey: string;
  /**
   * The Svix signing secret of `POST /api/v1/webhooks/novu`; an empty string
   * means "not configured", which refuses every receipt (OP-137 — a missing
   * credential is a refusal, never a wildcard).
   */
  readonly webhookSecret: string;
}

/**
 * Read the Novu origin and API key from the environment.
 *
 * @returns The Novu base URL (defaulting to the US origin) and API key.
 */
export function getNovuRuntimeConfig(): NovuRuntimeConfig {
  return {
    baseUrl: process.env.NOVU_BASE_URL ?? DEFAULT_NOVU_BASE_URL,
    apiKey: process.env.NOVU_API_KEY ?? "",
    webhookSecret: process.env.NOVU_WEBHOOK_SECRET ?? "",
  };
}

/**
 * Read the rate-limit runtime wiring from the environment.
 *
 * Fails closed: when the `redis` provider is selected, both Upstash REST
 * credentials must be present and non-blank. A misconfigured deployment must
 * never silently degrade to the per-process memory limiter, which cannot
 * enforce abuse protection across serverless instances.
 *
 * @returns The provider selection, Upstash credentials and the hashing salt.
 * @throws {ConfigError} When `redis` is selected without its credentials.
 */
export function getRateLimitConfig(): RateLimitRuntimeConfig {
  const provider = process.env.RATE_LIMIT_PROVIDER ?? DEFAULT_PROVIDER;
  const upstashUrl = process.env.RATE_LIMIT_UPSTASH_REST_URL;
  const upstashToken = process.env.RATE_LIMIT_UPSTASH_REST_TOKEN;

  if (provider === "redis") {
    const missing: string[] = [];
    if (upstashUrl === undefined || upstashUrl.trim() === "") {
      missing.push("RATE_LIMIT_UPSTASH_REST_URL");
    }
    if (upstashToken === undefined || upstashToken.trim() === "") {
      missing.push("RATE_LIMIT_UPSTASH_REST_TOKEN");
    }
    if (missing.length > 0) {
      throw new ConfigError(missing);
    }
  }

  return {
    provider,
    upstashUrl,
    upstashToken,
    salt: process.env.RATE_LIMIT_SALT ?? DEFAULT_RATE_LIMIT_SALT,
  };
}

/**
 * Runtime wiring for the payment-provider adapters (OP-107, ADR-0421).
 *
 * Kept outside the frozen {@link AppConfig} shape (which its own specs assert
 * exactly) because it is operational wiring — the Cashfree credentials and the
 * pinned vendor API version — exactly as {@link getNovuRuntimeConfig} and
 * {@link getRateLimitConfig} are. The adapter itself receives these values as
 * an explicit object; this accessor is the single place they are read from the
 * environment, so no adapter touches `process.env` (the `no-restricted-
 * properties` boundary).
 *
 * Fails closed: when `cashfree` is selected, all four credential names must be
 * present and non-blank. A deploy that selects the vendor without credentials
 * must refuse the request rather than call it half-configured.
 */
export interface PaymentsRuntimeConfig {
  /** The selected `PAYMENT_PROVIDER` (`memory` | `cashfree`). */
  readonly provider: string;
  /** The Cashfree credentials when `cashfree` is selected, else `null`. */
  readonly cashfree: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly apiVersion: string;
    readonly webhookSecret: string;
  } | null;
}

/**
 * Runtime wiring for the object-storage provider (OP-114, ADR-0540 §4).
 *
 * Kept outside the frozen {@link AppConfig} shape because it is operational
 * wiring (a vendor endpoint, region, an access-key pair and the deployment's
 * physical bucket names) rather than a deploy contract. When `s3` is
 * selected this accessor is the single place the `STORAGE_*` names are read from
 * the environment; any missing/blank name is refused with a `ConfigError`
 * listing only those names (mirroring `getPaymentsRuntimeConfig`).
 */
export interface StorageRuntimeConfig {
  /**
   * The R2/S3-compatible wiring when `s3` is selected, else `null`.
   *
   * `buckets` is the logical-location → physical-bucket map the OP-112
   * adapter resolves through `bucketForLocation` (ADR-0520 §3): the four
   * contract locations `originals`/`thumbnails`/`exports`/`branding` must
   * each name a bucket, or the adapter refuses with a `ConfigError`.
   */
  readonly r2: {
    readonly endpoint: string;
    readonly region: string;
    readonly credentials: {
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
    };
    readonly buckets: Readonly<Record<string, string>>;
  } | null;
}

/**
 * Read the object-storage runtime wiring from the environment.
 *
 * @returns The R2 wiring when `STORAGE_PROVIDER=s3` (otherwise `null`).
 * @throws {ConfigError} When `s3` is selected and one of the `STORAGE_*` or
 *   `R2_BUCKET_*` names is
 *   unset or blank. Only the key names are reported.
 */
export function getStorageRuntimeConfig(): StorageRuntimeConfig {
  const provider = process.env.STORAGE_PROVIDER ?? DEFAULT_PROVIDER;
  if (provider !== "s3") {
    return { r2: null };
  }

  const required = (key: string): string => process.env[key]?.trim() ?? "";
  const endpoint = required("STORAGE_ENDPOINT");
  const region = required("STORAGE_REGION");
  const accessKeyId = required("STORAGE_ACCESS_KEY_ID");
  const secretAccessKey = required("STORAGE_SECRET_ACCESS_KEY");
  const buckets: Record<string, string> = {
    originals: required("R2_BUCKET_ORIGINALS"),
    thumbnails: required("R2_BUCKET_THUMBNAILS"),
    exports: required("R2_BUCKET_EXPORTS"),
    branding: required("R2_BUCKET_BRANDING"),
  };

  const missing: string[] = [];
  for (const [key, value] of [
    ["STORAGE_ENDPOINT", endpoint],
    ["STORAGE_REGION", region],
    ["STORAGE_ACCESS_KEY_ID", accessKeyId],
    ["STORAGE_SECRET_ACCESS_KEY", secretAccessKey],
    ["R2_BUCKET_ORIGINALS", buckets.originals],
    ["R2_BUCKET_THUMBNAILS", buckets.thumbnails],
    ["R2_BUCKET_EXPORTS", buckets.exports],
    ["R2_BUCKET_BRANDING", buckets.branding],
  ] as const) {
    if (value === "") {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new ConfigError(missing);
  }

  return { r2: { endpoint, region, credentials: { accessKeyId, secretAccessKey }, buckets } };
}

/**
 * Read the queue runtime wiring from the environment (OP-124, ADR-0721 D5).
 *
 * The `WorkQueue` composition root needs the selected provider plus the Upstash
 * REST credentials for the non-memory selection. Fails closed: a selection
 * other than `memory` without both names refuses the request instead of
 * silently degrading to the per-process queue, which no worker drains.
 *
 * @returns The provider selection and, for a non-memory provider, the Upstash
 *   credentials (always present on that arm).
 * @throws {ConfigError} Naming the missing `QUEUE_UPSTASH_*` variables.
 */
export type QueueRuntimeConfig =
  | { readonly provider: "memory" }
  | { readonly provider: string; readonly upstashUrl: string; readonly upstashToken: string };

/** @see QueueRuntimeConfig */
export function getQueueRuntimeConfig(): QueueRuntimeConfig {
  const provider = process.env.QUEUE_PROVIDER ?? DEFAULT_PROVIDER;
  if (provider === "memory") {
    return { provider };
  }

  const upstashUrl = process.env.QUEUE_UPSTASH_REST_URL?.trim();
  const upstashToken = process.env.QUEUE_UPSTASH_REST_TOKEN?.trim();
  if (!upstashUrl || !upstashToken) {
    throw new ConfigError([
      ...(upstashUrl ? [] : ["QUEUE_UPSTASH_REST_URL"]),
      ...(upstashToken ? [] : ["QUEUE_UPSTASH_REST_TOKEN"]),
    ]);
  }
  return { provider, upstashUrl, upstashToken };
}

/**
 * Read the payment-provider runtime wiring from the environment.
 *
 * @returns The provider selection, and the Cashfree credentials when it is
 *   `cashfree` (otherwise `null`).
 * @throws {ConfigError} When `cashfree` is selected and one of the four
 *   `CASHFREE_*` names is unset or blank. Only the key names are reported.
 */
export function getPaymentsRuntimeConfig(): PaymentsRuntimeConfig {
  const provider = process.env.PAYMENT_PROVIDER ?? DEFAULT_PROVIDER;
  if (provider !== "cashfree") {
    return { provider, cashfree: null };
  }

  const clientId = process.env.CASHFREE_CLIENT_ID ?? "";
  const clientSecret = process.env.CASHFREE_CLIENT_SECRET ?? "";
  const apiVersion = process.env.CASHFREE_API_VERSION ?? "";
  const webhookSecret = process.env.CASHFREE_WEBHOOK_SECRET ?? "";

  const missing: string[] = [];
  if (clientId.trim() === "") {
    missing.push("CASHFREE_CLIENT_ID");
  }
  if (clientSecret.trim() === "") {
    missing.push("CASHFREE_CLIENT_SECRET");
  }
  if (apiVersion.trim() === "") {
    missing.push("CASHFREE_API_VERSION");
  }
  if (webhookSecret.trim() === "") {
    missing.push("CASHFREE_WEBHOOK_SECRET");
  }
  if (missing.length > 0) {
    throw new ConfigError(missing);
  }

  return { provider, cashfree: { clientId, clientSecret, apiVersion, webhookSecret } };
}

/** Recursively freeze an object graph so callers cannot mutate configuration. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

let cached: AppConfig | undefined;

/**
 * Read, validate and cache the application configuration.
 *
 * The environment is parsed on the first call only; later calls return the same
 * deep-frozen reference regardless of subsequent changes to `process.env`.
 *
 * @throws {ConfigError} when the environment is missing or invalid. The error
 *   message lists the offending KEY NAMES only, never their values.
 */
export function getConfig(): AppConfig {
  if (cached !== undefined) {
    return cached;
  }

  const result = configSchema.safeParse({ ...process.env });

  if (!result.success) {
    const keys = Array.from(
      new Set(
        result.error.issues
          .map((issue) => (issue.path.length > 0 ? String(issue.path[0]) : undefined))
          .filter((key): key is string => key !== undefined)
      )
    );
    throw new ConfigError(keys);
  }

  cached = result.data;
  return cached;
}
