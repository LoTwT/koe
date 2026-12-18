/**
 * NSH v0.10.0 `web.host` module & MediaSession lock-screen bridge for koe.
 *
 * Self-contained ES module with zero third-party or relative-import dependencies
 * because `nsh package --target web` copies `nsh.json` `web.host` verbatim as
 * `host.<hash>.js`.
 *
 * Behavior:
 * - Exports `createHost(player, options)` required by NSH Web (`nsh-start.*.js`)
 *   and headless `nsh test`.
 * - Hooks NSH Web's `playerElement()` and `playerClose()` via ref-counted
 *   registries (plus DOM `<audio>` observation), without mutating global
 *   `Audio.prototype.play` / `HTMLMediaElement.prototype.play` by default.
 * - Maintains an owner stack per `navigator.mediaSession` so disposing either an
 *   older host or a newer host preserves or restores the remaining live host's
 *   action handlers and playback state, clearing handlers only when the last
 *   host disposes.
 * - Filters stale/queued `play` events after `stop` and guards async `play()`
 *   rejections so delayed `pause` or failed playback never corrupts `playbackState`.
 * - Releases strong references and listeners immediately when an `Audio`
 *   instance is closed/emptied without a valid source.
 */

export const DEFAULT_MEDIA_TITLE = "koe · 英语盲听 / 日语清音";
export const EN_MEDIA_TITLE = "koe · 英语盲听";
export const JA_MEDIA_TITLE = "koe · 日语清音";
export const DEFAULT_SEEK_STEP_SECONDS = 3;

const SUPPORTED_ACTIONS = [
  "play",
  "pause",
  "seekbackward",
  "seekforward",
  "stop",
];

// Per-MediaSession owner stack, shared stopped-audio set, and ref-counted hook registries (GC-safe).
const mediaSessionOwnerStacks = new WeakMap();
const mediaSessionStoppedAudios = new WeakMap();
const playerElementHooks = new WeakMap();
const playerCloseHooks = new WeakMap();
const audioProtoPlayHooks = new WeakMap();

function isExternalUrl(value) {
  return typeof value === "string" && /^(https?:)?\/\//i.test(value.trim());
}

/**
 * Infer MediaSession metadata from an audio URL without any external artwork.
 *
 * @param {string | null | undefined} src
 * @param {{ title?: string; artist?: string; album?: string; artwork?: Array<{ src?: string }> } | null} [override]
 */
export function inferTrackMetadata(src, override = null) {
  const source = typeof src === "string" ? src : "";
  let title = DEFAULT_MEDIA_TITLE;
  let album = "koe";

  if (/(?:^|[/:_-])(ja|kana)(?:[/:_.-]|$)|hiragana|katakana/i.test(source)) {
    title = JA_MEDIA_TITLE;
    album = "JA 日语";
  } else if (
    /(?:^|[/:_-])en(?:[/:_.-]|$)|koe-cdn\.eruoo\.dev|seed|segment|blind/i.test(
      source,
    )
  ) {
    title = EN_MEDIA_TITLE;
    album = "EN 英语";
  }

  const base = {
    title,
    artist: "koe",
    album,
  };

  if (!override || typeof override !== "object") {
    return base;
  }

  const merged = {
    title:
      typeof override.title === "string" && override.title.trim().length > 0
        ? override.title.trim()
        : base.title,
    artist:
      typeof override.artist === "string" && override.artist.trim().length > 0
        ? override.artist.trim()
        : base.artist,
    album:
      typeof override.album === "string" && override.album.trim().length > 0
        ? override.album.trim()
        : base.album,
  };

  // Never permit external artwork URLs (keeps lock screen zero-external-link).
  if (Array.isArray(override.artwork)) {
    const localArtwork = override.artwork.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof item.src === "string" &&
        item.src.trim().length > 0 &&
        !isExternalUrl(item.src),
    );
    if (localArtwork.length > 0) {
      merged.artwork = localArtwork;
    }
  }

  return merged;
}

