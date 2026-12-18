import { Scroll, Text, View, type Accessor } from "nsh";
import type { ResolvedTheme } from "../theme/index.ts";
import type {
  EnStore,
  EnStoreState,
  EnTierFilter,
} from "./en-store.ts";
import type { EnResolvedSegment } from "./seed-loader.ts";

const TIER_FILTERS: readonly {
  readonly id: EnTierFilter;
  readonly label: string;
  readonly testID: string;
}[] = [
  { id: "all", label: "全部", testID: "en-tier-filter-all" },
  { id: 1, label: "Tier 1", testID: "en-tier-filter-1" },
  { id: 2, label: "Tier 2", testID: "en-tier-filter-2" },
  { id: 3, label: "Tier 3", testID: "en-tier-filter-3" },
];

export interface EnHomeViewProps {
  readonly store: EnStore;
  readonly state: Accessor<EnStoreState>;
  readonly theme: Accessor<ResolvedTheme>;
  readonly isDesktop: Accessor<boolean>;
}

function formatOrderBadge(order: number): string {
  return `#${String(order).padStart(2, "0")}`;
}

function tierSubtitle(tier: 1 | 2 | 3): string {
  if (tier === 1) {
    return "Tier 1 · 基础语速";
  }
  if (tier === 2) {
    return "Tier 2 · 工程深度";
  }
  return "Tier 3 · 原速实况";
}

