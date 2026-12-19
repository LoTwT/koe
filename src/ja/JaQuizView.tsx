import { Scroll, Text, View, type Accessor } from "nsh";
import type { JaKanaStatus } from "../core/sync-types.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import {
  JA_GROUP_LABELS,
  JA_TOTAL_ROW_COUNT,
  getRelatedWordsForKana,
  type JaQuizAnswerRecord,
  type JaQuizQuestion,
  type JaQuizSessionState,
} from "./ja-quiz.ts";
import type { JaPlaybackState, JaStore } from "./ja-store.ts";
import { JA_KANA_GROUPS, JA_SEION_COUNT } from "./kana-manifest.ts";

const STATUS_LABELS: Readonly<Record<JaKanaStatus, string>> = {
  lit: "已点亮",
  learning: "听辨中",
  new: "未学",
};

export interface JaQuizViewProps {
  readonly store: JaStore;
  readonly theme: Accessor<ResolvedTheme>;
  readonly embedded?: boolean;
  readonly onReturnToChart?: () => void;
}

function describeQuizAudioNote(
  playbackState: JaPlaybackState,
  hintMode: boolean,
): string {
  if (hintMode || playbackState === "muted") {
    return "静音看提示模式 · 根据下方读音与记忆提示选出假名";
  }
  if (playbackState === "missing_asset") {
    return "当前离线音轨待装入 · 可点右上角「静音 / 看提示」照常完成本局";
  }
  return "点击上方按钮可随时重播 · 清音四选一";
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
      bg: theme.surface.surface,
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
    bg: theme.surface.surface,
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

export function JaQuizView(props: JaQuizViewProps) {
  const { store, theme } = props;
  const isEmbedded = Boolean(props.embedded);

  const renderModeAndRowControls = (session: JaQuizSessionState) => {
    const activeRow = session.rowGroup ?? store.activeRowGroup();
    return (
      <View
        testID="ja-quiz-mode-header"
        style={{
          gap: 6,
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
            testID="ja-quiz-row-progress"
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: theme().channels.ja.accent,
            }}
          >
            {store.allRowsCleared()
              ? session.mode === "random"
                ? `随机练习 · ${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 行已通关`
                : `按行复习 ${JA_GROUP_LABELS[activeRow]} · ${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 行已通关`
              : `${JA_GROUP_LABELS[activeRow]} · ${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已通关`}
          </Text>

          <If when={store.allRowsCleared()}>
            <View
              testID="ja-mode-switch"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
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
                    navigate: false,
                    autoPlay: !isEmbedded,
                  });
                }}
                style={{
                  paddingHorizontal: 10,
                  height: 26,
                  borderRadius: theme().radius.full,
                  borderWidth: 1,
                  borderColor:
                    store.quizMode() === "random"
                      ? theme().channels.ja.accent
                      : theme().surface.separator,
                  backgroundColor:
                    store.quizMode() === "random"
                      ? theme().channels.ja.accentSoft
                      : theme().surface.bg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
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
                    navigate: false,
                    autoPlay: !isEmbedded,
                  });
                }}
                style={{
                  paddingHorizontal: 10,
                  height: 26,
                  borderRadius: theme().radius.full,
                  borderWidth: 1,
                  borderColor:
                    store.quizMode() === "row"
                      ? theme().channels.ja.accent
                      : theme().surface.separator,
                  backgroundColor:
                    store.quizMode() === "row"
                      ? theme().channels.ja.accentSoft
                      : theme().surface.bg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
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
          </If>
        </View>

        <If when={!store.allRowsCleared()}>
          <Text
            style={{
              fontSize: 11,
              lineHeight: 16,
              color: theme().surface.textMuted,
            }}
          >
            每行全对刷完 1 次进下一行，全 10 行通关解锁随机练习
          </Text>
        </If>

        <If when={store.allRowsCleared() && store.quizMode() === "row"}>
          <Scroll
            testID="ja-row-selector"
            horizontal={true}
            scrollbar={false}
            contentStyle={{
              flexDirection: "row",
              gap: 6,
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
                      navigate: false,
                      autoPlay: !isEmbedded,
                    });
                  }}
                  style={{
                    paddingHorizontal: 10,
                    height: 26,
                    borderRadius: theme().radius.sm,
                    borderWidth: 1,
                    borderColor: selected()
                      ? theme().channels.ja.accent
                      : theme().surface.separator,
                    backgroundColor: selected()
                      ? theme().channels.ja.accentSoft
                      : theme().surface.bg,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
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
    );
  };

  const renderCompleteView = (session: JaQuizSessionState) => {
    const summary = session.summary;
    if (!summary) {
      return <View />;
    }

    const newlyLitSet = new Set(summary.newlyLitKana.map((k) => k.id));
    const rowLabel =
      summary.rowGroup !== null
        ? JA_GROUP_LABELS[summary.rowGroup]
        : session.focusGroupLabel;
    const nextRowLabel =
      summary.nextRowGroup !== null
        ? JA_GROUP_LABELS[summary.nextRowGroup]
        : null;
    const newlyLitNote =
      summary.newlyLitKana.length > 0
        ? `又点亮 ${summary.newlyLitKana.length} 个平假名。`
        : "";

    let badgeLabel: string;
    let heading: string;
    let subtext: string;
    let primaryCtaLabel: string;

    if (summary.mode === "random") {
      badgeLabel = "随机练习完成";
      heading = "完成本局 5 音随机练习";
      subtext = `${newlyLitNote}平假名图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}。节奏刚刚好，现在收工也算完整一局。`;
      primaryCtaLabel = "再来 5 音随机";
    } else if (!summary.perfectRound) {
      const missedCount = Math.max(1, summary.missedKanaCount);
      badgeLabel = `${rowLabel} · ${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已通关`;
      heading =
        summary.newlyLitKana.length > 0
          ? `又点亮 ${summary.newlyLitKana.length} 个平假名`
          : `${rowLabel} 听辨完成`;
      subtext = `本局有 ${missedCount} 音待巩固，全对刷完一次即可进入下一行。平假名图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}。`;
      primaryCtaLabel = `再刷 ${rowLabel}`;
    } else if (summary.allRowsClearedAfter) {
      badgeLabel = `${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 行全通关`;
      heading = summary.rowNewlyCleared
        ? "全部 10 行清音已通关！已解锁随机练习"
        : `${rowLabel} 全对通关`;
      subtext = `${newlyLitNote}现在可以在「随机练习」与「按行复习」之间自由切换。`;
      primaryCtaLabel = "开始随机 5 音";
    } else {
      badgeLabel = `${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已通关`;
      heading = `${rowLabel} 全对通关`;
      subtext = `${newlyLitNote}平假名图鉴已点亮 ${summary.litCountAfter} / ${JA_SEION_COUNT}。节奏刚刚好，现在收工也算完整一局。`;
      primaryCtaLabel =
        nextRowLabel !== null ? `进入 ${nextRowLabel}` : "再来一局";
    }

    return (
      <View
        testID="ja-complete-view"
        style={{
          gap: theme().spacing[3],
        }}
      >
        <If when={store.allRowsCleared()}>
          {renderModeAndRowControls(session)}
        </If>

        {/* Storage failure banner (R3): clearly surface unsaved progress */}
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

        {/* Positive Summary Hero (zero streaks, zero countdown, zero error-rate penalty) */}
        <View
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
            }}
          >
            <View
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: theme().radius.sm,
                backgroundColor:
                  summary.mode === "row" && !summary.perfectRound
                    ? theme().semantic.learningSoft
                    : theme().channels.ja.accentSoft,
              }}
            >
              <Text
                testID="ja-complete-badge"
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color:
                    summary.mode === "row" && !summary.perfectRound
                      ? theme().semantic.learning
                      : theme().channels.ja.accent,
                }}
              >
                {badgeLabel}
              </Text>
            </View>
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

          <View style={{ gap: 6 }}>
            <Text
              testID="ja-complete-heading"
              style={{
                fontSize: 20,
                fontWeight: 600,
                color: theme().surface.text,
              }}
            >
              {heading}
            </Text>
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

          {/* Practiced 5 Targets */}
          <View
            testID="ja-complete-targets"
            style={{
              flexDirection: "row",
              gap: 6,
            }}
          >
            {summary.targets.map((entry) => {
              const isNewlyLit = newlyLitSet.has(entry.id);
              const status = store.getKanaState(entry.id).status;
              const tag = isNewlyLit
                ? "新点亮"
                : status === "lit"
                  ? "已点亮"
                  : "听辨中";

              return (
                <View
                  testID={`ja-complete-target-${entry.romaji}`}
                  style={{
                    flex: 1,
                    alignItems: "center",
                    paddingVertical: 8,
                    paddingHorizontal: 4,
                    borderRadius: theme().radius.md,
                    borderWidth: 1,
                    borderColor: isNewlyLit
                      ? theme().channels.ja.accentBorder
                      : theme().surface.separator,
                    backgroundColor: isNewlyLit
                      ? theme().channels.ja.accentSoft
                      : theme().surface.bg,
                    gap: 3,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 18,
                      fontWeight: 500,
                      color: isNewlyLit
                        ? theme().channels.ja.accent
                        : theme().surface.text,
                    }}
                  >
                    {entry.kana}
                  </Text>
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: isNewlyLit ? 600 : 400,
                      color: isNewlyLit
                        ? theme().channels.ja.accent
                        : status === "learning"
                          ? theme().semantic.learning
                          : theme().surface.textMuted,
                    }}
                  >
                    {tag}
                  </Text>
                </View>
              );
            })}
          </View>
        </View>

        {/* Newly Unlocked Real Words Micro-Reward */}
        <View
          testID="ja-complete-unlocked-words"
          style={{ gap: theme().spacing[2] }}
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
                color: theme().surface.textSecondary,
              }}
            >
              {summary.newlyUnlockedWords.length > 0
                ? `本局新解锁 ${summary.newlyUnlockedWords.length} 个入门真词`
                : "入门真词进度"}
            </Text>
            <Text style={{ fontSize: 11, color: theme().surface.textMuted }}>
              {summary.newlyUnlockedWords.length > 0
                ? "点词试听"
                : `累计解锁 ${summary.totalUnlockedWords.length} 词`}
            </Text>
          </View>

          <If
            when={summary.newlyUnlockedWords.length > 0}
            else={
              <View
                style={{
                  padding: theme().spacing[3],
                  borderRadius: theme().radius.md,
                  backgroundColor: theme().surface.surface,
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
                  {summary.totalUnlockedWords.length > 0
                    ? `已累计解锁 ${summary.totalUnlockedWords.length} 个入门真词，回到图鉴即可随时点词试听。`
                    : "继续轻刷点亮前几个平假名，很快就能拼出第一批「あい」「あお」「いえ」真词。"}
                </Text>
              </View>
            }
          >
            <View style={{ gap: theme().spacing[2] }}>
              {summary.newlyUnlockedWords.map((word) => {
                const active = () => store.selectedWordId() === word.id;
                return (
                  <View
                    testID={`ja-complete-word-${word.id}`}
                    role="button"
                    accessibilityLabel={`${word.kana} ${word.romaji} ${word.meaningZh}`}
                    onPress={() => {
                      void store.playWord(word.id);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: theme().spacing[3],
                      paddingVertical: 12,
                      borderRadius: theme().radius.lg,
                      borderWidth: 1,
                      borderColor: active()
                        ? theme().channels.ja.accentBorder
                        : theme().surface.separator,
                      backgroundColor: active()
                        ? theme().channels.ja.accentSoft
                        : theme().surface.surface,
                    }}
                  >
                    <View style={{ gap: 2 }}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "baseline",
                          gap: 8,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 19,
                            fontWeight: 600,
                            color: active()
                              ? theme().channels.ja.accent
                              : theme().surface.text,
                          }}
                        >
                          {word.kana}
                        </Text>
                        <Text
                          style={{
                            fontSize: 12,
                            color: theme().surface.textMuted,
                          }}
                        >
                          {word.romaji}
                        </Text>
                      </View>
                      <Text
                        style={{
                          fontSize: 12,
                          color: theme().surface.textSecondary,
                        }}
                      >
                        {word.meaningZh}
                      </Text>
                    </View>
                    <View
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: theme().radius.sm,
                        backgroundColor: active()
                          ? theme().channels.ja.accentFill
                          : theme().surface.bg,
                        borderWidth: 1,
                        borderColor: active()
                          ? theme().channels.ja.accentFill
                          : theme().surface.separator,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: 500,
                          color: active()
                            ? theme().channels.ja.accentOn
                            : theme().surface.textSecondary,
                        }}
                      >
                        试听
                      </Text>
                    </View>
                  </View>
                );
              })}
            </View>
          </If>
        </View>

        {/* Bottom Actions */}
        <View style={{ gap: theme().spacing[2] }}>
          <View
            testID="ja-complete-again-btn"
            role="button"
            accessibilityLabel={primaryCtaLabel}
            onPress={() => {
              store.startNextRecommendedRound({
                navigate: !isEmbedded,
                autoPlay: true,
              });
            }}
            style={{
              height: 44,
              borderRadius: theme().radius.md,
              backgroundColor: theme().channels.ja.accentFill,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
            }}
          >
            <Text
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: theme().channels.ja.accentOn,
              }}
            >
              {primaryCtaLabel}
            </Text>
            <If when={isEmbedded}>
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: theme().channels.ja.accentOn,
                }}
              >
                Enter
              </Text>
            </If>
          </View>

          <View
            testID="ja-complete-home-btn"
            role="button"
            accessibilityLabel="返回图鉴"
            onPress={() => {
              if (props.onReturnToChart) {
                props.onReturnToChart();
              } else if (isEmbedded) {
                store.startQuizRound({ navigate: false, autoPlay: false });
              } else {
                store.returnToChart();
              }
            }}
            style={{
              height: 40,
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
            height: isEmbedded ? 102 : 96,
            borderRadius: theme().radius.lg,
            borderWidth: st.borderWidth,
            borderColor: st.border,
            backgroundColor: st.bg,
            opacity: st.opacity,
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            position: "relative",
          }}
        >
          {/* Desktop 1-4 Shortcut Badge */}
          <If when={isEmbedded}>
            <View
              testID={`ja-quiz-kbd-${idx}`}
              style={{
                position: "absolute",
                top: 8,
                left: 8,
                minWidth: 20,
                height: 20,
                paddingHorizontal: 5,
                borderRadius: theme().radius.xs,
                backgroundColor: theme().surface.fill,
                borderWidth: 1,
                borderColor: theme().surface.separator,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 10,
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
                paddingHorizontal: 6,
                height: 20,
                borderRadius: theme().radius.full,
                backgroundColor: st.badgeBg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 10,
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
              fontSize: 34,
              fontWeight: 500,
              lineHeight: 38,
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
          gap: theme().spacing[3],
        }}
      >
        {/* Quiz Sub-Header */}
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
            }}
          >
            <If when={!isEmbedded}>
              <View
                testID="ja-quiz-back-btn"
                role="button"
                accessibilityLabel="返回平假名图鉴"
                onPress={() => {
                  if (props.onReturnToChart) {
                    props.onReturnToChart();
                  } else {
                    store.returnToChart();
                  }
                }}
                style={{
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: theme().radius.sm,
                  backgroundColor: theme().surface.surface,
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
                  返回图鉴
                </Text>
              </View>
            </If>

            <View style={{ gap: 2 }}>
              <If when={isEmbedded}>
                <Text
                  style={{
                    fontSize: 15,
                    fontWeight: 600,
                    color: theme().surface.text,
                  }}
                >
                  1 分钟 5 音快刷
                </Text>
              </If>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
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
                <If when={question.isRetry}>
                  <View
                    testID="ja-quiz-retry-badge"
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: theme().radius.sm,
                      backgroundColor: theme().semantic.learningSoft,
                      borderWidth: 1,
                      borderColor: theme().semantic.learningBorder,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 10,
                        fontWeight: 600,
                        color: theme().semantic.learning,
                      }}
                    >
                      轻复现
                    </Text>
                  </View>
                </If>
              </View>
            </View>
          </View>

          {/* Silent / Hint Toggle */}
          <View
            testID="ja-quiz-hint-toggle"
            role="button"
            accessibilityLabel="切换静音看提示模式"
            accessibilityState={{ checked: store.hintMode() }}
            onPress={() => store.toggleHintMode()}
            style={{
              height: 32,
              paddingHorizontal: 10,
              borderRadius: theme().radius.sm,
              borderWidth: 1,
              borderColor: store.hintMode()
                ? theme().channels.ja.accentBorder
                : theme().surface.separator,
              backgroundColor: store.hintMode()
                ? theme().channels.ja.accentSoft
                : theme().surface.surface,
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

        {/* Row Progress & Unlocked Mode Switcher */}
        {renderModeAndRowControls(session)}

        {/* Step Progress Dots */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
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
            padding: theme().spacing[4],
            borderRadius: theme().radius.lg,
            backgroundColor: theme().surface.surface,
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
              borderRadius: theme().radius.lg,
              borderWidth: 1.5,
              borderColor: theme().channels.ja.accentBorder,
              backgroundColor: theme().channels.ja.accentSoft,
            }}
          >
            <Text
              style={{
                fontSize: 15,
                fontWeight: 600,
                color: theme().channels.ja.accent,
              }}
            >
              {store.hintMode() ? "静音中 · 看下方提示" : "重播当前读音"}
            </Text>
            <If when={isEmbedded}>
              <Text
                style={{
                  fontSize: 11,
                  color: theme().channels.ja.accent,
                }}
              >
                Space
              </Text>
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
            {describeQuizAudioNote(store.playbackState(), store.hintMode())}
          </Text>

          {/* Silent / Hint Cue Box */}
          <If when={store.hintMode()}>
            <View
              testID="ja-quiz-hint-box"
              style={{
                width: "100%",
                padding: theme().spacing[3],
                borderRadius: theme().radius.md,
                backgroundColor: theme().surface.bg,
                borderWidth: 1,
                borderColor: theme().channels.ja.accentBorder,
                gap: 4,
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
          style={{ gap: theme().spacing[2] }}
        >
          <View style={{ flexDirection: "row", gap: theme().spacing[2] }}>
            {renderOptionCard(0)}
            {renderOptionCard(1)}
          </View>
          <View style={{ flexDirection: "row", gap: theme().spacing[2] }}>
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
              padding: theme().spacing[3],
              borderRadius: theme().radius.lg,
              backgroundColor: answer?.correct
                ? theme().surface.surface
                : theme().semantic.learningSoft,
              borderWidth: 1,
              borderColor: answer?.correct
                ? theme().channels.ja.accentBorder
                : theme().semantic.learningBorder,
              gap: 6,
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
                  gap: 8,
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
                  paddingHorizontal: 8,
                  paddingVertical: 2,
                  borderRadius: theme().radius.sm,
                  backgroundColor: answer?.correct
                    ? theme().channels.ja.accentSoft
                    : theme().surface.surface,
                }}
              >
                <Text
                  testID="ja-quiz-feedback-pill"
                  style={{
                    fontSize: 11,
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
                  fontSize: 11,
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
            accessibilityLabel={isLastQuestion ? "完成本局查看成果" : "下一题"}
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
              gap: 8,
            }}
          >
            <Text
              style={{
                fontSize: 14,
                fontWeight: 600,
                color: theme().channels.ja.accentOn,
              }}
            >
              {isLastQuestion
                ? "完成本局 · 查看成果"
                : `下一题（${session.currentIndex + 2} / ${session.questions.length}）`}
            </Text>
            <If when={isEmbedded}>
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: theme().channels.ja.accentOn,
                }}
              >
                Enter
              </Text>
            </If>
          </View>
        </If>

        {/* Desktop Shortcut Footer */}
        <If when={isEmbedded}>
          <View
            testID="ja-desktop-shortcut-bar"
            style={{
              paddingTop: theme().spacing[2],
              borderTopWidth: 1,
              borderTopColor: theme().surface.separator,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text style={{ fontSize: 11, color: theme().surface.textMuted }}>
              Space 重播 · 1–4 选择 · Enter 下一题
            </Text>
            <Text style={{ fontSize: 11, color: theme().surface.textMuted }}>
              静音也可练
            </Text>
          </View>
        </If>
      </View>
    );
  };

  return (
    <Scroll
      testID="ja-quiz-scroll"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isEmbedded ? 0 : theme().spacing[3],
        gap: theme().spacing[3],
      }}
    >
      {() => {
        const session = store.quizSession();
        if (!session) {
          return (
            <View
              testID="ja-quiz-empty"
              style={{
                padding: theme().spacing[4],
                borderRadius: theme().radius.lg,
                backgroundColor: theme().surface.surface,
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
                1 分钟 5 音听辨快刷
              </Text>
              <View
                testID="ja-quiz-empty-start-btn"
                role="button"
                onPress={() =>
                  store.startQuizRound({ navigate: !isEmbedded, autoPlay: true })
                }
                style={{
                  height: 40,
                  paddingHorizontal: theme().spacing[4],
                  borderRadius: theme().radius.md,
                  backgroundColor: theme().channels.ja.accentFill,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: theme().channels.ja.accentOn,
                  }}
                >
                  开始 5 音快刷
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
      }}
    </Scroll>
  );
}
