import {
  cleanup,
  computed,
  effect,
  Scroll,
  signal,
  Text,
  View,
  type Accessor,
} from "nsh";
import type { ResolvedTheme } from "../theme/index.ts";
import type {
  EnBlindOutcome,
  EnBlindSegmentRecord,
  EnSelfRating,
  EnStore,
  EnStoreState,
} from "./en-store.ts";
import type { EnResolvedSegment } from "./seed-loader.ts";
import {
  toBreakdownFile,
  type EnBreakdownFile,
  type EnVocabNote,
} from "./seed-schema.ts";
import {
  createWhisperShadowingController,
  EN_WHISPER_PAUSE_MS,
  type WhisperShadowingState,
} from "./whisper-shadowing.ts";
import {
  bindWordSyncToVoicePlayer,
  buildEnVocabEntityId,
  buildWordTimeline,
  createWordSyncEngine,
  matchVocabNotesToWords,
  normalizeVocabLemma,
  type EnSentenceSpan,
  type EnSyncedWord,
  type EnWordTimeline,
} from "./word-sync.ts";

export interface EnRevealShortcutBridge {
  readonly onSpace: () => void;
  readonly onRewind: () => void;
  readonly onToggleWhisper: () => void;
}

export interface EnRevealViewProps {
  readonly store: EnStore;
  readonly state: Accessor<EnStoreState>;
  readonly segment: EnResolvedSegment;
  readonly record: EnBlindSegmentRecord | null;
  readonly outcome: EnBlindOutcome | null;
  readonly persisted: boolean;
  readonly quotaNotice: string | null;
  readonly theme: Accessor<ResolvedTheme>;
  readonly isDesktop: Accessor<boolean>;
  readonly whisperPauseEnabled: Accessor<boolean>;
  readonly onBackToBlind: () => void;
  readonly onBackToQueue: () => void;
  readonly onNextSegment: () => void;
  readonly onOpenVault?: () => void;
  readonly registerShortcutBridge?: (
    bridge: EnRevealShortcutBridge | null,
  ) => void;
  readonly whisperPauseMs?: number;
  readonly whisperSilentSentenceMs?: number;
}

interface SelectedGlossTarget {
  readonly displayWord: string;
  readonly lemma: string;
  readonly entityId: string;
  readonly ipa: string | null;
  readonly pos: string | null;
  readonly meaningZh: string | null;
  readonly contextChunk: string | null;
  readonly sentenceText: string;
  readonly isCurated: boolean;
}

