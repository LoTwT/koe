import { cleanup, Scroll, signal, Text, View, type Accessor } from "nsh";
import type { EnReviewRating } from "../core/sync-types.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import type { EnStore, EnStoreState } from "./en-store.ts";
import {
  countArchivedVocab,
  formatGentleNextReviewHint,
  formatVaultRatingLabel,
  selectEnVaultEntries,
  type EnVaultEntry,
  type EnVaultFilter,
} from "./vault-helpers.ts";

const REVIEW_RATING_BUTTONS: readonly {
  readonly rating: EnReviewRating;
  readonly label: string;
  readonly testID: string;
}[] = [
  { rating: "again", label: formatVaultRatingLabel("again"), testID: "en-vault-rate-again" },
  { rating: "hard", label: formatVaultRatingLabel("hard"), testID: "en-vault-rate-hard" },
  { rating: "good", label: formatVaultRatingLabel("good"), testID: "en-vault-rate-good" },
  { rating: "easy", label: formatVaultRatingLabel("easy"), testID: "en-vault-rate-easy" },
];

export interface EnVaultViewProps {
  readonly store: EnStore;
  readonly state: Accessor<EnStoreState>;
  readonly theme: Accessor<ResolvedTheme>;
  readonly isDesktop: Accessor<boolean>;
}

/**
 * SUP-1: Waiting Vocabulary Vault ("待唤醒词库") with gentle `ts-fsrs` review.
 *
 * - Strictly EN-isolated; zero streaks, zero overdue warnings, zero debt dots.
 * - Plays original sentence context via `VoicePlayer` (0.85x / 1.0x pitch-preserved)
 *   and degrades calmly offline/silent.
 * - All reviews and archive toggles enqueue validated outbox events via `EnStore`.
 */
