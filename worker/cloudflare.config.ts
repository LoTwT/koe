/**
 * Cloudflare Worker configuration for `koe-api` (`cf` CLI v1.x schema).
 *
 * Deployment topology (see `docs/design-plan.md` section 4):
 * - Worker API custom domain: `https://koe-api.eruoo.dev`
 * - D1 authoritative database: binding `DB` (`koe-db`), schema in `worker/migrations/0001_init.sql`
 * - R2 static read-only media & seed packs: binding `MEDIA` (`koe-cdn`), served publicly
 *   read-only over `https://koe-cdn.eruoo.dev` with CORS policy `worker/r2-cors.json` and
 *   non-enumerable keys derived by `worker/src/r2-path.ts` (`HMAC-SHA256(salt, id + ":" + version)`).
 *   Audio/seed-pack downloads hit R2 custom domain directly; Worker does not proxy media bytes.
 * - Auth secrets: `SYNC_TOKEN_PRIMARY` (required) and `SYNC_TOKEN_SECONDARY` (optional rotation slot),
 *   provisioned out-of-band via `cf` secrets.
 * - Local dev CORS: pass extra comma-separated localhost origins via `DEV_ALLOWED_ORIGINS` (or override
 *   `ALLOWED_ORIGINS`) in local development only.
 *
 * Uses plain schema-compliant literals matching `@cloudflare/config` (`cf/config`) so `cf` CLI can
 * evaluate this file directly without requiring `cf` in the root NSH `package.json`.
 */

export const KOE_API_DOMAIN = "koe-api.eruoo.dev";
export const KOE_WEB_ORIGIN = "https://koe.eruoo.dev";
export const KOE_CDN_ORIGIN = "https://koe-cdn.eruoo.dev";

export const R2_PUBLIC_READONLY_SPEC = {
  bucketName: "koe-cdn",
  customDomain: "koe-cdn.eruoo.dev",
  accessMode: "public-read-only",
  corsPolicyFile: "./r2-cors.json",
  keyScheme: "HMAC-SHA256(salt, id + ':' + version)",
  wafNote: "Bypass Bot Challenge for static audio (.m4a) and seed-pack JSON under koe-cdn.eruoo.dev.",
} as const;

const config = {
  worker: {
    name: "koe-api",
    compatibilityDate: "2026-12-01",
    entrypoint: "./src/index.ts",
    domains: [KOE_API_DOMAIN],
    env: {
      DB: {
        type: "d1" as const,
        name: "koe-db",
      },
      MEDIA: {
        type: "r2" as const,
        name: "koe-cdn",
      },
      ALLOWED_ORIGINS: {
        type: "text" as const,
        value: KOE_WEB_ORIGIN,
      },
      SYNC_TOKEN_PRIMARY: {
        type: "secret" as const,
      },
      SYNC_TOKEN_SECONDARY: {
        type: "secret" as const,
      },
    },
  },
};

export default config;
