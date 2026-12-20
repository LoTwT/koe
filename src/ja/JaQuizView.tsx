import { Scroll, Text, View, type Accessor } from "nsh";
import type { JaKanaStatus } from "../core/sync-types.ts";
import { VectorIcon, type ResolvedTheme } from "../theme/index.ts";
import {
  JA_COLUMN_LABELS,
  JA_GROUP_LABELS,
  JA_TOTAL_ROW_COUNT,
  getRelatedWordsForKana,
  getRelatedWordsForTargets,
  type JaQuizAnswerRecord,
  type JaQuizQuestion,
  type JaQuizSessionState,
} from "./ja-quiz.ts";
import type { JaPlaybackState, JaStore } from "./ja-store.ts";
import { JA_KANA_GROUPS, JA_SEION_COUNT } from "./kana-manifest.ts";

const STATUS_LABELS: Readonly<Record<JaKanaStatus, string>> = {
  lit: "已点亮",
  learning: "熟悉中",
  new: "未学",
};

export interface JaQuizViewProps {
  readonly store: JaStore;
  readonly theme: Accessor<ResolvedTheme>;
  readonly desktop?: boolean;
  /** Legacy alias kept for compatibility with external callers. */
  readonly embedded?: boolean;
  readonly onReturnToChart?: () => void;
}

function describeQuizAudioNote(
  playbackState: JaPlaybackState,
  hintMode: boolean,
  session: JaQuizSessionState,
): string {
  if (hintMode || playbackState === "muted") {
    return "静音看提示模式 · 根据下方读音与记忆提示选出假名";
  }
  if (playbackState === "missing_asset") {
    return "当前离线音轨待装入 · 可点右上角「静音 / 看提示」照常完成本局";
  }
  if (session.mode === "random") {
    return "正在播报全表随机真人清音 · 请直接盲听四选一";
  }
  return `正在播报「${session.focusGroupLabel}」真人清音 · 请直接盲听四选一`;
}

function renderOptionStyle(
  idx: number,
  optionId: string,
  answer: JaQuizAnswerRecord | null,
  theme: ResolvedTheme,
) {
  const ja = theme.channels.ja;
  if (!answer) {
    return {
      bg: theme.surface.bg,
      border: theme.surface.separator,
      borderWidth: 1,
      glyphColor: theme.surface.text,
      romaColor: theme.surface.textMuted,
      opacity: 1,
      badgeText: null as string | null,
      badgeBg: "transparent",
      badgeColor: theme.surface.textMuted,
    };
  }

  const isTarget = optionId === answer.target.id;
  const isWrongChoice = idx === answer.chosenIndex && !answer.correct;

  if (isTarget) {
    return {
      bg: ja.accentSoft,
      border: ja.accent,
      borderWidth: 1.5,
      glyphColor: ja.accent,
      romaColor: ja.accent,
      opacity: 1,
      badgeText: "✓",
      badgeBg: ja.accentFill,
      badgeColor: ja.accentOn,
    };
  }

  // Q5 Scheme A: gentle soft Amber highlight — NEVER harsh red or score penalty
  if (isWrongChoice) {
    return {
      bg: theme.semantic.learningSoft,
      border: theme.semantic.learning,
      borderWidth: 1.5,
      glyphColor: theme.semantic.learning,
      romaColor: theme.semantic.learning,
      opacity: 1,
      badgeText: "轻提示",
      badgeBg: theme.semantic.learningBorder,
      badgeColor: theme.semantic.learning,
    };
  }

  return {
    bg: theme.surface.bg,
    border: theme.surface.separator,
    borderWidth: 1,
    glyphColor: theme.surface.textSecondary,
    romaColor: theme.surface.textMuted,
    opacity: 0.52,
    badgeText: null as string | null,
    badgeBg: "transparent",
    badgeColor: theme.surface.textMuted,
  };
}

function chunkIntoRows<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    rows.push(items.slice(i, i + size));
  }
  return rows;
}

