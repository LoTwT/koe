import {
  cleanup,
  effect,
  keymap,
  Scroll,
  Text,
  View,
  windowSize,
  type Accessor,
} from "nsh";
import type {
  AppShellSlots,
  ChannelSlotContext,
} from "../shell/ChannelWorkspaces.tsx";
import { VectorIcon } from "../theme/index.ts";
import type {
  JaAudioAssetMap,
  JaAudioAssetResolver,
} from "./ja-audio.ts";
import {
  JA_COLUMN_LABELS,
  JA_GROUP_LABELS,
  JA_TOTAL_ROW_COUNT,
} from "./ja-quiz.ts";
import { createJaStore, type JaStore } from "./ja-store.ts";
import { JaChartView } from "./JaChartView.tsx";
import { JaQuizView } from "./JaQuizView.tsx";
import { JA_KANA_GROUPS, JA_SEION_COUNT } from "./kana-manifest.ts";

export interface JaWorkspaceProps {
  readonly store: JaStore;
  readonly ctx: ChannelSlotContext;
  readonly drawerOpen?: Accessor<boolean>;
}

export interface JaSidebarExtraProps {
  readonly store: JaStore;
  readonly ctx: ChannelSlotContext;
}

export interface JaAppShellSlotsOptions {
  readonly store?: JaStore;
  readonly drawerOpen?: Accessor<boolean>;
  readonly assets?:
    | JaAudioAssetMap
    | ReadonlyMap<string, string>
    | JaAudioAssetResolver;
  readonly now?: () => number;
  readonly rng?: () => number;
}

function resolvePrimaryTargetMeta(store: JaStore): {
  readonly pillLabel: string;
  readonly buttonLabel: string;
} {
  const axis = store.selectedAxis();
  if (axis !== null) {
    if (axis.kind === "row") {
      const label = JA_GROUP_LABELS[axis.group];
      return { pillLabel: label, buttonLabel: `练习${label}` };
    }
    const label = JA_COLUMN_LABELS[axis.column];
    return { pillLabel: label, buttonLabel: `练习 ${label}` };
  }
  if (store.allRowsCleared()) {
    return { pillLabel: "随机", buttonLabel: "随机练习" };
  }
  const nextRow = store.nextUnclearedRow() ?? JA_KANA_GROUPS[0];
  const label = JA_GROUP_LABELS[nextRow];
  return { pillLabel: label, buttonLabel: `练习${label}` };
}

/**
 * Unified Japanese channel workspace mounted into `AppShellSlots.renderJaWorkspace`.
 *
 * - Both desktop (>=900px) and mobile (<900px) share one live `stageView` signal
 *   (`"chart" | "quiz" | "complete"`), preserving active quiz/settlement progress
 *   seamlessly across 900px viewport resizes.
 * - Desktop cold-starts on the single main stage ("清音图鉴") with peer row/column
 *   selection, one primary CTA, and zero-spoiler focused quiz/settlement stage.
 */
