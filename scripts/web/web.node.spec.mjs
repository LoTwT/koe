import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";

import {
  DEFAULT_MEDIA_TITLE,
  EN_MEDIA_TITLE,
  JA_MEDIA_TITLE,
  createHost,
  inferTrackMetadata,
  installMediaSessionBridge,
} from "../../web/media-session.js";
import {
  KOE_APP_ID,
  MANAGED_BUILD_MARKER_FILE,
  MANAGED_BUILD_MARKER_OWNER,
  REPO_ROOT,
  buildWeb,
  enhanceIndexHtml,
  parseArgs,
  publishStagedSite,
  validateOutDir,
} from "./build-web.mjs";
import {
  compilePagesPattern,
  extractRelativeModuleSpecifiers,
  parseHeadersFile,
  validateHeaders,
  validateManifest,
  verifyModuleDependencyGraph,
  verifyWebDir,
} from "./verify-web.mjs";

function createFakeAudio(src = "", duration = 30, options = {}) {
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
      if (typeof options.onPlay === "function") {
        return options.onPlay(audio);
      }
      audio.paused = false;
      audio.ended = false;
      audio.dispatch("play");
      audio.dispatch("playing");
      return Promise.resolve();
    },
    pause() {
      pauseCalls += 1;
      audio.paused = true;
      if (typeof options.onPause === "function") {
        return options.onPause(audio);
      }
      audio.dispatch("pause");
    },
    removeAttribute(name) {
      if (name === "src") {
        audio.src = "";
        audio.currentSrc = "";
      }
    },
    load() {
      audio.dispatch("emptied");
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

describe("_headers parser & strict CSP / cache policy validation (R2, R7)", () => {
  const realHeaders = fs.readFileSync(
    path.join(REPO_ROOT, "web", "_headers"),
    "utf8",
  );

  it("accepts the repository web/_headers file with Cloudflare Pages single-wildcard grammar", () => {
    const parsed = parseHeadersFile(realHeaders);
    assert.equal(parsed.errors.length, 0, parsed.errors.join("; "));
    for (const rule of parsed.rules) {
      const starCount = (rule.path.match(/\*/g) ?? []).length;
      assert.ok(
        starCount <= 1,
        `Rule "${rule.path}" must have at most one '*' wildcard`,
      );
    }

    const res = validateHeaders(realHeaders);
    assert.equal(res.ok, true, `Unexpected errors: ${res.errors.join("; ")}`);

    // PR-10 F1: /index.html must NOT have a redundant rule duplicating /*.html,
    // and must uniquely match /*.html with a single Cache-Control header.
    assert.equal(
      parsed.rules.some((r) => r.path === "/index.html"),
      false,
      "web/_headers should not duplicate /index.html alongside /*.html",
    );
    const indexMatchingRules = parsed.rules.filter(
      (r) => r.regExp.test("/index.html") && r.headers.has("cache-control"),
    );
    assert.equal(indexMatchingRules.length, 1);
    assert.equal(indexMatchingRules[0].path, "/*.html");
    assert.deepEqual(indexMatchingRules[0].headers.get("cache-control"), [
      "public, max-age=0, must-revalidate",
    ]);

    const duplicateIndexRule = `${realHeaders}\n/index.html\n  Cache-Control: public, max-age=0, must-revalidate\n`;
    const dupRes = validateHeaders(duplicateIndexRule);
    assert.equal(dupRes.ok, false);
    assert.ok(
      dupRes.errors.some((e) => e.includes("duplicate Cache-Control")),
      `Expected duplicate Cache-Control error, got: ${dupRes.errors.join("; ")}`,
    );
  });

  it("R2 regression: rejects rules with multiple '*' wildcards, '*'+':splat', or duplicate ':param'", () => {
    const doubleWildcard = realHeaders.replace(
      "/browser.:hash/*",
      "/browser.*/*",
    );
    const res1 = validateHeaders(doubleWildcard);
    assert.equal(res1.ok, false);
    assert.ok(
      res1.errors.some((e) => e.includes("Only one wildcard (*)")),
      `Expected single-wildcard error, got: ${res1.errors.join("; ")}`,
    );

    const facadeDoubleStar = realHeaders.replace(
      "/facades/:name.:hash.js",
      "/facades/*.*.js",
    );
    const res2 = validateHeaders(facadeDoubleStar);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes("Only one wildcard (*)")));

    assert.ok(compilePagesPattern("/browser.:splat/*").error);
    assert.ok(compilePagesPattern("/facades/:id.:id.js").error);
    assert.equal(compilePagesPattern("/browser.:hash/*").error, null);
    assert.equal(compilePagesPattern("/facades/:name.:hash.js").error, null);
    assert.equal(
      compilePagesPattern("/assets/assets/ja/kana/:name.:hash.m4a").error,
      null,
    );
    assert.equal(
      compilePagesPattern("/assets/assets/ja/words/:name.:hash.m4a").error,
      null,
    );

    // Bundled JA .m4a rules cover hashed clips without marking unhashed .m4a immutable.
    const parsedM4a = parseHeadersFile(realHeaders);
    const hashedKanaMatches = parsedM4a.rules.filter(
      (r) =>
        r.regExp.test("/assets/assets/ja/kana/a.5908cb2337.m4a") &&
        r.headers.has("cache-control"),
    );
    const hashedWordMatches = parsedM4a.rules.filter(
      (r) =>
        r.regExp.test("/assets/assets/ja/words/ai.0123456789.m4a") &&
        r.headers.has("cache-control"),
    );
    const unhashedKanaMatches = parsedM4a.rules.filter(
      (r) =>
        r.regExp.test("/assets/assets/ja/kana/a.m4a") &&
        r.headers.has("cache-control"),
    );
    assert.equal(hashedKanaMatches.length, 1);
    assert.equal(hashedWordMatches.length, 1);
    assert.equal(unhashedKanaMatches.length, 0);
  });

  it("rejects CSP missing 'wasm-unsafe-eval', adding 'unsafe-eval', wildcard '*', or unauthorized domains", () => {
    const missingWasm = realHeaders.replace(" 'wasm-unsafe-eval'", "");
    assert.equal(validateHeaders(missingWasm).ok, false);

    const withUnsafeEval = realHeaders.replace(
      "'wasm-unsafe-eval'",
      "'wasm-unsafe-eval' 'unsafe-eval'",
    );
    assert.equal(validateHeaders(withUnsafeEval).ok, false);

    const withWildcard = realHeaders.replace(
      "https://koe-cdn.eruoo.dev",
      "https://koe-cdn.eruoo.dev *",
    );
    assert.equal(validateHeaders(withWildcard).ok, false);

    const badDomain = realHeaders.replace(
      "https://koe-cdn.eruoo.dev;",
      "https://koe-cdn.eruoo.dev https://evil.example.com;",
    );
    assert.equal(validateHeaders(badDomain).ok, false);

    const badScheme = realHeaders.replace(
      "https://koe-api.eruoo.dev",
      "http://koe-api.eruoo.dev",
    );
    assert.equal(validateHeaders(badScheme).ok, false);
  });

  it("R7 regression: rejects policy-relaxing CSP override directives like script-src-elem", () => {
    const withOverride = realHeaders.replace(
      "; frame-ancestors 'none'",
      "; frame-ancestors 'none'; script-src-elem https://example.org",
    );
    const res = validateHeaders(withOverride);
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes("script-src-elem")),
      `Expected script-src-elem error, got: ${res.errors.join("; ")}`,
    );
  });

  it("R7 regression: rejects conflicting Cache-Control tokens (no-store with immutable, long max-age on HTML)", () => {
    const immutableNoStore = realHeaders.replace(
      "/app.:hash.js\n  Cache-Control: public, max-age=31536000, immutable",
      "/app.:hash.js\n  Cache-Control: public, max-age=31536000, immutable, no-store",
    );
    const res1 = validateHeaders(immutableNoStore);
    assert.equal(res1.ok, false);
    assert.ok(
      res1.errors.some((e) => e.includes("no-store")),
      `Expected no-store conflict error, got: ${res1.errors.join("; ")}`,
    );

    const htmlLongMaxAge = realHeaders.replace(
      "/*.html\n  Cache-Control: public, max-age=0, must-revalidate",
      "/*.html\n  Cache-Control: public, no-cache, max-age=3600",
    );
    const res2 = validateHeaders(htmlLongMaxAge);
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes("max-age must be 0")));

    const immutableHtml = realHeaders.replace(
      "/*.html\n  Cache-Control: public, max-age=0, must-revalidate",
      "/*.html\n  Cache-Control: public, max-age=31536000, immutable",
    );
    assert.equal(validateHeaders(immutableHtml).ok, false);

    const broadJsImmutable = `${realHeaders}\n/*.js\n  Cache-Control: public, max-age=31536000, immutable\n`;
    assert.equal(validateHeaders(broadJsImmutable).ok, false);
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