function safeSetActionHandler(mediaSession, action, handler) {
  if (typeof mediaSession?.setActionHandler !== "function") {
    return false;
  }
  try {
    mediaSession.setActionHandler(action, handler);
    return true;
  } catch {
    return false;
  }
}

function safeUpdatePositionState(mediaSession, audio) {
  if (typeof mediaSession?.setPositionState !== "function" || !audio) {
    return;
  }
  const duration = Number(audio.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    return;
  }
  const rawPosition = Number(audio.currentTime);
  const position = Number.isFinite(rawPosition)
    ? Math.min(duration, Math.max(0, rawPosition))
    : 0;
  const rawRate = Number(audio.playbackRate);
  const playbackRate =
    Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;

  try {
    mediaSession.setPositionState({
      duration,
      playbackRate,
      position,
    });
  } catch {
    // Some Safari versions reject setPositionState during buffering/transitions.
  }
}

function createMetadataObject(meta, MediaMetadataCtor) {
  if (typeof MediaMetadataCtor === "function") {
    try {
      return new MediaMetadataCtor(meta);
    } catch {
      // Fall through to plain object fallback if constructor is unavailable/strict.
    }
  }
  return { ...meta };
}

function getAudioSource(audio, sourceHint) {
  if (audio && typeof audio.currentSrc === "string" && audio.currentSrc) {
    return audio.currentSrc;
  }
  if (audio && typeof audio.src === "string" && audio.src) {
    return audio.src;
  }
  if (audio && typeof audio.getAttribute === "function") {
    try {
      const attr = audio.getAttribute("src");
      if (typeof attr === "string" && attr) {
        return attr;
      }
    } catch {
      // Ignore custom stub errors.
    }
  }
  return typeof sourceHint === "string" ? sourceHint : "";
}

function isAudioElementLike(node) {
  if (!node || typeof node !== "object") {
    return false;
  }
  if (typeof node.addEventListener !== "function") {
    return false;
  }
  if (typeof node.play !== "function" || typeof node.pause !== "function") {
    return false;
  }
  if (typeof node.tagName === "string") {
    return node.tagName.toUpperCase() === "AUDIO";
  }
  return true;
}

function attachPlayerElementHook(player, callback) {
  if (!player || typeof player.playerElement !== "function") {
    return null;
  }
  let record = playerElementHooks.get(player);
  if (!record) {
    const original = player.playerElement;
    const callbacks = new Set();
    const wrapped = function koeMediaSessionPlayerElement(entry) {
      const el = original.call(this, entry);
      if (el) {
        for (const cb of [...callbacks]) {
          try {
            cb(el, entry);
          } catch {
            // Isolate observer failures from NSH runtime.
          }
        }
      }
      return el;
    };
    record = { original, wrapped, callbacks };
    playerElementHooks.set(player, record);
    player.playerElement = wrapped;
  }
  record.callbacks.add(callback);
  return () => {
    record.callbacks.delete(callback);
    if (record.callbacks.size === 0) {
      if (player.playerElement === record.wrapped) {
        player.playerElement = record.original;
      }
      playerElementHooks.delete(player);
    }
  };
}

function attachPlayerCloseHook(player, callback) {
  if (!player || typeof player.playerClose !== "function") {
    return null;
  }
  let record = playerCloseHooks.get(player);
  if (!record) {
    const original = player.playerClose;
    const callbacks = new Set();
    const wrapped = function koeMediaSessionPlayerClose(id) {
      const el = this?.audio?.players?.get?.(id)?.el ?? null;
      const result = original.call(this, id);
      if (el) {
        for (const cb of [...callbacks]) {
          try {
            cb(el);
          } catch {
            // Isolate observer failures from NSH runtime.
          }
        }
      }
      return result;
    };
    record = { original, wrapped, callbacks };
    playerCloseHooks.set(player, record);
    player.playerClose = wrapped;
  }
  record.callbacks.add(callback);
  return () => {
    record.callbacks.delete(callback);
    if (record.callbacks.size === 0) {
      if (player.playerClose === record.wrapped) {
        player.playerClose = record.original;
      }
      playerCloseHooks.delete(player);
    }
  };
}

