#!/usr/bin/env node
/**
 * Deterministic Web PWA builder for koe (Cloudflare Pages: https://koe.eruoo.dev).
 *
 * Wraps `nsh package --target web --out <outDir>` (which emits `<outDir>/koe/`,
 * including the content-hashed `nsh.json` `web.host` module `host.<hash>.js`),
 * then idempotently applies:
 * - iOS Add-to-Home-Screen meta tags, Paper/Ink `theme-color`, `./manifest.webmanifest`,
 *   and HTTPS-only meta CSP in `index.html` (plus synced `index.html.gz` / `index.html.br`);
 * - `web/manifest.webmanifest` -> `<outDir>/koe/manifest.webmanifest`;
 * - `web/_headers` -> `<outDir>/koe/_headers`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const APP_OUTPUT_SUBDIR = "koe";

const STRICT_META_CSP =
  "connect-src 'self' https://koe-api.eruoo.dev https://koe-cdn.eruoo.dev";

const IOS_PWA_META_BLOCK = [
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
  '<meta name="apple-mobile-web-app-title" content="koe">',
];

export function parseArgs(argv) {
  let outDir = path.join(REPO_ROOT, "dist");
  let showHelp = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      showHelp = true;
    } else if (arg === "--out" || arg === "-o") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing directory value after ${arg}`);
      }
      outDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) {
        throw new Error("Missing directory value in --out=<dir>");
      }
      outDir = path.resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outDir, showHelp };
}

function replaceOrInsertHeadTag(html, regex, replacement) {
  if (regex.test(html)) {
    return html.replace(regex, replacement);
  }
  const headCloseIdx = html.indexOf("</head>");
  if (headCloseIdx === -1) {
    throw new Error("Generated index.html is missing </head>");
  }
  return `${html.slice(0, headCloseIdx)}${replacement}\n${html.slice(headCloseIdx)}`;
}

/**
 * Idempotently enhance NSH's generated `index.html` with iOS PWA metadata,
 * Paper/Ink theme colors, normalized `./manifest.webmanifest` link, and
 * HTTPS-only `<meta http-equiv="Content-Security-Policy">`.
 *
 * @param {string} rawHtml
 * @returns {string}
 */
export function enhanceIndexHtml(rawHtml) {
  let html = String(rawHtml);

  // 1. Ensure viewport includes viewport-fit=cover.
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+name=["']viewport["'][^>]*>/i,
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  );

  // 2. Tighten NSH's meta CSP to HTTPS-only (removing http://, ws://, wss://, :*).
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/i,
    `<meta http-equiv="Content-Security-Policy" content="${STRICT_META_CSP}">`,
  );

  // 3. Replace light & dark theme-color with Paper (#F8F8F7) & Ink (#131318).
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+name=["']theme-color["'][^>]*prefers-color-scheme:\s*light[^>]*>/i,
    '<meta name="theme-color" content="#F8F8F7" media="(prefers-color-scheme: light)">',
  );
  html = replaceOrInsertHeadTag(
    html,
    /<meta\s+name=["']theme-color["'][^>]*prefers-color-scheme:\s*dark[^>]*>/i,
    '<meta name="theme-color" content="#131318" media="(prefers-color-scheme: dark)">',
  );

  // 4. Normalize manifest link to explicit `./manifest.webmanifest`.
  html = replaceOrInsertHeadTag(
    html,
    /<link\s+rel=["']manifest["'][^>]*>/i,
    '<link rel="manifest" href="./manifest.webmanifest">',
  );

  // 5. Idempotently ensure iOS Add-to-Home-Screen meta tags exist.
  for (const tag of IOS_PWA_META_BLOCK) {
    const nameMatch = /name="([^"]+)"/.exec(tag);
    if (!nameMatch) continue;
    const escapedName = nameMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    html = replaceOrInsertHeadTag(
      html,
      new RegExp(`<meta\\s+name=["']${escapedName}["'][^>]*>`, "i"),
      tag,
    );
  }

  return html;
}

function resolveNshBinary() {
  const envBin = process.env.NSH_BIN;
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }
  const localBin = path.join(os.homedir(), ".local", "bin", "nsh");
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return "nsh";
}

function buildRuntimeEnv() {
  const localBinDir = path.join(os.homedir(), ".local", "bin");
  const currentPath = process.env.PATH ?? "";
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  const nextPath = parts.includes(localBinDir)
    ? currentPath
    : [localBinDir, ...parts].join(path.delimiter);
  return { ...process.env, PATH: nextPath };
}