function formatClock(seconds: number): string {
  const clamped = Math.max(
    0,
    Math.floor(Number.isFinite(seconds) ? seconds : 0),
  );
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatSelfRatingLabel(
  rating: EnSelfRating | null | undefined,
): string {
  if (rating === "understood") {
    return "基本听懂";
  }
  if (rating === "partial") {
    return "听懂一半";
  }
  if (rating === "fuzzy") {
    return "有点模糊";
  }
  return "未选择自评";
}

function formatRemainingSec(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function buildGlossTargetFromWord(
  word: EnSyncedWord,
  sentenceText: string,
  curatedNote: EnVocabNote | undefined,
): SelectedGlossTarget | null {
  const displayWord = curatedNote ? curatedNote.word : word.word;
  const lemma = normalizeVocabLemma(displayWord);
  if (lemma.length === 0) {
    return null;
  }
  return {
    displayWord,
    lemma,
    entityId: buildEnVocabEntityId(lemma),
    ipa: curatedNote?.ipa ?? null,
    pos: curatedNote?.pos ?? null,
    meaningZh: curatedNote?.meaningZh ?? null,
    contextChunk: curatedNote?.contextChunk ?? null,
    sentenceText,
    isCurated: curatedNote !== undefined,
  };
}

function buildGlossTargetFromVocabNote(
  note: EnVocabNote,
  sentences: readonly string[],
): SelectedGlossTarget | null {
  const lemma = normalizeVocabLemma(note.word);
  if (lemma.length === 0) {
    return null;
  }
  const lowerChunk = note.contextChunk.toLowerCase();
  const lowerWord = note.word.toLowerCase();
  const sentenceText =
    sentences.find((s) => s.toLowerCase().includes(lowerChunk)) ??
    sentences.find((s) => s.toLowerCase().includes(lowerWord)) ??
    sentences[0] ??
    note.contextChunk;

  return {
    displayWord: note.word,
    lemma,
    entityId: buildEnVocabEntityId(lemma),
    ipa: note.ipa,
    pos: note.pos,
    meaningZh: note.meaningZh,
    contextChunk: note.contextChunk,
    sentenceText,
    isCurated: true,
  };
}

interface RevealWordTokenProps {
  readonly word: EnSyncedWord;
  readonly isCurated: boolean;
  readonly activeWordIndex: Accessor<number>;
  readonly selectedWordIndex: Accessor<number | null>;
  readonly theme: Accessor<ResolvedTheme>;
  readonly onPress: (word: EnSyncedWord) => void;
}

/**
 * Isolated per-word token component so `activeWordIndex` signal updates touch
 * ONLY the entering and leaving words without re-rendering the transcript tree.
 */
function RevealWordToken(props: RevealWordTokenProps) {
  const { word, isCurated, activeWordIndex, selectedWordIndex, theme, onPress } =
    props;

  const isActive = () => activeWordIndex() === word.index;
  const isSelected = () => selectedWordIndex() === word.index;

  return (
    <View
      testID={`en-word-${word.index}`}
      role="button"
      accessibilityLabel={
        word.estimated
          ? `${word.word}，按句词估算定位至 ${word.startSec.toFixed(1)} 秒`
          : `${word.word}，精准跳播至 ${word.startSec.toFixed(1)} 秒`
      }
      accessibilityState={{ selected: isActive() || isSelected() }}
      onPress={() => onPress(word)}
      style={{
        paddingHorizontal: 5,
        paddingVertical: 3,
        borderRadius: theme().radius.sm,
        backgroundColor: isActive()
          ? theme().channel.accentFill
          : isSelected()
            ? theme().channel.accentSoft
            : "transparent",
        borderWidth: 1,
        borderColor: isActive()
          ? theme().channel.accent
          : isSelected()
            ? theme().channel.accentBorder
            : "transparent",
        borderBottomWidth: isCurated && !isActive() ? 2 : 1,
        borderBottomColor: isActive()
          ? theme().channel.accent
          : isCurated
            ? theme().channel.accent
            : isSelected()
              ? theme().channel.accentBorder
              : "transparent",
      }}
    >
      <Text
        style={{
          fontSize: 15,
          lineHeight: 22,
          fontWeight: isActive() || isSelected() || isCurated ? 600 : 400,
          color: isActive()
            ? theme().channel.accentOn
            : isSelected()
              ? theme().channel.accent
              : theme().surface.text,
        }}
      >
        {word.display}
      </Text>
    </View>
  );
}

/**
 * EN-3 (Step 2 Reveal & Breakdown + Step 3 Word-Synced Re-listening + Q4 +3s Whisper Shadowing).
 *
 * - Smooth word-level highlight synced via `AudioPlayer` progress anchors + `rAF` interpolation.
 * - Click any word to seek (`voicePlayer.seek`) and inspect contextual gloss + collect to outbox.
 * - Optional bottom bar "+3s Whisper Shadowing" (Q4 Scheme A), zero microphone / zero scoring.
 * - Desktop (>=900px, Q6 Scheme A) dual-column studio layout with `Space / R / S / W` shortcuts.
 */
export function EnRevealView(props: EnRevealViewProps) {
  const {
    store,
    state,
    segment,
    record,
    outcome,
    persisted,
    quotaNotice,
    theme,
    isDesktop,
    whisperPauseEnabled,
    onBackToBlind,
    onBackToQueue,
    onNextSegment,
    onOpenVault,
    registerShortcutBridge,
    whisperPauseMs,
    whisperSilentSentenceMs,
  } = props;

  const activeWordIndex = signal<number>(-1);
  const activeSentenceIndex = signal<number>(-1);
  const selectedWordIndex = signal<number | null>(null);
  const selectedGloss = signal<SelectedGlossTarget | null>(null);
  const showZhReference = signal<boolean>(false);

  const resolvedBreakdown = computed<EnBreakdownFile | null>(() => {
    const s = state();
    if (s.activeBreakdown && s.activeBreakdown.segmentId === segment.id) {
      return s.activeBreakdown;
    }
    return segment.script ? toBreakdownFile(segment.script) : null;
  });

  const resolvedTimings = computed(() => {
    const s = state();
    if (s.activeWordTimings && s.activeWordTimings.segmentId === segment.id) {
      return s.activeWordTimings;
    }
    return null;
  });

  const timeline = computed<EnWordTimeline>(() => {
    const bd = resolvedBreakdown();
    const sentences = bd?.sentences ?? [];
    const timings = resolvedTimings();
    return buildWordTimeline({
      segmentId: segment.id,
      sentences,
      durationSec: segment.durationSec,
      timings,
    });
  });

  const vocabNoteMap = computed<ReadonlyMap<number, EnVocabNote>>(() => {
    const bd = resolvedBreakdown();
    return matchVocabNotesToWords(timeline().words, bd?.vocabNotes ?? []);
  });

  // Word-sync interpolation engine (only writes Signals when activeWordIndex changes).
  const syncEngine = createWordSyncEngine({
    timeline: timeline(),
    onActiveWordChange: (wordIdx, sentIdx) => {
      activeWordIndex.set(wordIdx);
      activeSentenceIndex.set(sentIdx);
    },
  });

  // Whisper shadowing controller (Q4 Scheme A: sentence -> 3s silent pause -> next sentence).
  const initialWhisperState: WhisperShadowingState = {
    active: false,
    phase: "idle",
    sentenceIndex: 0,
    totalSentences: timeline().sentences.length,
    pauseDurationMs: whisperPauseMs ?? EN_WHISPER_PAUSE_MS,
    pauseRemainingMs: whisperPauseMs ?? EN_WHISPER_PAUSE_MS,
    pauseProgress: 0,
    sentenceDurationMs: 0,
    sentenceRemainingMs: 0,
    silentFallback: !segment.hasRemoteAudio,
    pausedFromPhase: null,
    pausedMediaTimeSec: null,
  };
  const whisperState = signal<WhisperShadowingState>(initialWhisperState);

  const whisperController = createWhisperShadowingController({
    sentences: timeline().sentences,
    hasAudio: segment.hasRemoteAudio && segment.audioUrl !== null,
    pauseDurationMs: whisperPauseMs ?? EN_WHISPER_PAUSE_MS,
    silentSentenceDurationMs: whisperSilentSentenceMs,
    getPlaybackRate: () => store.getState().playbackRate,
    getCurrentMediaTimeSec: () =>
      store.isOwnedAudioSource(store.voicePlayer.src)
        ? syncEngine.getInterpolatedTimeSec()
        : store.getState().currentTimeSec,
    onPlaySentence: (_sentence: EnSentenceSpan, startSec: number) => {
      syncEngine.seek(startSec);
      return store.playSegmentFrom(startSec);
    },
    onPauseAudio: () => {
      store.pausePlayback();
      syncEngine.pause();
    },
    onStateChange: (next) => {
      whisperState.set(next);
      if (next.active) {
        activeSentenceIndex.set(next.sentenceIndex);
      }
    },
  });

  const unbindSync = bindWordSyncToVoicePlayer(syncEngine, store.voicePlayer, {
    isActiveSource: (src) => store.isOwnedAudioSource(src),
    getPlaybackRate: () => store.getState().playbackRate,
    onPlaybackTime: (timeSec) => {
      whisperController.notifyMediaTime(timeSec);
    },
    onPlaybackEnd: () => {
      whisperController.notifyAudioEnded();
    },
    onPlaybackError: () => {
      whisperController.notifyAudioError();
    },
  });

  // R2: Guaranteed error delivery even when EnStore's own voicePlayer error
  // listener fires first and clears playback ownership synchronously.
  const unsubStorePlaybackError = store.onPlaybackError(() => {
    syncEngine.stop();
    whisperController.notifyAudioError();
  });

  // Keep engine & whisper timelines synced when async remote breakdown/timings arrive.
  effect(() => {
    const tl = timeline();
    syncEngine.setTimeline(tl);
    whisperController.setSegmentContext(
      tl.sentences,
      segment.hasRemoteAudio && segment.audioUrl !== null,
    );
  });

  // Keep interpolation engine and whisper safety timer synchronized on rate change (R1).
  effect(() => {
    const nextRate = state().playbackRate;
    syncEngine.setRate(nextRate);
    whisperController.setPlaybackRate(nextRate);
  });

  // Immediately stop shadowing if disabled in settings drawer.
  effect(() => {
    if (!whisperPauseEnabled() && whisperController.getState().active) {
      whisperController.stop();
    }
  });

  const handleToggleWhisper = (): void => {
    if (!whisperPauseEnabled()) {
      return;
    }
    const ws = whisperController.getState();
    if (ws.active) {
      whisperController.stop();
    } else {
      whisperController.start(0);
    }
  };

  const handlePlayPause = (): void => {
    const ws = whisperController.getState();
    if (ws.active) {
      whisperController.togglePause();
      return;
    }
    void store.togglePlayPause();
  };

  const handleRewind = (): void => {
    if (whisperController.getState().active) {
      whisperController.stop();
    }
    const target = store.rewind3Seconds();
    syncEngine.seek(target);
  };

  const handleWordPress = (word: EnSyncedWord): void => {
    // Manual word click ALWAYS stops whisper shadowing cleanly before seeking.
    if (whisperController.getState().active) {
      whisperController.stop();
    }
    selectedWordIndex.set(word.index);
    store.clearVocabNotice();

    const tl = timeline();
    const sentenceText =
      tl.sentences[word.sentenceIndex]?.text ?? word.display;
    const curated = vocabNoteMap().get(word.index);
    const target = buildGlossTargetFromWord(word, sentenceText, curated);
    selectedGloss.set(target);

    syncEngine.seek(word.startSec);
    void store.seekTo(word.startSec, { autoPlay: true });
  };

  const handleSentenceReplay = (sentence: EnSentenceSpan): void => {
    if (whisperController.getState().active) {
      whisperController.stop();
    }
    syncEngine.seek(sentence.startSec);
    void store.seekTo(sentence.startSec, { autoPlay: true });
  };

  const handleVocabChipPress = (note: EnVocabNote): void => {
    store.clearVocabNotice();
    const bd = resolvedBreakdown();
    const target = buildGlossTargetFromVocabNote(note, bd?.sentences ?? []);
    selectedGloss.set(target);

    // Highlight first matching word token in transcript for quick visual anchor.
    const map = vocabNoteMap();
    for (const [idx, matchedNote] of map.entries()) {
      if (matchedNote.word === note.word) {
        selectedWordIndex.set(idx);
        break;
      }
    }
  };

  const handleCollectSelected = (): void => {
    const target = selectedGloss();
    if (!target) {
      return;
    }
    if (
      store.isVocabCollected(target.entityId) ||
      state().collectingEntityId === target.entityId
    ) {
      return;
    }
    // R5: Only persist `gloss` when the word has a real curated gloss;
    // omit optional `gloss` for non-curated words while preserving `context`.
    void store.collectVocab({
      word: target.displayWord,
      lemma: target.lemma,
      clipId: segment.id,
      ...(target.isCurated && target.meaningZh !== null
        ? { gloss: target.meaningZh }
        : {}),
      context: target.sentenceText,
    });
  };

  const safeLeaveWith = (fn: () => void): void => {
    whisperController.stop();
    syncEngine.stop();
    fn();
  };

  registerShortcutBridge?.({
    onSpace: handlePlayPause,
    onRewind: handleRewind,
    onToggleWhisper: handleToggleWhisper,
  });

  cleanup(() => {
    registerShortcutBridge?.(null);
    unsubStorePlaybackError();
    whisperController.dispose();
    unbindSync();
  });

  const activeRating = outcome?.selfRating ?? record?.selfRating ?? null;
  const userKeywordChoice =
    outcome?.keywordChoiceIndex ?? record?.keywordChoiceIndex ?? null;

  const progressRatio = (): number => {
    const s = state();
    const total =
      Number.isFinite(s.durationSec) && s.durationSec > 0
        ? s.durationSec
        : segment.durationSec;
    if (total <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(1, s.currentTimeSec / total));
  };

  const playButtonLabel = (): string => {
    const ws = whisperState();
    if (ws.active) {
      return ws.phase === "paused" ? "继续跟读" : "暂停跟读";
    }
    const pb = state().playbackState;
    if (pb === "playing") {
      return "暂停";
    }
    if (pb === "loading") {
      return "加载中";
    }
    if (pb === "ended") {
      return "重听";
    }
    return "复听原声";
  };

  const renderTopBar = () => (
    <View
      testID="en-reveal-subbar"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: theme().spacing[2],
      }}
    >
      <View
        testID="en-reveal-home-btn"
        role="button"
        accessibilityLabel="返回队列"
        onPress={() => safeLeaveWith(onBackToQueue)}
        style={{
          height: 36,
          paddingHorizontal: theme().spacing[3],
          borderRadius: theme().radius.md,
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: theme().surface.textSecondary,
          }}
        >
          ← 返回队列
        </Text>
      </View>

      <View
        style={{
          paddingHorizontal: theme().spacing[3],
          paddingVertical: 5,
          borderRadius: theme().radius.sm,
          backgroundColor: theme().channel.accentSoft,
          borderWidth: 1,
          borderColor: theme().channel.accentBorder,
        }}
      >
        <Text
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: theme().channel.accent,
          }}
        >
          Step 2 / 3 · 揭晓与复听
        </Text>
      </View>

      <View
        testID="en-reveal-speed-toggle"
        role="button"
        accessibilityLabel="切换 0.85x 与 1.0x 原调语速"
        onPress={() => store.togglePlaybackRate()}
        style={{
          height: 36,
          paddingHorizontal: theme().spacing[3],
          borderRadius: theme().radius.md,
          borderWidth: 1,
          borderColor:
            state().playbackRate === 0.85
              ? theme().channel.accentBorder
              : theme().surface.borderStrong,
          backgroundColor:
            state().playbackRate === 0.85
              ? theme().channel.accentSoft
              : theme().surface.surface,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          testID="en-reveal-speed-value"
          style={{
            fontSize: 12,
            fontWeight: 600,
            color:
              state().playbackRate === 0.85
                ? theme().channel.accent
                : theme().surface.text,
          }}
        >
          {() => (state().playbackRate === 0.85 ? "0.85x" : "1.0x")}
        </Text>
      </View>
    </View>
  );

  const renderTransportCard = () => (
    <View
      testID="en-reveal-transport"
      style={{
        padding: theme().spacing[4],
        borderRadius: theme().radius.lg,
        backgroundColor: theme().surface.surface,
        borderWidth: 1,
        borderColor: theme().surface.separator,
        gap: theme().spacing[3],
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme().spacing[2],
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            testID="en-reveal-title"
            style={{
              fontSize: 18,
              fontWeight: 600,
              color: theme().surface.text,
            }}
          >
            {segment.title}
          </Text>
          <Text
            testID="en-reveal-timing-badge"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            {() =>
              timeline().source === "aligned"
                ? `${segment.durationSec}s · ${segment.sentenceCount} 句 · 逐词对齐就绪`
                : `${segment.durationSec}s · ${segment.sentenceCount} 句 · 离线估算时间网格`
            }
          </Text>
        </View>

        <View
          testID="en-reveal-zh-toggle"
          role="button"
          accessibilityState={{ selected: showZhReference() }}
          onPress={() => showZhReference.set(!showZhReference())}
          style={{
            height: 34,
            paddingHorizontal: theme().spacing[3],
            borderRadius: theme().radius.md,
            borderWidth: 1,
            borderColor: showZhReference()
              ? theme().channel.accentBorder
              : theme().surface.separator,
            backgroundColor: showZhReference()
              ? theme().channel.accentSoft
              : theme().surface.bg,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: showZhReference()
                ? theme().channel.accent
                : theme().surface.textSecondary,
            }}
          >
            {() => (showZhReference() ? "隐藏中文参考" : "显示中文参考")}
          </Text>
        </View>
      </View>

      {/* Compact static waveform progress bar */}
      <View
        style={{
          paddingHorizontal: theme().spacing[3],
          paddingVertical: theme().spacing[2],
          borderRadius: theme().radius.md,
          backgroundColor: theme().surface.bg,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          gap: theme().spacing[1],
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            height: 28,
          }}
        >
          {() => {
            const ratio = progressRatio();
            const t = theme();
            return segment.waveformBars.map((amp, idx) => {
              const barHeight = Math.max(4, Math.round(amp * 26));
              const played =
                ratio > 0 && idx / segment.waveformBars.length < ratio;
              return (
                <View
                  style={{
                    flex: 1,
                    height: barHeight,
                    borderRadius: t.radius.xs,
                    backgroundColor: played
                      ? t.channel.accent
                      : t.surface.fillStrong,
                  }}
                />
              );
            });
          }}
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Text
            testID="en-reveal-current-time"
            style={{
              fontSize: 11,
              color: theme().surface.textMuted,
            }}
          >
            {() => formatClock(state().currentTimeSec)}
          </Text>
          <Text
            testID="en-reveal-seek-hint"
            style={{
              fontSize: 11,
              color: theme().surface.textMuted,
            }}
          >
            {() =>
              timeline().source === "aligned"
                ? "点任意单词精准跳播复听"
                : "按句词估算定位 · 静音同样可读"
            }
          </Text>
          <Text
            style={{
              fontSize: 11,
              color: theme().surface.textMuted,
            }}
          >
            {() =>
              formatClock(
                state().durationSec > 0
                  ? state().durationSec
                  : segment.durationSec,
              )
            }
          </Text>
        </View>
      </View>

      {/* Transport controls */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: theme().spacing[3],
        }}
      >
        <View
          testID="en-reveal-rewind-btn"
          role="button"
          accessibilityLabel="后退 3 秒"
          onPress={handleRewind}
          style={{
            height: 38,
            paddingHorizontal: theme().spacing[3],
            borderRadius: theme().radius.md,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            backgroundColor: theme().surface.bg,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: 500,
              color: theme().surface.textSecondary,
            }}
          >
            -3s 倒退
          </Text>
        </View>

        <View
          testID="en-reveal-play-btn"
          role="button"
          accessibilityLabel="播放或暂停复听"
          onPress={handlePlayPause}
          style={{
            minWidth: 104,
            height: 42,
            paddingHorizontal: theme().spacing[4],
            borderRadius: theme().radius.lg,
            backgroundColor: theme().channel.accentFill,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              fontSize: 14,
              fontWeight: 600,
              color: theme().channel.accentOn,
            }}
          >
            {() => playButtonLabel()}
          </Text>
        </View>

        <View
          testID="en-reveal-speed-pill"
          role="button"
          accessibilityLabel="切换原调语速"
          onPress={() => store.togglePlaybackRate()}
          style={{
            height: 38,
            paddingHorizontal: theme().spacing[3],
            borderRadius: theme().radius.md,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            backgroundColor: theme().surface.bg,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: 500,
              color: theme().surface.textSecondary,
            }}
          >
            {() => (state().playbackRate === 0.85 ? "切 1.0x" : "切 0.85x")}
          </Text>
        </View>
      </View>

      <If when={!segment.hasRemoteAudio || state().audioNotice !== null}>
        <View
          testID="en-reveal-audio-notice"
          style={{
            paddingHorizontal: theme().spacing[3],
            paddingVertical: theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().surface.fill,
            borderWidth: 1,
            borderColor: theme().surface.separator,
          }}
        >
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: theme().surface.textSecondary,
            }}
          >
            {() =>
              state().audioNotice ??
              "静音或离线内置段下，按句词估算定位；点选下划线词可看精选释义，点任意词可保留原句语境收藏。"
            }
          </Text>
        </View>
      </If>
    </View>
  );

  const renderTranscriptCard = () => (
    <View
      testID="en-reveal-transcript"
      style={{
        padding: theme().spacing[4],
        borderRadius: theme().radius.lg,
        backgroundColor: theme().surface.surface,
        borderWidth: 1,
        borderColor: theme().surface.separator,
        gap: theme().spacing[3],
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme().spacing[2],
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: theme().surface.textSecondary,
          }}
        >
          逐词复听原文
        </Text>
        <Text
          style={{
            fontSize: 11,
            color: theme().surface.textMuted,
          }}
        >
          下划线词含精选释义 · 点任意词可定位并收藏
        </Text>
      </View>

      {/* Optional Chinese Reference Takeaway */}
      <If when={showZhReference()}>
        <View
          testID="en-reveal-zh-panel"
          style={{
            paddingHorizontal: theme().spacing[3],
            paddingVertical: theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().channel.accentSoft,
            borderWidth: 1,
            borderColor: theme().channel.accentBorder,
            gap: 4,
          }}
        >
          {() => {
            const bd = resolvedBreakdown();
            const t = theme();
            if (!bd) {
              return (
                <Text style={{ fontSize: 12, color: t.surface.textSecondary }}>
                  本段中文参考要点加载中...
                </Text>
              );
            }
            const answer = bd.keywordCheck.options[bd.keywordCheck.correctIndex];
            return (
              <View style={{ gap: 4 }}>
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: t.channel.accent,
                  }}
                >
                  中文参考要点
                </Text>
                <Text
                  style={{
                    fontSize: 13,
                    lineHeight: 19,
                    color: t.surface.text,
                  }}
                >
                  {`${bd.keywordCheck.questionZh} → ${answer}`}
                </Text>
              </View>
            );
          }}
        </View>
      </If>

      {/* Sentences & Clickable Words (built ONLY when timeline or vocabNoteMap changes) */}
      <View style={{ gap: theme().spacing[3] }}>
        {() => {
          const tl = timeline();
          const noteMap = vocabNoteMap();
          const bd = resolvedBreakdown();
          if (tl.sentences.length === 0) {
            return (
              <Text
                style={{
                  fontSize: 13,
                  color: theme().surface.textSecondary,
                }}
              >
                {state().loadingRevealAssets
                  ? "正在加载本段原文与词级时间戳..."
                  : "本段拆解原文暂未缓存到本地，仍可返回队列继续其他段落。"}
              </Text>
            );
          }

          return tl.sentences.map((sentence) => {
            const isSentenceActive = () =>
              activeSentenceIndex() === sentence.sentenceIndex ||
              (whisperState().active &&
                whisperState().sentenceIndex === sentence.sentenceIndex);

            const sentenceVocabNotes: EnVocabNote[] = [];
            const seenWords = new Set<string>();
            for (const w of sentence.words) {
              const matched = noteMap.get(w.index);
              if (matched && !seenWords.has(matched.word)) {
                seenWords.add(matched.word);
                sentenceVocabNotes.push(matched);
              }
            }

            return (
              <View
                testID={`en-reveal-sentence-${sentence.sentenceIndex}`}
                style={{
                  padding: theme().spacing[3],
                  borderRadius: theme().radius.md,
                  backgroundColor: isSentenceActive()
                    ? theme().channel.accentSoft
                    : theme().surface.bg,
                  borderWidth: 1,
                  borderColor: isSentenceActive()
                    ? theme().channel.accentBorder
                    : theme().surface.separator,
                  gap: theme().spacing[2],
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: theme().spacing[2],
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: isSentenceActive()
                        ? theme().channel.accent
                        : theme().surface.textMuted,
                    }}
                  >
                    {`句 ${String(sentence.sentenceIndex + 1).padStart(2, "0")}`}
                  </Text>

                  <View
                    testID={`en-sentence-play-${sentence.sentenceIndex}`}
                    role="button"
                    accessibilityLabel={`重播第 ${sentence.sentenceIndex + 1} 句`}
                    onPress={() => handleSentenceReplay(sentence)}
                    style={{
                      paddingHorizontal: theme().spacing[2],
                      paddingVertical: 3,
                      borderRadius: theme().radius.sm,
                      backgroundColor: theme().surface.surface,
                      borderWidth: 1,
                      borderColor: theme().surface.separator,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: 500,
                        color: theme().surface.textSecondary,
                      }}
                    >
                      播此句
                    </Text>
                  </View>
                </View>

                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: 3,
                    alignItems: "center",
                  }}
                >
                  {sentence.words.map((word) => (
                    <RevealWordToken
                      word={word}
                      isCurated={noteMap.has(word.index)}
                      activeWordIndex={activeWordIndex}
                      selectedWordIndex={selectedWordIndex}
                      theme={theme}
                      onPress={handleWordPress}
                    />
                  ))}
                </View>

                <If when={showZhReference()}>
                  <View
                    testID={`en-sentence-zh-${sentence.sentenceIndex}`}
                    style={{
                      paddingTop: theme().spacing[1],
                      borderTopWidth: 1,
                      borderTopColor: theme().surface.separator,
                      gap: 2,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        lineHeight: 18,
                        color: theme().surface.textSecondary,
                      }}
                    >
                      {sentenceVocabNotes.length > 0
                        ? `本句核心释义：${sentenceVocabNotes
                            .map((n) => `${n.word}（${n.meaningZh}）`)
                            .join(" · ")}`
                        : bd
                          ? `语境参考：围绕「${segment.topic}」展开，点按任意词查看并收藏。`
                          : "点按任意词查看并收藏。"}
                    </Text>
                  </View>
                </If>
              </View>
            );
          });
        }}
      </View>
    </View>
  );

  const renderWhisperBar = () => (
    <View
      testID="en-whisper-bar"
      style={{
        padding: theme().spacing[4],
        borderRadius: theme().radius.lg,
        backgroundColor: theme().surface.surface,
        borderWidth: 1,
        borderColor: whisperState().active
          ? theme().channel.accent
          : theme().surface.separator,
        gap: theme().spacing[2],
      }}
    >
      <If
        when={whisperPauseEnabled()}
        else={
          <View testID="en-whisper-disabled-note" style={{ gap: 4 }}>
            <Text
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: theme().surface.textSecondary,
              }}
            >
              小声跟读（+3s 留白）
            </Text>
            <Text
              style={{
                fontSize: 12,
                color: theme().surface.textMuted,
              }}
            >
              当前已在设置中关闭 3 秒留白跟读，可随时在设置抽屉重新开启。
            </Text>
          </View>
        }
      >
        <View style={{ gap: theme().spacing[2] }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: theme().spacing[2],
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: whisperState().active
                    ? theme().channel.accent
                    : theme().surface.text,
                }}
              >
                小声跟读（+3s 留白）
              </Text>
              <Text
                testID="en-whisper-status"
                style={{
                  fontSize: 12,
                  color: theme().surface.textSecondary,
                }}
              >
                {() => {
                  const ws = whisperState();
                  const cur = ws.sentenceIndex + 1;
                  const total = Math.max(1, ws.totalSentences);
                  if (ws.phase === "playing_sentence") {
                    return ws.silentFallback
                      ? `第 ${cur} / ${total} 句 · 静音默读节奏中（零录音压力）`
                      : `第 ${cur} / ${total} 句 · 播放原声中，播完自动留白 3 秒`;
                  }
                  if (ws.phase === "pause_countdown") {
                    return `第 ${cur} / ${total} 句 · 3 秒小声跟读留白（剩余 ${formatRemainingSec(ws.pauseRemainingMs)}）`;
                  }
                  if (ws.phase === "paused") {
                    return `已暂停小声跟读（第 ${cur} / ${total} 句）`;
                  }
                  if (ws.phase === "completed") {
                    return "本段逐句小声跟读已完成，很好的语感热身。";
                  }
                  return "逐句播完原声后自动暂停 3 秒，零麦克风录音、零打分压力。";
                }}
              </Text>
            </View>

            <If when={!whisperState().active}>
              <View
                testID="en-whisper-start-btn"
                role="button"
                accessibilityLabel="开启小声跟读（+3s 留白）"
                onPress={handleToggleWhisper}
                style={{
                  height: 36,
                  paddingHorizontal: theme().spacing[3],
                  borderRadius: theme().radius.md,
                  backgroundColor: theme().channel.accentFill,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: theme().channel.accentOn,
                  }}
                >
                  {() =>
                    whisperState().phase === "completed"
                      ? "再跟读一遍"
                      : "小声跟读（+3s）"
                  }
                </Text>
              </View>
            </If>
          </View>

          <If when={whisperState().phase === "completed"}>
            <View
              testID="en-whisper-completed-notice"
              style={{
                paddingHorizontal: theme().spacing[3],
                paddingVertical: theme().spacing[2],
                borderRadius: theme().radius.md,
                backgroundColor: theme().channel.accentSoft,
                borderWidth: 1,
                borderColor: theme().channel.accentBorder,
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  color: theme().channel.accent,
                }}
              >
                已完成全段小声跟读！可以点选任意词继续精听，或直接进入下一段。
              </Text>
            </View>
          </If>

          <If when={whisperState().active}>
            <View style={{ gap: theme().spacing[2] }}>
              {/* 3-second silent pause progress bar */}
              <View
                testID="en-whisper-progress-track"
                style={{
                  height: 6,
                  borderRadius: theme().radius.full,
                  backgroundColor: theme().surface.fillStrong,
                  overflow: "hidden",
                }}
              >
                <View
                  testID="en-whisper-progress-fill"
                  style={{
                    width: `${Math.round(whisperState().pauseProgress * 100)}%`,
                    height: 6,
                    borderRadius: theme().radius.full,
                    backgroundColor: theme().channel.accent,
                  }}
                />
              </View>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: theme().spacing[2],
                }}
              >
                <If
                  when={
                    whisperState().phase === "pause_countdown" ||
                    (whisperState().phase === "paused" &&
                      whisperState().pausedFromPhase === "pause_countdown")
                  }
                >
                  <View
                    testID="en-whisper-skip-btn"
                    role="button"
                    onPress={() => whisperController.skipPause()}
                    style={{
                      flex: 1,
                      height: 36,
                      borderRadius: theme().radius.md,
                      backgroundColor: theme().channel.accentFill,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: theme().channel.accentOn,
                      }}
                    >
                      跳过留白
                    </Text>
                  </View>
                </If>

                <View
                  testID="en-whisper-pause-btn"
                  role="button"
                  onPress={() => whisperController.togglePause()}
                  style={{
                    flex: 1,
                    height: 36,
                    borderRadius: theme().radius.md,
                    backgroundColor: theme().surface.bg,
                    borderWidth: 1,
                    borderColor: theme().surface.separator,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: 500,
                      color: theme().surface.text,
                    }}
                  >
                    {() =>
                      whisperState().phase === "paused" ? "继续跟读" : "暂停"
                    }
                  </Text>
                </View>

                <View
                  testID="en-whisper-stop-btn"
                  role="button"
                  onPress={() => whisperController.stop()}
                  style={{
                    flex: 1,
                    height: 36,
                    borderRadius: theme().radius.md,
                    backgroundColor: theme().surface.bg,
                    borderWidth: 1,
                    borderColor: theme().surface.separator,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: 500,
                      color: theme().surface.textSecondary,
                    }}
                  >
                    切回自由复听
                  </Text>
                </View>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );

  const renderStepActions = () => (
    <View
      style={{
        flexDirection: "row",
        gap: theme().spacing[2],
      }}
    >
      <View
        testID="en-reveal-reblind-btn"
        role="button"
        onPress={() => safeLeaveWith(onBackToBlind)}
        style={{
          flex: 1,
          height: 44,
          borderRadius: theme().radius.md,
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: theme().surface.textSecondary,
          }}
        >
          再盲听一遍
        </Text>
      </View>

      <View
        testID="en-reveal-next-btn"
        role="button"
        onPress={() => safeLeaveWith(onNextSegment)}
        style={{
          flex: 1,
          height: 44,
          borderRadius: theme().radius.md,
          backgroundColor: theme().channel.accentFill,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: 600,
            color: theme().channel.accentOn,
          }}
        >
          下一段
        </Text>
      </View>
    </View>
  );

  const renderSummaryCard = () => (
    <View
      testID="en-reveal-summary-card"
      style={{
        padding: theme().spacing[4],
        borderRadius: theme().radius.lg,
        backgroundColor: theme().surface.surface,
        borderWidth: 1,
        borderColor: persisted
          ? theme().channel.accentBorder
          : theme().semantic.learningBorder,
        gap: theme().spacing[2],
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme().spacing[2],
        }}
      >
        <Text
          testID="en-reveal-status-label"
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: persisted
              ? theme().channel.accent
              : theme().semantic.learning,
          }}
        >
          {persisted ? "Step 1 盲听已记录" : "Step 1 盲听已完成（本地未保存）"}
        </Text>
        <Text
          style={{
            fontSize: 11,
            color: theme().surface.textMuted,
          }}
        >
          {`自评：${formatSelfRatingLabel(activeRating)}`}
        </Text>
      </View>

      <If when={!persisted}>
        <View
          testID="en-reveal-unsaved-notice"
          style={{
            paddingHorizontal: theme().spacing[3],
            paddingVertical: theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().semantic.learningSoft,
            borderWidth: 1,
            borderColor: theme().semantic.learningBorder,
          }}
        >
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: theme().semantic.learning,
            }}
          >
            {quotaNotice ??
              "本地存储空间受限，本段盲听进度未能写入本地，原有已存进度均已保留。"}
          </Text>
        </View>
      </If>

      {() => {
        const bd = resolvedBreakdown();
        const kc = bd?.keywordCheck ?? segment.keywordCheck;
        const t = theme();
        if (!kc) {
          return null;
        }
        const correctAnswer = kc.options[kc.correctIndex];
        const userAnswer =
          userKeywordChoice !== null ? kc.options[userKeywordChoice] : null;
        const matched =
          userKeywordChoice !== null && userKeywordChoice === kc.correctIndex;

        return (
          <View
            testID="en-reveal-keyword-recap"
            style={{
              padding: t.spacing[3],
              borderRadius: t.radius.md,
              backgroundColor: t.surface.bg,
              borderWidth: 1,
              borderColor: t.surface.separator,
              gap: 4,
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: t.surface.textMuted,
              }}
            >
              关键词检验复盘
            </Text>
            <Text
              style={{
                fontSize: 13,
                lineHeight: 19,
                color: t.surface.text,
              }}
            >
              {kc.questionZh}
            </Text>
            <Text
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: t.channel.accent,
              }}
            >
              {`参考要点：${correctAnswer}`}
            </Text>
            <If when={userAnswer !== null}>
              <Text
                style={{
                  fontSize: 12,
                  color: matched ? t.channel.accent : t.semantic.learning,
                }}
              >
                {matched
                  ? `你的选择：${userAnswer}（抓准核心）`
                  : `你的第一直觉：${userAnswer}（对照原文再听一遍就清晰了）`}
              </Text>
            </If>
          </View>
        );
      }}
    </View>
  );

  const renderVocabGlossCard = () => (
    <View
      testID="en-vocab-gloss-card"
      style={{
        padding: theme().spacing[4],
        borderRadius: theme().radius.lg,
        backgroundColor: theme().surface.surface,
        borderWidth: 1,
        borderColor: theme().surface.separator,
        gap: theme().spacing[3],
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme().spacing[2],
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: theme().surface.textSecondary,
          }}
        >
          语境释义与词库收藏
        </Text>
        <View
          testID="en-reveal-open-vault-btn"
          role="button"
          accessibilityLabel="打开待唤醒词库"
          onPress={() => safeLeaveWith(() => (onOpenVault ? onOpenVault() : store.openVault()))}
          style={{
            paddingHorizontal: theme().spacing[2],
            paddingVertical: 4,
            borderRadius: theme().radius.sm,
            backgroundColor: theme().channel.accentSoft,
            borderWidth: 1,
            borderColor: theme().channel.accentBorder,
          }}
        >
          <Text
            testID="en-reveal-vocab-count"
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: theme().channel.accent,
            }}
          >
            {() => `待唤醒词库 ${state().vocabCount} 词`}
          </Text>
        </View>
      </View>

      {/* Quick chips for segment curated CET-6 / core chunks */}
      {() => {
        const notes = resolvedBreakdown()?.vocabNotes ?? [];
        const t = theme();
        if (notes.length === 0) {
          return null;
        }
        return (
          <View
            testID="en-vocab-chips"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: t.spacing[2],
            }}
          >
            {notes.map((note, idx) => {
              const lemma = normalizeVocabLemma(note.word);
              const entityId = lemma ? `en:vocab:${lemma}` : "";
              const isChipSelected = () =>
                selectedGloss()?.entityId === entityId;
              const isChipCollected = () => {
                const entry = state().vocabStates[entityId];
                return entry !== undefined && !entry.archived;
              };
              return (
                <View
                  testID={`en-vocab-chip-${idx}`}
                  role="button"
                  onPress={() => handleVocabChipPress(note)}
                  style={{
                    paddingHorizontal: t.spacing[2],
                    paddingVertical: 5,
                    borderRadius: t.radius.md,
                    borderWidth: 1,
                    borderColor: isChipSelected()
                      ? t.channel.accent
                      : isChipCollected()
                        ? t.channel.accentBorder
                        : t.surface.separator,
                    backgroundColor: isChipSelected()
                      ? t.channel.accentSoft
                      : t.surface.bg,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: isChipSelected() ? 600 : 500,
                      color:
                        isChipSelected() || isChipCollected()
                          ? t.channel.accent
                          : t.surface.text,
                    }}
                  >
                    {() => `${note.word}${isChipCollected() ? " ✓" : ""}`}
                  </Text>
                </View>
              );
            })}
          </View>
        );
      }}

      {/* Selected word contextual detail + Collect button */}
      {() => {
        const target = selectedGloss();
        const s = state();
        const t = theme();

        if (!target) {
          return (
            <View
              testID="en-vocab-empty-hint"
              style={{
                padding: t.spacing[3],
                borderRadius: t.radius.md,
                backgroundColor: t.surface.bg,
                borderWidth: 1,
                borderColor: t.surface.separator,
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  lineHeight: 18,
                  color: t.surface.textMuted,
                }}
              >
                点击下划线核心词块可查看音标与语境释义；点击任意词也可保留原句语境收藏到待唤醒词库。
              </Text>
            </View>
          );
        }

        const projectedEntry = s.vocabStates[target.entityId];
        const isCollected =
          projectedEntry !== undefined && !projectedEntry.archived;
        const isSaving = s.collectingEntityId === target.entityId;

        return (
          <View
            testID="en-vocab-detail"
            style={{
              padding: t.spacing[3],
              borderRadius: t.radius.md,
              backgroundColor: t.surface.bg,
              borderWidth: 1,
              borderColor: isCollected
                ? t.channel.accentBorder
                : t.surface.separator,
              gap: t.spacing[2],
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "baseline",
                justifyContent: "space-between",
                gap: t.spacing[2],
              }}
            >
              <Text
                testID="en-vocab-detail-word"
                style={{
                  fontSize: 17,
                  fontWeight: 600,
                  color: t.surface.text,
                }}
              >
                {target.displayWord}
              </Text>
              <Text
                testID="en-vocab-detail-meta"
                style={{
                  fontSize: 12,
                  color: t.surface.textMuted,
                }}
              >
                {target.isCurated
                  ? `${target.pos ?? ""} ${target.ipa ?? ""}`.trim()
                  : "原句词"}
              </Text>
            </View>

            <Text
              testID="en-vocab-detail-gloss"
              style={{
                fontSize: 14,
                fontWeight: target.isCurated ? 500 : 400,
                color: target.isCurated
                  ? t.surface.text
                  : t.surface.textSecondary,
              }}
            >
              {target.isCurated && target.meaningZh !== null
                ? target.meaningZh
                : "暂无精选释义（收藏时将保留原句语境）"}
            </Text>

            <If when={target.contextChunk !== null}>
              <Text
                style={{
                  fontSize: 12,
                  color: t.channel.accent,
                }}
              >
                {`语块：${target.contextChunk ?? ""}`}
              </Text>
            </If>

            <Text
              testID="en-vocab-detail-sentence"
              style={{
                fontSize: 12,
                lineHeight: 18,
                color: t.surface.textSecondary,
              }}
            >
              {`原句：${target.sentenceText}`}
            </Text>

            <View
              testID="en-vocab-collect-btn"
              role="button"
              accessibilityState={{ disabled: isCollected || isSaving }}
              onPress={handleCollectSelected}
              style={{
                height: 40,
                borderRadius: t.radius.md,
                backgroundColor: isCollected
                  ? t.channel.accentSoft
                  : isSaving
                    ? t.surface.fillStrong
                    : t.channel.accentFill,
                borderWidth: isCollected ? 1 : 0,
                borderColor: t.channel.accentBorder,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                testID="en-vocab-collect-label"
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: isCollected
                    ? t.channel.accent
                    : isSaving
                      ? t.surface.textMuted
                      : t.channel.accentOn,
                }}
              >
                {isCollected
                  ? "已在词库 ✓"
                  : isSaving
                    ? "收藏中..."
                    : "收藏到待唤醒词库"}
              </Text>
            </View>
          </View>
        );
      }}

      <If when={state().vocabNotice !== null}>
        <View
          testID="en-vocab-error-notice"
          style={{
            paddingHorizontal: theme().spacing[3],
            paddingVertical: theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().semantic.learningSoft,
            borderWidth: 1,
            borderColor: theme().semantic.learningBorder,
          }}
        >
          <Text
            style={{
              fontSize: 12,
              lineHeight: 18,
              color: theme().semantic.learning,
            }}
          >
            {() => state().vocabNotice ?? ""}
          </Text>
        </View>
      </If>
    </View>
  );

  const renderLinkingCuesCard = () => (
    <View
      testID="en-linking-cues-card"
      style={{
        padding: theme().spacing[4],
        borderRadius: theme().radius.lg,
        backgroundColor: theme().surface.surface,
        borderWidth: 1,
        borderColor: theme().surface.separator,
        gap: theme().spacing[2],
      }}
    >
      <View style={{ gap: 2 }}>
        <Text
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: theme().surface.textSecondary,
          }}
        >
          可能连读参考提示
        </Text>
        <Text
          style={{
            fontSize: 11,
            color: theme().surface.textMuted,
          }}
        >
          柔和参考，实际语流会随语速与说话人习惯自然变化
        </Text>
      </View>

      {() => {
        const cues = resolvedBreakdown()?.linkingCues ?? [];
        const t = theme();
        if (cues.length === 0) {
          return (
            <Text style={{ fontSize: 12, color: t.surface.textMuted }}>
              本段暂无额外连读提示。
            </Text>
          );
        }
        return (
          <View style={{ gap: t.spacing[2] }}>
            {cues.map((cue, idx) => (
              <View
                testID={`en-linking-cue-${idx}`}
                style={{
                  padding: t.spacing[3],
                  borderRadius: t.radius.md,
                  backgroundColor: t.surface.bg,
                  borderWidth: 1,
                  borderColor: t.surface.separator,
                  gap: 3,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: t.spacing[2],
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: t.channel.accent,
                    }}
                  >
                    {cue.phrase}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11,
                      color: t.surface.textMuted,
                    }}
                  >
                    {cue.pronunciationHint}
                  </Text>
                </View>
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 18,
                    color: t.surface.textSecondary,
                  }}
                >
                  {cue.noteZh}
                </Text>
              </View>
            ))}
          </View>
        );
      }}
    </View>
  );

  const renderDesktopShortcutLegend = () => (
    <View
      testID="en-desktop-shortcut-legend"
      style={{
        paddingHorizontal: theme().spacing[3],
        paddingVertical: theme().spacing[2],
        borderRadius: theme().radius.md,
        backgroundColor: theme().surface.bg,
        borderWidth: 1,
        borderColor: theme().surface.separator,
      }}
    >
      <Text
        style={{
          fontSize: 11,
          color: theme().surface.textMuted,
        }}
      >
        快捷键：Space 播放/暂停 · R -3s · S 0.85x/1.0x · W 小声跟读
      </Text>
    </View>
  );

  return (
    <View testID="en-reveal-view" style={{ flex: 1 }}>
      <If
        when={isDesktop()}
        else={
          <Scroll
            testID="en-reveal-mobile-scroll"
            style={{ flex: 1 }}
            contentStyle={{
              padding: theme().spacing[4],
              gap: theme().spacing[3],
            }}
          >
            {renderTopBar()}
            {renderSummaryCard()}
            {renderTransportCard()}
            {renderTranscriptCard()}
            {renderVocabGlossCard()}
            {renderLinkingCuesCard()}
            {renderWhisperBar()}
            {renderStepActions()}
          </Scroll>
        }
      >
        {/* Desktop-EN Dual-Column Studio (>=900px, Q6 Scheme A) */}
        <View
          testID="en-reveal-desktop-studio"
          style={{
            flex: 1,
            flexDirection: "row",
            padding: theme().spacing[4],
            gap: theme().spacing[4],
          }}
        >
          {/* Left Primary Column: Transport + Word-Synced Transcript + Whisper Bar */}
          <Scroll
            testID="en-reveal-desktop-left"
            style={{ flex: 1.2, minWidth: 0 }}
            contentStyle={{
              gap: theme().spacing[3],
              paddingBottom: theme().spacing[4],
            }}
          >
            {renderTopBar()}
            {renderTransportCard()}
            {renderTranscriptCard()}
            {renderWhisperBar()}
            {renderStepActions()}
          </Scroll>

          {/* Right Secondary Column: Recap + Gloss/Collect + Linking Cues */}
          <Scroll
            testID="en-reveal-desktop-right"
            style={{ flex: 0.85, minWidth: 300 }}
            contentStyle={{
              gap: theme().spacing[3],
              paddingBottom: theme().spacing[4],
            }}
          >
            {renderSummaryCard()}
            {renderVocabGlossCard()}
            {renderLinkingCuesCard()}
            {renderDesktopShortcutLegend()}
          </Scroll>
        </View>
      </If>
    </View>
  );
}