export function JaWorkspace(props: JaWorkspaceProps) {
  const { store, ctx } = props;
  const theme = ctx.theme;

  void store.ensureHydrated();

  cleanup(() => {
    store.stopAudio();
  });

  // View-isolated desktop keyboard shortcuts.
  // Strictly silent whenever settings drawer is open, and `when: "notEditing"` protects text inputs.
  effect(() => {
    if (!ctx.isDesktop() || props.drawerOpen?.()) {
      return;
    }

    const view = store.stageView();
    let bindings: Record<string, () => void>;

    if (view === "chart") {
      bindings = {
        space: () => {
          void store.playSelectedKana();
        },
      };
    } else if (view === "quiz") {
      bindings = {
        space: () => {
          void store.replayQuizPrompt();
        },
        "1": () => {
          void store.answerQuizOption(0);
        },
        "2": () => {
          void store.answerQuizOption(1);
        },
        "3": () => {
          void store.answerQuizOption(2);
        },
        "4": () => {
          void store.answerQuizOption(3);
        },
        enter: () => {
          const session = store.quizSession();
          if (
            session &&
            session.phase === "question" &&
            session.currentAnswer !== null
          ) {
            void store.advanceQuiz({ autoPlay: true });
          }
        },
      };
    } else {
      bindings = {
        enter: () => {
          store.startNextRecommendedRound({
            navigate: true,
            autoPlay: true,
          });
        },
      };
    }

    let unbind: (() => void) | null = null;
    try {
      unbind = keymap.bind(bindings, {
        when: "notEditing",
        overFocused: "pointer",
      });
    } catch {
      unbind = null;
    }

    return () => {
      if (unbind) {
        try {
          unbind();
        } catch {
          // Idempotent cleanup.
        }
      }
    };
  });

  const isChart = () => store.stageView() === "chart";
  const primaryMeta = () => resolvePrimaryTargetMeta(store);
  const quizTabPillLabel = () => {
    if (!isChart()) {
      const session = store.quizSession();
      if (session) {
        return session.mode === "random" ? "随机" : session.focusGroupLabel;
      }
    }
    return primaryMeta().pillLabel;
  };
  const showTopbarHint = () => windowSize().width >= 1040;

  return (
    <View testID="ja-workspace" style={{ flex: 1 }}>
      <If
        when={ctx.isDesktop()}
        else={
          <View testID="ja-mobile-workspace" style={{ flex: 1 }}>
            {() => {
              const view = store.stageView();
              if (view === "chart") {
                return (
                  <JaChartView
                    store={store}
                    theme={theme}
                    desktop={false}
                    onStartQuiz={() =>
                      store.startPrimaryDrill({
                        navigate: true,
                        autoPlay: true,
                      })
                    }
                  />
                );
              }
              return (
                <JaQuizView
                  store={store}
                  theme={theme}
                  desktop={false}
                  onReturnToChart={() => store.returnToChart()}
                />
              );
            }}
          </View>
        }
      >
        {/* Desktop Single Main Stage */}
        <View
          testID="ja-desktop-stage"
          style={{
            flex: 1,
            backgroundColor: theme().surface.bg,
          }}
        >
          {/* 56px Topbar */}
          <View
            testID="ja-desktop-topbar"
            style={{
              height: 56,
              paddingHorizontal: theme().spacing[6],
              borderBottomWidth: 1,
              borderBottomColor: theme().surface.separator,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: theme().spacing[4],
            }}
          >
            {/* Left: Segmented View Tabs + Optional Hint */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: theme().spacing[3],
                minWidth: 0,
              }}
            >
              <View
                testID="ja-mode-tabs"
                role="tablist"
                accessibilityLabel="日语工作区视图"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: theme().spacing[1],
                  gap: theme().spacing[1],
                  borderRadius: theme().radius.md,
                  backgroundColor: theme().surface.fill,
                  borderWidth: 1,
                  borderColor: theme().surface.separator,
                }}
              >
                <View
                  testID="ja-tab-chart"
                  role="tab"
                  accessibilityLabel="清音图鉴"
                  accessibilityState={{ selected: isChart() }}
                  onPress={() => {
                    if (!isChart()) {
                      store.returnToChart();
                    }
                  }}
                  style={{
                    height: 32,
                    paddingHorizontal: theme().spacing[3],
                    borderRadius: 4,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: isChart()
                      ? theme().surface.surface
                      : "transparent",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: isChart() ? 600 : 500,
                      color: isChart()
                        ? theme().channels.ja.accent
                        : theme().surface.textSecondary,
                    }}
                  >
                    清音图鉴
                  </Text>
                </View>

                <View
                  testID="ja-tab-quiz"
                  role="tab"
                  accessibilityLabel="听音练习"
                  accessibilityState={{ selected: !isChart() }}
                  onPress={() => {
                    if (isChart()) {
                      store.startPrimaryDrill({
                        navigate: true,
                        autoPlay: true,
                      });
                    }
                  }}
                  style={{
                    height: 32,
                    paddingHorizontal: theme().spacing[3],
                    borderRadius: 4,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: theme().spacing[2],
                    backgroundColor: !isChart()
                      ? theme().surface.surface
                      : "transparent",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: !isChart() ? 600 : 500,
                      color: !isChart()
                        ? theme().channels.ja.accent
                        : theme().surface.textSecondary,
                    }}
                  >
                    听音练习
                  </Text>
                  <View
                    testID="ja-tab-quiz-pill"
                    style={{
                      height: 20,
                      paddingHorizontal: theme().spacing[2],
                      borderRadius: theme().radius.full,
                      backgroundColor: theme().channels.ja.accentSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: 500,
                        color: theme().channels.ja.accent,
                      }}
                    >
                      {quizTabPillLabel()}
                    </Text>
                  </View>
                </View>
              </View>

              <If when={showTopbarHint()}>
                <View
                  testID="ja-topbar-hint"
                  style={{
                    paddingLeft: theme().spacing[3],
                    borderLeftWidth: 1,
                    borderLeftColor: theme().surface.separator,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme().surface.textMuted,
                    }}
                  >
                    图鉴点格查表 · 练习闭卷听辨
                  </Text>
                </View>
              </If>
            </View>

            {/* Center: Clean 3-State Mastery Legend (Chart Only) */}
            <If when={isChart()}>
              <View
                testID="ja-topbar-legend"
                accessibilityLabel="假名掌握状态图例"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: theme().spacing[4],
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: theme().spacing[2],
                  }}
                >
                  <View
                    style={{
                      width: 10,
                      height: 10,
                      borderRadius: 3,
                      backgroundColor: theme().channels.ja.accent,
                    }}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme().surface.textSecondary,
                    }}
                  >
                    已点亮
                  </Text>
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
                      width: 10,
                      height: 10,
                      borderRadius: 3,
                      backgroundColor: theme().semantic.learningSoft,
                      borderWidth: 1,
                      borderStyle: "dashed",
                      borderColor: theme().semantic.learning,
                    }}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme().surface.textSecondary,
                    }}
                  >
                    熟悉中
                  </Text>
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
                      width: 10,
                      height: 10,
                      borderRadius: 3,
                      backgroundColor: theme().surface.bg,
                      borderWidth: 1,
                      borderColor: theme().surface.borderStrong,
                    }}
                  />
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme().surface.textSecondary,
                    }}
                  >
                    未学
                  </Text>
                </View>
              </View>
            </If>

            {/* Right: Single Primary CTA (Chart Only) */}
            <If when={isChart()}>
              <View
                testID="ja-primary-drill-btn"
                role="button"
                accessibilityLabel={primaryMeta().buttonLabel}
                onPress={() => {
                  store.startPrimaryDrill({
                    navigate: true,
                    autoPlay: true,
                  });
                }}
                style={{
                  height: 36,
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
                  {primaryMeta().buttonLabel}
                </Text>
              </View>
            </If>
          </View>

          {/* Main Stage Body */}
          <View
            testID="ja-desktop-stage-body"
            style={{
              flex: 1,
              minHeight: 0,
              paddingHorizontal: theme().spacing[6],
              paddingVertical: theme().spacing[4],
              alignItems: "center",
            }}
          >
            {() => {
              const view = store.stageView();
              if (view === "chart") {
                return (
                  <View
                    style={{
                      flex: 1,
                      minHeight: 0,
                      width: "100%",
                      maxWidth: 840,
                    }}
                  >
                    <JaChartView
                      store={store}
                      theme={theme}
                      desktop={true}
                    />
                  </View>
                );
              }
              return (
                <View
                  style={{
                    flex: 1,
                    minHeight: 0,
                    width: "100%",
                    maxWidth: 600,
                  }}
                >
                  <JaQuizView
                    store={store}
                    theme={theme}
                    desktop={true}
                    onReturnToChart={() => store.returnToChart()}
                  />
                </View>
              );
            }}
          </View>
        </View>
      </If>
    </View>
  );
}

