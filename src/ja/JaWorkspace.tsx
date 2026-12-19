import { cleanup, effect, keymap, Scroll, Text, View, type Accessor } from "nsh";
import type {
  AppShellSlots,
  ChannelSlotContext,
} from "../shell/ChannelWorkspaces.tsx";
import type {
  JaAudioAssetMap,
  JaAudioAssetResolver,
} from "./ja-audio.ts";
import { JA_TOTAL_ROW_COUNT } from "./ja-quiz.ts";
import { createJaStore, type JaStore } from "./ja-store.ts";
import { JaChartView } from "./JaChartView.tsx";
import { JaQuizView } from "./JaQuizView.tsx";
import { JA_SEION_COUNT } from "./kana-manifest.ts";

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

/**
 * Full Japanese channel workspace mounted into `AppShellSlots.renderJaWorkspace`.
 *
 * - Narrow/Mobile (<900px): switches cleanly between JA-1 (5x10 chart + words + CTA),
 *   JA-2 (5-sound quick quiz), and JA-3 (positive completion summary).
 * - Wide/Desktop (>=900px, Q6 Scheme A): dual-column studio pairing the 5x10 chart
 *   with an embedded live 5-sound quick quiz card + scoped `Space / 1-4 / Enter` shortcuts.
 */
export function JaWorkspace(props: JaWorkspaceProps) {
  const { store, ctx } = props;

  void store.ensureHydrated();

  cleanup(() => {
    store.stopAudio();
  });

  // Wait for persisted snapshots to hydrate before auto-selecting desktop targets
  // so learning/new kana are prioritized accurately instead of cold-start empty state.
  effect(() => {
    if (ctx.isDesktop() && store.hydrated()) {
      store.ensureDesktopQuizReady();
    }
  });

  // Desktop keyboard shortcuts strictly scoped to active desktop JA workspace.
  // Disabled whenever settings drawer is open (R4), and `when: "notEditing"` protects text inputs.
  effect(() => {
    if (!ctx.isDesktop() || props.drawerOpen?.()) {
      return;
    }

    let unbind: (() => void) | null = null;
    try {
      unbind = keymap.bind(
        {
          space: () => {
            const session = store.quizSession();
            if (session && session.phase === "question") {
              void store.replayQuizPrompt();
            } else {
              void store.playSelectedKana();
            }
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
            } else if (!session || session.phase === "complete") {
              store.startNextRecommendedRound({
                navigate: false,
                autoPlay: true,
              });
            }
          },
        },
        {
          when: "notEditing",
          overFocused: "pointer",
        },
      );
    } catch {
      // Ignore if rendered outside a keymap-capable window host.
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

  return (
    <View testID="ja-workspace" style={{ flex: 1 }}>
      <If
        when={ctx.isDesktop()}
        else={
          <View testID="ja-mobile-workspace" style={{ flex: 1 }}>
            {() => {
              const view = store.mobileView();
              if (view === "chart") {
                return (
                  <JaChartView
                    store={store}
                    theme={ctx.theme}
                    desktop={false}
                    onStartQuiz={() =>
                      store.startQuizRound({ navigate: true, autoPlay: true })
                    }
                  />
                );
              }
              return (
                <JaQuizView
                  store={store}
                  theme={ctx.theme}
                  embedded={false}
                  onReturnToChart={() => store.returnToChart()}
                />
              );
            }}
          </View>
        }
      >
        {/* Desktop-JA Dual-Column Studio (Q6 Scheme A) */}
        <View
          testID="ja-desktop-studio"
          style={{
            flex: 1,
            flexDirection: "row",
            padding: ctx.theme().spacing[4],
            gap: ctx.theme().spacing[4],
          }}
        >
          {/* Left Column: 5x10 Hiragana Chart + Unlocked Real Words */}
          <View
            testID="ja-desktop-chart-pane"
            style={{
              flex: 1.15,
              minWidth: 0,
            }}
          >
            <JaChartView store={store} theme={ctx.theme} desktop={true} />
          </View>

          {/* Right Column: Embedded 5-Sound Quick Quiz (JA-2 / JA-3 in-place) */}
          <View
            testID="ja-desktop-quiz-pane"
            style={{
              flex: 0.85,
              minWidth: 320,
              backgroundColor: ctx.theme().surface.surface,
              borderRadius: ctx.theme().radius.lg,
              borderWidth: 1,
              borderColor: ctx.theme().channels.ja.accentBorder,
              padding: ctx.theme().spacing[4],
            }}
          >
            <JaQuizView
              store={store}
              theme={ctx.theme}
              embedded={true}
              onReturnToChart={() => {
                store.startQuizRound({ navigate: false, autoPlay: false });
              }}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

/**
 * Strictly JA-isolated desktop 248px sidebar summary & quick-start block.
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
        gap: theme().spacing[3],
      }}
    >
      {/* Live Positive JA Progress Card */}
      <View
        style={{
          padding: theme().spacing[3],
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
            fontSize: 11,
            color: theme().surface.textMuted,
          }}
        >
          {`听辨中 ${store.learningCount()} · 已解锁 ${store.unlockedWords().length} 词`}
        </Text>
        <Text
          testID="ja-sidebar-row-progress"
          style={{
            fontSize: 11,
            color: theme().surface.textMuted,
          }}
        >
          {store.allRowsCleared()
            ? `已通关 ${JA_TOTAL_ROW_COUNT}/${JA_TOTAL_ROW_COUNT} 行 · ${store.quizMode() === "random" ? "随机练习" : `按行复习 ${store.focusGroupLabel()}`}`
            : `本轮 ${store.focusGroupLabel()} · ${store.clearedRowCount()}/${JA_TOTAL_ROW_COUNT} 行已通关`}
        </Text>
      </View>

      {/* Quick Start 5-Sound Quiz CTA */}
      <View
        testID="ja-sidebar-quick-quiz-btn"
        role="button"
        accessibilityLabel="开始新一局 5 音快刷"
        onPress={() => {
          store.startQuizRound({ navigate: false, autoPlay: true });
        }}
        style={{
          height: 36,
          borderRadius: theme().radius.md,
          backgroundColor: theme().channels.ja.accentFill,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: theme().spacing[3],
        }}
      >
        <Text
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: theme().channels.ja.accentOn,
          }}
        >
          开始新一局 5 音快刷
        </Text>
      </View>

      {/* Quick-Play Unlocked Beginner Words */}
      <View
        testID="ja-sidebar-words"
        style={{
          flex: 1,
          gap: theme().spacing[1],
        }}
      >
        <Text
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: theme().surface.textMuted,
            paddingHorizontal: theme().spacing[1],
          }}
        >
          已解锁真词
        </Text>

        <If
          when={store.unlockedWords().length > 0}
          else={
            <Text
              style={{
                fontSize: 11,
                lineHeight: 16,
                color: theme().surface.textMuted,
                paddingHorizontal: theme().spacing[1],
              }}
            >
              点亮前几个假名后，入门真词会自动出现在这里。
            </Text>
          }
        >
          <Scroll style={{ flex: 1 }} contentStyle={{ gap: 4 }}>
            <Each
              of={store.unlockedWords().slice(0, 6)}
              key={(word) => word.id}
            >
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