function attachPrototypePlayHook(protoTarget, callback) {
  if (!protoTarget || typeof protoTarget.play !== "function") {
    return null;
  }
  let record = audioProtoPlayHooks.get(protoTarget);
  if (!record) {
    const original = protoTarget.play;
    const callbacks = new Set();
    const wrapped = function koeMediaSessionAudioPlay(...args) {
      if (isAudioElementLike(this)) {
        for (const cb of [...callbacks]) {
          try {
            cb(this);
          } catch {
            // Isolate observer failures.
          }
        }
      }
      return original.apply(this, args);
    };
    record = { original, wrapped, callbacks };
    audioProtoPlayHooks.set(protoTarget, record);
    protoTarget.play = wrapped;
  }
  record.callbacks.add(callback);
  return () => {
    record.callbacks.delete(callback);
    if (record.callbacks.size === 0) {
      if (protoTarget.play === record.wrapped) {
        protoTarget.play = record.original;
      }
      audioProtoPlayHooks.delete(protoTarget);
    }
  };
}

/**
 * Install MediaSession synchronization for NSH Web audio playback.
 *
 * @param {{
 *   player?: any;
 *   navigator?: any;
 *   document?: any;
 *   MediaMetadata?: any;
 *   MutationObserver?: any;
 *   HTMLAudioElement?: any;
 *   HTMLMediaElement?: any;
 *   seekStepSeconds?: number;
 *   observeDocument?: boolean;
 *   wrapAudioPrototype?: boolean;
 * }} [options]
 */