/**
 * Strictly JA-isolated desktop 248px sidebar summary & full scrollable unlocked words.
 */
export function JaSidebarExtra(props: JaSidebarExtraProps) {
  const { store, ctx } = props;
  const theme = ctx.theme;

  void store.ensureHydrated();

  const progressPercent = (): `${number}%` => {
    const pct = Math.min(
      100,
      Math.max(0, Math.round((store.litCount() / JA_SEION_COUNT) * 100)),
    );
    return `${pct}%`;
  };

  return (
    <View
      testID="ja-sidebar-extra"
      style={{
        flex: 1,
        minHeight: 0,
        gap: theme().spacing[4],
      }}
    >
      {/* Live Positive JA Progress Card */}
      <View
        style={{
          paddingVertical: theme().spacing[3],
          paddingHorizontal: theme().spacing[4],
          borderRadius: theme().radius.lg,
          backgroundColor: theme().surface.bg,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          gap: theme().spacing[2],
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            justifyContent: "space-between",
          }}
        >
          <Text
            style={{
              fontSize: 12,
              color: theme().surface.textSecondary,
            }}
          >
            已点亮平假名
          </Text>
          <Text
            testID="ja-sidebar-lit-count"
            style={{
              fontSize: 18,
              fontWeight: 600,
              color: theme().channels.ja.accent,
            }}
          >
            {`${store.litCount()} / ${JA_SEION_COUNT}`}
          </Text>
        </View>

        <View
          style={{
            height: 5,
            borderRadius: theme().radius.xs,
            backgroundColor: theme().surface.fillStrong,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: progressPercent(),
              height: 5,
              borderRadius: theme().radius.xs,
              backgroundColor: theme().channels.ja.accent,
            }}
          />
        </View>

        <Text
          testID="ja-sidebar-meta"
          style={{
            fontSize: 12,
            color: theme().surface.textMuted,
          }}
        >
          {`熟悉中 ${store.learningCount()} · 已解锁 ${store.unlockedWords().length} 词`}
        </Text>
        <Text
          testID="ja-sidebar-row-progress"
          style={{
            fontSize: 12,
            color: theme().surface.textMuted,
          }}
        >
          {store.allRowsCleared()
            ? `${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 全部过关 · 随机模式已解锁`
            : `按行过关 ${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} · 下一行 ${JA_GROUP_LABELS[store.nextUnclearedRow() ?? JA_KANA_GROUPS[0]]}`}
        </Text>
      </View>

      {/* Full Scrollable Unlocked Beginner Words (Zero Truncation) */}
      <View
        testID="ja-sidebar-words"
        style={{
          flex: 1,
          minHeight: 0,
          gap: theme().spacing[2],
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: theme().spacing[1],
          }}
        >
          <Text
            testID="ja-sidebar-words-count"
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: theme().surface.textSecondary,
            }}
          >
            {`已解锁真词 · ${store.unlockedWords().length}`}
          </Text>
          <Text
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            点词试听
          </Text>
        </View>

        <If
          when={store.unlockedWords().length > 0}
          else={
            <Text
              style={{
                fontSize: 12,
                lineHeight: 18,
                color: theme().surface.textMuted,
                paddingHorizontal: theme().spacing[1],
              }}
            >
              点亮前几个假名后，入门真词会自动出现在这里。
            </Text>
          }
        >
          <Scroll
            testID="ja-sidebar-words-scroll"
            style={{ flex: 1, minHeight: 0 }}
            contentStyle={{ gap: theme().spacing[1] }}
          >
            <Each of={store.unlockedWords()} key={(word) => word.id}>
              {(word) => {
                const active = () => store.selectedWordId() === word().id;
                return (
                  <View
                    testID={`ja-sidebar-word-${word().id}`}
                    role="button"
                    accessibilityLabel={`${word().kana} ${word().meaningZh}`}
                    onPress={() => {
                      void store.playWord(word().id);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      height: 32,
                      paddingHorizontal: theme().spacing[2],
                      borderRadius: theme().radius.sm,
                      borderWidth: 1,
                      borderColor: active()
                        ? theme().channels.ja.accentBorder
                        : "transparent",
                      backgroundColor: active()
                        ? theme().channels.ja.accentSoft
                        : "transparent",
                    }}
                    hoverStyle={{
                      backgroundColor: active()
                        ? theme().channels.ja.accentSoft
                        : theme().surface.fill,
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
                        fontSize: 12,
                        color: active()
                          ? theme().channels.ja.accent
                          : theme().surface.textMuted,
                      }}
                    >
                      {`${word().meaningZh} · ${word().romaji}`}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </If>
      </View>
    </View>
  );
}

/**
 * Creates `AppShellSlots` entries for the JA channel, sharing one live `JaStore`
 * between `renderJaWorkspace` and `renderJaSidebarExtra`.
 */
export function createJaAppShellSlots(
  options: JaAppShellSlotsOptions = {},
): Pick<AppShellSlots, "renderJaWorkspace" | "renderJaSidebarExtra"> {
  const ownsStore = options.store === undefined;
  let sharedStore: JaStore | null = options.store ?? null;

  const resolveStore = (ctx: ChannelSlotContext): JaStore => {
    if (sharedStore !== null) {
      if (!ownsStore || sharedStore.storage === ctx.storage) {
        return sharedStore;
      }
      sharedStore.dispose();
    }
    sharedStore = createJaStore({
      storage: ctx.storage,
      syncClient: ctx.syncClient,
      voicePlayer: ctx.voicePlayer,
      assets: options.assets,
      now: options.now,
      rng: options.rng,
    });
    return sharedStore;
  };

  if (ownsStore) {
    try {
      cleanup(() => {
        if (sharedStore !== null) {
          sharedStore.dispose();
          sharedStore = null;
        }
      });
    } catch {
      // Safe when constructed outside a reactive component owner (e.g. unit tests).
    }
  }

  return {
    renderJaWorkspace: (ctx) => (
      <JaWorkspace
        store={resolveStore(ctx)}
        ctx={ctx}
        drawerOpen={options.drawerOpen}
      />
    ),
    renderJaSidebarExtra: (ctx) => (
      <JaSidebarExtra store={resolveStore(ctx)} ctx={ctx} />
    ),
  };
}