describe("manifest.webmanifest validation (R7)", () => {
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

  it("R7 regression: rejects ftp/cross-origin start_url or scope, icons:[null], and missing local icon files", () => {
    const base = JSON.parse(realManifest);

    assert.equal(validateManifest("{not-json").ok, false);
    assert.equal(
      validateManifest(JSON.stringify({ ...base, display: "browser" })).ok,
      false,
    );

    const ftpStart = validateManifest(
      JSON.stringify({ ...base, start_url: "ftp://example.org" }),
    );
    assert.equal(ftpStart.ok, false);
    assert.ok(ftpStart.errors.some((e) => e.includes("same-origin")));

    const jsScope = validateManifest(
      JSON.stringify({ ...base, scope: "javascript:alert(1)" }),
    );
    assert.equal(jsScope.ok, false);

    const nullIcon = validateManifest(
      JSON.stringify({ ...base, icons: [null] }),
    );
    assert.equal(nullIcon.ok, false);
    assert.ok(nullIcon.errors.some((e) => e.includes("icons[0]")));

    const externalIcon = validateManifest(
      JSON.stringify({
        ...base,
        icons: [
          {
            src: "https://cdn.example.com/icon.png",
            sizes: "192x192",
            type: "image/png",
          },
        ],
      }),
    );
    assert.equal(externalIcon.ok, false);

    const missingLocalIcon = validateManifest(
      JSON.stringify({
        ...base,
        icons: [
          {
            src: "./missing-icon.png",
            sizes: "192x192",
            type: "image/png",
          },
        ],
      }),
      { siteDir: path.join(REPO_ROOT, "web") },
    );
    assert.equal(missingLocalIcon.ok, false);
    assert.ok(missingLocalIcon.errors.some((e) => e.includes("does not exist")));
  });
});