export function installMediaSessionBridge(options = {}) {
  const nav =
    "navigator" in options
      ? options.navigator
      : typeof globalThis !== "undefined"
        ? globalThis.navigator
        : undefined;
  const mediaSession = nav?.mediaSession ?? null;

  const doc =
    "document" in options
      ? options.document
      : typeof globalThis !== "undefined"
        ? globalThis.document
        : undefined;

  const MediaMetadataCtor =
    "MediaMetadata" in options
      ? options.MediaMetadata
      : typeof globalThis !== "undefined"
        ? globalThis.MediaMetadata
        : undefined;

  const MutationObserverCtor =
    "MutationObserver" in options
      ? options.MutationObserver
      : typeof globalThis !== "undefined"
        ? globalThis.MutationObserver
        : undefined;

  const AudioElementCtor =
    "HTMLAudioElement" in options
      ? options.HTMLAudioElement
      : typeof globalThis !== "undefined"
        ? globalThis.HTMLAudioElement
        : undefined;

  const MediaElementCtor =
    "HTMLMediaElement" in options
      ? options.HTMLMediaElement
      : typeof globalThis !== "undefined"
        ? globalThis.HTMLMediaElement
        : undefined;

  const seekStepSeconds =
    Number.isFinite(options.seekStepSeconds) && options.seekStepSeconds > 0
      ? options.seekStepSeconds
      : DEFAULT_SEEK_STEP_SECONDS;

  const supported = Boolean(mediaSession && typeof mediaSession === "object");
  const ownerToken = Symbol("koe.mediaSession.owner");
  let disposed = false;
  let activeAudio = null;
  let activeSourceHint = "";
  let metadataOverride = null;
  let lastKnownPlaybackState = "none";
  let playOpSeq = 0;
  let localStoppedAudio = null;

  function getSharedStoppedSet(create = false) {
    if (!supported) {
      return null;
    }
    let set = mediaSessionStoppedAudios.get(mediaSession);
    if (!set && create) {
      set = new WeakSet();
      mediaSessionStoppedAudios.set(mediaSession, set);
    }
    return set ?? null;
  }

  function isAudioStopped(audio) {
    if (!audio) {
      return false;
    }
    if (localStoppedAudio === audio) {
      return true;
    }
    return Boolean(getSharedStoppedSet(false)?.has(audio));
  }

  function markAudioStopped(audio) {
    if (!audio) {
      return;
    }
    localStoppedAudio = audio;
    getSharedStoppedSet(true)?.add(audio);
  }

  function clearAudioStopped(audio) {
    if (!audio) {
      return;
    }
    if (localStoppedAudio === audio) {
      localStoppedAudio = null;
    }
    getSharedStoppedSet(false)?.delete(audio);
  }

  // Map<Audio, { cleanup: () => void, sourceHint: string }> so emptied/disposed
  // elements are completely released without retaining strong references.
  const boundAudioCleanups = new Map();
  const hookCleanups = [];
  const registeredActions = [];

  function isCurrentOwner() {
    if (!supported || disposed) {
      return false;
    }
    const stack = mediaSessionOwnerStacks.get(mediaSession);
    return Boolean(
      stack && stack.length > 0 && stack[stack.length - 1].token === ownerToken,
    );
  }

  function setPlaybackState(state) {
    lastKnownPlaybackState = state;
    if (!isCurrentOwner()) {
      return;
    }
    try {
      mediaSession.playbackState = state;
    } catch {
      // Ignore read-only or unsupported playbackState implementations.
    }
  }

  function syncMetadata(audio, sourceHint) {
    if (!isCurrentOwner()) {
      return;
    }
    const src = getAudioSource(audio, sourceHint);
    const meta = inferTrackMetadata(src, metadataOverride);
    try {
      mediaSession.metadata = createMetadataObject(meta, MediaMetadataCtor);
    } catch {
      // Gracefully ignore browsers rejecting metadata assignment.
    }
  }

  function syncPosition(audio) {
    if (!isCurrentOwner()) {
      return;
    }
    safeUpdatePositionState(mediaSession, audio);
  }

  function activateAudio(audio, sourceHint, playbackState) {
    if (disposed) {
      return;
    }
    activeAudio = audio;
    activeSourceHint =
      typeof sourceHint === "string" && sourceHint.length > 0
        ? sourceHint
        : boundAudioCleanups.get(audio)?.sourceHint ?? "";
    if (playbackState === "playing") {
      clearAudioStopped(audio);
    }
    syncMetadata(audio, activeSourceHint);
    if (playbackState) {
      setPlaybackState(playbackState);
    }
    syncPosition(audio);
  }

  function unbindAudioElement(audio) {
    const record = boundAudioCleanups.get(audio);
    if (record) {
      boundAudioCleanups.delete(audio);
      try {
        record.cleanup();
      } catch {
        // Ignore teardown errors on already-released media elements.
      }
    }
    clearAudioStopped(audio);
    if (activeAudio === audio) {
      playOpSeq += 1;
      activeAudio = null;
      activeSourceHint = "";
      setPlaybackState("none");
    }
  }

  function bindAudioElement(audio, bindOptions = {}) {
    if (!isAudioElementLike(audio) || disposed) {
      return false;
    }
    const nextHint =
      typeof bindOptions.sourceHint === "string" ? bindOptions.sourceHint : "";

    const existing = boundAudioCleanups.get(audio);
    if (existing) {
      if (nextHint) {
        existing.sourceHint = nextHint;
        if (audio === activeAudio) {
          activeSourceHint = nextHint;
          syncMetadata(audio, activeSourceHint);
        }
      }
      return true;
    }

    const record = {
      sourceHint: nextHint,
      cleanup: () => {},
    };

    const onPlay = () => {
      if (disposed || !boundAudioCleanups.has(audio)) {
        return;
      }
      // Ignore stale/queued `play` events arriving after pause/end/stop.
      if (audio.paused !== false || audio.ended) {
        return;
      }
      // Do not allow a queued pre-stop `play` event to clear stopped state;
      // genuine post-stop resumption clears stopped state on `playing` or
      // resolved `handlePlay()`.
      if (isAudioStopped(audio)) {
        return;
      }
      activeAudio = audio;
      activeSourceHint = record.sourceHint;
      syncMetadata(audio, record.sourceHint);
      setPlaybackState("playing");
      syncPosition(audio);
    };
    const onPlaying = () => {
      if (disposed || !boundAudioCleanups.has(audio)) {
        return;
      }
      // Ignore stale queued `playing` if element is already paused or ended.
      if (audio.paused !== false || audio.ended) {
        return;
      }
      playOpSeq += 1;
      clearAudioStopped(audio);
      activateAudio(audio, record.sourceHint, "playing");
    };
    const onPause = () => {
      if (disposed || activeAudio !== audio) {
        return;
      }
      // Ignore asynchronous `pause` emitted immediately after explicit `stop`
      // by any owner sharing this `mediaSession`.
      if (isAudioStopped(audio)) {
        lastKnownPlaybackState = "none";
        return;
      }
      playOpSeq += 1;
      setPlaybackState(audio.ended ? "none" : "paused");
      syncPosition(audio);
    };
    const onEnded = () => {
      if (disposed || activeAudio !== audio) {
        return;
      }
      playOpSeq += 1;
      clearAudioStopped(audio);
      setPlaybackState("none");
    };
    const onMetaOrSeek = () => {
      if (disposed || activeAudio !== audio) {
        return;
      }
      syncMetadata(audio, record.sourceHint);
      syncPosition(audio);
    };
    const onEmptied = () => {
      if (disposed) {
        return;
      }
      // NSH playerClose() calls pause(), removeAttribute("src"), load() -> emptied.
      // Release listeners and strong references immediately when source is gone.
      if (!getAudioSource(audio, "")) {
        unbindAudioElement(audio);
      }
    };
    const onError = () => {
      if (disposed || activeAudio !== audio) {
        return;
      }
      playOpSeq += 1;
      if (!getAudioSource(audio, "")) {
        unbindAudioElement(audio);
      } else {
        setPlaybackState(
          audio.paused === false && !audio.ended ? "playing" : "paused",
        );
      }
    };

    const listeners = [
      ["play", onPlay],
      ["playing", onPlaying],
      ["pause", onPause],
      ["ended", onEnded],
      ["loadedmetadata", onMetaOrSeek],
      ["durationchange", onMetaOrSeek],
      ["ratechange", onMetaOrSeek],
      ["seeked", onMetaOrSeek],
      ["emptied", onEmptied],
      ["error", onError],
    ];

    for (const [event, fn] of listeners) {
      try {
        audio.addEventListener(event, fn);
      } catch {
        // Ignore broken custom audio mocks.
      }
    }

    record.cleanup = () => {
      if (typeof audio.removeEventListener !== "function") {
        return;
      }
      for (const [event, fn] of listeners) {
        try {
          audio.removeEventListener(event, fn);
        } catch {
          // Ignore teardown errors.
        }
      }
    };

    boundAudioCleanups.set(audio, record);

    if (audio.paused === false && !audio.ended) {
      activateAudio(audio, record.sourceHint, "playing");
    }

    return true;
  }

  function handlePlay() {
    if (!activeAudio || disposed || !isCurrentOwner()) {
      return;
    }
    const targetAudio = activeAudio;
    const prevState = mediaSession?.playbackState ?? lastKnownPlaybackState;
    const opSeq = ++playOpSeq;

    let result;
    try {
      result = targetAudio.play();
    } catch {
      if (activeAudio === targetAudio && playOpSeq === opSeq) {
        const fallbackState =
          isAudioStopped(targetAudio) ||
          prevState === "none" ||
          targetAudio.ended ||
          !getAudioSource(targetAudio, activeSourceHint)
            ? "none"
            : "paused";
        setPlaybackState(fallbackState);
      }
      return;
    }

    if (result && typeof result.then === "function") {
      result.then(
        () => {
          if (
            disposed ||
            !isCurrentOwner() ||
            activeAudio !== targetAudio ||
            playOpSeq !== opSeq
          ) {
            return;
          }
          if (targetAudio.paused === false && !targetAudio.ended) {
            clearAudioStopped(targetAudio);
            setPlaybackState("playing");
            syncPosition(targetAudio);
          }
        },
        () => {
          if (
            disposed ||
            !isCurrentOwner() ||
            activeAudio !== targetAudio ||
            playOpSeq !== opSeq
          ) {
            return;
          }
          const fallbackState =
            isAudioStopped(targetAudio) ||
            prevState === "none" ||
            targetAudio.ended ||
            !getAudioSource(targetAudio, activeSourceHint)
              ? "none"
              : "paused";
          setPlaybackState(fallbackState);
          syncPosition(targetAudio);
        },
      );
    } else if (
      activeAudio === targetAudio &&
      playOpSeq === opSeq &&
      targetAudio.paused === false &&
      !targetAudio.ended
    ) {
      clearAudioStopped(targetAudio);
      setPlaybackState("playing");
      syncPosition(targetAudio);
    }
  }

  function handlePause() {
    if (!activeAudio || disposed || !isCurrentOwner()) {
      return;
    }
    const targetAudio = activeAudio;
    playOpSeq += 1;
    try {
      targetAudio.pause();
    } catch {
      // Ignore pause errors.
    }
    if (activeAudio === targetAudio && !isAudioStopped(targetAudio)) {
      setPlaybackState(targetAudio.ended ? "none" : "paused");
      syncPosition(targetAudio);
    }
  }

  function handleSeekBackward(details) {
    if (!activeAudio || disposed || !isCurrentOwner()) {
      return;
    }
    const rawOffset = Number(details?.seekOffset);
    const offset =
      Number.isFinite(rawOffset) && rawOffset > 0
        ? rawOffset
        : seekStepSeconds;
    const current = Number(activeAudio.currentTime);
    const baseTime = Number.isFinite(current) ? current : 0;
    const nextTime = Math.max(0, baseTime - offset);
    try {
      activeAudio.currentTime = nextTime;
      syncPosition(activeAudio);
    } catch {
      // Ignore seek errors when media is not yet seekable.
    }
  }

  function handleSeekForward(details) {
    if (!activeAudio || disposed || !isCurrentOwner()) {
      return;
    }
    const rawOffset = Number(details?.seekOffset);
    const offset =
      Number.isFinite(rawOffset) && rawOffset > 0
        ? rawOffset
        : seekStepSeconds;
    const current = Number(activeAudio.currentTime);
    const baseTime = Number.isFinite(current) ? current : 0;
    const duration = Number(activeAudio.duration);
    const rawNext = baseTime + offset;
    const nextTime =
      Number.isFinite(duration) && duration >= 0
        ? Math.min(duration, rawNext)
        : rawNext;
    try {
      activeAudio.currentTime = Math.max(0, nextTime);
      syncPosition(activeAudio);
    } catch {
      // Ignore seek errors when media is not yet seekable.
    }
  }

  function handleStop() {
    if (disposed || !isCurrentOwner()) {
      return;
    }
    playOpSeq += 1;
    if (!activeAudio) {
      localStoppedAudio = null;
      setPlaybackState("none");
      return;
    }
    const targetAudio = activeAudio;
    // Mark stopped on shared MediaSession BEFORE calling pause() so synchronous
    // or delayed `pause` events across all hosts cannot overwrite `"none"`.
    markAudioStopped(targetAudio);
    setPlaybackState("none");
    try {
      targetAudio.pause();
    } catch {
      // Ignore pause errors during stop.
    }
    try {
      targetAudio.currentTime = 0;
    } catch {
      // Ignore reset errors if media is unloaded.
    }
    setPlaybackState("none");
    syncPosition(targetAudio);
  }

  const actionHandlers = {
    play: handlePlay,
    pause: handlePause,
    seekbackward: handleSeekBackward,
    seekforward: handleSeekForward,
    stop: handleStop,
  };

  function registerHandlersAndRestoreState(restoreExistingState) {
    if (!supported || disposed) {
      return;
    }
    registeredActions.length = 0;
    for (const action of SUPPORTED_ACTIONS) {
      if (safeSetActionHandler(mediaSession, action, actionHandlers[action])) {
        registeredActions.push(action);
      }
    }
    if (restoreExistingState) {
      if (activeAudio) {
        syncMetadata(activeAudio, activeSourceHint);
        const derivedState =
          isAudioStopped(activeAudio) || activeAudio.ended
            ? "none"
            : activeAudio.paused === false
              ? "playing"
              : lastKnownPlaybackState;
        setPlaybackState(derivedState);
        syncPosition(activeAudio);
      } else {
        setPlaybackState(lastKnownPlaybackState);
      }
    }
  }

  if (supported) {
    let stack = mediaSessionOwnerStacks.get(mediaSession);
    if (!stack) {
      stack = [];
      mediaSessionOwnerStacks.set(mediaSession, stack);
    }
    stack.push({
      token: ownerToken,
      activate: () => registerHandlersAndRestoreState(true),
    });
    registerHandlersAndRestoreState(false);
  }

  // Hook 1: Observe NSH Web player's detached `new Audio()` lifecycle via ref-counted hooks.
  const player = options.player;
  if (player && typeof player === "object") {
    const unhookElement = attachPlayerElementHook(player, (el, entry) => {
      bindAudioElement(el, { sourceHint: entry?.src });
    });
    if (unhookElement) {
      hookCleanups.push(unhookElement);
    }

    const unhookClose = attachPlayerCloseHook(player, (el) => {
      unbindAudioElement(el);
    });
    if (unhookClose) {
      hookCleanups.push(unhookClose);
    }

    const existingPlayers = player.audio?.players;
    if (existingPlayers && typeof existingPlayers.values === "function") {
      for (const entry of existingPlayers.values()) {
        if (entry?.el) {
          bindAudioElement(entry.el, { sourceHint: entry.src });
        }
      }
    }
  }

  // Hook 2: Observe DOM <audio> elements (existing + dynamically added).
  const shouldObserveDoc = options.observeDocument !== false;
  if (shouldObserveDoc && doc && typeof doc === "object") {
    if (typeof doc.querySelectorAll === "function") {
      try {
        for (const el of doc.querySelectorAll("audio")) {
          bindAudioElement(el);
        }
      } catch {
        // Ignore query failures in non-standard document stubs.
      }
    }

    const rootNode = doc.documentElement ?? doc.body ?? null;
    if (typeof MutationObserverCtor === "function" && rootNode) {
      try {
        const observer = new MutationObserverCtor((mutations) => {
          for (const mutation of mutations ?? []) {
            for (const node of mutation?.addedNodes ?? []) {
              if (isAudioElementLike(node)) {
                bindAudioElement(node);
              } else if (typeof node?.querySelectorAll === "function") {
                for (const nested of node.querySelectorAll("audio")) {
                  bindAudioElement(nested);
                }
              }
            }
          }
        });
        observer.observe(rootNode, { childList: true, subtree: true });
        hookCleanups.push(() => {
          try {
            observer.disconnect();
          } catch {
            // Ignore observer disconnect errors.
          }
        });
      } catch {
        // Ignore MutationObserver failures.
      }
    }
  }

  // Hook 3: Opt-in ref-counted prototype `.play()` hook (disabled by default).
  const shouldWrapProto = options.wrapAudioPrototype === true;
  const protoTarget =
    AudioElementCtor?.prototype ?? MediaElementCtor?.prototype ?? null;
  if (shouldWrapProto && protoTarget) {
    const unhookProto = attachPrototypePlayHook(protoTarget, (audioEl) => {
      bindAudioElement(audioEl);
    });
    if (unhookProto) {
      hookCleanups.push(unhookProto);
    }
  }

  return {
    supported,
    registeredActions: [...registeredActions],
    bindAudioElement,
    unbindAudioElement,
    getActiveAudio() {
      return activeAudio;
    },
    getTrackedCount() {
      return boundAudioCleanups.size;
    },
    setMetadata(override) {
      if (disposed) {
        return;
      }
      metadataOverride =
        override && typeof override === "object" ? { ...override } : null;
      if (activeAudio) {
        syncMetadata(activeAudio, activeSourceHint);
      } else if (isCurrentOwner()) {
        const meta = inferTrackMetadata(activeSourceHint, metadataOverride);
        try {
          mediaSession.metadata = createMetadataObject(meta, MediaMetadataCtor);
        } catch {
          // Ignore unsupported metadata assignment.
        }
      }
    },
    clear() {
      if (disposed) {
        return;
      }
      playOpSeq += 1;
      if (activeAudio) {
        clearAudioStopped(activeAudio);
      }
      activeAudio = null;
      localStoppedAudio = null;
      activeSourceHint = "";
      metadataOverride = null;
      setPlaybackState("none");
    },
    dispose() {
      if (disposed) {
        return;
      }
      const wasTopOwner = isCurrentOwner();
      disposed = true;
      playOpSeq += 1;

      for (const cleanup of hookCleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // Ignore individual hook teardown errors.
        }
      }

      for (const audio of [...boundAudioCleanups.keys()]) {
        const record = boundAudioCleanups.get(audio);
        boundAudioCleanups.delete(audio);
        try {
          record?.cleanup();
        } catch {
          // Ignore audio listener teardown errors.
        }
      }

      if (supported) {
        const stack = mediaSessionOwnerStacks.get(mediaSession);
        if (stack) {
          const idx = stack.findIndex((entry) => entry.token === ownerToken);
          if (idx !== -1) {
            stack.splice(idx, 1);
          }
          if (stack.length === 0) {
            mediaSessionOwnerStacks.delete(mediaSession);
            for (const action of registeredActions) {
              safeSetActionHandler(mediaSession, action, null);
            }
          } else if (wasTopOwner) {
            // Immediately restore the next surviving live host's handlers & state.
            const nextOwner = stack[stack.length - 1];
            try {
              nextOwner.activate();
            } catch {
              // Ignore restoration errors from custom stubs.
            }
          }
        }
      }

      // Note: intentionally do NOT clear shared stopped state for activeAudio on
      // host dispose so surviving owners sharing `mediaSession` keep stop guards.
      activeAudio = null;
      localStoppedAudio = null;
      activeSourceHint = "";
      metadataOverride = null;
    },
  };
}

/**
 * NSH `web.host` entrypoint invoked by `nsh-start.*.js` (and headless `nsh test`)
 * before the app module starts.
 *
 * Does not mutate global `Audio.prototype.play` by default; hooks NSH's native
 * `player.playerElement()` / `player.playerClose()` plus DOM `<audio>` elements.
 *
 * @param {any} player
 * @param {object} [options]
 */
export function createHost(player, options = {}) {
  const bridge = installMediaSessionBridge({
    player,
    wrapAudioPrototype: false,
    ...options,
  });

  return {
    call(name, args) {
      if (
        name === "mediaSession.setMetadata" &&
        args &&
        typeof args === "object"
      ) {
        bridge.setMetadata(args);
        return true;
      }
      if (name === "mediaSession.clear") {
        bridge.clear();
        return true;
      }
      return null;
    },
    dispose() {
      bridge.dispose();
    },
  };
}
