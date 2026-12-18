import { Scroll, Text, View, type Accessor } from "nsh";
import type { ResolvedTheme } from "../theme/index.ts";
import type { EnBlindSegmentRecord, EnSelfRating } from "./en-store.ts";
import type { EnResolvedSegment } from "./seed-loader.ts";

export interface EnRevealPlaceholderProps {
  readonly segment: EnResolvedSegment;
  readonly record: EnBlindSegmentRecord | null;
  readonly theme: Accessor<ResolvedTheme>;
  readonly isDesktop: Accessor<boolean>;
  readonly onBackToBlind: () => void;
  readonly onBackToQueue: () => void;
  readonly onNextSegment: () => void;
}

function formatSelfRatingLabel(rating: EnSelfRating | null | undefined): string {
  if (rating === "understood") {
    return "基本听懂";
  }
  if (rating === "partial") {
    return "听懂一半";
  }
  if (rating === "fuzzy") {
    return "有点模糊";
  }
  return "已跳过自评";
}

/**
 * Calm default transition slot for Step 2 (Reveal & Word-Synced Breakdown).
 * PR-8 replaces this placeholder via `EnWorkspaceOptions.renderRevealStep`.
 */
export function EnRevealPlaceholder(props: EnRevealPlaceholderProps) {
  const {
    segment,
    record,
    theme,
    isDesktop,
    onBackToBlind,
    onBackToQueue,
    onNextSegment,
  } = props;

  return (
    <Scroll
      testID="en-reveal-placeholder"
      style={{ flex: 1 }}
      contentStyle={{
        padding: isDesktop() ? theme().spacing[6] : theme().spacing[4],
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
          testID="en-reveal-home-btn"
          role="button"
          onPress={onBackToQueue}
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
            Step 2 · 揭晓槽位
          </Text>
        </View>
      </View>

      {/* Blind Completion Summary Card */}
      <View
        style={{
          padding: theme().spacing[4],
          borderRadius: theme().radius.lg,
          backgroundColor: theme().surface.surface,
          borderWidth: 1,
          borderColor: theme().channel.accentBorder,
          gap: theme().spacing[2],
        }}
      >
        <Text
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: theme().channel.accent,
          }}
        >
          Step 1 盲听已记录
        </Text>
        <Text
          style={{
            fontSize: 19,
            fontWeight: 600,
            color: theme().surface.text,
          }}
        >
          {segment.title}
        </Text>
        <Text
          style={{
            fontSize: 13,
            color: theme().surface.textSecondary,
          }}
        >
          {`听后自评：${formatSelfRatingLabel(record?.selfRating)} · 关键词小选已完成`}
        </Text>
      </View>

      {/* Honest PR-8 Slot Notice */}
      <View
        style={{
          padding: theme().spacing[4],
          borderRadius: theme().radius.lg,
          backgroundColor: theme().channel.accentSoft,
          borderWidth: 1,
          borderColor: theme().channel.accentBorder,
          gap: theme().spacing[2],
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: 600,
            color: theme().channel.accent,
          }}
        >
          Step 2 揭晓拆解与小声跟读（待 PR-8 接入）
        </Text>
        <Text
          style={{
            fontSize: 13,
            lineHeight: 20,
            color: theme().surface.textSecondary,
          }}
        >
          逐词复听高亮、语境释义收藏与小声跟读（+3s 留白）将由 PR-8 通过 renderRevealStep 槽位接入此处。
        </Text>
      </View>

      {/* Action Buttons */}
      <View
        style={{
          flexDirection: "row",
          gap: theme().spacing[2],
        }}
      >
        <View
          testID="en-reveal-reblind-btn"
          role="button"
          onPress={onBackToBlind}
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
          onPress={onNextSegment}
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
    </Scroll>
  );
}
