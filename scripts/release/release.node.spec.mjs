import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";

import {
  REQUIRED_JA_ASSET_KEYS,
} from "../web/verify-web.mjs";
import {
  KOE_APP_ID,
  MANAGED_RELEASE_MARKER_FILE,
  RELEASE_MANIFEST_FILE,
  REPO_ROOT,
  buildRelease,
  checkTargetReleaseDirSafety,
  parseArgs as parseBuildArgs,
  publishStagedTargetDir,
  validateOutDir,
} from "./build-release.mjs";
import {
  MANAGED_RELEASE_MARKER_OWNER,
  computeArtifactDigest,
  createManagedMarkerContent,
  readNshConfig,
} from "./release-common.mjs";
import {
  compareBuildToolsVersionsDesc,
  findAapt2Binary,
  parseAapt2Badging,
  parseArgs as parseVerifyArgs,
  verifyAndroidRelease,
  verifyMacosRelease,
  verifyRelease,
  verifyReleaseManifest,
} from "./verify-release.mjs";

const NSH_CONFIG = readNshConfig(REPO_ROOT);

const VALID_PLIST = {
  CFBundleName: NSH_CONFIG.name,
  CFBundleIdentifier: NSH_CONFIG.id,
  CFBundleShortVersionString: NSH_CONFIG.version,
  CFBundleVersion: String(NSH_CONFIG.build),
  CFBundleExecutable: NSH_CONFIG.name,
};

const VALID_AAPT2_BADGING = [
  `package: name='${NSH_CONFIG.id}' versionCode='${NSH_CONFIG.build}' versionName='${NSH_CONFIG.version}' platformBuildVersionName='16' compileSdkVersion='36'`,
  "sdkVersion:'28'",
  `targetSdkVersion:'${NSH_CONFIG.androidTargetSdk}'`,
  "application-label:'koe'",
  "native-code: 'arm64-v8a'",
].join("\n");

