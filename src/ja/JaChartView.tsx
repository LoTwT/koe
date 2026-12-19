import { Scroll, Text, View, windowSize, type Accessor } from "nsh";
import type { JaKanaStatus } from "../core/sync-types.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import {
  JA_GROUP_LABELS,
  JA_TOTAL_ROW_COUNT,
} from "./ja-quiz.ts";
import type { JaPlaybackState, JaStore } from "./ja-store.ts";
import {
  JA_KANA_GROUPS,
  JA_SEION_COUNT,
  buildJaKanaGrid,
  type JaKanaEntry,
  type JaKanaGridCell,
} from "./kana-manifest.ts";

const KANA_GRID: readonly (readonly JaKanaGridCell[])[] = buildJaKanaGrid();

const STATUS_LABELS: Readonly<Record<JaKanaStatus, string>> = {
  lit: "已点亮",
  learning: "听辨中",
  new: "未学",
};

export interface JaChartViewProps {
  readonly store: JaStore;
  readonly theme: Accessor<ResolvedTheme>;
  readonly desktop?: boolean;
  readonly onStartQuiz?: () => void;
}

function describeAudioStatus(
  playbackState: JaPlaybackState,
  muted: boolean,
): string {
  if (muted || playbackState === "muted") {
    return "静音模式 · 看提示照常学";
  }
  if (playbackState === "playing") {
    return "清音播音中";
  }
  if (playbackState === "missing_asset") {
    return "离线音轨待装入 · 静音照常练";
  }
  if (playbackState === "error") {
    return "当前静音播放 · 不影响练习";
  }
  return "点格试听 · 清音图鉴";
}

function kanaCellColors(
  status: JaKanaStatus,
  selected: boolean,
  theme: ResolvedTheme,
) {
  const ja = theme.channels.ja;
  if (status === "lit") {
    return {
      bg: ja.accentSoft,
      border: selected ? ja.accent : ja.accentBorder,
      borderWidth: selected ? 1.5 : 1,
      borderStyle: "solid" as const,
      charColor: ja.accent,
      romajiColor: ja.accent,
    };
  }
  if (status === "learning") {
    return {
      bg: theme.semantic.learningSoft,
      border: selected ? ja.accent : theme.semantic.learningBorder,
      borderWidth: selected ? 1.5 : 1,
      borderStyle: selected ? ("solid" as const) : ("dashed" as const),
      charColor: theme.semantic.learning,
      romajiColor: theme.semantic.learning,
    };
  }
  return {
    bg: theme.surface.bg,
    border: selected ? ja.accent : theme.surface.separator,
    borderWidth: selected ? 1.5 : 1,
    borderStyle: "solid" as const,
    charColor: theme.surface.text,
    romajiColor: theme.surface.textMuted,
  };
}

