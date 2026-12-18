import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_MEDIA_TITLE,
  EN_MEDIA_TITLE,
  JA_MEDIA_TITLE,
  createHost,
  inferTrackMetadata,
  installMediaSessionBridge,
} from "../../web/media-session.js";
import { REPO_ROOT, buildWeb, enhanceIndexHtml } from "./build-web.mjs";
import {
  parseHeadersFile,
  validateHeaders,
  validateManifest,
  verifyWebDir,
} from "./verify-web.mjs";

function createFakeAudio(src = "", duration = 30) {
  const listeners = new Map();
  let playCalls = 0;
  let pauseCalls = 0;

  const audio = {
    tagName: "AUDIO",
    src,
    currentSrc: src,
    currentTime: 0,
    duration,
    playbackRate: 1,
    paused: true,
    ended: false,
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn({ type, target: audio });
      }
    },
    play() {
      playCalls += 1;
      audio.paused = false;
      audio.ended = false;
      audio.dispatch("play");
      audio.dispatch("playing");
      return Promise.resolve();
    },
    pause() {
      pauseCalls += 1;
      audio.paused = true;
      audio.dispatch("pause");
    },
    getCounts() {
      return { playCalls, pauseCalls };
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return audio;
}

function createFakeMediaSession({ unsupportedActions = [] } = {}) {
  const handlers = new Map();
  const unsupported = new Set(unsupportedActions);
  const positionStates = [];

  const mediaSession = {
    metadata: null,
    playbackState: "none",
    setActionHandler(action, handler) {
      if (unsupported.has(action)) {
        throw new TypeError(`Action "${action}" is not supported`);
      }
      if (handler === null) {
        handlers.delete(action);
      } else {
        handlers.set(action, handler);
      }
    },
    setPositionState(state) {
      positionStates.push({ ...state });
    },
    trigger(action, details) {
      const handler = handlers.get(action);
      assert.ok(handler, `Expected handler for action "${action}"`);
      return handler(details);
    },
    get handlers() {
      return handlers;
    },
    get positionStates() {
      return positionStates;
    },
  };

  return mediaSession;
}

class FakeMediaMetadata {
  constructor(init) {
    Object.assign(this, init);
  }
}

describe("_headers parser & strict CSP / cache policy validation", () => {
  const realHeaders = fs.readFileSync(
    path.join(REPO_ROOT, "web", "_headers"),
    "utf8",
  );

  it("accepts the repository web/_headers file", () => {
    const res = validateHeaders(realHeaders);
    assert.equal(res.ok, true, `Unexpected errors: ${res.errors.join("; ")}`);
  });

  it("rejects CSP missing 'wasm-unsafe-eval'", () => {
    const broken = realHeaders.replace(" 'wasm-unsafe-eval'", "");
    const res = validateHeaders(broken);
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("wasm-unsafe-eval")),
      `Expected wasm-unsafe-eval error, got: ${res.errors.join("; ")}`,
    );
  });

  it("rejects CSP containing 'unsafe-eval'", () => {
    const broken = realHeaders.replace(
      "'wasm-unsafe-eval'",
      "'wasm-unsafe-eval' 'unsafe-eval'",
    );
    const res = validateHeaders(broken);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("unsafe-eval")));
  });

  it("rejects CSP containing wildcard *", () => {
    const broken = realHeaders.replace(
      "https://koe-cdn.eruoo.dev",
      "https://koe-cdn.eruoo.dev *",
    );
    const res = validateHeaders(broken);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("wildcard")));
  });

  it("rejects unauthorized connect-src domains or http:// scheme", () => {
    const badDomain = realHeaders.replace(
      "https://koe-cdn.eruoo.dev;",
      "https://koe-cdn.eruoo.dev https://evil.example.com;",
    );
    const res1 = validateHeaders(badDomain);
    assert.equal(res1.ok, false);
    assert.ok(res1.errors.some((e) => e.includes("evil.example.com")));

    const badScheme = realHeaders.replace(
      "https://koe-api.eruoo.dev",
      "http://koe-api.eruoo.dev",
    );
    const res2 = validateHeaders(badScheme);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes("connect-src")));
  });

  it("rejects marking HTML or unhashed scripts as immutable", () => {
    const immutableHtml = realHeaders.replace(
      "/index.html\n  Cache-Control: public, max-age=0, must-revalidate",
      "/index.html\n  Cache-Control: public, max-age=31536000, immutable",
    );
    const res1 = validateHeaders(immutableHtml);
    assert.equal(res1.ok, false);
    assert.ok(
      res1.errors.some(
        (e) => e.includes("/index.html") && e.includes("immutable"),
      ),
    );

    const broadJsImmutable = `${realHeaders}\n/*.js\n  Cache-Control: public, max-age=31536000, immutable\n`;
    const res2 = validateHeaders(broadJsImmutable);
    assert.equal(res2.ok, false);
    assert.ok(
      res2.errors.some(
        (e) => e.includes("/media-session.js") && e.includes("immutable"),
      ),
    );
  });

  it("rejects missing nosniff or frame-ancestors 'none' and malformed syntax", () => {
    const noNosniff = realHeaders.replace("  X-Content-Type-Options: nosniff\n", "");
    assert.equal(validateHeaders(noNosniff).ok, false);

    const noFrameAncestors = realHeaders.replace("; frame-ancestors 'none'", "");
    assert.equal(validateHeaders(noFrameAncestors).ok, false);

    const parsed = parseHeadersFile("  Orphan: value\n/ok\n  MalformedLine\n");
    assert.equal(parsed.errors.length, 3);
  });
});