function makeTempDir(prefix = "koe-release-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeMacosApp(appPath, execName = NSH_CONFIG.name) {
  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  fs.mkdirSync(macosDir, { recursive: true });
  fs.writeFileSync(
    path.join(contentsDir, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict></dict></plist>\n`,
    "utf8",
  );
  const execPath = path.join(macosDir, execName);
  fs.writeFileSync(execPath, "#!/bin/sh\necho koe\n", "utf8");
  fs.chmodSync(execPath, 0o755);
}

function createMinimalValidWebSite(siteDir) {
  fs.mkdirSync(path.join(siteDir, "browser.0123456789"), { recursive: true });
  fs.mkdirSync(path.join(siteDir, "facades"), { recursive: true });

  const realHeaders = fs.readFileSync(
    path.join(REPO_ROOT, "web", "_headers"),
    "utf8",
  );
  const realManifest = fs.readFileSync(
    path.join(REPO_ROOT, "web", "manifest.webmanifest"),
    "utf8",
  );
  const realMediaSession = fs.readFileSync(
    path.join(REPO_ROOT, "web", "media-session.js"),
    "utf8",
  );

  fs.writeFileSync(path.join(siteDir, "_headers"), realHeaders, "utf8");
  fs.writeFileSync(
    path.join(siteDir, "manifest.webmanifest"),
    realManifest,
    "utf8",
  );

  // Create minimal reachable ESM graph expected by verify-web.mjs.
  fs.writeFileSync(
    path.join(siteDir, "facades", "nsh.0123456789.js"),
    "export const version = 1;\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "browser.0123456789", "runtime.js"),
    "export function boot() {}\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "app.0123456789.js"),
    'import "./facades/nsh.0123456789.js";\nexport default function App() {}\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "host.0123456789.js"),
    realMediaSession,
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "nsh.0123456789.js"),
    'import "./browser.0123456789/runtime.js";\nexport function start() {}\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "nsh.0123456789.wasm"),
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  );
  fs.writeFileSync(
    path.join(siteDir, "nsh-start.0123456789.js"),
    'import "./nsh.0123456789.js";\nimport "./app.0123456789.js";\nimport "./host.0123456789.js";\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "nsh-prefetch.0123456789.js"),
    "export const prefetch = [];\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(siteDir, "nsh-page.0123456789.css"),
    "body { margin: 0; }\n",
    "utf8",
  );

  const jaAssets = {};
  fs.mkdirSync(path.join(siteDir, "assets", "assets", "ja", "kana"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(siteDir, "assets", "assets", "ja", "words"), {
    recursive: true,
  });
  for (const assetKey of REQUIRED_JA_ASSET_KEYS) {
    const hashedRel = `assets/${assetKey.replace(/\.m4a$/i, ".0123456789.m4a")}`;
    fs.writeFileSync(
      path.join(siteDir, ...hashedRel.split("/")),
      Buffer.from("stub-m4a-audio-bytes"),
    );
    jaAssets[assetKey] = hashedRel;
  }

  const appConfig = {
    id: KOE_APP_ID,
    name: "koe",
    code: "./app.0123456789.js",
    host: "./host.0123456789.js",
    runtime: "./nsh.0123456789.js",
    wasm: "./nsh.0123456789.wasm",
    assets: jaAssets,
  };
  const fetchConfig = ["./nsh.0123456789.wasm"];
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="connect-src 'self' https://koe-api.eruoo.dev https://koe-cdn.eruoo.dev">
<meta name="theme-color" content="#F8F8F7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#131318" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="koe">
<link rel="manifest" href="./manifest.webmanifest">
<link rel="stylesheet" href="./nsh-page.0123456789.css">
<script type="application/json" id="nsh-app">${JSON.stringify(appConfig)}</script>
<script type="application/json" id="nsh-fetch">${JSON.stringify(fetchConfig)}</script>
<script type="module" src="./nsh-start.0123456789.js"></script>
</head>
<body></body>
</html>
`;
  const htmlBuf = Buffer.from(html, "utf8");
  fs.writeFileSync(path.join(siteDir, "index.html"), htmlBuf);
  fs.writeFileSync(
    path.join(siteDir, "index.html.gz"),
    gzipSync(htmlBuf, { level: 9 }),
  );
  fs.writeFileSync(
    path.join(siteDir, "index.html.br"),
    brotliCompressSync(htmlBuf),
  );
}

function createFakeBuilderDeps() {
  const calls = [];
  const runNsh = (args) => {
    calls.push(args);
    const outIdx = args.indexOf("--out");
    const rawOut = args[outIdx + 1];
    const targetIdx = args.indexOf("--target");
    const target = args[targetIdx + 1];
    if (target === "macos") {
      createFakeMacosApp(path.join(rawOut, `${NSH_CONFIG.name}.app`));
    } else if (target === "android") {
      fs.writeFileSync(
        path.join(rawOut, `${NSH_CONFIG.name}.apk`),
        Buffer.from("PK\x03\x04fake-android-apk-bytes"),
      );
    }
  };
  const buildWebFn = ({ outDir }) => {
    const siteDir = path.join(outDir, NSH_CONFIG.name);
    createMinimalValidWebSite(siteDir);
    return { outDir, siteDir, hostModule: "./host.0123456789.js" };
  };
  return { calls, runNsh, buildWebFn };
}

function createMockExecCmd({
  plist = VALID_PLIST,
  codesignStatus = 0,
  codesignStderr = "",
  aapt2Stdout = VALID_AAPT2_BADGING,
  aapt2Status = 0,
} = {}) {
  return (cmd) => {
    if (cmd === "plutil") {
      return {
        status: 0,
        stdout: JSON.stringify(plist),
        stderr: "",
        error: null,
      };
    }
    if (cmd === "codesign") {
      return {
        status: codesignStatus,
        stdout: "",
        stderr: codesignStderr,
        error: null,
      };
    }
    if (cmd.endsWith("aapt2")) {
      return {
        status: aapt2Status,
        stdout: aapt2Stdout,
        stderr: aapt2Status === 0 ? "" : "aapt2 error",
        error: null,
      };
    }
    throw new Error(`Unexpected command in mock execCmd: ${cmd}`);
  };
}

describe("build-release.mjs CLI validation and path safety", () => {
  it("parses valid target and out arguments with safe defaults", () => {
    const def = parseBuildArgs([], REPO_ROOT);
    assert.equal(def.showHelp, false);
    assert.equal(def.target, "all");
    assert.deepEqual(def.targets, ["macos", "android", "web"]);
    assert.equal(def.outDir, path.join(REPO_ROOT, "dist", "release"));

    const custom = parseBuildArgs(
      ["--target", "android", "--out", "/tmp/koe-rel-custom"],
      REPO_ROOT,
    );
    assert.deepEqual(custom.targets, ["android"]);
    assert.equal(custom.outDir, path.resolve("/tmp/koe-rel-custom"));

    const eqForm = parseBuildArgs(
      ["--target=macos", "--out=/tmp/koe-rel-eq"],
      REPO_ROOT,
    );
    assert.deepEqual(eqForm.targets, ["macos"]);
    assert.equal(eqForm.outDir, path.resolve("/tmp/koe-rel-eq"));

    const help = parseBuildArgs(["--help"], REPO_ROOT);
    assert.equal(help.showHelp, true);
  });

  it("rejects flag-like values (--out=--help), empty values, unknown flags, and invalid targets", () => {
    assert.throws(() => parseBuildArgs(["--out=--help"]), /Missing or invalid/);
    assert.throws(() => parseBuildArgs(["--out="]), /Missing or invalid/);
    assert.throws(() => parseBuildArgs(["--out", "-h"]), /Missing or invalid/);
    assert.throws(() => parseBuildArgs(["--out"]), /Missing or invalid/);
    assert.throws(() => parseBuildArgs(["--target=ios"]), /Unknown --target/);
    assert.throws(
      () => parseBuildArgs(["--target=-h"]),
      /Missing or invalid/,
    );
    assert.throws(() => parseBuildArgs(["--bogus"]), /Unknown argument/);
  });

  it("rejects dangerous output paths: /, ., .., home dir, repo root, and repo ancestor", () => {
    assert.throws(() => validateOutDir("", REPO_ROOT), /non-empty/);
    assert.throws(() => validateOutDir("   ", REPO_ROOT), /non-empty/);
    assert.throws(() => validateOutDir("-bad", REPO_ROOT), /start with '-'/);
    assert.throws(() => validateOutDir("/", REPO_ROOT), /filesystem root/);
    assert.throws(() => validateOutDir(".", REPO_ROOT), /dangerous/);
    assert.throws(() => validateOutDir("..", REPO_ROOT), /dangerous/);
    assert.throws(
      () => validateOutDir(os.homedir(), REPO_ROOT),
      /home directory/,
    );
    assert.throws(
      () => validateOutDir(REPO_ROOT, REPO_ROOT),
      /repository root/,
    );
    assert.throws(
      () => validateOutDir(path.dirname(REPO_ROOT), REPO_ROOT),
      /repository root or its ancestor/,
    );
  });

  it("refuses unmanaged sentinel directories and symlink targets without deleting or modifying them", () => {
    const sandbox = makeTempDir("koe-rel-safety-");
    try {
      // 1. Unmanaged root sentinel directory.
      const unmanagedRoot = path.join(sandbox, "unmanaged-root");
      fs.mkdirSync(unmanagedRoot, { recursive: true });
      const sentinelFile = path.join(unmanagedRoot, "important-sentinel.txt");
      fs.writeFileSync(sentinelFile, "DO_NOT_DELETE", "utf8");

      const { runNsh, buildWebFn } = createFakeBuilderDeps();
      assert.throws(
        () =>
          buildRelease({
            target: "macos",
            outDir: unmanagedRoot,
            runNsh,
            buildWebFn,
            quiet: true,
          }),
        /Refusing to overwrite unmanaged directory/,
      );
      assert.equal(fs.readFileSync(sentinelFile, "utf8"), "DO_NOT_DELETE");

      // 2. Managed root but unmanaged target subdirectory sentinel.
      const managedRoot = path.join(sandbox, "managed-root");
      fs.mkdirSync(path.join(managedRoot, "macos"), { recursive: true });
      fs.writeFileSync(
        path.join(managedRoot, MANAGED_RELEASE_MARKER_FILE),
        createManagedMarkerContent({
          scope: "root",
          appId: KOE_APP_ID,
          version: NSH_CONFIG.version,
          build: NSH_CONFIG.build,
        }),
        "utf8",
      );
      const subSentinel = path.join(managedRoot, "macos", "user-data.txt");
      fs.writeFileSync(subSentinel, "KEEP_ME", "utf8");

      assert.throws(
        () =>
          buildRelease({
            target: "macos",
            outDir: managedRoot,
            runNsh,
            buildWebFn,
            quiet: true,
          }),
        /Refusing to overwrite unmanaged directory/,
      );
      assert.equal(fs.readFileSync(subSentinel, "utf8"), "KEEP_ME");

      // 3. Symlink as `<out>` target.
      const realDir = path.join(sandbox, "real-dir");
      fs.mkdirSync(realDir, { recursive: true });
      const symlinkOut = path.join(sandbox, "symlink-out");
      fs.symlinkSync(realDir, symlinkOut);
      const symCheck = checkTargetReleaseDirSafety(symlinkOut, "root");
      assert.equal(symCheck.safe, false);
      assert.match(symCheck.reason, /symlink/i);

      // 4. Symlinked `.koe-release-build.json` marker inside target dir.
      const spoofDir = path.join(sandbox, "spoof-target");
      fs.mkdirSync(spoofDir, { recursive: true });
      const externalMarker = path.join(sandbox, "ext-marker.json");
      fs.writeFileSync(
        externalMarker,
        createManagedMarkerContent({
          scope: "android",
          appId: KOE_APP_ID,
          version: NSH_CONFIG.version,
          build: NSH_CONFIG.build,
        }),
        "utf8",
      );
      fs.symlinkSync(
        externalMarker,
        path.join(spoofDir, MANAGED_RELEASE_MARKER_FILE),
      );
      const spoofCheck = checkTargetReleaseDirSafety(spoofDir, "android");
      assert.equal(spoofCheck.safe, false);
      assert.match(spoofCheck.reason, /symlink/i);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("rolls back cleanly on atomic swap failure and preserves existing managed output on partial build failure", () => {
    const sandbox = makeTempDir("koe-rel-rollback-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();

      // First build succeeds.
      const initial = buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });
      assert.deepEqual(initial.targets, ["macos", "android", "web"]);
      const origApk = fs.readFileSync(path.join(outDir, "android", "koe.apk"));

      // Second build fails during android -> existing release in outDir remains untouched.
      assert.throws(
        () =>
          buildRelease({
            target: "all",
            outDir,
            runNsh: (args) => {
              if (args.includes("android")) {
                throw new Error("Simulated Android packager failure");
              }
              return runNsh(args);
            },
            buildWebFn,
            quiet: true,
          }),
        /Simulated Android packager failure/,
      );
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, "android", "koe.apk")),
        origApk,
      );

      // Direct publishStagedTargetDir rollback test when second rename fails.
      const stagedNew = path.join(sandbox, "staged-android-new");
      fs.mkdirSync(stagedNew, { recursive: true });
      fs.writeFileSync(path.join(stagedNew, "koe.apk"), "NEW_APK", "utf8");
      fs.writeFileSync(
        path.join(stagedNew, MANAGED_RELEASE_MARKER_FILE),
        createManagedMarkerContent({
          scope: "android",
          appId: KOE_APP_ID,
          version: NSH_CONFIG.version,
          build: NSH_CONFIG.build,
        }),
        "utf8",
      );

      let renameCount = 0;
      const failingFs = {
        ...fs,
        renameSync(src, dst) {
          renameCount += 1;
          // 1: staged -> ready, 2: target -> backup, 3: ready -> target (fail!), 4: backup -> target (rollback)
          if (renameCount === 3) {
            const err = new Error("Simulated EACCES during swap");
            err.code = "EACCES";
            throw err;
          }
          return fs.renameSync(src, dst);
        },
      };

      assert.throws(
        () =>
          publishStagedTargetDir({
            stagedTargetDir: stagedNew,
            outDir,
            targetDir: path.join(outDir, "android"),
            target: "android",
            fsOps: failingFs,
          }),
        /Simulated EACCES/,
      );

      // Original android/koe.apk must have been rolled back verbatim!
      assert.deepEqual(
        fs.readFileSync(path.join(outDir, "android", "koe.apk")),
        origApk,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("verify-release.mjs positive and negative verification suite", () => {
  it("passes full 3-target verification on a valid staged release bundle with manifest checksums", () => {
    const sandbox = makeTempDir("koe-rel-verify-ok-");
    try {
      const outDir = path.join(sandbox, "release");
      const { calls, runNsh, buildWebFn } = createFakeBuilderDeps();

      const built = buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      // Verify exact nsh invocation flags for macOS (--sign -) and Android (--abi arm64-v8a).
      const macCall = calls.find((a) => a.includes("macos"));
      assert.ok(macCall && macCall.includes("--sign") && macCall.includes("-"));
      const androidCall = calls.find((a) => a.includes("android"));
      assert.ok(
        androidCall &&
          androidCall.includes("--abi") &&
          androidCall.includes("arm64-v8a"),
      );

      const res = verifyRelease(outDir, {
        target: "all",
        execCmd: createMockExecCmd(),
        aapt2Bin: "/mock/aapt2",
      });
      assert.equal(res.ok, true, `Unexpected errors: ${res.errors.join("; ")}`);
      assert.equal(res.summary.manifestVerified, true);
      assert.equal(res.summary.macos.bundleId, KOE_APP_ID);
      assert.equal(res.summary.macos.codesignOk, true);
      assert.equal(res.summary.android.packageName, KOE_APP_ID);
      assert.equal(res.summary.android.targetSdkVersion, "36");
      assert.deepEqual(res.summary.android.nativeCodes, ["arm64-v8a"]);
      assert.equal(res.summary.web.hostModule, "./host.0123456789.js");

      // Confirm manifest metadata and managed marker fields.
      const manifest = JSON.parse(
        fs.readFileSync(built.manifestPath, "utf8"),
      );
      assert.equal(manifest.appId, KOE_APP_ID);
      assert.equal(manifest.version, NSH_CONFIG.version);
      assert.equal(manifest.build, NSH_CONFIG.build);
      assert.deepEqual(manifest.targets, ["macos", "android", "web"]);

      const rootMarker = JSON.parse(
        fs.readFileSync(path.join(outDir, MANAGED_RELEASE_MARKER_FILE), "utf8"),
      );
      assert.equal(rootMarker.managedBy, MANAGED_RELEASE_MARKER_OWNER);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects tampered macOS Info.plist bundle ID, version, missing/non-executable binary, and failed codesign", () => {
    const sandbox = makeTempDir("koe-rel-macos-neg-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();
      buildRelease({
        target: "macos",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      // Wrong bundle ID.
      const badId = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd({
          plist: { ...VALID_PLIST, CFBundleIdentifier: "com.wrong.app" },
        }),
      });
      assert.equal(badId.ok, false);
      assert.ok(badId.errors.some((e) => e.includes("CFBundleIdentifier")));

      // Wrong version.
      const badVer = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd({
          plist: { ...VALID_PLIST, CFBundleShortVersionString: "9.9.9" },
        }),
      });
      assert.equal(badVer.ok, false);
      assert.ok(
        badVer.errors.some((e) => e.includes("CFBundleShortVersionString")),
      );

      // Failed codesign.
      const badSign = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd({
          codesignStatus: 1,
          codesignStderr: "code object is not signed at all",
        }),
      });
      assert.equal(badSign.ok, false);
      assert.ok(badSign.errors.some((e) => e.includes("codesign")));

      // Non-executable binary.
      const execPath = path.join(
        outDir,
        "macos",
        "koe.app",
        "Contents",
        "MacOS",
        "koe",
      );
      fs.chmodSync(execPath, 0o644);
      const nonExec = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd(),
      });
      assert.equal(nonExec.ok, false);
      assert.ok(nonExec.errors.some((e) => e.includes("not executable")));
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects tampered aapt2 package name, targetSdk, wrong/extra native-code ABI, and missing APK", () => {
    const sandbox = makeTempDir("koe-rel-android-neg-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();
      buildRelease({
        target: "android",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      // Wrong package name.
      const badPkg = verifyAndroidRelease(outDir, {
        nshConfig: NSH_CONFIG,
        aapt2Bin: "/mock/aapt2",
        execCmd: createMockExecCmd({
          aapt2Stdout: VALID_AAPT2_BADGING.replace(
            `name='${NSH_CONFIG.id}'`,
            "name='com.evil.koe'",
          ),
        }),
      });
      assert.equal(badPkg.ok, false);
      assert.ok(badPkg.errors.some((e) => e.includes("package name")));

      // Wrong targetSdkVersion.
      const badSdk = verifyAndroidRelease(outDir, {
        nshConfig: NSH_CONFIG,
        aapt2Bin: "/mock/aapt2",
        execCmd: createMockExecCmd({
          aapt2Stdout: VALID_AAPT2_BADGING.replace(
            "targetSdkVersion:'36'",
            "targetSdkVersion:'34'",
          ),
        }),
      });
      assert.equal(badSdk.ok, false);
      assert.ok(badSdk.errors.some((e) => e.includes("targetSdkVersion")));

      // Extra unexpected ABI alongside arm64-v8a.
      const extraAbi = verifyAndroidRelease(outDir, {
        nshConfig: NSH_CONFIG,
        aapt2Bin: "/mock/aapt2",
        execCmd: createMockExecCmd({
          aapt2Stdout: VALID_AAPT2_BADGING.replace(
            "native-code: 'arm64-v8a'",
            "native-code: 'arm64-v8a' 'armeabi-v7a'",
          ),
        }),
      });
      assert.equal(extraAbi.ok, false);
      assert.ok(extraAbi.errors.some((e) => e.includes("unexpected ABI")));

      // Wrong ABI only.
      const wrongAbi = verifyAndroidRelease(outDir, {
        nshConfig: NSH_CONFIG,
        aapt2Bin: "/mock/aapt2",
        execCmd: createMockExecCmd({
          aapt2Stdout: VALID_AAPT2_BADGING.replace(
            "native-code: 'arm64-v8a'",
            "native-code: 'x86_64'",
          ),
        }),
      });
      assert.equal(wrongAbi.ok, false);
      assert.ok(wrongAbi.errors.some((e) => e.includes("missing required ABI")));

      // Missing APK.
      fs.rmSync(path.join(outDir, "android", "koe.apk"));
      const missingApk = verifyAndroidRelease(outDir, {
        nshConfig: NSH_CONFIG,
        aapt2Bin: "/mock/aapt2",
        execCmd: createMockExecCmd(),
      });
      assert.equal(missingApk.ok, false);
      assert.ok(missingApk.errors.some((e) => e.includes("Missing or invalid")));
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("auto-discovers latest semver build-tools/*/aapt2 and respects AAPT2_BIN override", () => {
    const sandbox = makeTempDir("koe-rel-aapt2-find-");
    try {
      const sdkRoot = path.join(sandbox, "sdk");
      for (const ver of ["9.0.0", "35.0.0", "36.0.0"]) {
        const bin = path.join(sdkRoot, "build-tools", ver, "aapt2");
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, "#!/bin/sh\n", "utf8");
        fs.chmodSync(bin, 0o755);
      }

      assert.deepEqual(
        ["9.0.0", "35.0.0", "36.0.0"].sort(compareBuildToolsVersionsDesc),
        ["36.0.0", "35.0.0", "9.0.0"],
      );

      // PR-11 F2 & Fix R3: SemVer 2.0.0 prerelease numeric identifier comparison,
      // release > prerelease, and ignoring +build metadata per SemVer 2.0.0 §10-11.
      assert.deepEqual(
        ["36.0.0-rc.2", "36.0.0-rc.10", "36.0.0"].sort(
          compareBuildToolsVersionsDesc,
        ),
        ["36.0.0", "36.0.0-rc.10", "36.0.0-rc.2"],
      );
      assert.deepEqual(
        ["36.0.0-rc.2+build", "36.0.0-rc.10+build", "36.0.0+build"].sort(
          compareBuildToolsVersionsDesc,
        ),
        ["36.0.0+build", "36.0.0-rc.10+build", "36.0.0-rc.2+build"],
      );
      assert.ok(
        compareBuildToolsVersionsDesc("36.0.0+build", "36.0.0-rc.10+build") < 0,
      );
      assert.ok(
        compareBuildToolsVersionsDesc("36.0.0-rc.10+build", "36.0.0-rc.2+build") <
          0,
      );
      assert.ok(compareBuildToolsVersionsDesc("36.0.0-rc.10", "36.0.0-rc.2") < 0);
      assert.ok(compareBuildToolsVersionsDesc("36.0.0", "36.0.0-rc.10") < 0);
      assert.deepEqual(
        [
          "36.0.0-rc.2",
          "36.0.0-rc.10",
          "36.0.0-alpha.1",
          "36.0.0-alpha.beta",
          "36.0.0-rc.10.1",
          "36.0.0",
        ].sort(compareBuildToolsVersionsDesc),
        [
          "36.0.0",
          "36.0.0-rc.10.1",
          "36.0.0-rc.10",
          "36.0.0-rc.2",
          "36.0.0-alpha.beta",
          "36.0.0-alpha.1",
        ],
      );

      // When only prerelease build-tools exist, findAapt2Binary selects 36.0.0-rc.10 over 36.0.0-rc.2.
      const preSdkRoot = path.join(sandbox, "pre-sdk");
      for (const ver of ["36.0.0-rc.2", "36.0.0-rc.10"]) {
        const bin = path.join(preSdkRoot, "build-tools", ver, "aapt2");
        fs.mkdirSync(path.dirname(bin), { recursive: true });
        fs.writeFileSync(bin, "#!/bin/sh\n", "utf8");
        fs.chmodSync(bin, 0o755);
      }
      const foundPre = findAapt2Binary({
        env: { ANDROID_HOME: preSdkRoot, PATH: "" },
        homedir: sandbox,
      });
      assert.equal(foundPre.error, null);
      assert.equal(
        foundPre.bin,
        path.join(preSdkRoot, "build-tools", "36.0.0-rc.10", "aapt2"),
      );

      const foundSdk = findAapt2Binary({
        env: { ANDROID_HOME: sdkRoot, PATH: "" },
        homedir: sandbox,
      });
      assert.equal(foundSdk.error, null);
      assert.equal(
        foundSdk.bin,
        path.join(sdkRoot, "build-tools", "36.0.0", "aapt2"),
      );

      // Explicit AAPT2_BIN override takes precedence.
      const customBin = path.join(sandbox, "custom-aapt2");
      fs.writeFileSync(customBin, "#!/bin/sh\n", "utf8");
      fs.chmodSync(customBin, 0o755);
      const foundOverride = findAapt2Binary({
        env: { AAPT2_BIN: customBin, ANDROID_HOME: sdkRoot, PATH: "" },
        homedir: sandbox,
      });
      assert.equal(foundOverride.bin, customBin);

      // Invalid AAPT2_BIN reports explicit error.
      const missingOverride = findAapt2Binary({
        env: { AAPT2_BIN: path.join(sandbox, "does-not-exist"), PATH: "" },
        homedir: sandbox,
      });
      assert.equal(missingOverride.bin, null);
      assert.match(missingOverride.error, /AAPT2_BIN/);

      // Badging parser unit check.
      const parsed = parseAapt2Badging(VALID_AAPT2_BADGING);
      assert.equal(parsed.packageName, NSH_CONFIG.id);
      assert.equal(parsed.versionCode, String(NSH_CONFIG.build));
      assert.equal(parsed.versionName, NSH_CONFIG.version);
      assert.equal(parsed.targetSdkVersion, "36");
      assert.deepEqual(parsed.nativeCodes, ["arm64-v8a"]);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("rejects tampered release-manifest.json SHA-256, size mismatch, path traversal, and missing artifacts", () => {
    const sandbox = makeTempDir("koe-rel-manifest-neg-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();
      buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
      const original = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

      // 1. Tampered SHA-256 for android APK.
      const badSha = structuredClone(original);
      badSha.artifacts.android.sha256 = "0".repeat(64);
      fs.writeFileSync(manifestPath, JSON.stringify(badSha, null, 2), "utf8");
      const resSha = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resSha.ok, false);
      assert.ok(resSha.errors.some((e) => e.includes("sha256 mismatch")));

      // 2. Path traversal in manifest.
      const badTraversal = structuredClone(original);
      badTraversal.artifacts.android.path = "../escape.apk";
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(badTraversal, null, 2),
        "utf8",
      );
      const resTrav = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resTrav.ok, false);
      assert.ok(
        resTrav.errors.some((e) => e.includes("canonical relative POSIX path")),
      );

      // 3. Restore valid manifest, then tamper a file inside macos/koe.app -> detected!
      fs.writeFileSync(manifestPath, JSON.stringify(original, null, 2), "utf8");
      const appExec = path.join(
        outDir,
        "macos",
        "koe.app",
        "Contents",
        "MacOS",
        "koe",
      );
      fs.appendFileSync(appExec, "# tampered\n");
      const resTamperedBundle = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resTamperedBundle.ok, false);
      assert.ok(
        resTamperedBundle.errors.some((e) => e.includes("sha256 mismatch")),
      );

      // 4. Delete declared artifact -> detected!
      fs.rmSync(path.join(outDir, "android", "koe.apk"));
      const resMissing = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resMissing.ok, false);
      assert.ok(resMissing.errors.some((e) => e.includes("does not exist")));
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("verify-release.mjs CLI parser rejects bad flags and returns non-zero exit code on missing directory", () => {
    assert.throws(() => parseVerifyArgs(["--target=ios"]), /Unknown --target/);
    assert.throws(() => parseVerifyArgs(["--unknown"]), /Unknown argument/);
    assert.throws(
      () => parseVerifyArgs(["/tmp/a", "/tmp/b"]),
      /extra positional/,
    );

    const cliRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "scripts", "release", "verify-release.mjs"),
        "--target",
        "all",
        path.join(os.tmpdir(), "koe-nonexistent-release-dir-999999"),
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(cliRes.status, 0);
    assert.match(cliRes.stderr, /does not exist/);

      // Verify computeArtifactDigest is deterministic across repeated calls.
      const tmpDir = makeTempDir("koe-rel-digest-");
      try {
        fs.writeFileSync(path.join(tmpDir, "b.txt"), "hello", "utf8");
        fs.writeFileSync(path.join(tmpDir, "a.txt"), "world", "utf8");
        const d1 = computeArtifactDigest(tmpDir);
        const d2 = computeArtifactDigest(tmpDir);
        assert.deepEqual(d1, d2);
        assert.equal(d1.sizeBytes, 10);
        assert.equal(d1.fileCount, 2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
});

describe("Round 1 Review Regressions (R1-R5)", () => {
  it("R1 regression: rejects intermediate directory symlinks (web/ and android/) escaping release root and internal escaping symlinks", () => {
    const sandbox = makeTempDir("koe-rel-r1-");
    try {
      const outDir = path.join(sandbox, "release");
      const externalDir = path.join(sandbox, "outside");
      fs.mkdirSync(externalDir, { recursive: true });
      const { runNsh, buildWebFn } = createFakeBuilderDeps();

      buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      // 1. Move web/ outside release root and replace with a symlink pointing outside.
      const movedWeb = path.join(externalDir, "web");
      fs.renameSync(path.join(outDir, "web"), movedWeb);
      fs.symlinkSync(movedWeb, path.join(outDir, "web"));

      const resWebSym = verifyRelease(outDir, {
        target: "all",
        execCmd: createMockExecCmd(),
        aapt2Bin: "/mock/aapt2",
      });
      assert.equal(resWebSym.ok, false);
      assert.equal(resWebSym.summary.manifestVerified, false);
      assert.ok(
        resWebSym.errors.some(
          (e) => e.includes("[web]") && e.includes("symlink"),
        ),
        `Expected [web] intermediate symlink error, got: ${resWebSym.errors.join("; ")}`,
      );
      assert.ok(
        resWebSym.errors.some(
          (e) => e.includes("[manifest]") && e.includes("INTERMEDIATE_SYMLINK"),
        ),
        `Expected [manifest] INTERMEDIATE_SYMLINK error, got: ${resWebSym.errors.join("; ")}`,
      );

      // Restore web/, then move android/ outside and replace with a symlink pointing outside.
      fs.unlinkSync(path.join(outDir, "web"));
      fs.renameSync(movedWeb, path.join(outDir, "web"));

      const movedAndroid = path.join(externalDir, "android");
      fs.renameSync(path.join(outDir, "android"), movedAndroid);
      fs.symlinkSync(movedAndroid, path.join(outDir, "android"));

      let aapt2Invoked = false;
      const trackingExec = (cmd, args) => {
        if (cmd.endsWith("aapt2")) {
          aapt2Invoked = true;
        }
        return createMockExecCmd()(cmd, args);
      };

      const resAndroidSym = verifyRelease(outDir, {
        target: "all",
        execCmd: trackingExec,
        aapt2Bin: "/mock/aapt2",
      });
      assert.equal(resAndroidSym.ok, false);
      assert.equal(
        aapt2Invoked,
        false,
        "aapt2 must not be invoked when intermediate android/ directory is a symlink",
      );
      assert.ok(
        resAndroidSym.errors.some(
          (e) => e.includes("[android]") && e.includes("symlink"),
        ),
      );
      assert.ok(
        resAndroidSym.errors.some(
          (e) => e.includes("[manifest]") && e.includes("INTERMEDIATE_SYMLINK"),
        ),
      );

      // Incremental build of macos must also reject external symlink on untouched android/.
      assert.throws(
        () =>
          buildRelease({
            target: "macos",
            outDir,
            runNsh,
            buildWebFn,
            quiet: true,
          }),
        /symlink/i,
      );

      // Restore android/, then place an escaping symlink inside web/koe/ -> rejected by digest.
      fs.unlinkSync(path.join(outDir, "android"));
      fs.renameSync(movedAndroid, path.join(outDir, "android"));
      const outsideSecret = path.join(externalDir, "secret.txt");
      fs.writeFileSync(outsideSecret, "secret", "utf8");
      fs.symlinkSync(
        path.relative(path.join(outDir, "web", "koe"), outsideSecret),
        path.join(outDir, "web", "koe", "escape.txt"),
      );
      assert.throws(
        () =>
          computeArtifactDigest(path.join(outDir, "web", "koe"), {
            rootDir: outDir,
          }),
        /escapes artifact root/i,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("R2 regression: single-target incremental build refuses to bless tampered untouched artifacts and preserves original dir/manifest", () => {
    const sandbox = makeTempDir("koe-rel-r2-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();

      // 1. Initial full build succeeds.
      buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
      const originalManifestText = fs.readFileSync(manifestPath, "utf8");
      const originalManifest = JSON.parse(originalManifestText);
      const webIndexPath = path.join(outDir, "web", "koe", "index.html");
      const originalWebHtml = fs.readFileSync(webIndexPath, "utf8");

      // 2. Clean single-target rebuild (untampered) succeeds and preserves original macos/android entries verbatim.
      const cleanInc = buildRelease({
        target: "web",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });
      assert.deepEqual(
        cleanInc.manifest.artifacts.macos,
        originalManifest.artifacts.macos,
      );
      assert.deepEqual(
        cleanInc.manifest.artifacts.android,
        originalManifest.artifacts.android,
      );
      assert.equal(
        verifyRelease(outDir, {
          target: "all",
          execCmd: createMockExecCmd(),
          aapt2Bin: "/mock/aapt2",
        }).ok,
        true,
      );

      // 3. Tamper android/koe.apk, then attempt `--target web` incremental build -> MUST fail!
      const manifestBeforeTamper = fs.readFileSync(manifestPath, "utf8");
      fs.appendFileSync(path.join(outDir, "android", "koe.apk"), "TAMPERED");

      let webBuilderCalled = false;
      assert.throws(
        () =>
          buildRelease({
            target: "web",
            outDir,
            runNsh,
            buildWebFn: (opts) => {
              webBuilderCalled = true;
              return buildWebFn(opts);
            },
            quiet: true,
          }),
        /untouched target "android".*no longer matches release-manifest\.json/i,
      );

      // Fast-fail prevented web rebuild, and original manifest + web dir stayed untouched.
      assert.equal(webBuilderCalled, false);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), manifestBeforeTamper);
      assert.equal(fs.readFileSync(webIndexPath, "utf8"), originalWebHtml);

      // Verifier still catches the tampered APK.
      const verifyAfter = verifyRelease(outDir, {
        target: "all",
        execCmd: createMockExecCmd(),
        aapt2Bin: "/mock/aapt2",
      });
      assert.equal(verifyAfter.ok, false);
      assert.ok(
        verifyAfter.errors.some((e) => e.includes("artifacts.android.sha256")),
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("R3 regression: multi-target publish rolls back ALL targets + manifest on 2nd-target EACCES and on manifest write failure", () => {
    const sandbox = makeTempDir("koe-rel-r3-");
    try {
      const outDir = path.join(sandbox, "release");

      const makeVersionedDeps = (tag) => ({
        runNsh: (args) => {
          const rawOut = args[args.indexOf("--out") + 1];
          const target = args[args.indexOf("--target") + 1];
          if (target === "macos") {
            const appPath = path.join(rawOut, `${NSH_CONFIG.name}.app`);
            createFakeMacosApp(appPath);
            fs.writeFileSync(
              path.join(appPath, "Contents", "Resources-tag.txt"),
              `macos-${tag}`,
              "utf8",
            );
          } else if (target === "android") {
            fs.writeFileSync(
              path.join(rawOut, `${NSH_CONFIG.name}.apk`),
              Buffer.from(`PK\x03\x04apk-${tag}`),
            );
          }
        },
        buildWebFn: ({ outDir: webOut }) => {
          const siteDir = path.join(webOut, NSH_CONFIG.name);
          createMinimalValidWebSite(siteDir);
          fs.writeFileSync(
            path.join(siteDir, "nsh-prefetch.0123456789.js"),
            `export const tag = "${tag}";\n`,
            "utf8",
          );
          return { outDir: webOut, siteDir, hostModule: "./host.0123456789.js" };
        },
      });

      // Build v1 baseline.
      buildRelease({
        target: "all",
        outDir,
        ...makeVersionedDeps("v1"),
        quiet: true,
      });

      const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
      const markerPath = path.join(outDir, MANAGED_RELEASE_MARKER_FILE);
      const macTagPath = path.join(
        outDir,
        "macos",
        "koe.app",
        "Contents",
        "Resources-tag.txt",
      );
      const apkPath = path.join(outDir, "android", "koe.apk");
      const webTagPath = path.join(
        outDir,
        "web",
        "koe",
        "nsh-prefetch.0123456789.js",
      );

      const v1Manifest = fs.readFileSync(manifestPath, "utf8");
      const v1Marker = fs.readFileSync(markerPath, "utf8");
      const v1Apk = fs.readFileSync(apkPath);

      // Case 1: Inject EACCES on Android ready -> target swap (AFTER macOS was already swapped).
      const androidTargetDir = path.join(outDir, "android");
      const failOnAndroidSwapFs = {
        ...fs,
        renameSync(src, dst) {
          if (
            dst === androidTargetDir &&
            path.basename(src).startsWith(".koe-release-ready-android-")
          ) {
            const err = new Error("Simulated EACCES on android swap");
            err.code = "EACCES";
            throw err;
          }
          return fs.renameSync(src, dst);
        },
      };

      assert.throws(
        () =>
          buildRelease({
            target: "all",
            outDir,
            ...makeVersionedDeps("v2-fail-android"),
            fsOps: failOnAndroidSwapFs,
            quiet: true,
          }),
        /Simulated EACCES on android swap/,
      );

      // macOS, Android, Web, root marker, and manifest MUST ALL be rolled back to v1!
      assert.equal(fs.readFileSync(macTagPath, "utf8"), "macos-v1");
      assert.deepEqual(fs.readFileSync(apkPath), v1Apk);
      assert.equal(
        fs.readFileSync(webTagPath, "utf8"),
        'export const tag = "v1";\n',
      );
      assert.equal(fs.readFileSync(markerPath, "utf8"), v1Marker);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), v1Manifest);
      assert.deepEqual(
        fs.readdirSync(outDir).filter((n) => n.startsWith(".koe-release-ready") || n.startsWith(".koe-release-backup")),
        [],
      );
      assert.equal(
        verifyRelease(outDir, {
          target: "all",
          execCmd: createMockExecCmd(),
          aapt2Bin: "/mock/aapt2",
        }).ok,
        true,
      );

      // Case 2: Inject failure when writing `release-manifest.json` (AFTER all 3 targets + root marker swapped).
      const failOnManifestWriteFs = {
        ...fs,
        writeFileSync(filePath, data, opts) {
          if (String(filePath).includes(RELEASE_MANIFEST_FILE)) {
            const err = new Error("Simulated ENOSPC writing release-manifest.json");
            err.code = "ENOSPC";
            throw err;
          }
          return fs.writeFileSync(filePath, data, opts);
        },
      };

      assert.throws(
        () =>
          buildRelease({
            target: "all",
            outDir,
            ...makeVersionedDeps("v2-fail-manifest"),
            fsOps: failOnManifestWriteFs,
            quiet: true,
          }),
        /Simulated ENOSPC writing release-manifest\.json/,
      );

      // All 3 targets + root marker + manifest MUST ALL be rolled back to v1!
      assert.equal(fs.readFileSync(macTagPath, "utf8"), "macos-v1");
      assert.deepEqual(fs.readFileSync(apkPath), v1Apk);
      assert.equal(
        fs.readFileSync(webTagPath, "utf8"),
        'export const tag = "v1";\n',
      );
      assert.equal(fs.readFileSync(markerPath, "utf8"), v1Marker);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), v1Manifest);
      assert.deepEqual(
        fs.readdirSync(outDir).filter((n) => n.includes(".tmp-") || n.includes(".bak-") || n.startsWith(".koe-release-ready") || n.startsWith(".koe-release-backup")),
        [],
      );
      assert.equal(
        verifyRelease(outDir, {
          target: "all",
          execCmd: createMockExecCmd(),
          aapt2Bin: "/mock/aapt2",
        }).ok,
        true,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("R4 regression: rejects manifest targets:[], unknown target keys, and non-canonical paths like web/../web/koe", () => {
    const sandbox = makeTempDir("koe-rel-r4-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();
      buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
      const original = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

      // 1. Empty targets: [] while retaining all 3 artifacts -> rejected!
      const emptyTargets = structuredClone(original);
      emptyTargets.targets = [];
      fs.writeFileSync(manifestPath, JSON.stringify(emptyTargets, null, 2), "utf8");
      const resEmpty = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resEmpty.ok, false);
      assert.ok(
        resEmpty.errors.some((e) => e.includes("non-empty array")),
        `Expected targets non-empty error, got: ${resEmpty.errors.join("; ")}`,
      );

      // 2. Unknown target key in artifacts (and targets) -> rejected!
      const unknownTarget = structuredClone(original);
      unknownTarget.targets = ["macos", "android", "web", "ios"];
      unknownTarget.artifacts.ios = structuredClone(original.artifacts.macos);
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(unknownTarget, null, 2),
        "utf8",
      );
      const resUnknown = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resUnknown.ok, false);
      assert.ok(
        resUnknown.errors.some((e) => e.includes("unknown target key")),
      );

      // 3. Non-canonical relative path `web/../web/koe` -> rejected!
      const nonCanonical = structuredClone(original);
      nonCanonical.artifacts.web.path = "web/../web/koe";
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(nonCanonical, null, 2),
        "utf8",
      );
      const resNonCanon = verifyReleaseManifest(outDir, {
        targets: ["macos", "android", "web"],
        nshConfig: NSH_CONFIG,
      });
      assert.equal(resNonCanon.ok, false);
      assert.ok(
        resNonCanon.errors.some((e) =>
          e.includes("canonical relative POSIX path"),
        ),
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("R5 regression: rejects macOS Info.plist non-object roots (string, null) and non-string CFBundleVersion like ['1']", () => {
    const sandbox = makeTempDir("koe-rel-r5-");
    try {
      const outDir = path.join(sandbox, "release");
      const { runNsh, buildWebFn } = createFakeBuilderDeps();
      buildRelease({
        target: "macos",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      // 1. plutil returns a JSON string root.
      const resStr = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd({ plist: "not-an-object" }),
      });
      assert.equal(resStr.ok, false);
      assert.ok(
        resStr.errors.some((e) => e.includes("Info.plist root must be a JSON object")),
      );

      // 2. plutil returns JSON null root.
      const resNull = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd({ plist: null }),
      });
      assert.equal(resNull.ok, false);
      assert.ok(
        resNull.errors.some((e) => e.includes("Info.plist root must be a JSON object")),
      );

      // 3. CFBundleVersion is array ["1"] instead of string "1".
      const resArrVer = verifyMacosRelease(outDir, {
        nshConfig: NSH_CONFIG,
        execCmd: createMockExecCmd({
          plist: { ...VALID_PLIST, CFBundleVersion: ["1"] },
        }),
      });
      assert.equal(resArrVer.ok, false);
      assert.ok(
        resArrVer.errors.some((e) => e.includes("CFBundleVersion must be a string")),
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("Round 2 Review Regressions (R1 & R2)", () => {
  it("R1 Round 2: scans artifact tree BEFORE verifyWebDir, plutil, and codesign (zero external reads / zero tool calls)", () => {
    const sandbox = makeTempDir("koe-rel-r1-round2-");
    try {
      const outDir = path.join(sandbox, "release");
      const externalDir = path.join(sandbox, "external");
      fs.mkdirSync(externalDir, { recursive: true });
      const { runNsh, buildWebFn } = createFakeBuilderDeps();

      buildRelease({
        target: "all",
        outDir,
        runNsh,
        buildWebFn,
        quiet: true,
      });

      // 1. Replace web/koe/index.html with a relative symlink pointing outside release root.
      const outsideHtml = path.join(externalDir, "outside-index.html");
      fs.writeFileSync(outsideHtml, "<!doctype html><title>outside</title>", "utf8");
      const webIndexPath = path.join(outDir, "web", "koe", "index.html");
      const originalIndexBuf = fs.readFileSync(webIndexPath);
      fs.unlinkSync(webIndexPath);
      fs.symlinkSync(
        path.relative(path.dirname(webIndexPath), outsideHtml),
        webIndexPath,
      );

      let verifyWebDirCalls = 0;
      const resWeb = verifyRelease(outDir, {
        target: "web",
        execCmd: createMockExecCmd(),
        aapt2Bin: "/mock/aapt2",
        verifyWebDirFn: () => {
          verifyWebDirCalls += 1;
          return { ok: true, errors: [], summary: {} };
        },
      });
      assert.equal(resWeb.ok, false);
      assert.equal(
        verifyWebDirCalls,
        0,
        "verifyWebDir must never be invoked when web/koe/index.html is an escaping symlink",
      );
      assert.ok(
        resWeb.errors.some(
          (e) => e.includes("[web]") && e.includes("escapes artifact root"),
        ),
        `Expected [web] escaping symlink error, got: ${resWeb.errors.join("; ")}`,
      );

      // Restore web/koe/index.html.
      fs.unlinkSync(webIndexPath);
      fs.writeFileSync(webIndexPath, originalIndexBuf);

      // 2. Place an escaping relative symlink inside macos/koe.app -> plutil & codesign MUST NOT run!
      const outsideSecret = path.join(externalDir, "secret.txt");
      fs.writeFileSync(outsideSecret, "top-secret", "utf8");
      const macContents = path.join(outDir, "macos", "koe.app", "Contents");
      const macEscapeLink = path.join(macContents, "escape.txt");
      fs.symlinkSync(
        path.relative(macContents, outsideSecret),
        macEscapeLink,
      );

      let plutilCalls = 0;
      let codesignCalls = 0;
      const countingExec = (cmd, args) => {
        if (cmd === "plutil") plutilCalls += 1;
        if (cmd === "codesign") codesignCalls += 1;
        return createMockExecCmd()(cmd, args);
      };

      const resMac = verifyRelease(outDir, {
        target: "macos",
        execCmd: countingExec,
      });
      assert.equal(resMac.ok, false);
      assert.equal(
        plutilCalls,
        0,
        "plutil must not be invoked when macOS .app contains an escaping symlink",
      );
      assert.equal(
        codesignCalls,
        0,
        "codesign must not be invoked when macOS .app contains an escaping symlink",
      );
      assert.ok(
        resMac.errors.some(
          (e) => e.includes("[macos]") && e.includes("escapes artifact root"),
        ),
        `Expected [macos] escaping symlink error, got: ${resMac.errors.join("; ")}`,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("R2 Round 2: rejects broken targets<->artifacts parity, mid-build manifest deletion, and mid-build APK+manifest tampering", () => {
    const sandbox = makeTempDir("koe-rel-r2-round2-");
    try {
      const { runNsh, buildWebFn } = createFakeBuilderDeps();

      // Positive baseline: fresh directory with no existing manifest succeeds cleanly.
      const freshOut = path.join(sandbox, "fresh-release");
      const freshBuilt = buildRelease({
        target: "all",
        outDir: freshOut,
        runNsh,
        buildWebFn,
        quiet: true,
      });
      assert.deepEqual(freshBuilt.targets, ["macos", "android", "web"]);
      assert.equal(
        verifyRelease(freshOut, {
          target: "all",
          execCmd: createMockExecCmd(),
          aapt2Bin: "/mock/aapt2",
        }).ok,
        true,
      );

      // Scenario 1: 3-target manifest keeps `targets` (3 entries) but drops `artifacts.macos` & `artifacts.android`.
      {
        const outDir = path.join(sandbox, "case-1-broken-parity");
        buildRelease({ target: "all", outDir, runNsh, buildWebFn, quiet: true });

        const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
        const broken = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        delete broken.artifacts.macos;
        delete broken.artifacts.android;
        const brokenText = `${JSON.stringify(broken, null, 2)}\n`;
        fs.writeFileSync(manifestPath, brokenText, "utf8");

        const webIndexPath = path.join(outDir, "web", "koe", "index.html");
        const origWebHtml = fs.readFileSync(webIndexPath, "utf8");

        assert.throws(
          () =>
            buildRelease({
              target: "web",
              outDir,
              runNsh,
              buildWebFn,
              quiet: true,
            }),
          /missing from artifacts/i,
        );
        // Must not overwrite broken manifest into a web-only manifest.
        assert.equal(fs.readFileSync(manifestPath, "utf8"), brokenText);
        assert.equal(fs.readFileSync(webIndexPath, "utf8"), origWebHtml);
      }

      // Scenario 2: During Web staging, attacker modifies APK and deletes release-manifest.json.
      {
        const outDir = path.join(sandbox, "case-2-midbuild-delete");
        buildRelease({ target: "all", outDir, runNsh, buildWebFn, quiet: true });

        const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
        const webPrefetchPath = path.join(
          outDir,
          "web",
          "koe",
          "nsh-prefetch.0123456789.js",
        );
        const origPrefetch = fs.readFileSync(webPrefetchPath, "utf8");

        assert.throws(
          () =>
            buildRelease({
              target: "web",
              outDir,
              runNsh,
              buildWebFn: (opts) => {
                const built = buildWebFn(opts);
                fs.writeFileSync(
                  path.join(built.siteDir, "nsh-prefetch.0123456789.js"),
                  'export const tag = "new-web";\n',
                  "utf8",
                );
                // Tamper APK + delete original manifest mid-build!
                fs.appendFileSync(path.join(outDir, "android", "koe.apk"), "EVIL");
                fs.unlinkSync(manifestPath);
                return built;
              },
              quiet: true,
            }),
          /disappeared or became invalid/i,
        );

        assert.equal(fs.readFileSync(webPrefetchPath, "utf8"), origPrefetch);
        assert.equal(fs.existsSync(manifestPath), false);
        assert.deepEqual(
          fs
            .readdirSync(outDir)
            .filter((n) => n.startsWith(".koe-release-ready") || n.startsWith(".koe-release-backup")),
          [],
        );
      }

      // Scenario 3: During Web staging, attacker modifies APK AND rewrites release-manifest.json with the new APK digest.
      {
        const outDir = path.join(sandbox, "case-3-midbuild-rewrite");
        buildRelease({ target: "all", outDir, runNsh, buildWebFn, quiet: true });

        const manifestPath = path.join(outDir, RELEASE_MANIFEST_FILE);
        const webPrefetchPath = path.join(
          outDir,
          "web",
          "koe",
          "nsh-prefetch.0123456789.js",
        );
        const origPrefetch = fs.readFileSync(webPrefetchPath, "utf8");

        assert.throws(
          () =>
            buildRelease({
              target: "web",
              outDir,
              runNsh,
              buildWebFn: (opts) => {
                const built = buildWebFn(opts);
                fs.writeFileSync(
                  path.join(built.siteDir, "nsh-prefetch.0123456789.js"),
                  'export const tag = "new-web";\n',
                  "utf8",
                );
                // Tamper APK AND rewrite release-manifest.json with the tampered APK's new digest!
                const apkPath = path.join(outDir, "android", "koe.apk");
                fs.appendFileSync(apkPath, "EVIL_REWRITTEN");
                const newDigest = computeArtifactDigest(apkPath);
                const rewritten = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
                rewritten.artifacts.android.sizeBytes = newDigest.sizeBytes;
                rewritten.artifacts.android.sha256 = newDigest.sha256;
                fs.writeFileSync(
                  manifestPath,
                  `${JSON.stringify(rewritten, null, 2)}\n`,
                  "utf8",
                );
                return built;
              },
              quiet: true,
            }),
          /was modified during publish preparation/i,
        );

        // Must refuse to publish new web build or accept tampered manifest.
        assert.equal(fs.readFileSync(webPrefetchPath, "utf8"), origPrefetch);
        assert.deepEqual(
          fs
            .readdirSync(outDir)
            .filter((n) => n.startsWith(".koe-release-ready") || n.startsWith(".koe-release-backup")),
          [],
        );
      }

      // Scenario 4: Fresh build where an external release-manifest.json appears mid-build -> rejected!
      {
        const outDir = path.join(sandbox, "case-4-appeared-midbuild");
        assert.throws(
          () =>
            buildRelease({
              target: "web",
              outDir,
              runNsh,
              buildWebFn: (opts) => {
                const built = buildWebFn(opts);
                fs.mkdirSync(outDir, { recursive: true });
                fs.writeFileSync(
                  path.join(outDir, MANAGED_RELEASE_MARKER_FILE),
                  createManagedMarkerContent({
                    scope: "root",
                    appId: KOE_APP_ID,
                    version: NSH_CONFIG.version,
                    build: NSH_CONFIG.build,
                  }),
                  "utf8",
                );
                fs.writeFileSync(
                  path.join(outDir, RELEASE_MANIFEST_FILE),
                  "{}\n",
                  "utf8",
                );
                return built;
              },
              quiet: true,
            }),
          /appeared unexpectedly/i,
        );
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
