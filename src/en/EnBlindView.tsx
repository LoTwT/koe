import { Scroll, Text, View, type Accessor } from "nsh";
import type { ResolvedTheme } from "../theme/index.ts";
import type {
  EnSelfRating,
  EnStore,
  EnStoreState,
} from "./en-store.ts";
import type { EnBlindSegmentView } from "./seed-loader.ts";

const SELF_RATING_OPTIONS: readonly {
  readonly id: EnSelfRating;
  readonly label: string;
  readonly testID: string;
}[] = [
  { id: "understood", label: "基本听懂", testID: "en-rating-understood" },
  { id: "partial", label: "听懂一半", testID: "en-rating-partial" },
  { id: "fuzzy", label: "有点模糊", testID: "en-rating-fuzzy" },
];

export interface EnBlindViewProps {
  readonly store: EnStore;
  readonly state: Accessor<EnStoreState>;
  /**
   * Q3 spoiler-free segment projection: physically contains ONLY title,
   * duration/sentenceCount, static waveform bars, and keyword check.
   * Never passes `sentences`, `vocabNotes`, or `linkingCues`.
   */
  readonly segment: Accessor<EnBlindSegmentView | null>;
  readonly theme: Accessor<ResolvedTheme>;
  readonly isDesktop: Accessor<boolean>;
}