describe("manifest.webmanifest validation", () => {
  const realManifest = fs.readFileSync(
    path.join(REPO_ROOT, "web", "manifest.webmanifest"),
    "utf8",
  );

  it("accepts the repository web/manifest.webmanifest", () => {
    const res = validateManifest(realManifest);
    assert.equal(res.ok, true, `Unexpected errors: ${res.errors.join("; ")}`);
    assert.equal(res.manifest.display, "standalone");
    assert.equal(res.manifest.theme_color, "#F8F8F7");
    assert.equal(res.manifest.background_color, "#F8F8F7");
  });

  it("rejects invalid JSON, non-standalone display, and external icon URLs", () => {
    assert.equal(validateManifest("{not-json").ok, false);
    assert.equal(
      validateManifest(
        JSON.stringify({
          name: "koe",
          short_name: "koe",
          display: "browser",
          start_url: "./",
          theme_color: "#F8F8F7",
          background_color: "#F8F8F7",
        }),
      ).ok,
      false,
    );
    assert.equal(
      validateManifest(
        JSON.stringify({
          name: "koe",
          short_name: "koe",
          display: "standalone",
          start_url: "./",
          theme_color: "#F8F8F7",
          background_color: "#F8F8F7",
          icons: [{ src: "https://cdn.example.com/icon.png" }],
        }),
      ).ok,
      false,
    );
  });
});

describe("web/media-session.js bridge", () => {
  it("infers EN / JA / default metadata without external artwork", () => {
    const enMeta = inferTrackMetadata("https://koe-cdn.eruoo.dev/en/seg-01.m4a");
    assert.equal(enMeta.title, EN_MEDIA_TITLE);
    assert.equal(enMeta.album, "EN 英语");
    assert.equal(enMeta.artwork, undefined);

    const jaMeta = inferTrackMetadata("asset:/audio/ja/kana/a.m4a");
    assert.equal(jaMeta.title, JA_MEDIA_TITLE);
    assert.equal(jaMeta.album, "JA 日语");

    const defaultMeta = inferTrackMetadata("blob:local-preview");
    assert.equal(defaultMeta.title, DEFAULT_MEDIA_TITLE);

    const stripped = inferTrackMetadata("https://koe-cdn.eruoo.dev/en/s1.m4a", {
      title: "Custom Segment",
      artwork: [
        { src: "https://evil.example.com/cover.png" },
        { src: "./local-cover.png" },
      ],
    });
    assert.equal(stripped.title, "Custom Segment");
    assert.deepEqual(stripped.artwork, [{ src: "./local-cover.png" }]);
  });

  it("hooks NSH player.playerElement, syncs metadata/playbackState, and handles all lock-screen actions", () => {
    const mediaSession = createFakeMediaSession();
    const audio = createFakeAudio("https://koe-cdn.eruoo.dev/en/seg-02.m4a", 25);

    const fakeNshPlayer = {
      playerElement(entry) {
        entry.el = audio;
        return audio;
      },
    };

    const host = createHost(fakeNshPlayer, {
      navigator: { mediaSession },
      document: undefined,
      MediaMetadata: FakeMediaMetadata,
      disablePrototypeWrap: true,
    });

    assert.equal(typeof host.call, "function");
    assert.deepEqual(
      [...mediaSession.handlers.keys()].sort(),
      ["pause", "play", "seekbackward", "seekforward", "stop"],
    );

    // Trigger NSH's playerElement creation and start playback.
    const created = fakeNshPlayer.playerElement({
      src: "https://koe-cdn.eruoo.dev/en/seg-02.m4a",
    });
    assert.equal(created, audio);

    audio.currentTime = 10;
    audio.playbackRate = 0.85;
    audio.play();

    assert.equal(mediaSession.playbackState, "playing");
    assert.equal(mediaSession.metadata instanceof FakeMediaMetadata, true);
    assert.equal(mediaSession.metadata.title, EN_MEDIA_TITLE);
    assert.equal(mediaSession.positionStates.at(-1).duration, 25);
    assert.equal(mediaSession.positionStates.at(-1).playbackRate, 0.85);
    assert.equal(mediaSession.positionStates.at(-1).position, 10);

    // seekbackward defaults to -3s
    mediaSession.trigger("seekbackward");
    assert.equal(audio.currentTime, 7);

    // seekbackward clamps strictly >= 0
    audio.currentTime = 1.2;
    mediaSession.trigger("seekbackward");
    assert.equal(audio.currentTime, 0);

    // seekbackward respects explicit seekOffset
    audio.currentTime = 8;
    mediaSession.trigger("seekbackward", { seekOffset: 5 });
    assert.equal(audio.currentTime, 3);

    // seekforward defaults to +3s and clamps <= duration
    mediaSession.trigger("seekforward");
    assert.equal(audio.currentTime, 6);
    audio.currentTime = 24;
    mediaSession.trigger("seekforward", { seekOffset: 5 });
    assert.equal(audio.currentTime, 25);

    // pause & play actions
    mediaSession.trigger("pause");
    assert.equal(audio.paused, true);
    assert.equal(mediaSession.playbackState, "paused");

    mediaSession.trigger("play");
    assert.equal(audio.paused, false);
    assert.equal(mediaSession.playbackState, "playing");

    // Host call updates metadata override
    assert.equal(
      host.call("mediaSession.setMetadata", { title: "koe · 英语盲听 · #2" }),
      true,
    );
    assert.equal(mediaSession.metadata.title, "koe · 英语盲听 · #2");
    assert.equal(host.call("unknown.op", {}), null);

    // stop action pauses, resets currentTime to 0, sets playbackState to none
    audio.currentTime = 12;
    mediaSession.trigger("stop");
    assert.equal(audio.paused, true);
    assert.equal(audio.currentTime, 0);
    assert.equal(mediaSession.playbackState, "none");

    // Dispose removes listeners, clears action handlers, and restores playerElement
    host.dispose();
    assert.equal(mediaSession.handlers.size, 0);
    assert.equal(audio.listenerCount("play"), 0);
    assert.notEqual(
      fakeNshPlayer.playerElement.name,
      "koeMediaSessionPlayerElement",
    );
  });

  it("degrades gracefully without navigator.mediaSession, MediaMetadata, or unsupported actions", () => {
    // 1. Headless QuickJS / Node: no navigator, no document, no MediaMetadata
    assert.doesNotThrow(() => {
      const host = createHost(
        {},
        {
          navigator: undefined,
          document: undefined,
          MediaMetadata: undefined,
          disablePrototypeWrap: true,
        },
      );
      assert.equal(host.call("mediaSession.clear"), true);
      host.dispose();
    });

    // 2. Partial Safari MediaSession: no MediaMetadata + throws on "stop"
    const partialSession = createFakeMediaSession({
      unsupportedActions: ["stop"],
    });
    const audio = createFakeAudio("asset:/audio/ja/kana/ka.m4a", 1.5);
    const bridge = installMediaSessionBridge({
      navigator: { mediaSession: partialSession },
      document: undefined,
      MediaMetadata: undefined,
    });
    assert.equal(bridge.supported, true);
    assert.deepEqual(
      bridge.registeredActions.sort(),
      ["pause", "play", "seekbackward", "seekforward"],
    );

    bridge.bindAudioElement(audio);
    audio.play();
    assert.equal(partialSession.playbackState, "playing");
    assert.equal(partialSession.metadata.title, JA_MEDIA_TITLE);

    audio.ended = true;
    audio.dispatch("ended");
    assert.equal(partialSession.playbackState, "none");
    bridge.dispose();
  });
});

