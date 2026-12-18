import { cleanup, signal, Text, View, type Accessor } from "nsh";
import type { ResolvedTheme } from "../theme/index.ts";
import type { EnStore, EnStoreState } from "./en-store.ts";
import type { EnResolvedSegment } from "./seed-loader.ts";

export interface EnSidebarExtraProps {
  readonly store: EnStore;
  readonly theme: Accessor<ResolvedTheme>;
  readonly onMount?: () => () => void;
}

function formatOrder(order: number): string {
  return `#${String(order).padStart(2, "0")}`;
}

function pickSidebarPreviewSegments(
  state: EnStoreState,
): readonly EnResolvedSegment[] {
  const segs = state.segments;
  if (segs.length <= 4) {
    return segs;
  }
  const activeIdx = segs.findIndex((s) => s.id === state.selectedSegmentId);
  const start =
    activeIdx >= 0 ? Math.min(activeIdx, Math.max(0, segs.length - 4)) : 0;
  return segs.slice(start, start + 4);
}

/**
 * Strictly EN-isolated desktop sidebar block (248px column).
 * Displays positive cumulative progress and quick queue access without any JA content.
 */
export function EnSidebarExtra(props: EnSidebarExtraProps) {
  const { store, theme, onMount } = props;
  const state = signal<EnStoreState>(store.getState());
  const releaseMount = onMount?.();

  const unsub = store.subscribe((next) => {
    state.set(next);
  });
  // R2 / R4: Avoid redundant storage reads and never emit unhandled rejections.
  void store.ensureHydrated().catch(() => undefined);

  cleanup(() => {
    unsub();
    releaseMount?.();
  });

  const completedCount = (): number => {
    const s = state();
    let count = 0;
    for (const seg of s.segments) {
      if (Object.hasOwn(s.progressRecords, seg.id)) {
        count += 1;
      }
    }
    return count;
  };

  return (
    <View
      testID="en-sidebar-extra"
      style={{
        gap: theme().spacing[3],
      }}
    >
      {/* Positive Progress Summary */}
      <View
        testID="en-sidebar-summary"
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
              fontSize: 11,
              fontWeight: 600,
              color: theme().surface.textMuted,
            }}
          >
            已盲听进度
          </Text>
          <Text
            testID="en-sidebar-completed"
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: theme().channel.accent,
            }}
          >
            {() => `${completedCount()} / ${state().segments.length}`}
          </Text>
        </View>

        <View
          testID="en-sidebar-vault-btn"
          role="button"
          accessibilityLabel="打开待唤醒词库"
          accessibilityState={{ selected: state().stage === "vault" }}
          onPress={() => store.openVault()}
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            justifyContent: "space-between",
            paddingHorizontal: theme().spacing[2],
            paddingVertical: 6,
            borderRadius: theme().radius.sm,
            borderWidth: 1,
            borderColor:
              state().stage === "vault"
                ? theme().channel.accentBorder
                : theme().surface.separator,
            backgroundColor:
              state().stage === "vault"
                ? theme().channel.accentSoft
                : theme().surface.surface,
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: 600,
              color:
                state().stage === "vault"
                  ? theme().channel.accent
                  : theme().surface.textMuted,
            }}
          >
            待唤醒词库
          </Text>
          <Text
            testID="en-sidebar-vocab-count"
            style={{
              fontSize: 13,
              fontWeight: 600,
              color:
                state().stage === "vault"
                  ? theme().channel.accent
                  : theme().surface.textSecondary,
            }}
          >
            {() => `${state().vocabCount} 词`}
          </Text>
        </View>
      </View>

      {/* Quick Queue Access */}
      <View testID="en-sidebar-queue" style={{ gap: theme().spacing[1] }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: theme().spacing[1],
          }}
        >
          <Text
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: theme().surface.textMuted,
            }}
          >
            盲听队列入口
          </Text>
          <If when={state().stage !== "home"}>
            <View
              testID="en-sidebar-home-link"
              role="button"
              onPress={() => store.returnToHome()}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: theme().channel.accent,
                }}
              >
                全部队列
              </Text>
            </View>
          </If>
        </View>

        {() => {
          const s = state();
          const t = theme();
          const items = pickSidebarPreviewSegments(s);
          return items.map((seg) => {
            const isSelected = seg.id === s.selectedSegmentId;
            const isDone = Object.hasOwn(s.progressRecords, seg.id);
            return (
              <View
                testID={`en-sidebar-item-${seg.id}`}
                role="button"
                onPress={() =>
                  store.selectSegment(seg.id, { enterBlind: true })
                }
                style={{
                  paddingHorizontal: t.spacing[2],
                  paddingVertical: t.spacing[2],
                  borderRadius: t.radius.md,
                  borderWidth: 1,
                  borderColor: isSelected
                    ? t.channel.accentBorder
                    : "transparent",
                  backgroundColor: isSelected
                    ? t.channel.accentSoft
                    : "transparent",
                  gap: 2,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: isSelected ? 600 : 500,
                    color: isSelected ? t.channel.accent : t.surface.text,
                  }}
                >
                  {`${formatOrder(seg.order)} ${seg.title}`}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: t.surface.textMuted,
                  }}
                >
                  {`${seg.durationSec}s · ${seg.sentenceCount} 句${isDone ? " · 已盲听" : ""}`}
                </Text>
              </View>
            );
          });
        }}
      </View>
    </View>
  );
}