export function JaChartView(props: JaChartViewProps) {
  const { store, theme } = props;
  const isDesktopLayout = Boolean(props.desktop);
  // R6: compact mobile geometry for short viewports (e.g. 360x640, 375x667) so all
  // 10 rows x 5 columns fit completely on screen without clipping row 9.
  const isCompactMobile = () => !isDesktopLayout && windowSize().height < 720;

  const cellHeight = () =>
    isDesktopLayout ? 46 : isCompactMobile() ? 36 : 39;

  const renderCell = (cell: JaKanaGridCell) => {
    if (cell.kind === "empty") {
      return (
        <View
          testID={`ja-empty-slot-${cell.slot.row}-${cell.slot.col}`}
          style={{
            flex: 1,
            height: cellHeight(),
            backgroundColor: "transparent",
          }}
        />
      );
    }

    const entry: JaKanaEntry = cell.entry;
    const state = () => store.getKanaState(entry.id);
    const isSelected = () => store.selectedKanaId() === entry.id;
    const colors = () => kanaCellColors(state().status, isSelected(), theme());

    return (
      <View
        testID={`ja-kana-cell-${entry.romaji}`}
        role="button"
        accessibilityLabel={`${entry.kana} ${entry.romaji} ${STATUS_LABELS[state().status]}`}
        accessibilityState={{ selected: isSelected() }}
        onPress={() => {
          void store.selectAndPlayKana(entry.id, "chart");
        }}
        style={{
          flex: 1,
          height: cellHeight(),
          borderRadius: theme().radius.sm,
          borderWidth: colors().borderWidth,
          borderStyle: colors().borderStyle,
          borderColor: colors().border,
          backgroundColor: colors().bg,
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
        }}
      >
        <If when={state().status === "lit"}>
          <View
            style={{
              position: "absolute",
              top: 3,
              right: 3,
              width: 4,
              height: 4,
              borderRadius: theme().radius.full,
              backgroundColor: theme().channels.ja.accent,
            }}
          />
        </If>
        <Text
          style={{
            fontSize: isDesktopLayout ? 18 : isCompactMobile() ? 15 : 16,
            fontWeight: 500,
            lineHeight: isDesktopLayout ? 20 : isCompactMobile() ? 16 : 18,
            color: colors().charColor,
          }}
        >
          {entry.kana}
        </Text>
        <Text
          style={{
            fontSize: isDesktopLayout ? 10 : isCompactMobile() ? 9 : 9.5,
            lineHeight: isCompactMobile() ? 10 : 11,
            color: colors().romajiColor,
          }}
        >
          {entry.romaji}
        </Text>
      </View>
    );
  };

  return (
    <Scroll
      testID="ja-chart-scroll"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isDesktopLayout
          ? 0
          : isCompactMobile()
            ? theme().spacing[2]
            : theme().spacing[3],
        gap: isCompactMobile() ? 6 : theme().spacing[3],
      }}
    >
      {/* Positive Cumulative Progress Strip (Mobile JA-1) */}
      <If when={!isDesktopLayout}>
        <View
          testID="ja-progress-strip"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: isCompactMobile()
              ? 10
              : theme().spacing[3],
            paddingVertical: isCompactMobile() ? 6 : 10,
            borderRadius: theme().radius.lg,
            backgroundColor: theme().surface.surface,
            borderWidth: 1,
            borderColor: theme().surface.separator,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "baseline",
              gap: 6,
            }}
          >
            <Text
              style={{
                fontSize: isCompactMobile() ? 12 : 13,
                color: theme().surface.textSecondary,
              }}
            >
              已点亮
            </Text>
            <Text
              testID="ja-lit-count"
              style={{
                fontSize: isCompactMobile() ? 17 : 20,
                fontWeight: 600,
                color: theme().channels.ja.accent,
              }}
            >
              {`${store.litCount()}`}
            </Text>
            <Text
              style={{
                fontSize: isCompactMobile() ? 11 : 12,
                color: theme().surface.textMuted,
              }}
            >
              {`/ ${JA_SEION_COUNT} 平假名`}
            </Text>
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: isCompactMobile() ? 8 : 10,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 3,
                  backgroundColor: theme().channels.ja.accent,
                }}
              />
              <Text style={{ fontSize: 11, color: theme().surface.textMuted }}>
                已点亮
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 3,
                  backgroundColor: theme().semantic.learningSoft,
                  borderWidth: 1,
                  borderColor: theme().semantic.learning,
                }}
              />
              <Text style={{ fontSize: 11, color: theme().surface.textMuted }}>
                听辨中
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 3,
                  backgroundColor: theme().surface.bg,
                  borderWidth: 1,
                  borderColor: theme().surface.borderStrong,
                }}
              />
              <Text style={{ fontSize: 11, color: theme().surface.textMuted }}>
                未学
              </Text>
            </View>
          </View>
        </View>
      </If>

      {/* 46-Kana Matrix Card (strict 5 cols x 10 rows, zero horizontal scroll) */}
      <View
        testID="ja-matrix-card"
        style={{
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          borderRadius: theme().radius.lg,
          padding: isDesktopLayout
            ? theme().spacing[4]
            : isCompactMobile()
              ? theme().spacing[2]
              : theme().spacing[3],
          gap: isCompactMobile() ? 6 : theme().spacing[2],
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
              fontSize: isDesktopLayout ? 15 : 12,
              fontWeight: 600,
              color: isDesktopLayout
                ? theme().surface.text
                : theme().surface.textSecondary,
            }}
          >
            46 平假名清音图鉴 · 点格试听
          </Text>
          <View
            testID="ja-audio-status-pill"
            style={{
              paddingHorizontal: 8,
              paddingVertical: isCompactMobile() ? 2 : 3,
              borderRadius: theme().radius.sm,
              backgroundColor: theme().channels.ja.accentSoft,
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: 500,
                color: theme().channels.ja.accent,
              }}
            >
              {describeAudioStatus(store.playbackState(), store.hintMode())}
            </Text>
          </View>
        </View>

        {/* Selected Kana Detail Strip (romaji + mnemonic hint) */}
        <View
          testID="ja-selected-kana-panel"
          style={{
            paddingHorizontal: isCompactMobile()
              ? theme().spacing[2]
              : theme().spacing[3],
            paddingVertical: isCompactMobile() ? 6 : theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().surface.bg,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            gap: isCompactMobile() ? 2 : 4,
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
                testID="ja-selected-kana-char"
                style={{
                  fontSize: isCompactMobile() ? 17 : 20,
                  fontWeight: 600,
                  color: theme().channels.ja.accent,
                }}
              >
                {store.selectedKana().kana}
              </Text>
              <Text
                testID="ja-selected-kana-romaji"
                style={{
                  fontSize: isCompactMobile() ? 12 : 13,
                  fontWeight: 600,
                  color: theme().surface.text,
                }}
              >
                {store.selectedKana().romaji}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: theme().surface.textMuted,
                }}
              >
                {`片假名 ${store.selectedKana().katakanaRef}`}
              </Text>
            </View>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: theme().radius.sm,
                backgroundColor:
                  store.selectedKanaState().status === "lit"
                    ? theme().channels.ja.accentSoft
                    : store.selectedKanaState().status === "learning"
                      ? theme().semantic.learningSoft
                      : theme().surface.fill,
              }}
            >
              <Text
                testID="ja-selected-kana-status"
                style={{
                  fontSize: 11,
                  fontWeight: 500,
                  color:
                    store.selectedKanaState().status === "lit"
                      ? theme().channels.ja.accent
                      : store.selectedKanaState().status === "learning"
                        ? theme().semantic.learning
                        : theme().surface.textSecondary,
                }}
              >
                {STATUS_LABELS[store.selectedKanaState().status]}
              </Text>
            </View>
          </View>
          <Text
            testID="ja-selected-kana-hint"
            style={{
              fontSize: isCompactMobile() ? 11 : 12,
              lineHeight: isCompactMobile() ? 15 : 18,
              color: theme().surface.textSecondary,
            }}
          >
            {store.selectedKana().mnemonicHint}
          </Text>
        </View>

        {/* Strict 5 columns x 10 rows grid */}
        <View
          testID="ja-kana-grid"
          accessibilityLabel="46 平假名清音图鉴"
          style={{ gap: isDesktopLayout ? 5 : isCompactMobile() ? 3 : 4 }}
        >
          {KANA_GRID.map((row, rowIndex) => (
            <View
              testID={`ja-grid-row-${rowIndex}`}
              style={{
                flexDirection: "row",
                gap: isDesktopLayout ? 5 : isCompactMobile() ? 3 : 4,
              }}
            >
              {row.map((cell) => renderCell(cell))}
            </View>
          ))}
        </View>
      </View>

      {/* Row Progression & Mode Control (Mobile JA-1; placed below 10x5 matrix so 360x640 row 9 never clips) */}
      <If when={!isDesktopLayout}>
        <View
          testID="ja-row-progress-card"
          style={{
            paddingHorizontal: isCompactMobile()
              ? theme().spacing[2]
              : theme().spacing[3],
            paddingVertical: isCompactMobile() ? 8 : theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().surface.surface,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            gap: isCompactMobile() ? 4 : 6,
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
            testID="ja-row-progress-label"
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: theme().surface.text,
            }}
          >
            {store.allRowsCleared()
              ? `全部 ${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 行已通关`
              : `${JA_GROUP_LABELS[store.activeRowGroup()]} · ${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已通关`}
          </Text>
          <If when={store.allRowsCleared() && !isDesktopLayout}>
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
                  store.setQuizMode("random");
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
                  store.setQuizMode("row");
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

        <Text
          testID="ja-row-progress-hint"
          style={{
            fontSize: 11,
            lineHeight: 16,
            color: theme().surface.textMuted,
          }}
        >
          {store.allRowsCleared()
            ? store.quizMode() === "random"
              ? "已解锁全表随机 5 音巩固练习，也可随时切回按行复习。"
              : `按行复习中 · 当前选中 ${JA_GROUP_LABELS[store.activeRowGroup()]}，可点选任意行练习。`
            : "每行全对刷完 1 次进下一行，全 10 行通关解锁随机练习"}
        </Text>

        <If
          when={
            !isDesktopLayout &&
            store.allRowsCleared() &&
            store.quizMode() === "row"
          }
        >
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
              const selected = () => store.activeRowGroup() === group;
              return (
                <View
                  testID={`ja-row-pick-${group}`}
                  role="button"
                  accessibilityLabel={`选择 ${JA_GROUP_LABELS[group]} 复习`}
                  accessibilityState={{ selected: selected() }}
                  onPress={() => {
                    store.selectRowForDrill(group);
                  }}
                  style={{
                    paddingHorizontal: 10,
                    height: 28,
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
      </If>

      {/* Primary Quiz CTA (Mobile JA-1) */}
      <If when={!isDesktopLayout && props.onStartQuiz !== undefined}>
        <View style={{ gap: 4 }}>
          <View
            testID="ja-start-quiz-btn"
            role="button"
            accessibilityLabel="开始 1 分钟 5 音快刷"
            onPress={() => props.onStartQuiz?.()}
            style={{
              height: isCompactMobile() ? 42 : 46,
              borderRadius: theme().radius.md,
              backgroundColor: theme().channels.ja.accentFill,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: theme().spacing[4],
            }}
          >
            <Text
              style={{
                fontSize: 15,
                fontWeight: 600,
                color: theme().channels.ja.accentOn,
              }}
            >
              开始 1 分钟 5 音快刷
            </Text>
          </View>
          <Text
            style={{
              fontSize: 11,
              textAlign: "center",
              color: theme().surface.textMuted,
            }}
          >
            {store.allRowsCleared() && store.quizMode() === "random"
              ? "全表随机 5 音 · 静音环境下也可看提示完成"
              : `本轮聚焦 ${store.focusGroupLabel()} · 静音环境下也可看提示完成`}
          </Text>
        </View>
      </If>

      {/* Unlocked Beginner Real Words Strip */}
      <View
        testID="ja-unlocked-words-section"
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
            已解锁真词（点词即听）
          </Text>
          <Text
            testID="ja-unlocked-words-count"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            {`${store.unlockedWords().length} 词`}
          </Text>
        </View>

        <If
          when={store.unlockedWords().length > 0}
          else={
            <View
              testID="ja-unlocked-words-empty"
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
                点亮前几个平假名后，就会在这里解锁「あい（爱）」「あお（蓝）」「いえ（家）」等入门真词，随时点词试听。
              </Text>
            </View>
          }
        >
          <Scroll
            testID="ja-unlocked-words-scroll"
            horizontal={true}
            scrollbar={false}
            contentStyle={{
              flexDirection: "row",
              gap: theme().spacing[2],
              paddingVertical: 2,
            }}
          >
            <Each of={store.unlockedWords()} key={(word) => word.id}>
              {(word) => {
                const active = () => store.selectedWordId() === word().id;
                return (
                  <View
                    testID={`ja-word-pill-${word().id}`}
                    role="button"
                    accessibilityLabel={`${word().kana} ${word().romaji} ${word().meaningZh}`}
                    onPress={() => {
                      void store.playWord(word().id);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      height: 36,
                      paddingHorizontal: theme().spacing[3],
                      borderRadius: theme().radius.md,
                      borderWidth: 1,
                      borderColor: active()
                        ? theme().channels.ja.accentBorder
                        : theme().surface.separator,
                      backgroundColor: active()
                        ? theme().channels.ja.accentSoft
                        : theme().surface.surface,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: 500,
                        color: active()
                          ? theme().channels.ja.accent
                          : theme().surface.text,
                      }}
                    >
                      {word().kana}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: active()
                          ? theme().channels.ja.accent
                          : theme().surface.textMuted,
                      }}
                    >
                      {word().meaningZh}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </If>
      </View>

      {/* Non-blocking storage notice if quota cap is ever hit */}
      <If when={store.storageNotice() !== null}>
        <View
          testID="ja-storage-notice"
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
            {store.storageNotice() ?? ""}
          </Text>
        </View>
      </If>
    </Scroll>
  );
}