export function EnVaultView(props: EnVaultViewProps) {
  const { store, state, theme, isDesktop } = props;

  const filter = signal<EnVaultFilter>("active");
  const selectedEntityId = signal<string | null>(null);
  const lastFeedback = signal<string | null>(null);

  cleanup(() => {
    store.stopVaultPlayback();
  });

  const activeCount = () => state().vocabCount;
  const archivedCount = () => countArchivedVocab(state().vocabStates);
  const entries = (): readonly EnVaultEntry[] =>
    selectEnVaultEntries(state().vocabStates, state().segments, filter());

  const handleFilterChange = (nextFilter: EnVaultFilter): void => {
    if (filter() === nextFilter) {
      return;
    }
    store.stopVaultPlayback();
    store.clearVaultPlaybackNotice();
    if (state().vocabLoadError === null) {
      store.clearVocabNotice();
    }
    selectedEntityId.set(null);
    lastFeedback.set(null);
    filter.set(nextFilter);
  };

  const handleToggleSelect = (entityId: string): void => {
    const current = selectedEntityId();
    if (current === entityId) {
      selectedEntityId.set(null);
      return;
    }
    if (
      state().vaultPlaybackEntityId !== null &&
      state().vaultPlaybackEntityId !== entityId
    ) {
      store.stopVaultPlayback();
    }
    store.clearVaultPlaybackNotice();
    if (state().vocabLoadError === null) {
      store.clearVocabNotice();
    }
    lastFeedback.set(null);
    selectedEntityId.set(entityId);
  };

  const handlePlayContext = (entityId: string): void => {
    if (state().vocabLoadError === null) {
      store.clearVocabNotice();
    }
    void store.playVocabContext(entityId);
  };

  const handleRetryLoad = (): void => {
    lastFeedback.set(null);
    void store.refreshVocabCount();
    if (!state().hydrated) {
      void store.ensureHydrated().catch(() => undefined);
    }
  };

  const handleReview = async (
    entry: EnVaultEntry,
    rating: EnReviewRating,
  ): Promise<void> => {
    if (entry.state.archived || state().reviewingEntityId === entry.entityId) {
      return;
    }
    lastFeedback.set(null);
    const res = await store.reviewVocab(entry.entityId, rating);
    if (res.ok) {
      const hint = formatGentleNextReviewHint(
        res.state.card,
        res.state.last_reviewed_at ?? Date.now(),
      );
      lastFeedback.set(`已记录「${res.state.word}」· ${hint}`);
    }
  };

  const handleToggleArchive = async (entry: EnVaultEntry): Promise<void> => {
    if (state().reviewingEntityId === entry.entityId) {
      return;
    }
    store.stopVaultPlayback();
    lastFeedback.set(null);
    const nextArchived = !entry.state.archived;
    const res = await store.setVocabArchived(entry.entityId, nextArchived);
    if (res.ok) {
      if (selectedEntityId() === entry.entityId) {
        selectedEntityId.set(null);
      }
      lastFeedback.set(
        nextArchived
          ? `已归档「${res.state.word}」，可随时在「已归档」中恢复`
          : `已恢复「${res.state.word}」到活跃词库`,
      );
    }
  };

  return (
    <Scroll
      testID="en-vault-view"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isDesktop() ? theme().spacing[6] : theme().spacing[4],
        gap: theme().spacing[3],
      }}
    >
      {/* Top Subbar */}
      <View
        testID="en-vault-subbar"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme().spacing[2],
        }}
      >
        <View
          testID="en-vault-back-btn"
          role="button"
          accessibilityLabel="返回队列"
          onPress={() => store.closeVault()}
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
            待唤醒词库
          </Text>
        </View>

        <View
          testID="en-vault-speed-toggle"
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
            testID="en-vault-speed-value"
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

      {/* Calm Positive Summary Strip */}
      <View
        testID="en-vault-summary"
        style={{
          paddingHorizontal: theme().spacing[4],
          paddingVertical: theme().spacing[3],
          borderRadius: theme().radius.lg,
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().surface.separator,
          gap: 4,
        }}
      >
        <Text
          testID="en-vault-summary-text"
          style={{
            fontSize: 16,
            fontWeight: 600,
            color: theme().surface.text,
          }}
        >
          {() =>
            state().vocabLoadError !== null &&
            Object.keys(state().vocabStates).length === 0
              ? "本地词库读取受阻 · 请重试"
              : `已收藏 ${activeCount()} 词 · 可随时回听`
          }
        </Text>
        <Text
          style={{
            fontSize: 12,
            lineHeight: 18,
            color: theme().surface.textMuted,
          }}
        >
          {() =>
            archivedCount() > 0
              ? `按自己的节奏点听原句或温和回听 · 已归档 ${archivedCount()} 词`
              : "按自己的节奏点听原句或温和回听，静音环境同样可完整复习"
          }
        </Text>
      </View>

      {/* Active / Archived Filter Tabs */}
      <View
        testID="en-vault-filters"
        role="tablist"
        accessibilityLabel="词库筛选"
        style={{
          flexDirection: "row",
          gap: theme().spacing[2],
        }}
      >
        {(
          [
            {
              id: "active" as const,
              testID: "en-vault-filter-active",
              label: () => `活跃词库 (${activeCount()})`,
            },
            {
              id: "archived" as const,
              testID: "en-vault-filter-archived",
              label: () => `已归档 (${archivedCount()})`,
            },
          ] as const
        ).map((tab) => (
          <View
            testID={tab.testID}
            role="tab"
            accessibilityState={{ selected: filter() === tab.id }}
            onPress={() => handleFilterChange(tab.id)}
            style={{
              flex: 1,
              height: 36,
              borderRadius: theme().radius.md,
              borderWidth: 1,
              borderColor:
                filter() === tab.id
                  ? theme().channel.accentBorder
                  : theme().surface.separator,
              backgroundColor:
                filter() === tab.id
                  ? theme().channel.accentSoft
                  : theme().surface.surface,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                fontSize: 13,
                fontWeight: filter() === tab.id ? 600 : 500,
                color:
                  filter() === tab.id
                    ? theme().channel.accent
                    : theme().surface.textSecondary,
              }}
            >
              {tab.label}
            </Text>
          </View>
        ))}
      </View>

      {/* Gentle Feedback Banner */}
      <If when={lastFeedback() !== null}>
        <View
          testID="en-vault-review-feedback"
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
            {() => lastFeedback() ?? ""}
          </Text>
        </View>
      </If>

      {/* Gentle Audio Notice (Offline / Missing Audio) */}
      <If when={state().vaultPlaybackNotice !== null}>
        <View
          testID="en-vault-audio-notice"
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
            {() => state().vaultPlaybackNotice ?? ""}
          </Text>
        </View>
      </If>

      {/* Storage / Sync Failure Notice (Soft, Preserves Existing Data) */}
      <If when={state().vocabNotice !== null}>
        <View
          testID="en-vault-error-notice"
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

      {/* Vocab Entries List */}
      <View testID="en-vault-list" style={{ gap: theme().spacing[2] }}>
        {() => {
          const list = entries();
          const t = theme();
          const s = state();
          const currentSelected = selectedEntityId();

          if (list.length === 0) {
            if (s.vocabLoadError !== null) {
              return (
                <View
                  testID="en-vault-load-error"
                  style={{
                    padding: t.spacing[5],
                    borderRadius: t.radius.lg,
                    backgroundColor: t.surface.surface,
                    borderWidth: 1,
                    borderColor: t.semantic.learningBorder,
                    gap: t.spacing[3],
                  }}
                >
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: 600,
                      color: t.surface.text,
                    }}
                  >
                    暂时无法读取本地词库
                  </Text>
                  <Text
                    style={{
                      fontSize: 13,
                      lineHeight: 19,
                      color: t.surface.textSecondary,
                    }}
                  >
                    {s.vocabLoadError}
                  </Text>
                  <View
                    testID="en-vault-retry-load-btn"
                    role="button"
                    accessibilityLabel="重新读取本地词库"
                    onPress={handleRetryLoad}
                    style={{
                      alignSelf: "flex-start",
                      height: 36,
                      paddingHorizontal: t.spacing[4],
                      borderRadius: t.radius.md,
                      backgroundColor: t.channel.accentFill,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        color: t.channel.accentOn,
                      }}
                    >
                      重新读取词库
                    </Text>
                  </View>
                </View>
              );
            }
            return (
              <View
                testID="en-vault-empty"
                style={{
                  padding: t.spacing[5],
                  borderRadius: t.radius.lg,
                  backgroundColor: t.surface.surface,
                  borderWidth: 1,
                  borderColor: t.surface.separator,
                  gap: t.spacing[2],
                }}
              >
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: 600,
                    color: t.surface.text,
                  }}
                >
                  {filter() === "active"
                    ? "待唤醒词库还是空的"
                    : "还没有已归档词条"}
                </Text>
                <Text
                  style={{
                    fontSize: 13,
                    lineHeight: 19,
                    color: t.surface.textSecondary,
                  }}
                >
                  {filter() === "active"
                    ? "完成任意英语短段揭晓后，点击单词即可把原句语境收藏到这里，随时点听回顾。"
                    : "已经很熟悉的词条可以归档收纳到这里，需要时也能随时恢复。"}
                </Text>
              </View>
            );
          }

          return list.map((entry) => {
            const isSelected = currentSelected === entry.entityId;
            const isPlayingThis =
              s.vaultPlaybackEntityId === entry.entityId &&
              (s.playbackState === "playing" || s.playbackState === "loading");
            const isBusy = s.reviewingEntityId === entry.entityId;
            const hasCuratedGloss =
              entry.state.gloss !== null && entry.state.gloss.trim().length > 0;
            const reviewSummary =
              entry.state.card.reps > 0
                ? `已回听 ${entry.state.card.reps} 次 · ${formatGentleNextReviewHint(entry.state.card, entry.state.last_reviewed_at ?? entry.state.collected_at)}`
                : "尚未回听 · 随时可听";

            return (
              <View
                testID={`en-vault-item-${entry.entityId}`}
                style={{
                  padding: t.spacing[4],
                  borderRadius: t.radius.lg,
                  backgroundColor: t.surface.surface,
                  borderWidth: 1,
                  borderColor: isSelected
                    ? t.channel.accentBorder
                    : t.surface.separator,
                  gap: t.spacing[3],
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: t.spacing[3],
                  }}
                >
                  <View
                    testID={`en-vault-select-${entry.entityId}`}
                    role="button"
                    accessibilityLabel={`展开 ${entry.state.word} 复习详情`}
                    accessibilityState={{ expanded: isSelected }}
                    onPress={() => handleToggleSelect(entry.entityId)}
                    style={{ flex: 1, gap: 4 }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "baseline",
                        flexWrap: "wrap",
                        gap: t.spacing[2],
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 17,
                          fontWeight: 600,
                          color: t.surface.text,
                        }}
                      >
                        {entry.state.word}
                      </Text>
                      <If when={entry.segmentTitle !== null}>
                        <Text
                          style={{
                            fontSize: 11,
                            color: t.surface.textMuted,
                          }}
                        >
                          {entry.segmentTitle ?? ""}
                        </Text>
                      </If>
                    </View>

                    <Text
                      testID={`en-vault-gloss-${entry.entityId}`}
                      style={{
                        fontSize: 13,
                        fontWeight: hasCuratedGloss ? 500 : 400,
                        color: hasCuratedGloss
                          ? t.surface.text
                          : t.surface.textMuted,
                      }}
                    >
                      {hasCuratedGloss
                        ? entry.state.gloss!
                        : "暂无精选释义（已保留原句语境）"}
                    </Text>

                    <If
                      when={
                        entry.state.context !== null &&
                        entry.state.context.trim().length > 0
                      }
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          lineHeight: 18,
                          color: t.surface.textSecondary,
                        }}
                      >
                        {`原句：${entry.state.context ?? ""}`}
                      </Text>
                    </If>

                    <Text
                      testID={`en-vault-schedule-${entry.entityId}`}
                      style={{
                        fontSize: 11,
                        color: t.channel.accent,
                      }}
                    >
                      {reviewSummary}
                    </Text>
                  </View>

                  <View
                    testID={`en-vault-play-${entry.entityId}`}
                    role="button"
                    accessibilityLabel={`听 ${entry.state.word} 原句`}
                    onPress={() => handlePlayContext(entry.entityId)}
                    style={{
                      height: 34,
                      paddingHorizontal: t.spacing[3],
                      borderRadius: t.radius.md,
                      borderWidth: 1,
                      borderColor: isPlayingThis
                        ? t.channel.accent
                        : t.channel.accentBorder,
                      backgroundColor: isPlayingThis
                        ? t.channel.accentFill
                        : t.channel.accentSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: isPlayingThis
                          ? t.channel.accentOn
                          : t.channel.accent,
                      }}
                    >
                      {isPlayingThis ? "停止原句" : "听原句"}
                    </Text>
                  </View>
                </View>

                {/* Expanded Detail: Gentle 4-Tier ts-fsrs Review + Archive/Restore */}
                <If when={isSelected}>
                  <View
                    testID={`en-vault-detail-${entry.entityId}`}
                    style={{
                      paddingTop: t.spacing[3],
                      borderTopWidth: 1,
                      borderTopColor: t.surface.separator,
                      gap: t.spacing[3],
                    }}
                  >
                    <If
                      when={!entry.state.archived}
                      else={
                        <Text
                          testID={`en-vault-archived-hint-${entry.entityId}`}
                          style={{
                            fontSize: 12,
                            lineHeight: 18,
                            color: t.surface.textMuted,
                          }}
                        >
                          该词条已归档，恢复到活跃词库后可继续温和回听与记录。
                        </Text>
                      }
                    >
                      <View style={{ gap: t.spacing[2] }}>
                        <Text
                          style={{
                            fontSize: 12,
                            color: t.surface.textMuted,
                          }}
                        >
                          按此刻的熟悉感温和记录（用于安排下次建议回听间隔）
                        </Text>

                        <View
                          style={{
                            flexDirection: "row",
                            flexWrap: "wrap",
                            gap: t.spacing[2],
                          }}
                        >
                          {REVIEW_RATING_BUTTONS.map((btn) => (
                            <View
                              testID={btn.testID}
                              role="button"
                              accessibilityLabel={btn.label}
                              accessibilityState={{ disabled: isBusy }}
                              onPress={() => void handleReview(entry, btn.rating)}
                              style={{
                                flex: 1,
                                minWidth: 74,
                                height: 38,
                                paddingHorizontal: t.spacing[2],
                                borderRadius: t.radius.md,
                                borderWidth: 1,
                                borderColor:
                                  btn.rating === "good" || btn.rating === "easy"
                                    ? t.channel.accentBorder
                                    : t.surface.borderStrong,
                                backgroundColor: isBusy
                                  ? t.surface.fill
                                  : btn.rating === "good" || btn.rating === "easy"
                                    ? t.channel.accentSoft
                                    : t.surface.bg,
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 12,
                                  fontWeight: 600,
                                  color: isBusy
                                    ? t.surface.textMuted
                                    : btn.rating === "good" || btn.rating === "easy"
                                      ? t.channel.accent
                                      : t.surface.text,
                                }}
                              >
                                {btn.label}
                              </Text>
                            </View>
                          ))}
                        </View>
                      </View>
                    </If>

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: t.spacing[2],
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          color: t.surface.textMuted,
                        }}
                      >
                        {entry.state.last_rating !== null
                          ? `上次感受：${formatVaultRatingLabel(entry.state.last_rating)}`
                          : "首次回听"}
                      </Text>

                      <View
                        testID="en-vault-archive-btn"
                        role="button"
                        accessibilityState={{ disabled: isBusy }}
                        onPress={() => void handleToggleArchive(entry)}
                        style={{
                          height: 34,
                          paddingHorizontal: t.spacing[3],
                          borderRadius: t.radius.md,
                          borderWidth: 1,
                          borderColor: t.surface.borderStrong,
                          backgroundColor: t.surface.bg,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: 500,
                            color: isBusy
                              ? t.surface.textMuted
                              : t.surface.textSecondary,
                          }}
                        >
                          {entry.state.archived ? "恢复到词库" : "归档词条"}
                        </Text>
                      </View>
                    </View>
                  </View>
                </If>
              </View>
            );
          });
        }}
      </View>
    </Scroll>
  );
}
