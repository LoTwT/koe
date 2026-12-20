import { Text, View, type Accessor } from "nsh";
import type { SyncState, SyncStatus } from "../sync/index.ts";
import { LAYOUT, type ResolvedTheme } from "../theme/index.ts";

export function resolveSyncDotColor(
  status: SyncStatus,
  theme: ResolvedTheme,
): string {
  switch (status) {
    case "syncing":
      return theme.channel.accent;
    case "offline":
      return theme.semantic.syncOffline;
    case "error":
      return theme.semantic.syncError;
    case "synced":
    case "idle":
    default:
      return theme.semantic.sync;
  }
}

export function resolveSyncStatusLabel(state: SyncState): string {
  if (!state.configured && state.status === "idle") {
    return "本地模式";
  }
  switch (state.status) {
    case "syncing":
      return "同步中";
    case "synced":
      return "已同步";
    case "offline":
      return "离线待同步";
    case "error":
      return "同步待重试";
    case "idle":
    default:
      return state.pendingCount > 0 ? `待同步 ${state.pendingCount}` : "就绪";
  }
}

export interface SyncDotButtonProps {
  readonly theme: Accessor<ResolvedTheme>;
  readonly syncState: Accessor<SyncState>;
  readonly onPress: () => void;
  readonly showLabel?: boolean;
  readonly testID?: string;
}

export function SyncDotButton(props: SyncDotButtonProps) {
  return (
    <View
      testID={props.testID ?? "sync-dot-trigger"}
      role="button"
      accessibilityLabel={`同步与偏好设置：${resolveSyncStatusLabel(props.syncState())}`}
      onPress={props.onPress}
      hitSlop={props.showLabel ? undefined : 4}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: props.theme().spacing[2],
        minWidth: props.showLabel ? LAYOUT.minTouchTarget : 28,
        height: props.showLabel ? 32 : 28,
        paddingHorizontal: props.showLabel
          ? props.theme().spacing[2]
          : props.theme().spacing[1],
        borderRadius: props.theme().radius.md,
        borderWidth: 1,
        borderColor: "transparent",
        backgroundColor: "transparent",
      }}
      hoverStyle={{
        backgroundColor: props.theme().surface.fill,
        borderColor: props.theme().surface.separator,
      }}
    >
      <View
        testID="sync-dot-indicator"
        style={{
          width: LAYOUT.syncDotSize,
          height: LAYOUT.syncDotSize,
          borderRadius: props.theme().radius.full,
          backgroundColor: resolveSyncDotColor(
            props.syncState().status,
            props.theme(),
          ),
        }}
      />
      <If when={props.showLabel}>
        <Text
          style={{
            fontSize: 12,
            fontWeight: 500,
            color: props.theme().surface.textSecondary,
          }}
        >
          {resolveSyncStatusLabel(props.syncState())}
        </Text>
      </If>
    </View>
  );
}