export function JaQuizView(props: JaQuizViewProps) {
  const { store, theme } = props;
  const isDesktop = Boolean(props.desktop ?? props.embedded);

  const handleReturnToChart = () => {
    if (props.onReturnToChart) {
      props.onReturnToChart();
    } else {
      store.returnToChart();
    }
  };

  const renderKbdCap = (label: string, color: string) => (
    <View
      style={{
        paddingHorizontal: theme().spacing[1],
        borderRadius: 4,
        backgroundColor:
          theme().appearance === "light"
            ? "rgba(22, 22, 21, 0.10)"
            : "rgba(255, 255, 255, 0.16)",
      }}
    >
      <Text
        style={{
          fontSize: 12,
          fontWeight: 500,
          color,
        }}
      >
        {label}
      </Text>
    </View>
  );

  const renderModeAndRowControls = (session: JaQuizSessionState) => {
    if (session.mode === "col") {
      return <View />;
    }
    const activeRow = session.rowGroup ?? store.activeRowGroup();
    return (
      <If when={store.allRowsCleared()}>
        <View
          testID="ja-quiz-mode-header"
          style={{
            paddingVertical: theme().spacing[2],
            paddingHorizontal: theme().spacing[3],
            borderRadius: theme().radius.md,
            backgroundColor: theme().surface.bg,
            borderWidth: 1,
            borderColor: theme().surface.separator,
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
            <View
              testID="ja-mode-switch"
              style={{
                flexDirection: "row",
                alignItems: "center",
                padding: theme().spacing[1],
                borderRadius: theme().radius.md,
                backgroundColor: theme().surface.fill,
                gap: theme().spacing[1],
              }}
            >
              <View
                testID="ja-mode-random"
                role="button"
                accessibilityLabel="切换到随机练习模式"
                accessibilityState={{ selected: store.quizMode() === "random" }}
                onPress={() => {
                  store.setQuizMode("random", {
                    startRound: true,
                    navigate: true,
                    autoPlay: true,
                  });
                }}
                style={{
                  paddingHorizontal: theme().spacing[3],
                  height: 26,
                  borderRadius: 4,
                  backgroundColor:
                    store.quizMode() === "random"
                      ? theme().surface.surface
                      : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: store.quizMode() === "random" ? 600 : 500,
                    color:
                      store.quizMode() === "random"
                        ? theme().channels.ja.accent
                        : theme().surface.textSecondary,
                  }}
                >
                  随机练习
                </Text>
              </View>
              <View
                testID="ja-mode-row"
                role="button"
                accessibilityLabel="切换到按行复习模式"
                accessibilityState={{ selected: store.quizMode() === "row" }}
                onPress={() => {
                  store.setQuizMode("row", {
                    startRound: true,
                    navigate: true,
                    autoPlay: true,
                  });
                }}
                style={{
                  paddingHorizontal: theme().spacing[3],
                  height: 26,
                  borderRadius: 4,
                  backgroundColor:
                    store.quizMode() === "row"
                      ? theme().surface.surface
                      : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: store.quizMode() === "row" ? 600 : 500,
                    color:
                      store.quizMode() === "row"
                        ? theme().channels.ja.accent
                        : theme().surface.textSecondary,
                  }}
                >
                  按行复习
                </Text>
              </View>
            </View>

            <Text
              testID="ja-quiz-row-progress"
              style={{
                fontSize: 12,
                color: theme().surface.textMuted,
              }}
            >
              {session.mode === "random"
                ? "每局 5 题跨至少 3 行 · 零剧透"
                : `定向复习 ${JA_GROUP_LABELS[activeRow]}`}
            </Text>
          </View>

          <If when={store.quizMode() === "row"}>
            <Scroll
              testID="ja-row-selector"
              horizontal={true}
              scrollbar={false}
              contentStyle={{
                flexDirection: "row",
                gap: theme().spacing[1],
                paddingVertical: 2,
              }}
            >
              {JA_KANA_GROUPS.map((group) => {
                const selected = () => activeRow === group;
                return (
                  <View
                    testID={`ja-row-pick-${group}`}
                    role="button"
                    accessibilityLabel={`按行复习 ${JA_GROUP_LABELS[group]}`}
                    accessibilityState={{ selected: selected() }}
                    onPress={() => {
                      store.selectRowForDrill(group, {
                        startRound: true,
                        navigate: true,
                        autoPlay: true,
                      });
                    }}
                    style={{
                      paddingHorizontal: theme().spacing[2],
                      height: 26,
                      borderRadius: theme().radius.sm,
                      borderWidth: 1,
                      borderColor: selected()
                        ? theme().channels.ja.accent
                        : theme().surface.separator,
                      backgroundColor: selected()
                        ? theme().channels.ja.accentSoft
                        : theme().surface.surface,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: selected() ? 600 : 500,
                        color: selected()
                          ? theme().channels.ja.accent
                          : theme().surface.textSecondary,
                      }}
                    >
                      {JA_GROUP_LABELS[group]}
                    </Text>
                  </View>
                );
              })}
            </Scroll>
          </If>
        </View>
      </If>
    );
  };

  const renderCompleteView = (session: JaQuizSessionState) => {
    const summary = session.summary;
    if (!summary) {
      return <View />;
    }

    const newlyLitSet = new Set(summary.newlyLitKana.map((k) => k.id));
    const missedSet = new Set(summary.missedEntityIds);
    const total = summary.targets.length;
    const okCount = Math.max(0, total - summary.missedKanaCount);
    const rowLabel =
      summary.rowGroup !== null
        ? JA_GROUP_LABELS[summary.rowGroup]
        : session.focusGroupLabel;
    const colLabel =
      summary.column !== null
        ? JA_COLUMN_LABELS[summary.column]
        : session.focusGroupLabel;
    const nextRowLabel =
      summary.nextRowGroup !== null
        ? JA_GROUP_LABELS[summary.nextRowGroup]
        : null;
    const newlyLitNote =
      summary.newlyLitKana.length > 0
        ? `又点亮 ${summary.newlyLitKana.length} 个平假名。`
        : "";

    const isPositiveBanner = summary.perfectRound;
    let badgeLabel: string;
    let heading: string;
    let subtext: string;
    let primaryIcon: "play" | "replay";
    let primaryCtaLabel: string;
    let showRetrySameRow = false;

    if (summary.mode === "random") {
      badgeLabel = summary.perfectRound ? "保持手感" : "继续巩固";
      heading = summary.perfectRound
        ? "随机练习 · 全部听准"
        : `随机练习 · 本轮答对 ${okCount} / ${total}`;
      subtext = `${newlyLitNote}平假名图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}。随时可回图鉴任选单行或单段专项复习。`;
      primaryIcon = "play";
      primaryCtaLabel = "再来一轮随机";
    } else if (summary.mode === "col") {
      badgeLabel = `整段 ${total} 音完成`;
      heading = summary.perfectRound
        ? `${colLabel} · 全部听准`
        : `${colLabel} · 本轮答对 ${okCount} / ${total}`;
      subtext = `${newlyLitNote}已完成「${colLabel}」全部 ${total} 个清音对比听辨，答对假名已累积点亮进度（图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}）。`;
      primaryIcon = "replay";
      primaryCtaLabel = `再练 ${colLabel}`;
    } else if (!summary.perfectRound) {
      const diff = Math.max(1, total - okCount);
      badgeLabel = `差 ${diff} 音全对过关`;
      heading =
        summary.newlyLitKana.length > 0
          ? `${rowLabel} · 又点亮 ${summary.newlyLitKana.length} 个平假名`
          : `${rowLabel} · 本轮答对 ${okCount} / ${total}`;
      subtext = `本行需全部答对才能解锁下一行，再练一轮把失误的假名听稳即可过关。平假名图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}。`;
      primaryIcon = "replay";
      primaryCtaLabel = `再练${rowLabel}`;
    } else if (summary.allRowsClearedAfter) {
      badgeLabel = `${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 全部过关 · 随机已解锁`;
      heading = summary.rowNewlyCleared
        ? `${rowLabel} 全对过关`
        : `${rowLabel} 全对过关`;
      subtext = `${newlyLitNote}全部 10 行清音已过关，已解锁「随机练习」模式！`;
      primaryIcon = "play";
      primaryCtaLabel = "开始随机练习";
    } else {
      badgeLabel =
        nextRowLabel !== null
          ? `已解锁 ${nextRowLabel}`
          : `${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已过关`;
      heading = `${rowLabel} 全对过关`;
      subtext = `${newlyLitNote}本行 0 失误过关${nextRowLabel !== null ? `，已自动推进到 ${nextRowLabel}` : ""}。平假名图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}。`;
      primaryIcon = "play";
      primaryCtaLabel =
        nextRowLabel !== null ? `练习${nextRowLabel}` : "再来一轮";
      showRetrySameRow = summary.rowGroup !== null && nextRowLabel !== null;
    }

    const recapRows = chunkIntoRows(summary.targets, 5);
    const hasNewWords = summary.newlyUnlockedWords.length > 0;
    const previewWords = hasNewWords
      ? summary.newlyUnlockedWords
      : getRelatedWordsForTargets(summary.targets, 3);

    return (
      <View
        testID="ja-complete-view"
        style={{
          gap: theme().spacing[4],
        }}
      >
        {/* Top Kicker */}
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
              fontWeight: 600,
              color: theme().surface.textSecondary,
            }}
          >
            本轮结算
          </Text>
          <Text
            testID="ja-complete-answered-count"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            {`本局练习 ${summary.answeredCount} 题`}
          </Text>
        </View>

        <If when={store.allRowsCleared() && summary.mode !== "col"}>
          {renderModeAndRowControls(session)}
        </If>

        {/* Storage failure banner (R3) */}
        <If when={store.storageNotice() !== null}>
          <View
            testID="ja-quiz-storage-notice"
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
                lineHeight: 18,
                color: theme().semantic.learning,
              }}
            >
              {store.storageNotice() ?? ""}
            </Text>
          </View>
        </If>

        {/* Complete Banner */}
        <View
          style={{
            paddingVertical: theme().spacing[4],
            paddingHorizontal: theme().spacing[5],
            borderRadius: theme().radius.lg,
            backgroundColor: isPositiveBanner
              ? theme().channels.ja.accentSoft
              : theme().semantic.learningSoft,
            borderWidth: 1,
            borderColor: isPositiveBanner
              ? theme().channels.ja.accentBorder
              : theme().semantic.learningBorder,
            gap: theme().spacing[2],
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: theme().spacing[3],
            }}
          >
            <Text
              testID="ja-complete-heading"
              style={{
                fontSize: 18,
                fontWeight: 700,
                color: theme().surface.text,
              }}
            >
              {heading}
            </Text>
            <View
              style={{
                paddingHorizontal: theme().spacing[3],
                paddingVertical: theme().spacing[1],
                borderRadius: theme().radius.full,
                backgroundColor: isPositiveBanner
                  ? theme().channels.ja.accentFill
                  : theme().semantic.learningBorder,
              }}
            >
              <Text
                testID="ja-complete-badge"
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: isPositiveBanner
                    ? theme().channels.ja.accentOn
                    : theme().semantic.learning,
                }}
              >
                {badgeLabel}
              </Text>
            </View>
          </View>

          <Text
            testID="ja-complete-body"
            style={{
              fontSize: 13,
              lineHeight: 20,
              color: theme().surface.textSecondary,
            }}
          >
            {subtext}
          </Text>
        </View>

        {/* Practiced Targets Recap Grid (chunks of 5 so 8-10 column drills wrap cleanly) */}
        <View
          testID="ja-complete-targets"
          style={{
            gap: theme().spacing[2],
          }}
        >
          {recapRows.map((rowItems) => (
            <View
              style={{
                flexDirection: "row",
                gap: theme().spacing[2],
              }}
            >
              {rowItems.map((entry) => {
                const isNewlyLit = newlyLitSet.has(entry.id);
                const wasMissed = missedSet.has(entry.id);
                const status = store.getKanaState(entry.id).status;
                const tag = isNewlyLit
                  ? "新点亮"
                  : wasMissed
                    ? "需巩固"
                    : status === "lit"
                      ? "已点亮"
                      : "熟悉中";

                return (
                  <View
                    testID={`ja-complete-target-${entry.romaji}`}
                    style={{
                      flex: 1,
                      alignItems: "center",
                      paddingVertical: theme().spacing[2],
                      paddingHorizontal: theme().spacing[1],
                      borderRadius: theme().radius.md,
                      borderWidth: 1,
                      borderStyle: wasMissed ? "dashed" : "solid",
                      borderColor: wasMissed
                        ? theme().semantic.learningBorder
                        : theme().channels.ja.accentBorder,
                      backgroundColor: wasMissed
                        ? theme().semantic.learningSoft
                        : theme().channels.ja.accentSoft,
                      gap: theme().spacing[1],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 20,
                        fontWeight: 600,
                        color: theme().surface.text,
                      }}
                    >
                      {entry.kana}
                    </Text>
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: isNewlyLit ? 600 : 400,
                        color: wasMissed
                          ? theme().semantic.learning
                          : isNewlyLit
                            ? theme().channels.ja.accent
                            : theme().surface.textMuted,
                      }}
                    >
                      {`${entry.romaji} · ${tag}`}
                    </Text>
                  </View>
                );
              })}
            </View>
          ))}
        </View>

        {/* Real Words Micro-Reward (Newly Unlocked or Honest Related Preview) */}
        <View
          testID="ja-complete-unlocked-words"
          style={{
            borderRadius: theme().radius.lg,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            backgroundColor: theme().surface.bg,
            paddingVertical: theme().spacing[3],
            paddingHorizontal: theme().spacing[4],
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
                fontSize: 12,
                fontWeight: 600,
                color: theme().surface.text,
              }}
            >
              {hasNewWords
                ? `本局新解锁 ${summary.newlyUnlockedWords.length} 个入门真词 · 即点即听`
                : "关联真词预览 · 即点即听"}
            </Text>
            <Text
              testID="ja-complete-words-subtitle"
              style={{
                fontSize: 12,
                color: theme().surface.textMuted,
              }}
            >
              {hasNewWords
                ? "已同步到左侧完整真词列表"
                : "点亮对应假名后自动收入左侧真词列表"}
            </Text>
          </View>

          <If when={previewWords.length > 0}>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: theme().spacing[2],
              }}
            >
              {previewWords.map((word) => {
                const active = () =>
                  store.playbackState() === "playing" &&
                  store.activeAudioItemId() === word.id;
                return (
                  <View
                    testID={`ja-complete-word-${word.id}`}
                    role="button"
                    accessibilityLabel={`${word.kana} ${word.romaji} ${word.meaningZh}`}
                    onPress={() => {
                      void store.playWord(word.id);
                    }}
                    style={{
                      flex: 1,
                      minWidth: 140,
                      paddingVertical: theme().spacing[2],
                      paddingHorizontal: theme().spacing[3],
                      borderRadius: theme().radius.md,
                      borderWidth: 1,
                      borderColor: active()
                        ? theme().channels.ja.accentBorder
                        : theme().surface.separator,
                      backgroundColor: active()
                        ? theme().channels.ja.accentSoft
                        : theme().surface.surface,
                      gap: theme().spacing[1],
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: theme().spacing[1],
                      }}
                    >
                      <VectorIcon
                        name="play"
                        size={10}
                        color={
                          active()
                            ? theme().channels.ja.accent
                            : theme().surface.textSecondary
                        }
                      />
                      <Text
                        style={{
                          fontSize: 16,
                          fontWeight: 600,
                          color: active()
                            ? theme().channels.ja.accent
                            : theme().surface.text,
                        }}
                      >
                        {word.kana}
                      </Text>
                    </View>
                    <Text
                      style={{
                        fontSize: 12,
                        color: theme().surface.textMuted,
                      }}
                    >
                      {`${word.meaningZh} · ${word.romaji}`}
                    </Text>
                  </View>
                );
              })}
            </View>
          </If>
        </View>

        {/* Bottom Actions (No Parentheses, No Dot Separators) */}
        <View
          style={{
            flexDirection: isDesktop ? "row" : "column",
            alignItems: isDesktop ? "center" : "stretch",
            justifyContent: "space-between",
            gap: theme().spacing[2],
          }}
        >
          <View
            style={{
              flexDirection: isDesktop ? "row" : "column",
              alignItems: isDesktop ? "center" : "stretch",
              gap: theme().spacing[2],
            }}
          >
            <View
              testID="ja-complete-again-btn"
              role="button"
              accessibilityLabel={primaryCtaLabel}
              onPress={() => {
                store.startNextRecommendedRound({
                  navigate: true,
                  autoPlay: true,
                });
              }}
              style={{
                height: 40,
                paddingHorizontal: theme().spacing[4],
                borderRadius: theme().radius.md,
                backgroundColor: theme().channels.ja.accentFill,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: theme().spacing[2],
              }}
              hoverStyle={{
                backgroundColor: theme().channels.ja.accentHover,
              }}
            >
              <VectorIcon
                name={primaryIcon}
                size={12}
                color={theme().channels.ja.accentOn}
              />
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: theme().channels.ja.accentOn,
                }}
              >
                {primaryCtaLabel}
              </Text>
              <If when={isDesktop}>
                {renderKbdCap("Enter", theme().channels.ja.accentOn)}
              </If>
            </View>

            <If when={showRetrySameRow && summary.rowGroup !== null}>
              <View
                testID="ja-complete-retry-same-btn"
                role="button"
                accessibilityLabel="再练一次"
                onPress={() => {
                  if (summary.rowGroup !== null) {
                    store.startQuizRound({
                      mode: "row",
                      rowGroup: summary.rowGroup,
                      navigate: true,
                      autoPlay: true,
                    });
                  }
                }}
                style={{
                  height: 40,
                  paddingHorizontal: theme().spacing[3],
                  borderRadius: theme().radius.md,
                  backgroundColor: theme().surface.bg,
                  borderWidth: 1,
                  borderColor: theme().surface.separator,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: theme().spacing[2],
                }}
                hoverStyle={{
                  backgroundColor: theme().surface.fill,
                }}
              >
                <VectorIcon
                  name="replay"
                  size={12}
                  color={theme().surface.textSecondary}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: theme().surface.textSecondary,
                  }}
                >
                  再练一次
                </Text>
              </View>
            </If>
          </View>

          <View
            testID="ja-complete-home-btn"
            role="button"
            accessibilityLabel="返回图鉴"
            onPress={handleReturnToChart}
            style={{
              height: 40,
              paddingHorizontal: theme().spacing[3],
              borderRadius: theme().radius.md,
              backgroundColor: theme().surface.bg,
              borderWidth: 1,
              borderColor: theme().surface.separator,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: theme().spacing[2],
            }}
            hoverStyle={{
              backgroundColor: theme().surface.fill,
            }}
          >
            <VectorIcon
              name="grid"
              size={13}
              color={theme().surface.textSecondary}
            />
            <Text
              style={{
                fontSize: 12,
                fontWeight: 500,
                color: theme().surface.textSecondary,
              }}
            >
              返回图鉴
            </Text>
          </View>
        </View>
      </View>
    );
  };

  const renderQuestionView = (
    session: JaQuizSessionState,
    question: JaQuizQuestion,
  ) => {
    const answer = session.currentAnswer;
    const isLastQuestion = session.currentIndex + 1 >= session.questions.length;
    const relatedWords = getRelatedWordsForKana(question.target.kana, 2);
    const targetStatus = store.getKanaState(question.target.id).status;

    const quizKicker =
      session.mode === "random"
        ? "全表随机练习"
        : session.mode === "col"
          ? `按段专项 · ${session.focusGroupLabel}`
          : `按行练习 · ${session.focusGroupLabel}`;

    const renderOptionCard = (idx: number) => {
      const option = question.options[idx];
      if (!option) {
        return <View style={{ flex: 1 }} />;
      }
      const st = renderOptionStyle(idx, option.id, answer, theme());

      return (
        <View
          testID={`ja-quiz-option-${idx}`}
          role="button"
          accessibilityLabel={`选项 ${idx + 1} ${option.kana}`}
          onPress={() => {
            void store.answerQuizOption(idx);
          }}
          style={{
            flex: 1,
            height: isDesktop ? 96 : 92,
            borderRadius: theme().radius.lg,
            borderWidth: st.borderWidth,
            borderColor: st.border,
            backgroundColor: st.bg,
            opacity: st.opacity,
            alignItems: "center",
            justifyContent: "center",
            gap: theme().spacing[1],
            position: "relative",
          }}
        >
          {/* Desktop 1-4 Shortcut Badge */}
          <If when={isDesktop}>
            <View
              testID={`ja-quiz-kbd-${idx}`}
              style={{
                position: "absolute",
                top: 8,
                left: 8,
                minWidth: 22,
                height: 22,
                paddingHorizontal: 5,
                borderRadius: 4,
                backgroundColor: theme().surface.fill,
                borderWidth: 1,
                borderColor: theme().surface.separator,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme().surface.textSecondary,
                }}
              >
                {`${idx + 1}`}
              </Text>
            </View>
          </If>

          {/* Answer Status Pill (Correct Lavender / Gentle Amber) */}
          <If when={st.badgeText !== null}>
            <View
              style={{
                position: "absolute",
                top: 8,
                right: 8,
                paddingHorizontal: theme().spacing[2],
                height: 22,
                borderRadius: theme().radius.full,
                backgroundColor: st.badgeBg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: st.badgeColor,
                }}
              >
                {st.badgeText ?? ""}
              </Text>
            </View>
          </If>

          <Text
            style={{
              fontSize: isDesktop ? 28 : 32,
              fontWeight: 500,
              lineHeight: isDesktop ? 34 : 38,
              color: st.glyphColor,
            }}
          >
            {option.kana}
          </Text>

          {/* Reveal romaji once answered so recognition stays genuine before picking */}
          <If when={answer !== null}>
            <Text
              style={{
                fontSize: 12,
                fontWeight: 500,
                color: st.romaColor,
              }}
            >
              {option.romaji}
            </Text>
          </If>
        </View>
      );
    };

    return (
      <View
        testID="ja-quiz-view"
        style={{
          gap: theme().spacing[4],
        }}
      >
        {/* Unlocked Mode / Row Switcher (when all 10 rows cleared and not in col drill) */}
        {renderModeAndRowControls(session)}

        {/* Quiz Header Row */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: theme().spacing[2],
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: theme().spacing[2],
              flexWrap: "wrap",
            }}
          >
            <If when={!isDesktop}>
              <View
                testID="ja-quiz-back-btn"
                role="button"
                accessibilityLabel="返回图鉴"
                onPress={handleReturnToChart}
                style={{
                  height: 32,
                  paddingHorizontal: theme().spacing[3],
                  borderRadius: theme().radius.sm,
                  backgroundColor: theme().surface.surface,
                  borderWidth: 1,
                  borderColor: theme().surface.separator,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: theme().spacing[1],
                }}
              >
                <VectorIcon
                  name="grid"
                  size={12}
                  color={theme().surface.textSecondary}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: theme().surface.textSecondary,
                  }}
                >
                  返回图鉴
                </Text>
              </View>
            </If>

            <Text
              testID="ja-quiz-kicker"
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: theme().surface.text,
              }}
            >
              {quizKicker}
            </Text>

            <If when={isDesktop}>
              <View
                testID="ja-spoiler-free-chip"
                style={{
                  paddingHorizontal: theme().spacing[3],
                  paddingVertical: theme().spacing[1],
                  borderRadius: theme().radius.full,
                  backgroundColor: theme().channels.ja.accentSoft,
                  borderWidth: 1,
                  borderColor: theme().channels.ja.accentBorder,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    color: theme().channels.ja.accent,
                  }}
                >
                  图鉴已收起 · 零剧透
                </Text>
              </View>
            </If>

            <If when={question.isRetry}>
              <View
                testID="ja-quiz-retry-badge"
                style={{
                  paddingHorizontal: theme().spacing[2],
                  paddingVertical: 2,
                  borderRadius: theme().radius.full,
                  backgroundColor: theme().semantic.learningSoft,
                  borderWidth: 1,
                  borderColor: theme().semantic.learningBorder,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: theme().semantic.learning,
                  }}
                >
                  轻复现
                </Text>
              </View>
            </If>
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: theme().spacing[2],
            }}
          >
            <Text
              testID="ja-quiz-progress"
              style={{
                fontSize: 12,
                fontWeight: 500,
                color: theme().surface.textMuted,
              }}
            >
              {`第 ${session.currentIndex + 1} / ${session.questions.length} 题`}
            </Text>

            {/* Silent / Hint Toggle */}
            <View
              testID="ja-quiz-hint-toggle"
              role="button"
              accessibilityLabel="切换静音看提示模式"
              accessibilityState={{ checked: store.hintMode() }}
              onPress={() => store.toggleHintMode()}
              style={{
                height: 30,
                paddingHorizontal: theme().spacing[2],
                borderRadius: theme().radius.sm,
                borderWidth: 1,
                borderColor: store.hintMode()
                  ? theme().channels.ja.accentBorder
                  : theme().surface.separator,
                backgroundColor: store.hintMode()
                  ? theme().channels.ja.accentSoft
                  : theme().surface.bg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  color: store.hintMode()
                    ? theme().channels.ja.accent
                    : theme().surface.textSecondary,
                }}
              >
                {store.hintMode() ? "静音看提示：开" : "静音 / 看提示"}
              </Text>
            </View>
          </View>
        </View>

        {/* Step Progress Dots */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: theme().spacing[1],
          }}
        >
          {session.questions.map((q, idx) => {
            const isDone = idx < session.currentIndex;
            const isCurrent = idx === session.currentIndex;
            const dotColor = isDone
              ? theme().channels.ja.accent
              : isCurrent
                ? q.isRetry
                  ? theme().semantic.learning
                  : theme().channels.ja.accent
                : q.isRetry
                  ? theme().semantic.learningBorder
                  : theme().surface.fillStrong;
            return (
              <View
                style={{
                  flex: 1,
                  height: 4,
                  borderRadius: theme().radius.full,
                  backgroundColor: dotColor,
                }}
              />
            );
          })}
        </View>

        {/* Acoustic Replay & Silent Hint Stage */}
        <View
          testID="ja-quiz-stage"
          style={{
            paddingVertical: theme().spacing[6],
            paddingHorizontal: theme().spacing[5],
            borderRadius: theme().radius.lg,
            backgroundColor: theme().surface.bg,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            alignItems: "center",
            gap: theme().spacing[3],
          }}
        >
          <View
            testID="ja-quiz-replay-btn"
            role="button"
            accessibilityLabel="重播当前题干读音"
            onPress={() => {
              void store.replayQuizPrompt();
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: theme().spacing[2],
              paddingHorizontal: theme().spacing[5],
              height: 48,
              borderRadius: theme().radius.full,
              borderWidth: 1.5,
              borderColor: theme().channels.ja.accentBorder,
              backgroundColor: theme().channels.ja.accentSoft,
            }}
            hoverStyle={{
              backgroundColor: theme().channels.ja.accentFill,
            }}
          >
            <VectorIcon
              name={store.hintMode() ? "sound" : "play"}
              size={14}
              color={theme().channels.ja.accent}
            />
            <Text
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: theme().channels.ja.accent,
              }}
            >
              {store.hintMode() ? "静音中 · 看下方提示" : "重播当前读音"}
            </Text>
            <If when={isDesktop}>
              {renderKbdCap("Space", theme().channels.ja.accent)}
            </If>
          </View>

          <Text
            testID="ja-quiz-audio-hint"
            style={{
              fontSize: 12,
              textAlign: "center",
              color: theme().surface.textMuted,
            }}
          >
            {answer !== null
              ? `正确读音：${question.target.kana} ${question.target.romaji} · 片假名 ${question.target.katakanaRef}`
              : describeQuizAudioNote(
                  store.playbackState(),
                  store.hintMode(),
                  session,
                )}
          </Text>

          {/* Silent / Hint Cue Box */}
          <If when={store.hintMode()}>
            <View
              testID="ja-quiz-hint-box"
              style={{
                width: "100%",
                padding: theme().spacing[3],
                borderRadius: theme().radius.md,
                backgroundColor: theme().surface.surface,
                borderWidth: 1,
                borderColor: theme().channels.ja.accentBorder,
                gap: theme().spacing[1],
              }}
            >
              <Text
                testID="ja-quiz-hint-romaji"
                style={{
                  fontSize: 15,
                  fontWeight: 600,
                  color: theme().channels.ja.accent,
                }}
              >
                {`读音提示：${question.target.romaji}`}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  lineHeight: 18,
                  color: theme().surface.textSecondary,
                }}
              >
                {question.target.mnemonicHint}
              </Text>
            </View>
          </If>
        </View>

        {/* 2x2 Hiragana Options */}
        <View
          testID="ja-quiz-options"
          accessibilityLabel="平假名四选一"
          style={{ gap: theme().spacing[3] }}
        >
          <View style={{ flexDirection: "row", gap: theme().spacing[3] }}>
            {renderOptionCard(0)}
            {renderOptionCard(1)}
          </View>
          <View style={{ flexDirection: "row", gap: theme().spacing[3] }}>
            {renderOptionCard(2)}
            {renderOptionCard(3)}
          </View>
        </View>

        {/* Storage failure notice during quiz (R3) */}
        <If when={store.storageNotice() !== null}>
          <View
            testID="ja-quiz-storage-notice"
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
                lineHeight: 18,
                color: theme().semantic.learning,
              }}
            >
              {store.storageNotice() ?? ""}
            </Text>
          </View>
        </If>

        {/* Post-Answer Calm Feedback Card */}
        <If when={answer !== null}>
          <View
            testID="ja-quiz-feedback"
            style={{
              paddingVertical: theme().spacing[3],
              paddingHorizontal: theme().spacing[4],
              borderRadius: theme().radius.lg,
              backgroundColor: answer?.correct
                ? theme().surface.bg
                : theme().semantic.learningSoft,
              borderWidth: 1,
              borderColor: answer?.correct
                ? theme().channels.ja.accentBorder
                : theme().semantic.learningBorder,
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
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "baseline",
                  gap: theme().spacing[2],
                }}
              >
                <Text
                  style={{
                    fontSize: 20,
                    fontWeight: 600,
                    color: answer?.correct
                      ? theme().channels.ja.accent
                      : theme().semantic.learning,
                  }}
                >
                  {question.target.kana}
                </Text>
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: 600,
                    color: theme().surface.text,
                  }}
                >
                  {question.target.romaji}
                </Text>
              </View>

              <View
                style={{
                  paddingHorizontal: theme().spacing[2],
                  paddingVertical: 2,
                  borderRadius: theme().radius.full,
                  backgroundColor: answer?.correct
                    ? theme().channels.ja.accentSoft
                    : theme().surface.surface,
                }}
              >
                <Text
                  testID="ja-quiz-feedback-pill"
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: answer?.correct
                      ? theme().channels.ja.accent
                      : theme().semantic.learning,
                  }}
                >
                  {store.isQuizAnswerSaveFailed(session.roundId, question.id)
                    ? "保存失败 · 进度未变"
                    : answer?.correct
                      ? `${STATUS_LABELS[targetStatus]} · 清音`
                      : answer?.requeued
                        ? "轻提示 · 稍后复现"
                        : "轻提示 · 已复现"}
                </Text>
              </View>
            </View>

            <Text
              testID="ja-quiz-feedback-body"
              style={{
                fontSize: 12,
                lineHeight: 18,
                color: theme().surface.textSecondary,
              }}
            >
              {answer && !answer.correct
                ? `你选的是 ${answer.chosen.kana} (${answer.chosen.romaji})，这题读音是 ${answer.target.kana} (${answer.target.romaji})。${answer.requeued ? "已加入本局末尾轻复现 1 次。" : "本局已轻复现过 1 次，慢慢熟悉就好。"} ${answer.target.mnemonicHint}`
                : question.target.mnemonicHint}
            </Text>

            <If when={relatedWords.length > 0}>
              <Text
                style={{
                  fontSize: 12,
                  color: theme().surface.textMuted,
                }}
              >
                {`关联真词：${relatedWords.map((w) => `${w.kana}（${w.meaningZh}）`).join(" · ")}`}
              </Text>
            </If>
          </View>
        </If>

        {/* Next / Complete Action */}
        <If when={answer !== null}>
          <View
            testID="ja-quiz-next-btn"
            role="button"
            accessibilityLabel={isLastQuestion ? "查看结算" : "下一题"}
            onPress={() => {
              void store.advanceQuiz({ autoPlay: true });
            }}
            style={{
              height: 44,
              borderRadius: theme().radius.md,
              backgroundColor: theme().channels.ja.accentFill,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: theme().spacing[2],
            }}
            hoverStyle={{
              backgroundColor: theme().channels.ja.accentHover,
            }}
          >
            <Text
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: theme().channels.ja.accentOn,
              }}
            >
              {isLastQuestion ? "查看结算" : "下一题"}
            </Text>
            <If when={isDesktop}>
              {renderKbdCap("Enter", theme().channels.ja.accentOn)}
            </If>
          </View>
        </If>

        {/* Desktop Shortcut Footer */}
        <If when={isDesktop}>
          <View
            testID="ja-desktop-shortcut-bar"
            style={{
              paddingTop: theme().spacing[3],
              borderTopWidth: 1,
              borderTopColor: theme().surface.separator,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: theme().spacing[3],
            }}
          >
            <Text style={{ fontSize: 12, color: theme().surface.textMuted }}>
              Space 重播 · 1–4 选答 · Enter 下一题
            </Text>
            <View
              testID="ja-quiz-back-btn"
              role="button"
              accessibilityLabel="返回图鉴"
              onPress={handleReturnToChart}
              style={{
                height: 32,
                paddingHorizontal: theme().spacing[3],
                borderRadius: theme().radius.md,
                backgroundColor: theme().surface.bg,
                borderWidth: 1,
                borderColor: theme().surface.separator,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: theme().spacing[2],
              }}
              hoverStyle={{
                backgroundColor: theme().surface.fill,
              }}
            >
              <VectorIcon
                name="grid"
                size={13}
                color={theme().surface.textSecondary}
              />
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  color: theme().surface.textSecondary,
                }}
              >
                返回图鉴
              </Text>
            </View>
          </View>
        </If>
      </View>
    );
  };

  const renderStageBody = () => {
    const session = store.quizSession();
    if (!session) {
      return (
        <View
          testID="ja-quiz-empty"
          style={{
            padding: theme().spacing[5],
            borderRadius: theme().radius.lg,
            backgroundColor: theme().surface.bg,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            gap: theme().spacing[3],
            alignItems: "center",
          }}
        >
          <Text
            style={{
              fontSize: 14,
              fontWeight: 600,
              color: theme().surface.text,
            }}
          >
            闭卷听音练习
          </Text>
          <View
            testID="ja-quiz-empty-start-btn"
            role="button"
            onPress={() =>
              store.startPrimaryDrill({ navigate: true, autoPlay: true })
            }
            style={{
              height: 40,
              paddingHorizontal: theme().spacing[4],
              borderRadius: theme().radius.md,
              backgroundColor: theme().channels.ja.accentFill,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: theme().spacing[2],
            }}
          >
            <VectorIcon
              name="play"
              size={11}
              color={theme().channels.ja.accentOn}
            />
            <Text
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: theme().channels.ja.accentOn,
              }}
            >
              开始练习
            </Text>
          </View>
        </View>
      );
    }

    if (session.phase === "complete") {
      return renderCompleteView(session);
    }

    const currentQuestion = session.questions[session.currentIndex];
    if (!currentQuestion) {
      return <View />;
    }

    return renderQuestionView(session, currentQuestion);
  };

  return (
    <Scroll
      testID="ja-quiz-scroll"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isDesktop ? 0 : theme().spacing[3],
        gap: theme().spacing[3],
      }}
    >
      {() =>
        isDesktop ? (
          <View
            testID="ja-desktop-quiz-card"
            style={{
              backgroundColor: theme().surface.surface,
              borderWidth: 1,
              borderColor: theme().channels.ja.accentBorder,
              borderRadius: theme().radius.xl,
              padding: theme().spacing[6],
            }}
          >
            {renderStageBody()}
          </View>
        ) : (
          renderStageBody()
        )
      }
    </Scroll>
  );
}