function formatClock(seconds: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function EnBlindView(props: EnBlindViewProps) {
  const { store, state, segment, theme, isDesktop } = props;

  const progressRatio = (): number => {
    const s = state();
    const seg = segment();
    const total =
      Number.isFinite(s.durationSec) && s.durationSec > 0
        ? s.durationSec
        : (seg?.durationSec ?? 0);
    if (total <= 0) {
      return 0;
    }
    return Math.max(0, Math.min(1, s.currentTimeSec / total));
  };

  const playButtonLabel = (): string => {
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
    return "播放";
  };

  const speedLabel = (): string =>
    state().playbackRate === 0.85 ? "0.85x" : "1.0x";

  const nextSpeedPillLabel = (): string =>
    state().playbackRate === 0.85 ? "切 1.0x" : "切 0.85x";

  const canReveal = (): boolean => {
    const s = state();
    const seg = segment();
    if (!seg || s.stage !== "blind" || s.loadingKeywordCheck) {
      return false;
    }
    if (s.currentSelfRating === null) {
      return false;
    }
    if (seg.keywordCheck === null) {
      return true;
    }
    return s.currentKeywordChoice !== null;
  };

  const lockHintText = (): string => {
    const s = state();
    const seg = segment();
    if (s.currentSelfRating === null) {
      return "先完成上方听后自评（静音模式也可直接点选），再进入 1 秒关键词小选";
    }
    if (s.loadingKeywordCheck) {
      return "正在准备本段关键词小选...";
    }
    if (seg && seg.keywordCheck !== null && s.currentKeywordChoice === null) {
      return "完成上方 1 秒关键词小选后即可解锁 Step 2 揭晓与拆解";
    }
    return "完成上方步骤即可解锁 Step 2 揭晓与拆解";
  };

  const renderSubbar = () => (
    <View
      testID="en-blind-subbar"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: theme().spacing[2],
      }}
    >
      <View
        testID="en-blind-back"
        role="button"
        accessibilityLabel="返回队列"
        onPress={() => store.returnToHome()}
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
          ← 队列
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
          Step 1 / 3 · 盲听
        </Text>
      </View>

      <View
        testID="en-speed-toggle"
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
          testID="en-speed-value"
          style={{
            fontSize: 12,
            fontWeight: 600,
            color:
              state().playbackRate === 0.85
                ? theme().channel.accent
                : theme().surface.text,
          }}
        >
          {() => speedLabel()}
        </Text>
      </View>
    </View>
  );

  const renderAcousticStage = () => (
    <View>
      {/* Blind Acoustic Stage (Q3 Strict No-Spoiler Boundary: Title + Duration/Sentences + Static Waveform ONLY) */}
      {() => {
        const seg = segment();
        const s = state();
        const t = theme();
        if (!seg) {
          return null;
        }
        const totalDuration =
          Number.isFinite(s.durationSec) && s.durationSec > 0
            ? s.durationSec
            : seg.durationSec;
        const ratio = progressRatio();

        return (
          <View
            testID="en-blind-stage"
            style={{
              padding: t.spacing[4],
              borderRadius: t.radius.lg,
              backgroundColor: t.surface.surface,
              borderWidth: 1,
              borderColor: t.surface.separator,
              gap: t.spacing[3],
            }}
          >
            <View style={{ gap: 4 }}>
              <Text
                testID="en-blind-title"
                style={{
                  fontSize: 19,
                  fontWeight: 600,
                  color: t.surface.text,
                }}
              >
                {seg.title}
              </Text>
              <Text
                testID="en-blind-meta"
                style={{
                  fontSize: 12,
                  color: t.surface.textMuted,
                }}
              >
                {`原文已隐藏 · ${seg.durationSec}s · ${seg.sentenceCount} 句`}
              </Text>
            </View>

            {/* Static Acoustic Waveform (Precomputed Normalized Bars, Zero FFT) */}
            <View
              style={{
                paddingHorizontal: t.spacing[3],
                paddingVertical: t.spacing[3],
                borderRadius: t.radius.md,
                backgroundColor: t.surface.bg,
                borderWidth: 1,
                borderColor: t.surface.separator,
                gap: t.spacing[2],
              }}
            >
              <View
                testID="en-blind-waveform"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  height: 44,
                }}
              >
                {seg.waveformBars.map((amp, idx) => {
                  const barHeight = Math.max(6, Math.round(amp * 40));
                  const played =
                    ratio > 0 && idx / seg.waveformBars.length < ratio;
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
                })}
              </View>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <Text
                  testID="en-blind-current-time"
                  style={{
                    fontSize: 12,
                    color: t.surface.textMuted,
                  }}
                >
                  {formatClock(s.currentTimeSec)}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: t.surface.textMuted,
                  }}
                >
                  原调播放 · 不剧透正文
                </Text>
                <Text
                  testID="en-blind-duration"
                  style={{
                    fontSize: 12,
                    color: t.surface.textMuted,
                  }}
                >
                  {formatClock(totalDuration)}
                </Text>
              </View>
            </View>

            {/* Transport Controls: -3s | Play/Pause | 0.85x/1.0x */}
            <View
              testID="en-transport-row"
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: t.spacing[3],
              }}
            >
              <View
                testID="en-rewind-btn"
                role="button"
                accessibilityLabel="后退 3 秒"
                onPress={() => {
                  store.rewind3Seconds();
                }}
                style={{
                  height: 40,
                  paddingHorizontal: t.spacing[3],
                  borderRadius: t.radius.md,
                  borderWidth: 1,
                  borderColor: t.surface.separator,
                  backgroundColor: t.surface.bg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: 500,
                    color: t.surface.textSecondary,
                  }}
                >
                  -3s 倒退
                </Text>
              </View>

              <View
                testID="en-play-pause-btn"
                role="button"
                accessibilityLabel="播放或暂停音频"
                onPress={() => void store.togglePlayPause()}
                style={{
                  minWidth: 88,
                  height: 46,
                  paddingHorizontal: t.spacing[4],
                  borderRadius: t.radius.lg,
                  backgroundColor: t.channel.accentFill,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: 600,
                    color: t.channel.accentOn,
                  }}
                >
                  {playButtonLabel()}
                </Text>
              </View>

              <View
                testID="en-speed-pill"
                role="button"
                accessibilityLabel="切换语速"
                onPress={() => store.togglePlaybackRate()}
                style={{
                  height: 40,
                  paddingHorizontal: t.spacing[3],
                  borderRadius: t.radius.md,
                  borderWidth: 1,
                  borderColor: t.surface.separator,
                  backgroundColor: t.surface.bg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: 500,
                    color: t.surface.textSecondary,
                  }}
                >
                  {nextSpeedPillLabel()}
                </Text>
              </View>
            </View>

            {/* Gentle Silent / Offline Notice */}
            <If when={!seg.hasRemoteAudio || s.audioNotice !== null}>
              <View
                testID="en-silent-notice"
                style={{
                  paddingHorizontal: t.spacing[3],
                  paddingVertical: t.spacing[2],
                  borderRadius: t.radius.md,
                  backgroundColor: t.surface.fill,
                  borderWidth: 1,
                  borderColor: t.surface.separator,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 18,
                    color: t.surface.textSecondary,
                  }}
                >
                  {s.audioNotice ??
                    "静音环境或音频资产尚未生成时，可直接点选下方听后自评继续练习。"}
                </Text>
              </View>
            </If>
          </View>
        );
      }}
    </View>
  );

  const renderAssessmentPanel = () => (
    <View style={{ gap: theme().spacing[3] }}>
      {/* 3-Tier Post-Listening Self-Assessment (Zero Penalty; Gates Keyword Check per Q3/R1) */}
      <View
        testID="en-self-rating"
        style={{
          gap: theme().spacing[2],
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: 500,
              color: theme().surface.textSecondary,
            }}
          >
            听完第一遍，你的直观感受？
          </Text>
          <Text
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            无对错压力
          </Text>
        </View>

        <View
          style={{
            flexDirection: "row",
            gap: theme().spacing[2],
          }}
        >
          {SELF_RATING_OPTIONS.map((opt) => (
            <View
              testID={opt.testID}
              role="button"
              accessibilityState={{
                selected: state().currentSelfRating === opt.id,
              }}
              onPress={() => void store.setSelfRating(opt.id)}
              style={{
                flex: 1,
                height: 42,
                borderRadius: theme().radius.md,
                borderWidth: 1,
                borderColor:
                  state().currentSelfRating === opt.id
                    ? theme().channel.accent
                    : theme().surface.separator,
                backgroundColor:
                  state().currentSelfRating === opt.id
                    ? theme().channel.accentSoft
                    : theme().surface.surface,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: state().currentSelfRating === opt.id ? 600 : 500,
                  color:
                    state().currentSelfRating === opt.id
                      ? theme().channel.accent
                      : theme().surface.textSecondary,
                }}
              >
                {opt.label}
              </Text>
            </View>
          ))}
        </View>
      </View>

      {/* R1 Q3 Anti-Spoiler Gate: 1-Second 3-Choice Keyword Micro-Check renders ONLY after post-listening self-rating */}
      <If when={state().currentSelfRating !== null}>
        <View>
          {() => {
            const seg = segment();
            const s = state();
            const t = theme();

            if (s.loadingKeywordCheck) {
              return (
                <View
                  testID="en-keyword-loading"
                  style={{
                    padding: t.spacing[4],
                    borderRadius: t.radius.lg,
                    backgroundColor: t.surface.surface,
                    borderWidth: 1,
                    borderColor: t.surface.separator,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      color: t.surface.textSecondary,
                    }}
                  >
                    正在加载本段 1 秒关键词轻检验...
                  </Text>
                </View>
              );
            }

            const kc = seg?.keywordCheck;
            if (!kc) {
              // R5 no-deadlock fallback for remote segments whose breakdown is unavailable offline
              return (
                <View
                  testID="en-keyword-unavailable-notice"
                  style={{
                    padding: t.spacing[4],
                    borderRadius: t.radius.lg,
                    backgroundColor: t.channel.accentSoft,
                    borderWidth: 1,
                    borderColor: t.channel.accentBorder,
                    gap: t.spacing[1],
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: t.channel.accent,
                    }}
                  >
                    已完成听后自评
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      lineHeight: 18,
                      color: t.surface.textSecondary,
                    }}
                  >
                    本段关键词题暂未缓存到本地，可直接点击下方解锁 Step 2 揭晓与拆解。
                  </Text>
                </View>
              );
            }

            const selectedIdx = s.currentKeywordChoice;
            const matched = selectedIdx !== null && selectedIdx === kc.correctIndex;

            return (
              <View
                testID="en-keyword-check"
                style={{
                  padding: t.spacing[4],
                  borderRadius: t.radius.lg,
                  backgroundColor: t.surface.surface,
                  borderWidth: 1,
                  borderColor: t.surface.separator,
                  gap: t.spacing[2],
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      color: t.surface.textMuted,
                    }}
                  >
                    1 秒关键词轻检验
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: t.surface.textMuted,
                    }}
                  >
                    3 选 1
                  </Text>
                </View>

                <Text
                  testID="en-keyword-question"
                  style={{
                    fontSize: 14,
                    fontWeight: 500,
                    lineHeight: 20,
                    color: t.surface.text,
                  }}
                >
                  {kc.questionZh}
                </Text>

                <View style={{ gap: t.spacing[2] }}>
                  {kc.options.map((optionText, idx) => {
                    const choice = idx as 0 | 1 | 2;
                    const isSelected = selectedIdx === choice;
                    const isGentleAmber = isSelected && !matched;
                    const bg = isSelected
                      ? isGentleAmber
                        ? t.semantic.learningSoft
                        : t.channel.accentSoft
                      : t.surface.bg;
                    const border = isSelected
                      ? isGentleAmber
                        ? t.semantic.learningBorder
                        : t.channel.accent
                      : t.surface.separator;
                    const fg = isSelected
                      ? isGentleAmber
                        ? t.semantic.learning
                        : t.channel.accent
                      : t.surface.textSecondary;

                    return (
                      <View
                        testID={`en-keyword-opt-${idx}`}
                        role="button"
                        accessibilityState={{ selected: isSelected }}
                        onPress={() => void store.selectKeywordChoice(choice)}
                        style={{
                          minHeight: 40,
                          paddingHorizontal: t.spacing[3],
                          paddingVertical: t.spacing[2],
                          borderRadius: t.radius.md,
                          borderWidth: 1,
                          borderColor: border,
                          backgroundColor: bg,
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: t.spacing[2],
                        }}
                      >
                        <Text
                          style={{
                            flex: 1,
                            fontSize: 13,
                            fontWeight: isSelected ? 600 : 400,
                            color: fg,
                          }}
                        >
                          {optionText}
                        </Text>
                        <If when={isSelected}>
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: fg,
                            }}
                          >
                            {matched ? "已选 ✓" : "已选"}
                          </Text>
                        </If>
                      </View>
                    );
                  })}
                </View>

                <If when={selectedIdx !== null}>
                  <View
                    testID="en-keyword-feedback"
                    style={{
                      paddingHorizontal: t.spacing[3],
                      paddingVertical: t.spacing[2],
                      borderRadius: t.radius.md,
                      backgroundColor: matched
                        ? t.channel.accentSoft
                        : t.semantic.learningSoft,
                      borderWidth: 1,
                      borderColor: matched
                        ? t.channel.accentBorder
                        : t.semantic.learningBorder,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        lineHeight: 18,
                        color: matched ? t.channel.accent : t.semantic.learning,
                      }}
                    >
                      {matched
                        ? "抓到核心大意了，已解锁下方「进入揭晓与拆解（Step 2）」。"
                        : "这是你的第一直觉，点击下方进入 Step 2 核对细节即可。"}
                    </Text>
                  </View>
                </If>
              </View>
            );
          }}
        </View>
      </If>

      {/* Quota Notice (Soft, Non-blocking) */}
      <If when={state().quotaNotice !== null}>
        <View
          testID="en-quota-notice"
          style={{
            padding: theme().spacing[3],
            borderRadius: theme().radius.md,
            backgroundColor: theme().semantic.learningSoft,
            borderWidth: 1,
            borderColor: theme().semantic.learningBorder,
          }}
        >
          <Text
            style={{
              fontSize: 12,
              color: theme().semantic.learning,
            }}
          >
            {() => state().quotaNotice ?? ""}
          </Text>
        </View>
      </If>

      {/* Primary Reveal CTA: Unlocks after self-rating + keyword check (or R5 fallback) */}
      <View style={{ gap: theme().spacing[1] }}>
        <View
          testID="en-enter-reveal-btn"
          role="button"
          accessibilityState={{ disabled: !canReveal() }}
          onPress={() => {
            if (canReveal()) {
              void store.enterRevealStep();
            }
          }}
          style={{
            height: 46,
            borderRadius: theme().radius.md,
            backgroundColor: canReveal()
              ? theme().channel.accentFill
              : theme().surface.fill,
            borderWidth: canReveal() ? 0 : 1,
            borderColor: theme().surface.separator,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: theme().spacing[4],
          }}
        >
          <Text
            style={{
              fontSize: 14,
              fontWeight: 600,
              color: canReveal()
                ? theme().channel.accentOn
                : theme().surface.textMuted,
            }}
          >
            进入揭晓与拆解（Step 2）
          </Text>
        </View>

        <If when={!canReveal()}>
          <Text
            testID="en-reveal-lock-hint"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
              textAlign: "center",
            }}
          >
            {() => lockHintText()}
          </Text>
        </If>
      </View>
    </View>
  );

  return (
    <View testID="en-blind-view" style={{ flex: 1 }}>
      <If
        when={isDesktop()}
        else={
          <Scroll
            style={{ flex: 1 }}
            contentStyle={{
              padding: theme().spacing[4],
              gap: theme().spacing[3],
            }}
          >
            {renderSubbar()}
            {renderAcousticStage()}
            {renderAssessmentPanel()}
          </Scroll>
        }
      >
        {/* Desktop-EN Dual-Column Blind Studio (>=900px, Q6 Scheme A + Strict Q3 Anti-Spoiler Right Pane) */}
        <View
          testID="en-blind-desktop-studio"
          style={{
            flex: 1,
            flexDirection: "row",
            padding: theme().spacing[4],
            gap: theme().spacing[4],
          }}
        >
          <Scroll
            testID="en-blind-desktop-left"
            style={{ flex: 1.15, minWidth: 0 }}
            contentStyle={{
              gap: theme().spacing[3],
              paddingBottom: theme().spacing[4],
            }}
          >
            {renderSubbar()}
            {renderAcousticStage()}
            <View
              testID="en-blind-shortcut-legend"
              style={{
                paddingHorizontal: theme().spacing[3],
                paddingVertical: theme().spacing[2],
                borderRadius: theme().radius.md,
                backgroundColor: theme().surface.surface,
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
                桌面快捷键：Space 播放/暂停 · R -3s 倒退 · S 0.85x/1.0x 原调倍速
              </Text>
            </View>
          </Scroll>

          <Scroll
            testID="en-blind-desktop-right"
            style={{
              flex: 0.85,
              minWidth: 300,
              backgroundColor: theme().surface.surface,
              borderRadius: theme().radius.lg,
              borderWidth: 1,
              borderColor: theme().channel.accentBorder,
            }}
            contentStyle={{
              padding: theme().spacing[4],
              gap: theme().spacing[3],
            }}
          >
            <View style={{ gap: 2 }}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: theme().channel.accent,
                }}
              >
                盲听反馈面板（原文已隐藏）
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  lineHeight: 18,
                  color: theme().surface.textMuted,
                }}
              >
                盲听阶段不泄露原文、译文、生词与连读提示；完成自评与关键词小选后即刻解锁 Step 2 拆解。
              </Text>
            </View>
            {renderAssessmentPanel()}
          </Scroll>
        </View>
      </If>
    </View>
  );
}