describe("build-web.mjs & verify-web.mjs end-to-end", () => {
  it("enhanceIndexHtml is strictly idempotent", () => {
    const sample = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="connect-src 'self' http://koe-api.eruoo.dev:* https://koe-api.eruoo.dev:*">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">
<link rel="manifest" href="manifest.webmanifest">
</head>
<body></body>
</html>`;
    const once = enhanceIndexHtml(sample);
    const twice = enhanceIndexHtml(once);
    assert.equal(twice, once);
    assert.match(once, /apple-mobile-web-app-capable" content="yes"/);
    assert.match(once, /theme-color" content="#F8F8F7"/);
    assert.match(once, /theme-color" content="#131318"/);
    assert.match(once, /href="\.\/manifest\.webmanifest"/);
    assert.doesNotMatch(once, /http:\/\/koe-api/);
  });

  it("builds koe Web PWA into a temp directory, verifies clean pass, detects tampering, and cleans up", () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "koe-web-e2e-"));
    try {
      const built = buildWeb({ outDir: tmpOut, quiet: true });
      assert.equal(built.siteDir, path.join(tmpOut, "koe"));
      assert.match(built.hostModule, /^\.\/host\.[0-9a-f]{8,16}\.js$/i);

      const verified = verifyWebDir(built.siteDir);
      assert.equal(
        verified.ok,
        true,
        `Expected clean verification, got errors:\n${verified.errors.join("\n")}`,
      );
      assert.ok(verified.summary.hashedAssetCount >= 8);

      // Tampering check: injecting an inline executable script must be rejected
      const indexPath = path.join(built.siteDir, "index.html");
      const originalIndex = fs.readFileSync(indexPath, "utf8");
      fs.writeFileSync(
        indexPath,
        originalIndex.replace("</body>", "<script>alert(1)</script></body>"),
        "utf8",
      );
      const tampered = verifyWebDir(built.siteDir);
      assert.equal(tampered.ok, false);
      assert.ok(
        tampered.errors.some((e) => e.includes("executable inline <script")),
      );
      assert.ok(
        tampered.errors.some((e) => e.includes("index.html.gz is out of sync")),
      );
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
