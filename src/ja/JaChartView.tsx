import { Scroll, Text, View, windowSize, type Accessor } from "nsh";
import { JA_LEITNER_LIT_BOX } from "../core/ja-leitner.ts";
import type { JaKanaState, JaKanaStatus } from "../core/sync-types.ts";
import { VectorIcon, type ResolvedTheme } from "../theme/index.ts";
import {
  JA_COLUMN_LABELS,
  JA_GROUP_LABELS,
  JA_KANA_COLUMNS,
  JA_TOTAL_ROW_COUNT,
  getJaColumnIndex,
  getJaColumnKana,
  getKanaEntriesForGroup,
  type JaKanaColumn,
} from "./ja-quiz.ts";
import type { JaChartAxis, JaPlaybackState, JaStore } from "./ja-store.ts";
import {
  JA_KANA_GROUPS,
  JA_SEION_COUNT,
  buildJaKanaGrid,
  type JaKanaEntry,
  type JaKanaGridCell,
  type JaKanaGroup,
} from "./kana-manifest.ts";

const KANA_GRID: readonly (readonly JaKanaGridCell[])[] = buildJaKanaGrid();

/**
 * Exact minimum viewport height required for the desktop single-screen (no-scroll)
 * 10x5 chart when no storage notice banner is present:
 * 56 topbar + 32 stage padding + ~100 focus card + 24 gaps + 534 matrix card
 * (24 pad + 2 border + 28 col header + 80 row gaps + 400 for 10x40px rows) + 18 footnote = 764px.
 * Using 780px provides a safe buffer at 900px width (wrapped hints) and cleanly switches
 * shorter viewports (including 900x720) or any storage-notice state into <Scroll>.
 */
export const JA_DESKTOP_SINGLE_SCREEN_MIN_HEIGHT = 780 as const;

