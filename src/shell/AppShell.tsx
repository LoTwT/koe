import { cleanup, Text, View } from "nsh";
import type { Channel } from "../core/sync-types.ts";
import { LAYOUT } from "../theme/index.ts";
import {
  DefaultEnWorkspace,
  DefaultJaWorkspace,
  DefaultSidebarSummary,
  type AppShellSlots,
  type ChannelSlotContext,
} from "./ChannelWorkspaces.tsx";
import {
  detectIosNonStandaloneWeb,
  IosA2hsBanner,
} from "./IosA2hsBanner.tsx";
import { SettingsDrawer } from "./SettingsDrawer.tsx";
import { createShellStore, type ShellStore } from "./shell-store.ts";
import { SyncDotButton } from "./SyncDot.tsx";

const CHANNELS: readonly {
  readonly id: Channel;
  readonly code: string;
  readonly label: string;
  readonly testID: string;
}[] = [
  { id: "ja", code: "JA", label: "日语", testID: "channel-tab-ja" },
  { id: "en", code: "EN", label: "英语", testID: "channel-tab-en" },
];

export interface AppShellProps {
  readonly store?: ShellStore;
  readonly slots?: AppShellSlots;
  /** Deterministic override for testing iOS non-standalone A2HS banner visibility. */
  readonly iosA2hsOverride?: boolean;
  /** Optional custom detector injected in tests. */
  readonly detectIosA2hs?: () => boolean;
}

function resolveIosA2hsEligible(props: AppShellProps): boolean {
  if (typeof props.iosA2hsOverride === "boolean") {
    return props.iosA2hsOverride;
  }
  if (typeof props.detectIosA2hs === "function") {
    try {
      return props.detectIosA2hs() === true;
    } catch {
      return false;
    }
  }
  return detectIosNonStandaloneWeb();
}