export function EnHomeView(props: EnHomeViewProps) {
  const { store, state, theme, isDesktop } = props;

  const totalCount = () => state().segments.length;
  const completedCount = () => {
    const s = state();
    let count = 0;
    for (const seg of s.segments) {
      if (Object.hasOwn(s.progressRecords, seg.id)) {
        count += 1;
      }
    }
    return count;
  };

  const nextSegment = (): EnResolvedSegment | null => {
    const s = state();
    for (const seg of s.segments) {
      if (!Object.hasOwn(s.progressRecords, seg.id)) {
        return seg;
      }
    }
    return s.segments[0] ?? null;
  };

  const filteredSegments = (): readonly EnResolvedSegment[] => {
    const s = state();
    if (s.tierFilter === "all") {
      return s.segments;
    }
    return s.segments.filter((seg) => seg.tier === s.tierFilter);
  };

  const tierCount = (filter: EnTierFilter): number => {
    const segs = state().segments;
    if (filter === "all") {
      return segs.length;
    }
    let count = 0;
    for (const seg of segs) {
      if (seg.tier === filter) {
        count += 1;
      }
    }
    return count;
  };

  return (
    <Scroll
      testID="en-home-view"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isDesktop() ? theme().spacing[6] : theme().spacing[4],
        gap: theme().spacing[3],
      }}
    >
      {/* Positive Cumulative Progress Strip (Zero Streaks / Zero Debt) */}
      <View
        testID="en-progress-strip"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: theme().spacing[4],
          paddingVertical: theme().spacing[3],
          borderRadius: theme().radius.lg,
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().surface.separator,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text
            style={{
              fontSize: 12,
              fontWeight: 500,
              color: theme().surface.textMuted,
            }}
          >
            英语频道 · 盲听累积进度
          </Text>
          <View
            style={{
              flexDirection: "row",
              alignItems: "baseline",
              gap: theme().spacing[1],
            }}
          >
            <Text
              testID="en-completed-count"
              style={{
                fontSize: 24,
                fontWeight: 600,
                color: theme().channel.accent,
              }}
            >
              {() => `${completedCount()}`}
            </Text>
            <Text
              style={{
                fontSize: 13,
                color: theme().surface.textSecondary,
              }}
            >
              {() => `/ ${totalCount()} 段已盲听`}
            </Text>
          </View>
        </View>

        <View
          testID="en-vocab-pill"
          role="button"
          accessibilityLabel="打开待唤醒词库"
          onPress={() => store.openVault()}
          style={{
            paddingHorizontal: theme().spacing[3],
            paddingVertical: theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().channel.accentSoft,
            borderWidth: 1,
            borderColor: theme().channel.accentBorder,
            alignItems: "flex-end",
            gap: 2,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: 500,
              color: theme().surface.textSecondary,
            }}
          >
            待唤醒词库
          </Text>
          <Text
            testID="en-vocab-count"
            style={{
              fontSize: 14,
              fontWeight: 600,
              color: theme().channel.accent,
            }}
          >
            {() => `${state().vocabCount} 词`}
          </Text>
        </View>
      </View>

      {/* Primary Hero Card: Open-and-Practice Next 30s Blind Segment */}
      {() => {
        const hero = nextSegment();
        const t = theme();
        const s = state();
        if (!hero) {
          return null;
        }
        const doneCount = completedCount();
        const ctaLabel =
          doneCount > 0 ? "继续下一段 · 30 秒盲听" : "开始一段 30 秒盲听";
        const sourceBadge = hero.hasRemoteAudio
          ? "音频就绪 · 0.85x / 1.0x 原调"
          : "内置种子包 · 静音可练";

        return (
          <View
            testID="en-hero-card"
            style={{
              padding: t.spacing[4],
              borderRadius: t.radius.lg,
              backgroundColor: t.surface.surface,
              borderWidth: 1,
              borderColor: t.channel.accentBorder,
              gap: t.spacing[3],
            }}
          >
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
                  fontSize: 12,
                  fontWeight: 600,
                  color: t.channel.accent,
                }}
              >
                {`下一段 · 种子包 ${formatOrderBadge(hero.order)} / ${s.segments.length}`}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: t.surface.textMuted,
                }}
              >
                {sourceBadge}
              </Text>
            </View>

            <View style={{ gap: t.spacing[1] }}>
              <Text
                testID="en-hero-title"
                style={{
                  fontSize: 20,
                  fontWeight: 600,
                  color: t.surface.text,
                }}
              >
                {hero.title}
              </Text>
              <Text
                style={{
                  fontSize: 13,
                  lineHeight: 19,
                  color: t.surface.textSecondary,
                }}
              >
                先盲听不看原文，完成听后自评与 1 秒关键词小选，再解锁拆解。
              </Text>
            </View>

            {/* Precomputed Static Waveform Preview (Zero Client FFT) */}
            <View
              testID="en-hero-waveform"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                height: 28,
                paddingHorizontal: 2,
              }}
            >
              {hero.waveformBars.slice(0, 24).map((amp, idx) => (
                <View
                  style={{
                    flex: 1,
                    height: Math.max(5, Math.round(amp * 26)),
                    borderRadius: t.radius.xs,
                    backgroundColor:
                      idx % 3 === 1 || idx % 4 === 2
                        ? t.channel.accentBorder
                        : t.surface.fillStrong,
                  }}
                />
              ))}
            </View>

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
                  fontSize: 12,
                  color: t.surface.textMuted,
                }}
              >
                {`${hero.durationSec}s · ${hero.sentenceCount} 句 · ${tierSubtitle(hero.tier)}`}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: t.surface.textMuted,
                }}
              >
                {hero.topic}
              </Text>
            </View>

            <View
              testID="en-start-blind-btn"
              role="button"
              accessibilityLabel={ctaLabel}
              onPress={() => store.startNextBlindSession()}
              style={{
                height: 44,
                borderRadius: t.radius.md,
                backgroundColor: t.channel.accentFill,
                alignItems: "center",
                justifyContent: "center",
                paddingHorizontal: t.spacing[4],
              }}
            >
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: 600,
                  color: t.channel.accentOn,
                }}
              >
                {ctaLabel}
              </Text>
            </View>
          </View>
        );
      }}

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

      {/* Tier Filter Tabs */}
      <View style={{ gap: theme().spacing[2] }}>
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
            技术短段队列
          </Text>
          <Text
            testID="en-queue-count-label"
            style={{
              fontSize: 12,
              color: theme().surface.textMuted,
            }}
          >
            {() => `当前显示 ${filteredSegments().length} 段`}
          </Text>
        </View>

        <View
          testID="en-tier-filters"
          role="tablist"
          accessibilityLabel="按难度分档筛选"
          style={{
            flexDirection: "row",
            gap: theme().spacing[2],
          }}
        >
          {TIER_FILTERS.map((item) => (
            <View
              testID={item.testID}
              role="tab"
              accessibilityState={{
                selected: state().tierFilter === item.id,
              }}
              onPress={() => store.setTierFilter(item.id)}
              style={{
                flex: 1,
                height: 34,
                borderRadius: theme().radius.md,
                borderWidth: 1,
                borderColor:
                  state().tierFilter === item.id
                    ? theme().channel.accentBorder
                    : theme().surface.separator,
                backgroundColor:
                  state().tierFilter === item.id
                    ? theme().channel.accentSoft
                    : theme().surface.surface,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: state().tierFilter === item.id ? 600 : 500,
                  color:
                    state().tierFilter === item.id
                      ? theme().channel.accent
                      : theme().surface.textSecondary,
                }}
              >
                {() => `${item.label} (${tierCount(item.id)})`}
              </Text>
            </View>
          ))}
        </View>
      </View>

      {/* Compact Seed Pack Queue List */}
      <View testID="en-queue-list" style={{ gap: theme().spacing[2] }}>
        {() => {
          const list = filteredSegments();
          const records = state().progressRecords;
          const t = theme();
          return list.map((seg) => {
            const done = Object.hasOwn(records, seg.id);
            return (
              <View
                testID={`en-queue-item-${seg.id}`}
                role="button"
                accessibilityLabel={`${seg.title}，${seg.durationSec} 秒，${seg.sentenceCount} 句`}
                onPress={() =>
                  store.selectSegment(seg.id, { enterBlind: true })
                }
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: t.spacing[3],
                  paddingVertical: t.spacing[3],
                  borderRadius: t.radius.md,
                  backgroundColor: t.surface.surface,
                  borderWidth: 1,
                  borderColor: done ? t.channel.accentBorder : t.surface.separator,
                  gap: t.spacing[2],
                }}
              >
                <View style={{ flex: 1, gap: 3 }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: 500,
                      color: t.surface.text,
                    }}
                  >
                    {`${formatOrderBadge(seg.order)} ${seg.title}`}
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: t.surface.textMuted,
                    }}
                  >
                    {`Tier ${seg.tier} · ${seg.durationSec}s · ${seg.sentenceCount} 句 · ${seg.topic}`}
                  </Text>
                </View>

                <View
                  style={{
                    paddingHorizontal: t.spacing[2],
                    paddingVertical: 4,
                    borderRadius: t.radius.sm,
                    backgroundColor: done
                      ? t.channel.accentSoft
                      : t.surface.fill,
                    borderWidth: 1,
                    borderColor: done
                      ? t.channel.accentBorder
                      : t.surface.separator,
                  }}
                >
                  <Text
                    testID={
                      done ? `en-queue-done-${seg.id}` : `en-queue-todo-${seg.id}`
                    }
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: done ? t.channel.accent : t.surface.textSecondary,
                    }}
                  >
                    {done ? "已盲听" : "盲听"}
                  </Text>
                </View>
              </View>
            );
          });
        }}
      </View>
    </Scroll>
  );
}