describe("web/media-session.js bridge (R3, R4, R5)", () => {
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
    });

    assert.equal(typeof host.call, "function");
    assert.deepEqual(
      [...mediaSession.handlers.keys()].sort(),
      ["pause", "play", "seekbackward", "seekforward", "stop"],
    );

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

    mediaSession.trigger("seekbackward");
    assert.equal(audio.currentTime, 7);

    audio.currentTime = 1.2;
    mediaSession.trigger("seekbackward");
    assert.equal(audio.currentTime, 0);

    audio.currentTime = 8;
    mediaSession.trigger("seekbackward", { seekOffset: 5 });
    assert.equal(audio.currentTime, 3);

    mediaSession.trigger("seekforward");
    assert.equal(audio.currentTime, 6);
    audio.currentTime = 24;
    mediaSession.trigger("seekforward", { seekOffset: 5 });
    assert.equal(audio.currentTime, 25);

    mediaSession.trigger("pause");
    assert.equal(audio.paused, true);
    assert.equal(mediaSession.playbackState, "paused");

    mediaSession.trigger("play");
    assert.equal(audio.paused, false);
    assert.equal(mediaSession.playbackState, "playing");

    assert.equal(
      host.call("mediaSession.setMetadata", { title: "koe · 英语盲听 · #2" }),
      true,
    );
    assert.equal(mediaSession.metadata.title, "koe · 英语盲听 · #2");
    assert.equal(host.call("unknown.op", {}), null);

    audio.currentTime = 12;
    mediaSession.trigger("stop");
    assert.equal(audio.paused, true);
    assert.equal(audio.currentTime, 0);
    assert.equal(mediaSession.playbackState, "none");

    host.dispose();
    assert.equal(mediaSession.handlers.size, 0);
    assert.equal(audio.listenerCount("play"), 0);
    assert.notEqual(
      fakeNshPlayer.playerElement.name,
      "koeMediaSessionPlayerElement",
    );
  });

  it("R3 regression: bidirectional host A/B dispose preserves or restores live owner and prototypes", () => {
    const mediaSession = createFakeMediaSession();
    function FakeAudioCtor() {}
    const originalProtoPlay = function origPlay() {
      return Promise.resolve();
    };
    FakeAudioCtor.prototype.play = originalProtoPlay;

    const originalPlayerElement = function origPlayerElement(entry) {
      return entry.el;
    };
    const fakePlayer = { playerElement: originalPlayerElement };

    // Default createHost must NOT touch Audio.prototype.play.
    const defaultHost = createHost(fakePlayer, {
      navigator: { mediaSession },
      document: undefined,
      HTMLAudioElement: FakeAudioCtor,
    });
    assert.equal(FakeAudioCtor.prototype.play, originalProtoPlay);
    defaultHost.dispose();
    assert.equal(fakePlayer.playerElement, originalPlayerElement);

    // Direction 1 (dispose A then B): A.dispose() preserves B's handlers and hooks.
    const hostA = createHost(fakePlayer, {
      navigator: { mediaSession },
      document: undefined,
      HTMLAudioElement: FakeAudioCtor,
      wrapAudioPrototype: true,
    });
    const hostB = createHost(fakePlayer, {
      navigator: { mediaSession },
      document: undefined,
      HTMLAudioElement: FakeAudioCtor,
      wrapAudioPrototype: true,
    });

    assert.equal(mediaSession.handlers.size, 5);
    hostA.dispose();
    assert.equal(mediaSession.handlers.size, 5);
    assert.notEqual(fakePlayer.playerElement, originalPlayerElement);
    assert.notEqual(FakeAudioCtor.prototype.play, originalProtoPlay);

    hostB.dispose();
    assert.equal(mediaSession.handlers.size, 0);
    assert.equal(fakePlayer.playerElement, originalPlayerElement);
    assert.equal(FakeAudioCtor.prototype.play, originalProtoPlay);

    // Direction 2 (dispose B then A): disposing newer B immediately restores surviving A's handlers.
    const audioA = createFakeAudio("https://koe-cdn.eruoo.dev/en/host-a.m4a", 30);
    const bridgeA = installMediaSessionBridge({
      player: fakePlayer,
      navigator: { mediaSession },
      document: undefined,
      MediaMetadata: FakeMediaMetadata,
      HTMLAudioElement: FakeAudioCtor,
      wrapAudioPrototype: true,
    });
    bridgeA.bindAudioElement(audioA);
    audioA.play();
    assert.equal(mediaSession.playbackState, "playing");

    const bridgeB = installMediaSessionBridge({
      player: fakePlayer,
      navigator: { mediaSession },
      document: undefined,
      MediaMetadata: FakeMediaMetadata,
      HTMLAudioElement: FakeAudioCtor,
      wrapAudioPrototype: true,
    });
    assert.equal(mediaSession.handlers.size, 5);

    // Dispose top-of-stack B first: A MUST immediately regain all 5 handlers & playback control!
    bridgeB.dispose();
    assert.equal(mediaSession.handlers.size, 5);
    assert.equal(typeof mediaSession.handlers.get("play"), "function");
    assert.equal(mediaSession.metadata.title, EN_MEDIA_TITLE);
    assert.equal(mediaSession.playbackState, "playing");

    mediaSession.trigger("pause");
    assert.equal(audioA.paused, true);
    assert.equal(mediaSession.playbackState, "paused");

    mediaSession.trigger("play");
    assert.equal(audioA.paused, false);
    assert.equal(mediaSession.playbackState, "playing");

    // Disposing final live owner A clears all handlers and restores originals.
    bridgeA.dispose();
    assert.equal(mediaSession.handlers.size, 0);
    assert.equal(fakePlayer.playerElement, originalPlayerElement);
    assert.equal(FakeAudioCtor.prototype.play, originalProtoPlay);
  });

  it("R4 regression: rejected play(), async pause after stop, and paused->play(pending)->stop->queued play race", async () => {
    const mediaSession = createFakeMediaSession();

    // 1. Rejected play() from paused state restores 'paused', never 'playing'.
    const failingAudio = createFakeAudio(
      "https://koe-cdn.eruoo.dev/en/seg-03.m4a",
      20,
      {
        onPlay(el) {
          el.paused = true;
          return Promise.reject(new Error("NotAllowedError"));
        },
      },
    );

    const bridge = installMediaSessionBridge({
      navigator: { mediaSession },
      document: undefined,
      MediaMetadata: FakeMediaMetadata,
    });

    bridge.bindAudioElement(failingAudio);
    failingAudio.paused = false;
    failingAudio.dispatch("playing");
    assert.equal(mediaSession.playbackState, "playing");
    failingAudio.pause();
    assert.equal(mediaSession.playbackState, "paused");

    mediaSession.trigger("play");
    assert.equal(mediaSession.playbackState, "paused");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(mediaSession.playbackState, "paused");

    // 2. Full R4 race: paused -> play(pending, queued play event) -> stop -> queued play -> delayed pause + rejected play.
    let rejectPendingPlay;
    let queuedPlayEvent = null;
    let queuedPauseEvent = null;
    let raceMode = true;
    const raceAudio = createFakeAudio(
      "https://koe-cdn.eruoo.dev/en/seg-04.m4a",
      18,
      {
        onPlay(el) {
          if (raceMode) {
            queuedPlayEvent = () => el.dispatch("play");
            return new Promise((_resolve, reject) => {
              rejectPendingPlay = reject;
            });
          }
          el.paused = false;
          el.ended = false;
          el.dispatch("play");
          el.dispatch("playing");
          return Promise.resolve();
        },
        onPause(el) {
          if (raceMode) {
            queuedPauseEvent = () => el.dispatch("pause");
            return;
          }
          queueMicrotask(() => el.dispatch("pause"));
        },
      },
    );
    bridge.bindAudioElement(raceAudio);
    // Start in paused state.
    raceAudio.paused = false;
    raceAudio.dispatch("playing");
    assert.equal(mediaSession.playbackState, "playing");
    raceAudio.paused = true;
    raceAudio.dispatch("pause");
    assert.equal(mediaSession.playbackState, "paused");

    // Trigger play (pending promise + queued play event), then immediately stop.
    mediaSession.trigger("play");
    mediaSession.trigger("stop");
    assert.equal(mediaSession.playbackState, "none");
    assert.equal(raceAudio.paused, true);

    // Deliver stale queued play event, then delayed pause event, then reject pending play promise.
    assert.ok(queuedPlayEvent);
    assert.ok(queuedPauseEvent);
    queuedPlayEvent();
    assert.equal(mediaSession.playbackState, "none");

    queuedPauseEvent();
    rejectPendingPlay(new Error("AbortError"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(mediaSession.playbackState, "none");

    // Genuine play after stop resumes normal playing -> paused transitions.
    raceMode = false;
    raceAudio.play();
    assert.equal(mediaSession.playbackState, "playing");
    raceAudio.pause();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(mediaSession.playbackState, "paused");

    bridge.dispose();
  });

  it("R3/R4 Round 3 regression: shared Audio stop state survives B stop -> delayed pause -> B.dispose() and B stop -> B.dispose() -> delayed pause", () => {
    // Sequence 1: B stop -> delayed pause -> B.dispose() -> A takes over in "none" -> real replay restores "playing".
    {
      const mediaSession = createFakeMediaSession();
      let deliverDelayedPause = null;
      let delayPause = true;
      const sharedAudio = createFakeAudio(
        "https://koe-cdn.eruoo.dev/en/shared-1.m4a",
        24,
        {
          onPause(el) {
            if (delayPause) {
              deliverDelayedPause = () => el.dispatch("pause");
              return;
            }
            el.dispatch("pause");
          },
        },
      );
      const fakePlayer = {
        audio: {
          players: new Map([[1, { el: sharedAudio, src: sharedAudio.src }]]),
        },
        playerElement(entry) {
          entry.el = sharedAudio;
          return sharedAudio;
        },
      };

      const hostA = createHost(fakePlayer, {
        navigator: { mediaSession },
        document: undefined,
        MediaMetadata: FakeMediaMetadata,
      });
      sharedAudio.play();
      assert.equal(mediaSession.playbackState, "playing");

      const hostB = createHost(fakePlayer, {
        navigator: { mediaSession },
        document: undefined,
        MediaMetadata: FakeMediaMetadata,
      });
      assert.equal(mediaSession.playbackState, "playing");

      // B stops -> delayed pause fires -> B disposes -> A regains ownership.
      mediaSession.trigger("stop");
      assert.equal(mediaSession.playbackState, "none");
      assert.ok(deliverDelayedPause);
      deliverDelayedPause();
      assert.equal(mediaSession.playbackState, "none");

      hostB.dispose();
      assert.equal(mediaSession.playbackState, "none");

      // A can resume real playback and then pause normally.
      delayPause = false;
      mediaSession.trigger("play");
      assert.equal(mediaSession.playbackState, "playing");
      mediaSession.trigger("pause");
      assert.equal(mediaSession.playbackState, "paused");

      hostA.dispose();
    }

    // Sequence 2: B stop -> B.dispose() -> delayed pause -> playbackState stays "none" -> real replay restores "playing".
    {
      const mediaSession = createFakeMediaSession();
      let deliverDelayedPause = null;
      let delayPause = true;
      const sharedAudio = createFakeAudio(
        "https://koe-cdn.eruoo.dev/en/shared-2.m4a",
        24,
        {
          onPause(el) {
            if (delayPause) {
              deliverDelayedPause = () => el.dispatch("pause");
              return;
            }
            el.dispatch("pause");
          },
        },
      );
      const fakePlayer = {
        audio: {
          players: new Map([[1, { el: sharedAudio, src: sharedAudio.src }]]),
        },
        playerElement(entry) {
          entry.el = sharedAudio;
          return sharedAudio;
        },
      };

      const hostA = createHost(fakePlayer, {
        navigator: { mediaSession },
        document: undefined,
        MediaMetadata: FakeMediaMetadata,
      });
      sharedAudio.play();
      assert.equal(mediaSession.playbackState, "playing");

      const hostB = createHost(fakePlayer, {
        navigator: { mediaSession },
        document: undefined,
        MediaMetadata: FakeMediaMetadata,
      });

      // B stops -> B disposes BEFORE delayed pause arrives -> delayed pause arrives on A.
      mediaSession.trigger("stop");
      assert.equal(mediaSession.playbackState, "none");
      hostB.dispose();
      assert.equal(mediaSession.playbackState, "none");

      assert.ok(deliverDelayedPause);
      deliverDelayedPause();
      assert.equal(mediaSession.playbackState, "none");

      // Real replay after A takeover transitions cleanly back to "playing" and "paused".
      delayPause = false;
      sharedAudio.play();
      assert.equal(mediaSession.playbackState, "playing");
      sharedAudio.pause();
      assert.equal(mediaSession.playbackState, "paused");

      hostA.dispose();
    }
  });

  it("R5 regression: emptied/closed Audio is unbound immediately and getActiveAudio() becomes null", () => {
    const mediaSession = createFakeMediaSession();
    const audio1 = createFakeAudio("asset:/audio/ja/kana/a.m4a", 1.2);
    const audio2 = createFakeAudio("https://koe-cdn.eruoo.dev/en/seg-05.m4a", 24);

    const bridge = installMediaSessionBridge({
      navigator: { mediaSession },
      document: undefined,
      MediaMetadata: FakeMediaMetadata,
    });

    bridge.bindAudioElement(audio1);
    audio1.play();
    assert.equal(bridge.getActiveAudio(), audio1);
    assert.equal(bridge.getTrackedCount(), 1);
    assert.equal(mediaSession.playbackState, "playing");

    // Simulate NSH playerClose(): pause(), removeAttribute("src"), load() -> emptied.
    audio1.pause();
    audio1.removeAttribute("src");
    audio1.load();

    assert.equal(bridge.getActiveAudio(), null);
    assert.equal(bridge.getTrackedCount(), 0);
    assert.equal(audio1.listenerCount("play"), 0);
    assert.equal(audio1.listenerCount("emptied"), 0);
    assert.equal(mediaSession.playbackState, "none");

    // Switching sources cleanly tracks audio2 and ignores old unlinked audio1.
    bridge.bindAudioElement(audio2);
    audio2.play();
    assert.equal(bridge.getActiveAudio(), audio2);
    assert.equal(bridge.getTrackedCount(), 1);
    assert.equal(mediaSession.metadata.title, EN_MEDIA_TITLE);

    // Normal source swap on audio2 (src remains non-empty on emptied) stays bound.
    audio2.src = "asset:/audio/ja/kana/i.m4a";
    audio2.currentSrc = "asset:/audio/ja/kana/i.m4a";
    audio2.dispatch("emptied");
    assert.equal(bridge.getActiveAudio(), audio2);
    assert.equal(bridge.getTrackedCount(), 1);

    bridge.dispose();
  });

  it("degrades gracefully without navigator.mediaSession, MediaMetadata, or unsupported actions", () => {
    assert.doesNotThrow(() => {
      const host = createHost(
        {},
        {
          navigator: undefined,
          document: undefined,
          MediaMetadata: undefined,
        },
      );
      assert.equal(host.call("mediaSession.clear"), true);
      host.dispose();
    });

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

describe("build-web.mjs safety & verify-web.mjs runtime completeness (R1, R6, R7)", () => {
  it("R1 regression: rejects dangerous --out paths and flag-like values", () => {
    for (const badArgv of [
      ["--out=--help"],
      ["--out", "--help"],
      ["--out", "/"],
      ["--out", "."],
      ["--out", ".."],
      ["--out=.."],
      ["--out", REPO_ROOT],
      ["--out", path.dirname(REPO_ROOT)],
    ]) {
      assert.throws(
        () => parseArgs(badArgv, REPO_ROOT),
        `Expected parseArgs(${JSON.stringify(badArgv)}) to throw`,
      );
    }

    assert.throws(() => validateOutDir("/", REPO_ROOT));
    assert.throws(() => validateOutDir(".", REPO_ROOT));
    assert.throws(() => validateOutDir("..", REPO_ROOT));
    assert.throws(() => validateOutDir(REPO_ROOT, REPO_ROOT));
    assert.throws(() => validateOutDir(path.dirname(REPO_ROOT), REPO_ROOT));
    assert.throws(() => validateOutDir("--help", REPO_ROOT));
  });

  it("R1 regression: protects unmanaged & symlink-spoofed sentinel dirs, preserves existing build on nsh failure, and survives EXDEV + ENOSPC", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "koe-web-r1-"));
    try {
      // 1. Unmanaged sentinel directory must NEVER be deleted or overwritten.
      const sentinelSite = path.join(tmpBase, "sentinel", "koe");
      fs.mkdirSync(sentinelSite, { recursive: true });
      const sentinelFile = path.join(sentinelSite, "keep.txt");
      fs.writeFileSync(sentinelFile, "user-data", "utf8");

      assert.throws(
        () =>
          buildWeb({
            outDir: path.join(tmpBase, "sentinel"),
            quiet: true,
          }),
        /unmanaged directory/i,
      );
      assert.equal(fs.readFileSync(sentinelFile, "utf8"), "user-data");

      // 2. R1-a: Symlinking index.html (and even marker) into an unmanaged sentinel dir must still be rejected.
      const legitBuildDir = path.join(tmpBase, "legit-ref");
      fs.mkdirSync(legitBuildDir, { recursive: true });
      const legitIndex = path.join(legitBuildDir, "index.html");
      const legitMarker = path.join(legitBuildDir, MANAGED_BUILD_MARKER_FILE);
      fs.writeFileSync(
        legitIndex,
        `<!doctype html><script type="application/json" id="nsh-app">{"id":"${KOE_APP_ID}"}</script>`,
        "utf8",
      );
      fs.writeFileSync(
        legitMarker,
        JSON.stringify({
          managedBy: MANAGED_BUILD_MARKER_OWNER,
          appId: KOE_APP_ID,
          version: 1,
        }),
        "utf8",
      );

      const guardOut = path.join(tmpBase, "guard");
      const guardSite = path.join(guardOut, "koe");
      fs.mkdirSync(guardSite, { recursive: true });
      const guardKeep = path.join(guardSite, "keep");
      fs.writeFileSync(guardKeep, "precious", "utf8");
      fs.symlinkSync(legitIndex, path.join(guardSite, "index.html"));

      assert.throws(
        () => buildWeb({ outDir: guardOut, quiet: true }),
        /unmanaged directory/i,
      );
      assert.equal(fs.readFileSync(guardKeep, "utf8"), "precious");

      // Even if someone also symlinks the managed marker file, lstatSync must reject it!
      fs.symlinkSync(legitMarker, path.join(guardSite, MANAGED_BUILD_MARKER_FILE));
      assert.throws(
        () => buildWeb({ outDir: guardOut, quiet: true }),
        /symlink/i,
      );
      assert.equal(fs.readFileSync(guardKeep, "utf8"), "precious");

      // 3. Existing valid managed build must remain completely untouched when nsh fails.
      const failOut = path.join(tmpBase, "fail-preserve");
      const existingSite = path.join(failOut, "koe");
      fs.mkdirSync(existingSite, { recursive: true });
      const existingIndex = path.join(existingSite, "index.html");
      const existingHtml = `<!doctype html><script type="application/json" id="nsh-app">{"id":"${KOE_APP_ID}"}</script>`;
      fs.writeFileSync(existingIndex, existingHtml, "utf8");
      fs.writeFileSync(
        path.join(existingSite, MANAGED_BUILD_MARKER_FILE),
        JSON.stringify({
          managedBy: MANAGED_BUILD_MARKER_OWNER,
          appId: KOE_APP_ID,
          version: 1,
        }),
        "utf8",
      );

      const run = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts/web/build-web.mjs"), "--out", failOut],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, NSH_BIN: "/usr/bin/false" },
          encoding: "utf8",
        },
      );
      assert.notEqual(run.status, 0);
      assert.equal(fs.readFileSync(existingIndex, "utf8"), existingHtml);

      // 4. R1-b: EXDEV + mid-copy ENOSPC must leave original siteDir intact with zero temp remnants.
      const exdevOut = path.join(tmpBase, "exdev-out");
      const exdevSite = path.join(exdevOut, "koe");
      const exdevStaged = path.join(tmpBase, "staged-new");
      fs.mkdirSync(exdevSite, { recursive: true });
      fs.mkdirSync(exdevStaged, { recursive: true });
      fs.writeFileSync(path.join(exdevSite, "index.html"), existingHtml, "utf8");
      fs.writeFileSync(
        path.join(exdevSite, MANAGED_BUILD_MARKER_FILE),
        JSON.stringify({
          managedBy: MANAGED_BUILD_MARKER_OWNER,
          appId: KOE_APP_ID,
          version: 1,
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(exdevSite, "original.txt"), "intact-v1", "utf8");
      fs.writeFileSync(path.join(exdevStaged, "index.html"), "new-v2", "utf8");

      const faultyFsOps = {
        ...fs,
        renameSync(src, dest) {
          if (src === exdevStaged) {
            const err = new Error("EXDEV: cross-device link not permitted");
            err.code = "EXDEV";
            throw err;
          }
          return fs.renameSync(src, dest);
        },
        cpSync(_src, dest) {
          fs.mkdirSync(dest, { recursive: true });
          fs.writeFileSync(path.join(dest, "partial.bin"), "half-written", "utf8");
          const err = new Error("ENOSPC: no space left on device");
          err.code = "ENOSPC";
          throw err;
        },
      };

      assert.throws(
        () =>
          publishStagedSite({
            stagedSiteDir: exdevStaged,
            outDir: exdevOut,
            siteDir: exdevSite,
            fsOps: faultyFsOps,
          }),
        /ENOSPC/,
      );
      assert.equal(
        fs.readFileSync(path.join(exdevSite, "original.txt"), "utf8"),
        "intact-v1",
      );
      assert.equal(fs.existsSync(path.join(exdevSite, "partial.bin")), false);
      assert.deepEqual(fs.readdirSync(exdevOut), ["koe"]);

      // 5. R1-c (case A): target absent initially -> external actor creates unmanaged outDir/koe/keep during EXDEV copy.
      const raceNewOut = path.join(tmpBase, "race-new-out");
      const raceNewSite = path.join(raceNewOut, "koe");
      const raceNewStaged = path.join(tmpBase, "race-new-staged");
      fs.mkdirSync(raceNewStaged, { recursive: true });
      fs.writeFileSync(path.join(raceNewStaged, "index.html"), existingHtml, "utf8");

      const raceNewFsOps = {
        ...fs,
        renameSync(src, dest) {
          if (src === raceNewStaged) {
            const err = new Error("EXDEV: cross-device link not permitted");
            err.code = "EXDEV";
            throw err;
          }
          return fs.renameSync(src, dest);
        },
        cpSync(src, dest, opts) {
          fs.cpSync(src, dest, opts);
          // External actor creates an unmanaged directory at outDir/koe mid-copy!
          fs.mkdirSync(raceNewSite, { recursive: true });
          fs.writeFileSync(path.join(raceNewSite, "keep"), "external-data", "utf8");
        },
      };

      assert.throws(
        () =>
          publishStagedSite({
            stagedSiteDir: raceNewStaged,
            outDir: raceNewOut,
            siteDir: raceNewSite,
            fsOps: raceNewFsOps,
          }),
        /unmanaged directory/i,
      );
      assert.equal(
        fs.readFileSync(path.join(raceNewSite, "keep"), "utf8"),
        "external-data",
      );
      assert.deepEqual(fs.readdirSync(raceNewOut), ["koe"]);

      // 6. R1-c (case B): managed target initially -> external actor replaces it with unmanaged dir during EXDEV copy.
      const raceSwapOut = path.join(tmpBase, "race-swap-out");
      const raceSwapSite = path.join(raceSwapOut, "koe");
      const raceSwapStaged = path.join(tmpBase, "race-swap-staged");
      fs.mkdirSync(raceSwapSite, { recursive: true });
      fs.mkdirSync(raceSwapStaged, { recursive: true });
      fs.writeFileSync(path.join(raceSwapSite, "index.html"), existingHtml, "utf8");
      fs.writeFileSync(
        path.join(raceSwapSite, MANAGED_BUILD_MARKER_FILE),
        JSON.stringify({
          managedBy: MANAGED_BUILD_MARKER_OWNER,
          appId: KOE_APP_ID,
          version: 1,
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(raceSwapStaged, "index.html"), existingHtml, "utf8");

      const raceSwapFsOps = {
        ...fs,
        renameSync(src, dest) {
          if (src === raceSwapStaged) {
            const err = new Error("EXDEV: cross-device link not permitted");
            err.code = "EXDEV";
            throw err;
          }
          return fs.renameSync(src, dest);
        },
        cpSync(src, dest, opts) {
          fs.cpSync(src, dest, opts);
          // External actor swaps outDir/koe to an unmanaged directory mid-copy!
          fs.rmSync(raceSwapSite, { recursive: true, force: true });
          fs.mkdirSync(raceSwapSite, { recursive: true });
          fs.writeFileSync(
            path.join(raceSwapSite, "user-replaced.txt"),
            "do-not-delete",
            "utf8",
          );
        },
      };

      assert.throws(
        () =>
          publishStagedSite({
            stagedSiteDir: raceSwapStaged,
            outDir: raceSwapOut,
            siteDir: raceSwapSite,
            fsOps: raceSwapFsOps,
          }),
        /unmanaged directory/i,
      );
      assert.equal(
        fs.readFileSync(path.join(raceSwapSite, "user-replaced.txt"), "utf8"),
        "do-not-delete",
      );
      assert.deepEqual(fs.readdirSync(raceSwapOut), ["koe"]);

      // 7. PR-10 F4: managed target initially exists -> external actor moves/removes it during EXDEV copy -> abort with zero temp remnants.
      const raceRemovedOut = path.join(tmpBase, "race-removed-out");
      const raceRemovedSite = path.join(raceRemovedOut, "koe");
      const raceMovedElsewhere = path.join(tmpBase, "moved-elsewhere");
      const raceRemovedStaged = path.join(tmpBase, "race-removed-staged");
      fs.mkdirSync(raceRemovedSite, { recursive: true });
      fs.mkdirSync(raceRemovedStaged, { recursive: true });
      fs.writeFileSync(path.join(raceRemovedSite, "index.html"), existingHtml, "utf8");
      fs.writeFileSync(
        path.join(raceRemovedSite, MANAGED_BUILD_MARKER_FILE),
        JSON.stringify({
          managedBy: MANAGED_BUILD_MARKER_OWNER,
          appId: KOE_APP_ID,
          version: 1,
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(raceRemovedStaged, "index.html"), existingHtml, "utf8");

      const raceRemovedFsOps = {
        ...fs,
        renameSync(src, dest) {
          if (src === raceRemovedStaged) {
            const err = new Error("EXDEV: cross-device link not permitted");
            err.code = "EXDEV";
            throw err;
          }
          return fs.renameSync(src, dest);
        },
        cpSync(src, dest, opts) {
          fs.cpSync(src, dest, opts);
          // External actor moves the previously existing managed target directory away mid-copy!
          fs.renameSync(raceRemovedSite, raceMovedElsewhere);
        },
      };

      assert.throws(
        () =>
          publishStagedSite({
            stagedSiteDir: raceRemovedStaged,
            outDir: raceRemovedOut,
            siteDir: raceRemovedSite,
            fsOps: raceRemovedFsOps,
          }),
        /Target site directory existence changed during publish preparation/,
      );
      assert.equal(fs.existsSync(raceRemovedSite), false);
      assert.equal(fs.existsSync(raceMovedElsewhere), true);
      assert.deepEqual(fs.readdirSync(raceRemovedOut), []);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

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

  it("R6 & R7 E2E: builds cleanly, verifies full graph, and rejects all sabotage scenarios", () => {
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
      assert.ok(verified.summary.hashedAssetCount >= 146);
      assert.ok(verified.summary.reachableModuleCount >= 8);

      // Helper to test an isolated copy of built.siteDir with one sabotage mutation.
      const withSabotage = (name, mutateFn) => {
        const copyDir = path.join(tmpOut, `sabotage-${name}`);
        fs.cpSync(built.siteDir, copyDir, { recursive: true });
        mutateFn(copyDir);
        return verifyWebDir(copyDir);
      };

      // R6-1: delete facades/nsh.*.js
      const noFacade = withSabotage("no-facade", (dir) => {
        const facadesDir = path.join(dir, "facades");
        const target = fs
          .readdirSync(facadesDir)
          .find((f) => /^nsh\.[0-9a-f]+\.js$/i.test(f));
        assert.ok(target);
        fs.rmSync(path.join(facadesDir, target));
      });
      assert.equal(noFacade.ok, false);
      assert.ok(
        noFacade.errors.some((e) => e.includes("Missing runtime dependency")),
      );

      // PR-C3: delete one bundled hashed JA .m4a asset referenced by #nsh-app.assets
      const noBundledM4a = withSabotage("no-bundled-m4a", (dir) => {
        const kanaDir = path.join(dir, "assets", "assets", "ja", "kana");
        const target = fs
          .readdirSync(kanaDir)
          .find((f) => /^a\.[0-9a-f]+\.m4a$/i.test(f));
        assert.ok(target);
        fs.rmSync(path.join(kanaDir, target));
      });
      assert.equal(noBundledM4a.ok, false);
      assert.ok(
        noBundledM4a.errors.some((e) =>
          e.includes("#nsh-app.assets.assets/ja/kana/a.m4a"),
        ),
      );

      // PR-C3 Fix R1: mutate #nsh-app JSON (with synced .gz/.br) and verify 106 JA mapping completeness & containment
      const mutateNshAppAndSyncCompressed = (dir, mutateAppConfig) => {
        const indexPath = path.join(dir, "index.html");
        const origHtml = fs.readFileSync(indexPath, "utf8");
        const match = origHtml.match(
          /(<script type="application\/json" id="nsh-app">)([\s\S]*?)(<\/script>)/,
        );
        assert.ok(match, "expected #nsh-app script tag in built index.html");
        const appConfig = JSON.parse(match[2]);
        mutateAppConfig(appConfig, dir);
        const nextHtml = origHtml.replace(
          match[0],
          `${match[1]}${JSON.stringify(appConfig)}${match[3]}`,
        );
        const buf = Buffer.from(nextHtml, "utf8");
        fs.writeFileSync(indexPath, buf);
        fs.writeFileSync(`${indexPath}.gz`, gzipSync(buf, { level: 9 }));
        fs.writeFileSync(`${indexPath}.br`, brotliCompressSync(buf));
      };

      // R1-1: remove only the mapping key `assets/ja/kana/a.m4a` from #nsh-app.assets
      // while leaving the .m4a file intact and refreshing index.html.gz/.br -> must fail!
      const missingJaMappingKey = withSabotage("missing-ja-mapping-key", (dir) => {
        mutateNshAppAndSyncCompressed(dir, (appConfig) => {
          delete appConfig.assets["assets/ja/kana/a.m4a"];
        });
      });
      assert.equal(missingJaMappingKey.ok, false);
      assert.ok(
        missingJaMappingKey.errors.some(
          (e) =>
            e.includes("missing required JA audio mapping") &&
            e.includes("assets/ja/kana/a.m4a"),
        ),
        `Expected missing JA mapping error, got: ${missingJaMappingKey.errors.join("; ")}`,
      );

      // R1-2: #nsh-app.assets pointing to path traversal (`../...`) -> must fail!
      const traversalJaAsset = withSabotage("traversal-ja-asset", (dir) => {
        const outsideM4a = path.join(tmpOut, "outside-traversal.m4a");
        fs.writeFileSync(outsideM4a, Buffer.from("fake-outside-m4a"));
        mutateNshAppAndSyncCompressed(dir, (appConfig) => {
          appConfig.assets["assets/ja/kana/a.m4a"] = "../outside-traversal.m4a";
        });
      });
      assert.equal(traversalJaAsset.ok, false);
      assert.ok(
        traversalJaAsset.errors.some(
          (e) =>
            e.includes("#nsh-app.assets.assets/ja/kana/a.m4a") &&
            e.includes("escapes site directory"),
        ),
        `Expected traversal error, got: ${traversalJaAsset.errors.join("; ")}`,
      );

      // R1-3: #nsh-app.assets pointing to external URL -> must fail!
      const externalJaAsset = withSabotage("external-ja-asset", (dir) => {
        mutateNshAppAndSyncCompressed(dir, (appConfig) => {
          appConfig.assets["assets/ja/kana/a.m4a"] =
            "https://evil.example.com/a.0123456789.m4a";
        });
      });
      assert.equal(externalJaAsset.ok, false);
      assert.ok(
        externalJaAsset.errors.some(
          (e) =>
            e.includes("#nsh-app.assets.assets/ja/kana/a.m4a") &&
            e.includes("external URL"),
        ),
        `Expected external URL error, got: ${externalJaAsset.errors.join("; ")}`,
      );

      // R1-4: #nsh-app.assets target replaced by escaping symlink -> must fail!
      const symlinkJaAsset = withSabotage("symlink-ja-asset", (dir) => {
        const outsideM4a = path.join(tmpOut, "outside-symlink.m4a");
        fs.writeFileSync(outsideM4a, Buffer.from("fake-outside-symlink-m4a"));
        const kanaDir = path.join(dir, "assets", "assets", "ja", "kana");
        const target = fs
          .readdirSync(kanaDir)
          .find((f) => /^a\.[0-9a-f]+\.m4a$/i.test(f));
        assert.ok(target);
        const fullTarget = path.join(kanaDir, target);
        fs.rmSync(fullTarget);
        fs.symlinkSync(outsideM4a, fullTarget);
      });
      assert.equal(symlinkJaAsset.ok, false);
      assert.ok(
        symlinkJaAsset.errors.some(
          (e) =>
            e.includes("#nsh-app.assets.assets/ja/kana/a.m4a") &&
            e.includes("symlink escaping site directory"),
        ),
        `Expected escaping symlink error, got: ${symlinkJaAsset.errors.join("; ")}`,
      );

      // R1-5: #nsh-app.assets target is an empty (0-byte) file -> must fail!
      const emptyJaAsset = withSabotage("empty-ja-asset", (dir) => {
        const kanaDir = path.join(dir, "assets", "assets", "ja", "kana");
        const target = fs
          .readdirSync(kanaDir)
          .find((f) => /^a\.[0-9a-f]+\.m4a$/i.test(f));
        assert.ok(target);
        fs.writeFileSync(path.join(kanaDir, target), Buffer.alloc(0));
      });
      assert.equal(emptyJaAsset.ok, false);
      assert.ok(
        emptyJaAsset.errors.some(
          (e) =>
            e.includes("#nsh-app.assets.assets/ja/kana/a.m4a") &&
            e.includes("must be non-empty"),
        ),
        `Expected non-empty file error, got: ${emptyJaAsset.errors.join("; ")}`,
      );

      // R6-2: delete browser.*/runtime.js
      const noBrowserRuntime = withSabotage("no-browser-runtime", (dir) => {
        const browserDir = fs
          .readdirSync(dir)
          .find((f) => /^browser\.[0-9a-f]+$/i.test(f));
        assert.ok(browserDir);
        fs.rmSync(path.join(dir, browserDir, "runtime.js"));
      });
      assert.equal(noBrowserRuntime.ok, false);
      assert.ok(
        noBrowserRuntime.errors.some((e) => e.includes("runtime.js")),
      );

      // R6-3: replace #nsh-app payload with null
      const nullNshApp = withSabotage("null-nsh-app", (dir) => {
        const p = path.join(dir, "index.html");
        const html = fs
          .readFileSync(p, "utf8")
          .replace(
            /<script type="application\/json" id="nsh-app">[\s\S]*?<\/script>/,
            '<script type="application/json" id="nsh-app">null</script>',
          );
        fs.writeFileSync(p, html, "utf8");
      });
      assert.equal(nullNshApp.ok, false);
      assert.ok(
        nullNshApp.errors.some((e) => e.includes("must be a non-null object")),
      );

      // R6-4: remove <script type="module" src="nsh-start.*.js">
      const noStartScript = withSabotage("no-start-script", (dir) => {
        const p = path.join(dir, "index.html");
        const html = fs
          .readFileSync(p, "utf8")
          .replace(/<script type="module" src="nsh-start\.[^"]+"><\/script>/, "");
        fs.writeFileSync(p, html, "utf8");
      });
      assert.equal(noStartScript.ok, false);
      assert.ok(
        noStartScript.errors.some((e) => e.includes("nsh-start")),
      );

      // R6-5: remove href from <link rel="manifest">
      const noManifestHref = withSabotage("no-manifest-href", (dir) => {
        const p = path.join(dir, "index.html");
        const html = fs
          .readFileSync(p, "utf8")
          .replace(/<link rel="manifest" href="[^"]+">/, '<link rel="manifest">');
        fs.writeFileSync(p, html, "utf8");
      });
      assert.equal(noManifestHref.ok, false);
      assert.ok(
        noManifestHref.errors.some((e) => e.includes("manifest") && e.includes("href")),
      );

      // R7-1: remove HTML <meta http-equiv="Content-Security-Policy">
      const noMetaCsp = withSabotage("no-meta-csp", (dir) => {
        const p = path.join(dir, "index.html");
        const html = fs
          .readFileSync(p, "utf8")
          .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\n?/, "");
        fs.writeFileSync(p, html, "utf8");
      });
      assert.equal(noMetaCsp.ok, false);
      assert.ok(
        noMetaCsp.errors.some((e) => e.includes("Content-Security-Policy")),
      );

      // R6/R7 Round 2: commenting out nsh-start, manifest link, or meta CSP (with synced .gz/.br) must fail!
      const writeIndexWithCompressed = (dir, html) => {
        const p = path.join(dir, "index.html");
        const buf = Buffer.from(html, "utf8");
        fs.writeFileSync(p, buf);
        if (fs.existsSync(`${p}.gz`)) {
          fs.writeFileSync(`${p}.gz`, gzipSync(buf, { level: 9 }));
        }
        if (fs.existsSync(`${p}.br`)) {
          fs.writeFileSync(`${p}.br`, brotliCompressSync(buf));
        }
      };

      const commentedStart = withSabotage("commented-start", (dir) => {
        const html = fs
          .readFileSync(path.join(dir, "index.html"), "utf8")
          .replace(
            /(<script type="module" src="nsh-start\.[^"]+"><\/script>)/,
            "<!-- $1 -->",
          );
        writeIndexWithCompressed(dir, html);
      });
      assert.equal(commentedStart.ok, false);
      assert.ok(
        commentedStart.errors.some((e) => e.includes("nsh-start")),
        `Expected nsh-start error, got: ${commentedStart.errors.join("; ")}`,
      );

      const commentedManifest = withSabotage("commented-manifest", (dir) => {
        const html = fs
          .readFileSync(path.join(dir, "index.html"), "utf8")
          .replace(/(<link rel="manifest" href="[^"]+">)/, "<!-- $1 -->");
        writeIndexWithCompressed(dir, html);
      });
      assert.equal(commentedManifest.ok, false);
      assert.ok(
        commentedManifest.errors.some((e) => e.includes("manifest")),
        `Expected manifest error, got: ${commentedManifest.errors.join("; ")}`,
      );

      const commentedMetaCsp = withSabotage("commented-meta-csp", (dir) => {
        const html = fs
          .readFileSync(path.join(dir, "index.html"), "utf8")
          .replace(
            /(<meta http-equiv="Content-Security-Policy"[^>]*>)/,
            "<!-- $1 -->",
          );
        writeIndexWithCompressed(dir, html);
      });
      assert.equal(commentedMetaCsp.ok, false);
      assert.ok(
        commentedMetaCsp.errors.some((e) =>
          e.includes("Content-Security-Policy"),
        ),
        `Expected meta CSP error, got: ${commentedMetaCsp.errors.join("; ")}`,
      );

      // Inline executable script + stale index.html.gz check
      const inlineScript = withSabotage("inline-script", (dir) => {
        const p = path.join(dir, "index.html");
        const html = fs
          .readFileSync(p, "utf8")
          .replace("</body>", "<script>alert(1)</script></body>");
        fs.writeFileSync(p, html, "utf8");
      });
      assert.equal(inlineScript.ok, false);
      assert.ok(
        inlineScript.errors.some((e) => e.includes("executable inline <script")),
      );
      assert.ok(
        inlineScript.errors.some((e) => e.includes("index.html.gz is out of sync")),
      );

      // PR-10 F2: deleting index.html.gz or index.html.br must be rejected.
      const missingGz = withSabotage("missing-gz", (dir) => {
        fs.rmSync(path.join(dir, "index.html.gz"));
      });
      assert.equal(missingGz.ok, false);
      assert.ok(
        missingGz.errors.some((e) => e.includes("index.html.gz")),
        `Expected missing index.html.gz error, got: ${missingGz.errors.join("; ")}`,
      );

      const missingBr = withSabotage("missing-br", (dir) => {
        fs.rmSync(path.join(dir, "index.html.br"));
      });
      assert.equal(missingBr.ok, false);
      assert.ok(
        missingBr.errors.some((e) => e.includes("index.html.br")),
        `Expected missing index.html.br error, got: ${missingBr.errors.join("; ")}`,
      );

      // PR-10 F3: deleting static `new URL("./...", import.meta.url)` runtime assets
      // (bootstrap.js / realm.js / web-bridge.js) must be rejected by module graph verification.
      const extractedDemo = extractRelativeModuleSpecifiers(
        'const a = new URL("./bootstrap.js", import.meta.url); const b = new URL(`../shared/helper.mjs`,import.meta.url); const ignored = new URL("nsh.wasm", import.meta.url);',
      );
      assert.deepEqual(extractedDemo.sort(), [
        "../shared/helper.mjs",
        "./bootstrap.js",
      ]);

      for (const runtimeAsset of ["bootstrap.js", "realm.js", "web-bridge.js"]) {
        const missingAsset = withSabotage(`missing-${runtimeAsset}`, (dir) => {
          const browserDir = fs
            .readdirSync(dir)
            .find((f) => /^browser\.[0-9a-f]+$/i.test(f));
          assert.ok(browserDir);
          fs.rmSync(path.join(dir, browserDir, runtimeAsset));
        });
        assert.equal(
          missingAsset.ok,
          false,
          `Expected missing ${runtimeAsset} to fail verifyWebDir`,
        );
        assert.ok(
          missingAsset.errors.some((e) => e.includes(runtimeAsset)),
          `Expected error mentioning ${runtimeAsset}, got: ${missingAsset.errors.join("; ")}`,
        );
      }
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it("Fix R2 (Round 1): verifyModuleDependencyGraph rejects escaping symlinks (./linked.js) and detects missing $-containing static specifiers (./missing$1.js)", () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "koe-web-r2-"));
    try {
      const siteDir = path.join(sandbox, "site");
      fs.mkdirSync(siteDir, { recursive: true });

      const outsideFile = path.join(sandbox, "outside-secret.js");
      fs.writeFileSync(outsideFile, "export const leaked = true;\n", "utf8");

      // 1. Escaping symlink ./linked.js referenced via new URL("./linked.js", import.meta.url)
      const linkedPath = path.join(siteDir, "linked.js");
      fs.symlinkSync(outsideFile, linkedPath);
      const entrySymlink = path.join(siteDir, "entry-symlink.js");
      fs.writeFileSync(
        entrySymlink,
        'const u = new URL("./linked.js", import.meta.url);\nexport default u;\n',
        "utf8",
      );

      const symlinkErrors = [];
      verifyModuleDependencyGraph(siteDir, [entrySymlink], symlinkErrors);
      assert.ok(
        symlinkErrors.some(
          (e) => e.includes("symlink escaping site directory") && e.includes("./linked.js"),
        ),
        `Expected symlink escape error for ./linked.js, got: ${symlinkErrors.join("; ")}`,
      );

      // 2. Escaping intermediate directory symlink (./sub/inside.js -> outside dir)
      const outsideSubDir = path.join(sandbox, "outside-dir");
      fs.mkdirSync(outsideSubDir, { recursive: true });
      fs.writeFileSync(path.join(outsideSubDir, "inside.js"), "export {};\n", "utf8");
      fs.symlinkSync(outsideSubDir, path.join(siteDir, "sub"));
      const entryDirSymlink = path.join(siteDir, "entry-dir-symlink.js");
      fs.writeFileSync(
        entryDirSymlink,
        'import "./sub/inside.js";\n',
        "utf8",
      );
      const dirSymlinkErrors = [];
      verifyModuleDependencyGraph(siteDir, [entryDirSymlink], dirSymlinkErrors);
      assert.ok(
        dirSymlinkErrors.some(
          (e) =>
            e.includes("symlink escaping site directory") &&
            e.includes("./sub/inside.js"),
        ),
        `Expected symlink escape error for ./sub/inside.js, got: ${dirSymlinkErrors.join("; ")}`,
      );

      // 3. Static relative paths containing `$` (e.g. ./missing$1.js) in single/double/template literals
      //    must be extracted and rejected when missing, while dynamic `${...}` templates stay ignored.
      const extracted = extractRelativeModuleSpecifiers(
        [
          'const a = new URL("./missing$1.js", import.meta.url);',
          "const b = new URL('./missing$2.js', import.meta.url);",
          "const c = new URL(`./missing$3.js`, import.meta.url);",
          'const d = import("./dyn$4.js");',
          "const e = import(`./dyn$5.js`);",
          "const ignored1 = new URL(`./${dynamic}.js`, import.meta.url);",
          "const ignored2 = import(`./${dynamic}.js`);",
        ].join("\n"),
      );
      assert.deepEqual(extracted.sort(), [
        "./dyn$4.js",
        "./dyn$5.js",
        "./missing$1.js",
        "./missing$2.js",
        "./missing$3.js",
      ]);

      const entryDollar = path.join(siteDir, "entry-dollar.js");
      fs.writeFileSync(
        entryDollar,
        'const u = new URL("./missing$1.js", import.meta.url);\nconst t = new URL(`./missing$2.js`, import.meta.url);\nexport { u, t };\n',
        "utf8",
      );
      const dollarErrors = [];
      verifyModuleDependencyGraph(siteDir, [entryDollar], dollarErrors);
      assert.ok(
        dollarErrors.some(
          (e) => e.includes("Missing runtime dependency") && e.includes("./missing$1.js"),
        ),
        `Expected missing dependency error for ./missing$1.js, got: ${dollarErrors.join("; ")}`,
      );
      assert.ok(
        dollarErrors.some(
          (e) => e.includes("Missing runtime dependency") && e.includes("./missing$2.js"),
        ),
        `Expected missing dependency error for ./missing$2.js, got: ${dollarErrors.join("; ")}`,
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("Fix R2.1 (Round 2): traverses symlinked module URL aliases independently, rejects directory symlink loops without hanging, and reports broken/missing entry modules", () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "koe-web-r21-"));
    try {
      const outsideAsset = path.join(sandbox, "outside.js");
      fs.writeFileSync(outsideAsset, "export const secret = 1;\n", "utf8");

      // Case 1: a/mod.js + symlink b/mod.js -> ../a/mod.js; b/asset.js is MISSING.
      // Must NOT skip b/mod.js after visiting a/mod.js!
      {
        const siteDir = path.join(sandbox, "alias-missing");
        fs.mkdirSync(path.join(siteDir, "a"), { recursive: true });
        fs.mkdirSync(path.join(siteDir, "b"), { recursive: true });
        fs.writeFileSync(
          path.join(siteDir, "a", "asset.js"),
          "export const ok = true;\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(siteDir, "a", "mod.js"),
          'const u = new URL("./asset.js", import.meta.url);\nexport default u;\n',
          "utf8",
        );
        fs.symlinkSync("../a/mod.js", path.join(siteDir, "b", "mod.js"));
        const entry = path.join(siteDir, "entry.js");
        fs.writeFileSync(
          entry,
          'import "./a/mod.js";\nimport "./b/mod.js";\n',
          "utf8",
        );

        const errors = [];
        const reachable = verifyModuleDependencyGraph(siteDir, [entry], errors);
        assert.ok(reachable.has("a/mod.js"));
        assert.ok(reachable.has("b/mod.js"));
        assert.ok(
          errors.some(
            (e) =>
              e.includes('imported by "b/mod.js"') && e.includes("./asset.js"),
          ),
          `Expected missing ./asset.js error from b/mod.js, got: ${errors.join("; ")}`,
        );
      }

      // Case 2: a/mod.js + symlink b/mod.js -> ../a/mod.js; b/asset.js -> ../../outside.js (escaping symlink).
      {
        const siteDir = path.join(sandbox, "alias-escape");
        fs.mkdirSync(path.join(siteDir, "a"), { recursive: true });
        fs.mkdirSync(path.join(siteDir, "b"), { recursive: true });
        fs.writeFileSync(
          path.join(siteDir, "a", "asset.js"),
          "export const ok = true;\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(siteDir, "a", "mod.js"),
          'const u = new URL("./asset.js", import.meta.url);\nexport default u;\n',
          "utf8",
        );
        fs.symlinkSync("../a/mod.js", path.join(siteDir, "b", "mod.js"));
        fs.symlinkSync("../../outside.js", path.join(siteDir, "b", "asset.js"));
        const entry = path.join(siteDir, "entry.js");
        fs.writeFileSync(
          entry,
          'import "./a/mod.js";\nimport "./b/mod.js";\n',
          "utf8",
        );

        const errors = [];
        verifyModuleDependencyGraph(siteDir, [entry], errors);
        assert.ok(
          errors.some(
            (e) =>
              e.includes('Module "b/mod.js"') &&
              e.includes("symlink escaping site directory") &&
              e.includes("./asset.js"),
          ),
          `Expected symlink escape error from b/mod.js for ./asset.js, got: ${errors.join("; ")}`,
        );
      }

      // Case 3: Directory symlink cycle (`loop -> .` or `nested/loop -> ..`) terminates immediately and is rejected.
      {
        const siteDir = path.join(sandbox, "dir-loop");
        fs.mkdirSync(path.join(siteDir, "nested"), { recursive: true });
        fs.symlinkSync("..", path.join(siteDir, "nested", "loop"));
        const entry = path.join(siteDir, "nested", "mod.js");
        fs.writeFileSync(
          entry,
          'import "./loop/nested/mod.js";\n',
          "utf8",
        );

        const errors = [];
        verifyModuleDependencyGraph(siteDir, [entry], errors);
        assert.ok(
          errors.some(
            (e) =>
              e.includes("disallowed directory symlink") &&
              e.includes("./loop/nested/mod.js"),
          ),
          `Expected directory symlink rejection without infinite loop, got: ${errors.join("; ")}`,
        );
      }

      // Case 4: Broken symlink entry module & missing entry module passed directly to verifyModuleDependencyGraph()
      // MUST record explicit errors (never silently skip).
      {
        const siteDir = path.join(sandbox, "broken-entry");
        fs.mkdirSync(siteDir, { recursive: true });
        const brokenEntry = path.join(siteDir, "broken.js");
        fs.symlinkSync("./does-not-exist.js", brokenEntry);
        const missingEntry = path.join(siteDir, "missing.js");

        const brokenErrors = [];
        verifyModuleDependencyGraph(siteDir, [brokenEntry], brokenErrors);
        assert.ok(
          brokenErrors.some((e) => e.includes("broken symlink")),
          `Expected explicit broken symlink error for entry, got: ${brokenErrors.join("; ")}`,
        );

        const missingErrors = [];
        verifyModuleDependencyGraph(siteDir, [missingEntry], missingErrors);
        assert.ok(
          missingErrors.some((e) => e.includes("Missing or invalid entry module")),
          `Expected explicit missing entry error, got: ${missingErrors.join("; ")}`,
        );
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