const STATUS_LABELS: Readonly<Record<JaKanaStatus, string>> = {
  lit: "已点亮",
  learning: "熟悉中",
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

function formatMasteryPillLabel(state: JaKanaState): string {
  if (state.status === "lit") {
    return "已点亮";
  }
  if (state.status === "new") {
    return "未学";
  }
  const remaining = Math.max(1, JA_LEITNER_LIT_BOX - state.box);
  return `熟悉中 · 再对 ${remaining} 次点亮`;
}

function isEntryInSelectedAxis(
  entry: JaKanaEntry,
  axis: JaChartAxis | null,
): boolean {
  if (axis === null) {
    return true;
  }
  if (axis.kind === "row") {
    return entry.group === axis.group;
  }
  return (
    entry.col === getJaColumnIndex(axis.column) &&
    entry.id !== "ja:kana:n" &&
    entry.romaji !== "n"
  );
}

function formatChartFootnote(store: JaStore): string {
  const axis = store.selectedAxis();
  if (axis !== null) {
    if (axis.kind === "col") {
      const count = getJaColumnKana(axis.column).length;
      const uNote = axis.column === "u" ? "，不含拨音 ん" : "";
      return `已选 ${JA_COLUMN_LABELS[axis.column]}（共 ${count} 音${uNote}）· 再点一次取消选择`;
    }
    const count = getKanaEntriesForGroup(axis.group).length;
    return `已选 ${JA_GROUP_LABELS[axis.group]}（共 ${count} 音）· 再点一次取消选择`;
  }
  if (store.allRowsCleared()) {
    if (store.quizMode() === "row") {
      return `10 行已全部过关 · 当前按行复习 ${JA_GROUP_LABELS[store.activeRowGroup()]}，点击行头或段头可切换范围`;
    }
    return "10 行已全部过关 · 默认随机练习，点击行头或段头可专项练习";
  }
  return "点击左侧行头或顶部段头可切换范围 · 本行全对解锁下一行，听准达标即点亮";
}

function kanaCellColors(
  status: JaKanaStatus,
  selected: boolean,
  inScopeHighlighted: boolean,
  theme: ResolvedTheme,
) {
  const ja = theme.channels.ja;
  if (status === "lit") {
    return {
      bg: ja.accentSoft,
      border: selected ? theme.surface.text : ja.accentBorder,
      borderWidth: selected ? 2 : 1,
      borderStyle: "solid" as const,
      charColor: ja.accent,
      romajiColor: ja.accent,
    };
  }
  if (status === "learning") {
    return {
      bg: theme.semantic.learningSoft,
      border: selected ? theme.surface.text : theme.semantic.learningBorder,
      borderWidth: selected ? 2 : 1,
      borderStyle: selected ? ("solid" as const) : ("dashed" as const),
      charColor: theme.semantic.learning,
      romajiColor: theme.semantic.learning,
    };
  }
  return {
    bg: theme.surface.bg,
    border: selected
      ? theme.surface.text
      : inScopeHighlighted
        ? ja.accentBorder
        : theme.surface.separator,
    borderWidth: selected ? 2 : 1,
    borderStyle: "solid" as const,
    charColor: theme.surface.text,
    romajiColor: theme.surface.textMuted,
  };
}

export function JaChartView(props: JaChartViewProps) {
  const { store, theme } = props;
  const isDesktopLayout = Boolean(props.desktop);
  const isCompactMobile = () => !isDesktopLayout && windowSize().height < 720;
  const isDesktopSingleScreen = () =>
    isDesktopLayout &&
    store.storageNotice() === null &&
    windowSize().height >= JA_DESKTOP_SINGLE_SCREEN_MIN_HEIGHT;

  const mobileCellHeight = () => (isCompactMobile() ? 33 : 38);
  const axisColWidth = () => (isDesktopLayout ? 56 : isCompactMobile() ? 38 : 42);

  const renderCell = (cell: JaKanaGridCell) => {
    if (cell.kind === "empty") {
      return (
        <View
          testID={`ja-empty-slot-${cell.slot.row}-${cell.slot.col}`}
          style={{
            flex: 1,
            height: isDesktopSingleScreen()
              ? "100%"
              : isDesktopLayout
                ? 44
                : mobileCellHeight(),
            minHeight: isDesktopLayout ? 40 : undefined,
            backgroundColor: "transparent",
          }}
        />
      );
    }

    const entry: JaKanaEntry = cell.entry;
    const state = () => store.getKanaState(entry.id);
    const isSelected = () => store.selectedKanaId() === entry.id;
    const axis = () => store.selectedAxis();
    const hasAxis = () => axis() !== null;
    const inScope = () => isEntryInSelectedAxis(entry, axis());
    const colors = () =>
      kanaCellColors(
        state().status,
        isSelected(),
        hasAxis() && inScope(),
        theme(),
      );
    const cellOpacity = () =>
      isSelected() ? 1 : hasAxis() && !inScope() ? 0.36 : 1;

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
          height: isDesktopSingleScreen()
            ? "100%"
            : isDesktopLayout
              ? 44
              : mobileCellHeight(),
          minHeight: isDesktopLayout ? 40 : undefined,
          borderRadius: isDesktopLayout ? theme().radius.md : theme().radius.sm,
          borderWidth: colors().borderWidth,
          borderStyle: colors().borderStyle,
          borderColor: colors().border,
          backgroundColor: colors().bg,
          opacity: cellOpacity(),
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
        }}
      >
        <If when={state().status === "lit"}>
          <View
            style={{
              position: "absolute",
              top: isDesktopLayout ? 5 : 3,
              right: isDesktopLayout ? 5 : 3,
              width: 4,
              height: 4,
              borderRadius: theme().radius.full,
              backgroundColor: theme().channels.ja.accent,
            }}
          />
        </If>
        <Text
          style={{
            fontSize: isDesktopLayout ? 18 : isCompactMobile() ? 14 : 16,
            fontWeight: 500,
            lineHeight: isDesktopLayout ? 20 : isCompactMobile() ? 15 : 18,
            color: colors().charColor,
          }}
        >
          {entry.kana}
        </Text>
        <Text
          style={{
            fontSize: isDesktopLayout ? 12 : isCompactMobile() ? 9 : 10,
            lineHeight: isDesktopLayout ? 13 : isCompactMobile() ? 10 : 11,
            color: colors().romajiColor,
          }}
        >
          {entry.romaji}
        </Text>
      </View>
    );
  };

  const renderFocusCard = () => {
    const selectedState = () => store.selectedKanaState();
    const isPlaying = () =>
      store.playbackState() === "playing" &&
      store.activeAudioItemId() === store.selectedKana().id;
    return (
      <View
        testID="ja-selected-kana-panel"
        style={{
          paddingHorizontal: isDesktopLayout
            ? theme().spacing[4]
            : isCompactMobile()
              ? theme().spacing[2]
              : theme().spacing[3],
          paddingVertical: isDesktopLayout
            ? theme().spacing[3]
            : isCompactMobile()
              ? 4
              : theme().spacing[2],
          borderRadius: isDesktopLayout
            ? theme().radius.lg
            : theme().radius.md,
          backgroundColor: isDesktopLayout
            ? theme().surface.surface
            : theme().surface.bg,
          borderWidth: 1,
          borderColor: isDesktopLayout
            ? theme().surface.borderStrong
            : theme().surface.separator,
          gap: isCompactMobile() ? 2 : theme().spacing[1],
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
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: isDesktopLayout ? theme().spacing[3] : theme().spacing[2],
            }}
          >
            <If when={isDesktopLayout}>
              <View
                testID="ja-viewing-tag"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: theme().spacing[2],
                  height: 24,
                  paddingHorizontal: theme().spacing[3],
                  borderRadius: theme().radius.full,
                  backgroundColor: theme().surface.fill,
                }}
              >
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: theme().radius.full,
                    backgroundColor: theme().surface.text,
                  }}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: theme().surface.textSecondary,
                  }}
                >
                  正在查看
                </Text>
              </View>
            </If>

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
                  fontSize: isDesktopLayout ? 26 : isCompactMobile() ? 16 : 20,
                  fontWeight: 600,
                  color: theme().channels.ja.accent,
                }}
              >
                {store.selectedKana().kana}
              </Text>
              <Text
                testID="ja-selected-kana-romaji"
                style={{
                  fontSize: isDesktopLayout ? 15 : isCompactMobile() ? 12 : 13,
                  fontWeight: 600,
                  color: theme().surface.text,
                }}
              >
                {store.selectedKana().romaji}
              </Text>
              <Text
                style={{
                  fontSize: isDesktopLayout ? 12 : 11,
                  color: theme().surface.textMuted,
                }}
              >
                {`片假名 ${store.selectedKana().katakanaRef}`}
              </Text>
            </View>
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: theme().spacing[2],
            }}
          >
            <View
              style={{
                height: isDesktopLayout ? 28 : 22,
                paddingHorizontal: isDesktopLayout ? theme().spacing[3] : 8,
                borderRadius: theme().radius.full,
                backgroundColor:
                  selectedState().status === "lit"
                    ? theme().channels.ja.accentSoft
                    : selectedState().status === "learning"
                      ? theme().semantic.learningSoft
                      : theme().surface.fill,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                testID="ja-selected-kana-status"
                style={{
                  fontSize: isDesktopLayout ? 12 : 11,
                  fontWeight: 500,
                  color:
                    selectedState().status === "lit"
                      ? theme().channels.ja.accent
                      : selectedState().status === "learning"
                        ? theme().semantic.learning
                        : theme().surface.textMuted,
                }}
              >
                {formatMasteryPillLabel(selectedState())}
              </Text>
            </View>

            <View
              testID="ja-focus-listen-btn"
              role="button"
              accessibilityLabel={`试听 ${store.selectedKana().kana}`}
              onPress={() => {
                void store.playSelectedKana();
              }}
              style={{
                height: isDesktopLayout ? 28 : 24,
                paddingHorizontal: isDesktopLayout ? theme().spacing[3] : 8,
                borderRadius: theme().radius.full,
                borderWidth: 1,
                borderColor: theme().channels.ja.accentBorder,
                backgroundColor: isPlaying()
                  ? theme().channels.ja.accentFill
                  : theme().channels.ja.accentSoft,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: isDesktopLayout ? theme().spacing[2] : 4,
              }}
              hoverStyle={{
                backgroundColor: theme().channels.ja.accentFill,
              }}
            >
              <VectorIcon
                name="sound"
                size={12}
                color={
                  isPlaying()
                    ? theme().channels.ja.accentOn
                    : theme().channels.ja.accent
                }
              />
              <Text
                style={{
                  fontSize: isDesktopLayout ? 12 : 11,
                  fontWeight: 600,
                  color: isPlaying()
                    ? theme().channels.ja.accentOn
                    : theme().channels.ja.accent,
                }}
              >
                试听
              </Text>
              <If when={isDesktopLayout}>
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
                      color: isPlaying()
                        ? theme().channels.ja.accentOn
                        : theme().channels.ja.accent,
                    }}
                  >
                    Space
                  </Text>
                </View>
              </If>
            </View>
          </View>
        </View>

        <Text
          testID="ja-selected-kana-hint"
          style={{
            fontSize: isDesktopLayout ? 12 : isCompactMobile() ? 10.5 : 12,
            lineHeight: isDesktopLayout ? 18 : isCompactMobile() ? 14 : 18,
            color: theme().surface.textSecondary,
          }}
        >
          {store.selectedKana().mnemonicHint}
        </Text>
      </View>
    );
  };

  const renderMatrixGrid = () => {
    const rowGap = isDesktopLayout ? theme().spacing[2] : isCompactMobile() ? 3 : 4;
    const colGap = isDesktopLayout ? theme().spacing[2] : isCompactMobile() ? 3 : 4;

    return (
      <View
        testID="ja-kana-grid"
        accessibilityLabel="46 平假名清音图鉴"
        style={{
          flex: isDesktopSingleScreen() ? 1 : undefined,
          minHeight: isDesktopSingleScreen() ? 0 : undefined,
          gap: rowGap,
        }}
      >
        {/* Top Column Header Row (a/i/u/e/o) */}
        <View
          testID="ja-grid-col-header"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: colGap,
            height: isDesktopLayout ? 28 : isCompactMobile() ? 22 : 26,
          }}
        >
          <View
            style={{
              width: axisColWidth(),
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                fontSize: isDesktopLayout ? 12 : 10,
                color: theme().surface.textMuted,
                opacity: 0.72,
              }}
            >
              行 / 段
            </Text>
          </View>

          {JA_KANA_COLUMNS.map((col: JaKanaColumn) => {
            const selected = () => {
              const axis = store.selectedAxis();
              return axis !== null && axis.kind === "col" && axis.column === col;
            };
            return (
              <View
                testID={`ja-col-axis-${col}`}
                role="button"
                accessibilityLabel={`选择 ${JA_COLUMN_LABELS[col]}`}
                accessibilityState={{ selected: selected() }}
                onPress={() => store.toggleAxisColumn(col)}
                style={{
                  flex: 1,
                  height: isDesktopLayout ? 28 : isCompactMobile() ? 22 : 26,
                  borderRadius: isDesktopLayout
                    ? theme().radius.md
                    : theme().radius.sm,
                  borderWidth: 1,
                  borderColor: selected()
                    ? theme().channels.ja.accent
                    : "transparent",
                  backgroundColor: selected()
                    ? theme().channels.ja.accentSoft
                    : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
                hoverStyle={{
                  backgroundColor: selected()
                    ? theme().channels.ja.accentSoft
                    : theme().surface.fill,
                }}
              >
                <Text
                  style={{
                    fontSize: isDesktopLayout ? 13 : isCompactMobile() ? 11 : 12,
                    fontWeight: selected() ? 600 : 500,
                    color: selected()
                      ? theme().channels.ja.accent
                      : theme().surface.textSecondary,
                  }}
                >
                  {JA_COLUMN_LABELS[col]}
                </Text>
              </View>
            );
          })}
        </View>

        {/* 10 Rows: Peer Row Header + 5 Kana/Empty Cells */}
        {KANA_GRID.map((row, rowIndex) => {
          const group: JaKanaGroup = JA_KANA_GROUPS[rowIndex];
          const isRowSelected = () => {
            const axis = store.selectedAxis();
            return axis !== null && axis.kind === "row" && axis.group === group;
          };
          const isCleared = () => store.isRowCleared(group);

          return (
            <View
              testID={`ja-grid-row-${rowIndex}`}
              style={{
                flex: isDesktopSingleScreen() ? 1 : undefined,
                minHeight: isDesktopLayout ? 40 : undefined,
                flexDirection: "row",
                alignItems: "center",
                gap: colGap,
              }}
            >
              <View
                testID={`ja-row-axis-${group}`}
                role="button"
                accessibilityLabel={`选择 ${JA_GROUP_LABELS[group]}`}
                accessibilityState={{ selected: isRowSelected() }}
                onPress={() => store.toggleAxisRow(group)}
                style={{
                  width: axisColWidth(),
                  height: isDesktopSingleScreen()
                    ? "100%"
                    : isDesktopLayout
                      ? 44
                      : mobileCellHeight(),
                  minHeight: isDesktopLayout ? 40 : undefined,
                  borderRadius: isDesktopLayout
                    ? theme().radius.md
                    : theme().radius.sm,
                  borderWidth: 1,
                  borderColor: isRowSelected()
                    ? theme().channels.ja.accent
                    : "transparent",
                  backgroundColor: isRowSelected()
                    ? theme().channels.ja.accentSoft
                    : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
                hoverStyle={{
                  backgroundColor: isRowSelected()
                    ? theme().channels.ja.accentSoft
                    : theme().surface.fill,
                }}
              >
                <Text
                  style={{
                    fontSize: isDesktopLayout ? 14 : isCompactMobile() ? 11 : 12,
                    fontWeight: 600,
                    color: isRowSelected()
                      ? theme().channels.ja.accent
                      : isCleared()
                        ? theme().surface.text
                        : theme().surface.textSecondary,
                  }}
                >
                  {JA_GROUP_LABELS[group]}
                </Text>
              </View>

              {row.map((cell) => renderCell(cell))}
            </View>
          );
        })}
      </View>
    );
  };

  const renderStorageNotice = () => (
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
  );

  // Desktop layout: single-screen fit when height >= 720, Scroll fallback when height < 720
  if (isDesktopLayout) {
    const desktopRightNote = () => {
      const pb = store.playbackState();
      if (pb === "playing") {
        return "清音播音中 · Space 重播当前假名";
      }
      if (pb === "missing_asset") {
        return "离线音轨待装入 · Space 重播当前假名";
      }
      if (pb === "muted" || store.hintMode()) {
        return "静音模式 · Space 重播当前假名";
      }
      return "Space 重播当前假名";
    };

    const desktopContent = () => (
      <View
        style={{
          flex: isDesktopSingleScreen() ? 1 : undefined,
          minHeight: isDesktopSingleScreen() ? 0 : undefined,
          gap: theme().spacing[3],
        }}
      >
        {renderFocusCard()}

        <View
          testID="ja-matrix-card"
          style={{
            flex: isDesktopSingleScreen() ? 1 : undefined,
            minHeight: isDesktopSingleScreen() ? 0 : undefined,
            backgroundColor: theme().surface.surface,
            borderWidth: 1,
            borderColor: theme().surface.separator,
            borderRadius: theme().radius.lg,
            paddingVertical: theme().spacing[3],
            paddingHorizontal: theme().spacing[4],
          }}
        >
          {renderMatrixGrid()}
        </View>

        <View
          testID="ja-chart-footnote"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: theme().spacing[1],
            gap: theme().spacing[3],
          }}
        >
          <Text
            testID="ja-chart-footnote-text"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            {formatChartFootnote(store)}
          </Text>
          <Text
            testID="ja-chart-footnote-shortcut"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            {desktopRightNote()}
          </Text>
        </View>

        {renderStorageNotice()}
      </View>
    );

    return (
      <If
        when={isDesktopSingleScreen()}
        else={
          <Scroll
            testID="ja-chart-scroll"
            style={{ flex: 1 }}
            contentStyle={{ gap: theme().spacing[3] }}
          >
            {desktopContent()}
          </Scroll>
        }
      >
        <View testID="ja-chart-single-screen" style={{ flex: 1, minHeight: 0 }}>
          {desktopContent()}
        </View>
      </If>
    );
  }

  // Mobile layout (<900px): 360x640 unclipped 10x5 matrix + peer row/column headers + single CTA
  return (
    <Scroll
      testID="ja-chart-scroll"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isCompactMobile() ? theme().spacing[2] : theme().spacing[3],
        gap: isCompactMobile() ? 6 : theme().spacing[3],
      }}
    >
      {/* Positive Cumulative Progress Strip (Mobile JA-1) */}
      <View
        testID="ja-progress-strip"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: isCompactMobile() ? 10 : theme().spacing[3],
          paddingVertical: isCompactMobile() ? 5 : 10,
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
              熟悉中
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

      {/* 46-Kana Matrix Card */}
      <View
        testID="ja-matrix-card"
        style={{
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          borderRadius: theme().radius.lg,
          padding: isCompactMobile() ? 6 : theme().spacing[3],
          gap: isCompactMobile() ? 4 : theme().spacing[2],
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
              color: theme().surface.textSecondary,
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

        {renderFocusCard()}
        {renderMatrixGrid()}
      </View>

      {/* Row Progression & Mode Control (Mobile JA-1; below 10x5 matrix so 360x640 row 9 never clips) */}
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
              ? `全部 ${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 行已过关`
              : `${JA_GROUP_LABELS[store.activeRowGroup()]} · ${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已过关`}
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
          {formatChartFootnote(store)}
        </Text>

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

      {/* Primary Quiz CTA (Mobile JA-1) */}
      <If when={props.onStartQuiz !== undefined}>
        <View style={{ gap: 4 }}>
          <View
            testID="ja-start-quiz-btn"
            role="button"
            accessibilityLabel={store.primaryDrillTarget().buttonLabel}
            onPress={() => props.onStartQuiz?.()}
            style={{
              height: isCompactMobile() ? 42 : 46,
              borderRadius: theme().radius.md,
              backgroundColor: theme().channels.ja.accentFill,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: theme().spacing[2],
              paddingHorizontal: theme().spacing[4],
            }}
          >
            <VectorIcon
              name="play"
              size={11}
              color={theme().channels.ja.accentOn}
            />
            <Text
              style={{
                fontSize: 15,
                fontWeight: 600,
                color: theme().channels.ja.accentOn,
              }}
            >
              {store.primaryDrillTarget().buttonLabel}
            </Text>
          </View>
          <Text
            style={{
              fontSize: 11,
              textAlign: "center",
              color: theme().surface.textMuted,
            }}
          >
            静音环境下也可看提示完成
          </Text>
        </View>
      </If>

      {/* Unlocked Beginner Real Words Strip (Mobile Only) */}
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
                const active = () =>
                  store.playbackState() === "playing" &&
                  store.activeAudioItemId() === word().id;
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

      {renderStorageNotice()}
    </Scroll>
  );
}