export function AppShell(props: AppShellProps = {}) {
  const ownsStore = props.store === undefined;
  const store = props.store ?? createShellStore();
  const iosA2hsEligible = resolveIosA2hsEligible(props);

  void store.hydrate().catch(() => undefined);

  if (ownsStore) {
    cleanup(() => {
      store.dispose();
    });
  }

  const slotContext = (channel: Channel): ChannelSlotContext => ({
    channel,
    theme: store.theme,
    storage: store.storage,
    syncClient: store.syncClient,
    voicePlayer: store.voicePlayer,
    isDesktop: store.isDesktop,
  });

  const renderWorkspace = () => {
    const channel = store.activeChannel();
    if (channel === "ja") {
      return props.slots?.renderJaWorkspace
        ? props.slots.renderJaWorkspace(slotContext("ja"))
        : <DefaultJaWorkspace store={store} />;
    }
    return props.slots?.renderEnWorkspace
      ? props.slots.renderEnWorkspace(slotContext("en"))
      : <DefaultEnWorkspace store={store} />;
  };

  const renderSidebarExtra = () => {
    const channel = store.activeChannel();
    if (channel === "ja") {
      return props.slots?.renderJaSidebarExtra
        ? props.slots.renderJaSidebarExtra(slotContext("ja"))
        : <DefaultSidebarSummary store={store} />;
    }
    return props.slots?.renderEnSidebarExtra
      ? props.slots.renderEnSidebarExtra(slotContext("en"))
      : <DefaultSidebarSummary store={store} />;
  };

  return (
    <View
      testID="koe-app-root"
      style={{
        flex: 1,
        backgroundColor: store.theme().surface.bg,
        paddingTop: "env(safe-area-inset-top)",
        paddingRight: "env(safe-area-inset-right)",
        paddingBottom: "env(safe-area-inset-bottom)",
        paddingLeft: "env(safe-area-inset-left)",
      }}
    >
      <If
        when={store.isDesktop()}
        else={
          /* Narrow / Mobile Shell: Top Bar + Fluid Main Workspace */
          <View testID="mobile-shell" style={{ flex: 1 }}>
            <View
              testID="mobile-top-bar"
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                height: LAYOUT.topBarHeight,
                paddingHorizontal: store.theme().spacing[4],
                borderBottomWidth: 1,
                borderBottomColor: store.theme().surface.separator,
                backgroundColor: store.theme().surface.bg,
              }}
            >
              {/* Brand */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "baseline",
                  gap: 6,
                }}
              >
                <Text
                  style={{
                    fontSize: 18,
                    fontWeight: 600,
                    color: store.theme().surface.text,
                  }}
                >
                  koe
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  こえ
                </Text>
              </View>

              {/* Strict JA | EN Segmented Channel Switch */}
              <View
                testID="channel-switch"
                role="tablist"
                accessibilityLabel="语言频道切换"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: 3,
                  borderRadius: store.theme().radius.md,
                  backgroundColor: store.theme().surface.fill,
                  borderWidth: 1,
                  borderColor: store.theme().surface.separator,
                  gap: 2,
                }}
              >
                {CHANNELS.map((item) => (
                  <View
                    testID={item.testID}
                    role="tab"
                    accessibilityState={{
                      selected: store.activeChannel() === item.id,
                    }}
                    onPress={() => void store.setChannel(item.id)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      height: 30,
                      paddingHorizontal: store.theme().spacing[3],
                      borderRadius: store.theme().radius.sm,
                      backgroundColor:
                        store.activeChannel() === item.id
                          ? store.theme().surface.surface
                          : "transparent",
                    }}
                  >
                    <If when={store.activeChannel() === item.id}>
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: store.theme().radius.full,
                          backgroundColor:
                            store.theme().channels[item.id].accent,
                        }}
                      />
                    </If>
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        color:
                          store.activeChannel() === item.id
                            ? store.theme().channels[item.id].accent
                            : store.theme().surface.textSecondary,
                      }}
                    >
                      {item.code}
                    </Text>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: 500,
                        color:
                          store.activeChannel() === item.id
                            ? store.theme().channels[item.id].accent
                            : store.theme().surface.textSecondary,
                      }}
                    >
                      {item.label}
                    </Text>
                  </View>
                ))}
              </View>

              {/* Top-Right Quiet 7px Sync Dot */}
              <SyncDotButton
                theme={store.theme}
                syncState={store.syncState}
                onPress={() => store.toggleDrawer()}
              />
            </View>

            {/* Fluid Main Workspace */}
            <View testID="main-workspace" style={{ flex: 1 }}>
              <IosA2hsBanner
                storage={store.storage}
                theme={store.theme}
                eligible={iosA2hsEligible}
              />
              {() => renderWorkspace()}
            </View>
          </View>
        }
      >
        {/* Wide / Desktop Shell (>=900px): 248px Isolated Channel Sidebar + Fluid Workspace */}
        <View
          testID="desktop-shell"
          style={{
            flex: 1,
            flexDirection: "row",
          }}
        >
          <View
            testID="desktop-sidebar"
            style={{
              width: LAYOUT.sidebarWidth,
              backgroundColor: store.theme().surface.surface,
              borderRightWidth: 1,
              borderRightColor: store.theme().surface.separator,
              padding: store.theme().spacing[4],
              gap: store.theme().spacing[4],
            }}
          >
            {/* Sidebar Brand */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "baseline",
                justifyContent: "space-between",
                paddingHorizontal: store.theme().spacing[1],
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
                    fontSize: 18,
                    fontWeight: 600,
                    color: store.theme().surface.text,
                  }}
                >
                  koe
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  こえ
                </Text>
              </View>
              <Text
                style={{
                  fontSize: 11,
                  color: store.theme().surface.textMuted,
                }}
              >
                {store.theme().appearanceLabel}
              </Text>
            </View>

            {/* Isolated Channel Switch List */}
            <View
              testID="channel-switch"
              role="tablist"
              accessibilityLabel="语言频道切换"
              style={{ gap: store.theme().spacing[1] }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: store.theme().surface.textMuted,
                  paddingHorizontal: store.theme().spacing[2],
                  marginBottom: store.theme().spacing[1],
                }}
              >
                学习频道
              </Text>

              {CHANNELS.map((item) => (
                <View
                  testID={item.testID}
                  role="tab"
                  accessibilityState={{
                    selected: store.activeChannel() === item.id,
                  }}
                  onPress={() => void store.setChannel(item.id)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    height: 36,
                    paddingHorizontal: store.theme().spacing[3],
                    borderRadius: store.theme().radius.md,
                    borderWidth: 1,
                    borderColor:
                      store.activeChannel() === item.id
                        ? store.theme().channels[item.id].accentBorder
                        : "transparent",
                    backgroundColor:
                      store.activeChannel() === item.id
                        ? store.theme().channels[item.id].accentSoft
                        : "transparent",
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: store.theme().spacing[2],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        color:
                          store.activeChannel() === item.id
                            ? store.theme().channels[item.id].accent
                            : store.theme().surface.textMuted,
                      }}
                    >
                      {item.code}
                    </Text>
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: 500,
                        color:
                          store.activeChannel() === item.id
                            ? store.theme().channels[item.id].accent
                            : store.theme().surface.textSecondary,
                      }}
                    >
                      {item.label}
                    </Text>
                  </View>

                  <If when={store.activeChannel() === item.id}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: store.theme().radius.full,
                        backgroundColor: store.theme().channels[item.id].accent,
                      }}
                    />
                  </If>
                </View>
              ))}
            </View>

            {/* Channel-Scoped Sidebar Extra Slot */}
            <View style={{ flex: 1 }}>{() => renderSidebarExtra()}</View>

            {/* Bottom Quiet Sync Trigger */}
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: store.theme().surface.separator,
                paddingTop: store.theme().spacing[2],
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <SyncDotButton
                theme={store.theme}
                syncState={store.syncState}
                onPress={() => store.toggleDrawer()}
                showLabel={true}
              />
            </View>
          </View>

          {/* Fluid Main Workspace */}
          <View testID="main-workspace" style={{ flex: 1 }}>
            <IosA2hsBanner
              storage={store.storage}
              theme={store.theme}
              eligible={iosA2hsEligible}
            />
            {() => renderWorkspace()}
          </View>
        </View>
      </If>

      {/* Lightweight Sync & Theme Settings Drawer */}
      <SettingsDrawer store={store} />
    </View>
  );
}
