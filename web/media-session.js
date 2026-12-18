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
 * - Tracks `HTMLAudioElement` playback created by NSH Web's `playerElement()`
 *   (which instantiates detached `new Audio()` elements not appended to DOM),
 *   as well as any DOM `<audio>` elements or prototype `.play()` calls.
 * - Synchronizes `navigator.mediaSession.metadata`, `playbackState`, and
 *   `setPositionState`, and registers `play`, `pause`, `seekbackward` (-3s,
 *   clamped >= 0), `seekforward`, and `stop` handlers.
 * - Degrades silently in headless QuickJS, Node, or browsers without
 *   `navigator.mediaSession`, `MediaMetadata`, or specific action handlers.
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
  let disposed = false;
  let activeAudio = null;
  let activeSourceHint = "";
  let metadataOverride = null;

  const boundElements = new WeakSet();
  const cleanupCallbacks = [];
  const registeredActions = [];

  function setPlaybackState(state) {
    if (!supported || disposed) {
      return;
    }
    try {
      mediaSession.playbackState = state;
    } catch {
      // Ignore read-only or unsupported playbackState implementations.
    }
  }

  function syncMetadata(audio, sourceHint) {
    if (!supported || disposed) {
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

  function activateAudio(audio, sourceHint, playbackState) {
    activeAudio = audio;
    if (typeof sourceHint === "string" && sourceHint.length > 0) {
      activeSourceHint = sourceHint;
    }
    syncMetadata(audio, activeSourceHint);
    if (playbackState) {
      setPlaybackState(playbackState);
    }
    safeUpdatePositionState(mediaSession, audio);
  }

  function bindAudioElement(audio, bindOptions = {}) {
    if (!isAudioElementLike(audio) || disposed) {
      return false;
    }
    if (boundElements.has(audio)) {
      if (
        audio === activeAudio &&
        typeof bindOptions.sourceHint === "string" &&
        bindOptions.sourceHint.length > 0
      ) {
        activeSourceHint = bindOptions.sourceHint;
        syncMetadata(audio, activeSourceHint);
      }
      return true;
    }

    boundElements.add(audio);
    const sourceHint =
      typeof bindOptions.sourceHint === "string" ? bindOptions.sourceHint : "";

    const onPlay = () => activateAudio(audio, sourceHint, "playing");
    const onPlaying = () => activateAudio(audio, sourceHint, "playing");
    const onPause = () => {
      if (activeAudio !== audio) {
        return;
      }
      setPlaybackState(audio.ended ? "none" : "paused");
      safeUpdatePositionState(mediaSession, audio);
    };
    const onEnded = () => {
      if (activeAudio !== audio) {
        return;
      }
      setPlaybackState("none");
    };
    const onMetaOrSeek = () => {
      if (activeAudio !== audio) {
        return;
      }
      syncMetadata(audio, sourceHint);
      safeUpdatePositionState(mediaSession, audio);
    };
    const onEmptiedOrError = () => {
      if (activeAudio !== audio) {
        return;
      }
      if (!getAudioSource(audio, "")) {
        setPlaybackState("none");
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
      ["emptied", onEmptiedOrError],
      ["error", onEmptiedOrError],
    ];

    for (const [event, fn] of listeners) {
      try {
        audio.addEventListener(event, fn);
      } catch {
        // Ignore broken custom audio mocks.
      }
    }

    cleanupCallbacks.push(() => {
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
    });

    if (audio.paused === false && !audio.ended) {
      activateAudio(audio, sourceHint, "playing");
    }

    return true;
  }

  function handlePlay() {
    if (!activeAudio) {
      return;
    }
    try {
      const result = activeAudio.play();
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
      setPlaybackState("playing");
      safeUpdatePositionState(mediaSession, activeAudio);
    } catch {
      // Ignore playback errors triggered from lock screen.
    }
  }

  function handlePause() {
    if (!activeAudio) {
      return;
    }
    try {
      activeAudio.pause();
      setPlaybackState("paused");
      safeUpdatePositionState(mediaSession, activeAudio);
    } catch {
      // Ignore pause errors.
    }
  }

  function handleSeekBackward(details) {
    if (!activeAudio) {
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
      safeUpdatePositionState(mediaSession, activeAudio);
    } catch {
      // Ignore seek errors when media is not yet seekable.
    }
  }

  function handleSeekForward(details) {
    if (!activeAudio) {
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
      safeUpdatePositionState(mediaSession, activeAudio);
    } catch {
      // Ignore seek errors when media is not yet seekable.
    }
  }

  function handleStop() {
    if (!activeAudio) {
      setPlaybackState("none");
      return;
    }
    try {
      activeAudio.pause();
    } catch {
      // Ignore pause errors during stop.
    }
    try {
      activeAudio.currentTime = 0;
    } catch {
      // Ignore reset errors if media is unloaded.
    }
    setPlaybackState("none");
    safeUpdatePositionState(mediaSession, activeAudio);
  }

  if (supported) {
    const actionHandlers = {
      play: handlePlay,
      pause: handlePause,
      seekbackward: handleSeekBackward,
      seekforward: handleSeekForward,
      stop: handleStop,
    };

    for (const action of SUPPORTED_ACTIONS) {
      if (safeSetActionHandler(mediaSession, action, actionHandlers[action])) {
        registeredActions.push(action);
      }
    }
  }

  // Hook 1: Observe NSH Web player's detached `new Audio()` instances directly.
  const player = options.player;
  if (player && typeof player === "object") {
    if (typeof player.playerElement === "function") {
      const originalPlayerElement = player.playerElement;
      const wrappedPlayerElement = function koeMediaSessionPlayerElement(
        entry,
      ) {
        const el = originalPlayerElement.call(this, entry);
        if (el) {
          bindAudioElement(el, { sourceHint: entry?.src });
        }
        return el;
      };
      player.playerElement = wrappedPlayerElement;
      cleanupCallbacks.push(() => {
        if (player.playerElement === wrappedPlayerElement) {
          player.playerElement = originalPlayerElement;
        }
      });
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
        cleanupCallbacks.push(() => {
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

  // Hook 3: Belt-and-suspenders prototype `.play()` hook for detached `new Audio()`.
  const shouldWrapProto = options.wrapAudioPrototype === true;
  const protoTarget =
    AudioElementCtor?.prototype ?? MediaElementCtor?.prototype ?? null;
  if (shouldWrapProto && protoTarget && typeof protoTarget.play === "function") {
    const originalPlay = protoTarget.play;
    const wrappedPlay = function koeMediaSessionAudioPlay(...args) {
      if (isAudioElementLike(this)) {
        bindAudioElement(this);
        activateAudio(this, getAudioSource(this, ""), "playing");
      }
      return originalPlay.apply(this, args);
    };
    protoTarget.play = wrappedPlay;
    cleanupCallbacks.push(() => {
      if (protoTarget.play === wrappedPlay) {
        protoTarget.play = originalPlay;
      }
    });
  }

  return {
    supported,
    registeredActions: [...registeredActions],
    bindAudioElement,
    getActiveAudio() {
      return activeAudio;
    },
    setMetadata(override) {
      metadataOverride =
        override && typeof override === "object" ? { ...override } : null;
      if (activeAudio) {
        syncMetadata(activeAudio, activeSourceHint);
      } else if (supported && !disposed) {
        const meta = inferTrackMetadata(activeSourceHint, metadataOverride);
        try {
          mediaSession.metadata = createMetadataObject(meta, MediaMetadataCtor);
        } catch {
          // Ignore unsupported metadata assignment.
        }
      }
    },
    clear() {
      activeAudio = null;
      activeSourceHint = "";
      metadataOverride = null;
      setPlaybackState("none");
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const cleanup of cleanupCallbacks.splice(0)) {
        try {
          cleanup();
        } catch {
          // Ignore individual cleanup errors.
        }
      }
      if (supported) {
        for (const action of registeredActions) {
          safeSetActionHandler(mediaSession, action, null);
        }
      }
      activeAudio = null;
      activeSourceHint = "";
      metadataOverride = null;
    },
  };
}

/**
 * NSH `web.host` entrypoint invoked by `nsh-start.*.js` (and headless `nsh test`)
 * before the app module starts.
 *
 * @param {any} player
 * @param {object} [options]
 */
export function createHost(player, options = {}) {
  const bridge = installMediaSessionBridge({
    player,
    wrapAudioPrototype: Boolean(
      typeof globalThis !== "undefined" &&
        globalThis.navigator?.mediaSession &&
        !options.disablePrototypeWrap,
    ),
    ...options,
  });

  return {
    call(name, args) {
      if (name === "mediaSession.setMetadata" && args && typeof args === "object") {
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