function syncCompressedVariants(filePath, contentBuffer) {
  const gzPath = `${filePath}.gz`;
  const brPath = `${filePath}.br`;
  if (fs.existsSync(gzPath)) {
    fs.writeFileSync(gzPath, gzipSync(contentBuffer, { level: 9 }));
  }
  if (fs.existsSync(brPath)) {
    fs.writeFileSync(brPath, brotliCompressSync(contentBuffer));
  }
}

/**
 * Run `nsh package --target web` and assemble the Cloudflare Pages site in `<outDir>/koe/`.
 *
 * @param {{ outDir?: string; repoRoot?: string; quiet?: boolean }} [options]
 */
export function buildWeb(options = {}) {
  const repoRoot = options.repoRoot
    ? path.resolve(options.repoRoot)
    : REPO_ROOT;
  const outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(repoRoot, "dist");
  const siteDir = path.join(outDir, APP_OUTPUT_SUBDIR);

  const webDir = path.join(repoRoot, "web");
  const headersSrc = path.join(webDir, "_headers");
  const manifestSrc = path.join(webDir, "manifest.webmanifest");
  const mediaSessionSrc = path.join(webDir, "media-session.js");

  for (const requiredSrc of [headersSrc, manifestSrc, mediaSessionSrc]) {
    if (!fs.existsSync(requiredSrc)) {
      throw new Error(`Missing required source asset: ${requiredSrc}`);
    }
  }

  // Validate manifest JSON before packaging.
  const manifestText = fs.readFileSync(manifestSrc, "utf8");
  JSON.parse(manifestText);

  // Clean previous siteDir so stale hashed files never accumulate.
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const nshBin = resolveNshBinary();
  const result = spawnSync(
    nshBin,
    ["package", "--target", "web", "--out", outDir],
    {
      cwd: repoRoot,
      env: buildRuntimeEnv(),
      encoding: "utf8",
      stdio: options.quiet ? "pipe" : "inherit",
    },
  );

  if (result.error) {
    throw new Error(`Failed to execute ${nshBin}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    throw new Error(
      `nsh package --target web failed with exit code ${result.status}${stderr ? `\n${stderr}` : ""}`,
    );
  }

  const indexPath = path.join(siteDir, "index.html");
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Expected NSH web entrypoint not found: ${indexPath}`);
  }

  const rawHtml = fs.readFileSync(indexPath, "utf8");
  const appJsonMatch =
    /<script\s+type=["']application\/json["']\s+id=["']nsh-app["']\s*>([\s\S]*?)<\/script>/i.exec(
      rawHtml,
    );
  if (!appJsonMatch) {
    throw new Error("Generated index.html is missing #nsh-app JSON payload");
  }
  const appConfig = JSON.parse(appJsonMatch[1]);
  if (typeof appConfig.host !== "string" || !appConfig.host.trim()) {
    throw new Error(
      'Generated #nsh-app payload has no "host" module; check nsh.json web.host',
    );
  }
  const hostPath = path.resolve(siteDir, appConfig.host);
  if (!fs.existsSync(hostPath)) {
    throw new Error(
      `Referenced NSH web.host bundle is missing: ${appConfig.host}`,
    );
  }

  // Enhance index.html and keep precompressed .gz/.br files in sync.
  const enhancedHtml = enhanceIndexHtml(rawHtml);
  fs.writeFileSync(indexPath, enhancedHtml, "utf8");
  syncCompressedVariants(indexPath, Buffer.from(enhancedHtml, "utf8"));

  // Assemble manifest.webmanifest and Cloudflare Pages _headers.
  fs.writeFileSync(
    path.join(siteDir, "manifest.webmanifest"),
    manifestText,
    "utf8",
  );
  fs.copyFileSync(headersSrc, path.join(siteDir, "_headers"));

  return {
    outDir,
    siteDir,
    hostModule: appConfig.host,
  };
}

function main() {
  try {
    const { outDir, showHelp } = parseArgs(process.argv.slice(2));
    if (showHelp) {
      console.log(
        "Usage: node scripts/web/build-web.mjs [--out <dir>]\n\nDefaults to --out dist (emitting dist/koe/).",
      );
      return;
    }
    const built = buildWeb({ outDir });
    console.log(
      `✓ Built koe Web PWA in ${built.siteDir} (host: ${built.hostModule})`,
    );
  } catch (err) {
    console.error(`build-web failed: ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  main();
}
