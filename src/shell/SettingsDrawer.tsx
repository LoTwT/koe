import { effect, Overlay, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  formatStorageMegabytes,
  STORAGE_BUDGET_BYTES,
  STORAGE_HARD_LIMIT_BYTES,
  STORAGE_WARNING_BYTES,
  type ThemePreference,
} from "../platform/index.ts";
import { LAYOUT } from "../theme/index.ts";
import type { ShellStore } from "./shell-store.ts";
import { resolveSyncDotColor, resolveSyncStatusLabel } from "./SyncDot.tsx";

function formatStorageBreakdownBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe >= 100_000) {
    return `${(safe / 1_000_000).toFixed(2)} MB`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1)} KB`;
  }
  return `${Math.round(safe)} B`;
}

function formatStorageMiB(bytes: number): string {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(2)} MiB`;
}

const THEME_OPTIONS: readonly {
  readonly id: ThemePreference;
  readonly label: string;
  readonly testID: string;
}[] = [
  { id: "system", label: "跟随系统", testID: "theme-mode-system" },
  { id: "light", label: "Paper 浅纸", testID: "theme-mode-light" },
  { id: "dark", label: "Ink 紫墨", testID: "theme-mode-dark" },
];

export interface SettingsDrawerProps {
  readonly store: ShellStore;
}

export function SettingsDrawer(props: SettingsDrawerProps) {
  const { store } = props;
  const endpointDraft = signal(store.syncApiUrl());
  const tokenDraft = signal(store.syncToken());

  effect(() => {
    if (store.drawerOpen()) {
      endpointDraft.set(store.syncApiUrl());
      tokenDraft.set(store.syncToken());
    }
  });

  const handleSave = () => {
    void store.saveSyncConfig(endpointDraft(), tokenDraft());
  };

  const handleSyncNow = async () => {
    const saved = await store.saveSyncConfig(endpointDraft(), tokenDraft());
    if (saved) {
      await store.triggerSync();
    }
  };

  return (
    <If when={store.drawerOpen()}>
      <Overlay
        onPressOutside={() => store.closeDrawer()}
        onCancel={() => store.closeDrawer()}
        style={{
          position: "fixed",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          justifyContent: store.isDesktop() ? "center" : "flex-end",
          alignItems: store.isDesktop() ? "flex-end" : "stretch",
          padding: store.isDesktop() ? store.theme().spacing[4] : 0,
        }}
      >
        <View
          testID="settings-drawer-backdrop"
          accessibilityLabel="关闭设置遮罩"
          onPress={() => store.closeDrawer()}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: store.theme().surface.backdrop,
          }}
        />
        <View
          testID="settings-drawer"
          accessibilityLabel="同步与偏好设置"
          style={{
            backgroundColor: store.theme().surface.surface,
            borderWidth: 1,
            borderColor: store.theme().surface.borderStrong,
            borderTopLeftRadius: store.theme().radius.xl,
            borderTopRightRadius: store.theme().radius.xl,
            borderBottomLeftRadius: store.isDesktop()
              ? store.theme().radius.xl
              : 0,
            borderBottomRightRadius: store.isDesktop()
              ? store.theme().radius.xl
              : 0,
            width: store.isDesktop() ? 380 : "100%",
            maxHeight: "86%",
            padding: store.theme().spacing[4],
            gap: store.theme().spacing[3],
          }}
        >
          {/* Drawer grabber for mobile */}
          <If when={!store.isDesktop()}>
            <View
              style={{
                width: 36,
                height: 4,
                borderRadius: store.theme().radius.xs,
                backgroundColor: store.theme().surface.fillStrong,
                alignSelf: "center",
              }}
            />
          </If>

          {/* Header */}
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
                alignItems: "center",
                gap: store.theme().spacing[2],
              }}
            >
              <Text
                style={{
                  fontSize: 15,
                  fontWeight: 600,
                  color: store.theme().surface.text,
                }}
              >
                同步与偏好设置
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: store.theme().spacing[2],
                  height: 24,
                  borderRadius: store.theme().radius.full,
                  backgroundColor: store.theme().surface.fill,
                }}
              >
                <View
                  style={{
                    width: LAYOUT.syncDotSize,
                    height: LAYOUT.syncDotSize,
                    borderRadius: store.theme().radius.full,
                    backgroundColor: resolveSyncDotColor(
                      store.syncState().status,
                      store.theme(),
                    ),
                  }}
                />
                <Text
                  testID="settings-sync-status-label"
                  style={{
                    fontSize: 11,
                    fontWeight: 500,
                    color: store.theme().surface.textSecondary,
                  }}
                >
                  {resolveSyncStatusLabel(store.syncState())}
                </Text>
              </View>
            </View>

            <View
              testID="settings-drawer-close"
              role="button"
              accessibilityLabel="关闭设置抽屉"
              onPress={() => store.closeDrawer()}
              style={{
                paddingHorizontal: store.theme().spacing[3],
                height: 32,
                borderRadius: store.theme().radius.md,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: store.theme().surface.fill,
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  color: store.theme().surface.textSecondary,
                }}
              >
                完成
              </Text>
            </View>
          </View>

          <Scroll
            style={{ flexShrink: 1 }}
            contentStyle={{ gap: store.theme().spacing[4] }}
          >
            {/* Theme Preference (Q1) */}
            <View style={{ gap: store.theme().spacing[2] }}>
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
                    color: store.theme().surface.text,
                  }}
                >
                  外观主题
                </Text>
                <Text
                  testID="theme-active-summary"
                  style={{
                    fontSize: 12,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  当前：{store.theme().appearanceLabel}
                </Text>
              </View>

              <View
                style={{
                  flexDirection: "row",
                  padding: 3,
                  borderRadius: store.theme().radius.md,
                  backgroundColor: store.theme().surface.fill,
                  borderWidth: 1,
                  borderColor: store.theme().surface.separator,
                  gap: 4,
                }}
              >
                {THEME_OPTIONS.map((option) => (
                  <View
                    testID={option.testID}
                    role="button"
                    accessibilityState={{
                      selected: store.themePreference() === option.id,
                    }}
                    onPress={() => void store.setThemePreference(option.id)}
                    style={{
                      flex: 1,
                      height: 32,
                      borderRadius: store.theme().radius.sm,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor:
                        store.themePreference() === option.id
                          ? store.theme().surface.surface
                          : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight:
                          store.themePreference() === option.id ? 600 : 500,
                        color:
                          store.themePreference() === option.id
                            ? store.theme().channel.accent
                            : store.theme().surface.textSecondary,
                      }}
                    >
                      {option.label}
                    </Text>
                  </View>
                ))}
              </View>
            </View>

            {/* Whisper Shadowing (+3s) Toggle (Q4) */}
            <View
              style={{
                padding: store.theme().spacing[3],
                borderRadius: store.theme().radius.md,
                backgroundColor: store.theme().surface.bg,
                borderWidth: 1,
                borderColor: store.theme().surface.separator,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: store.theme().spacing[3],
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: store.theme().surface.text,
                  }}
                >
                  小声跟读（+3s 留白）
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    lineHeight: 16,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  英语揭晓页底栏逐句播原声后提供 3 秒静音留白，零录音打分
                </Text>
              </View>

              <View
                testID="settings-whisper-toggle"
                role="switch"
                accessibilityLabel="切换小声跟读 3 秒留白开关"
                accessibilityState={{ checked: store.whisperPauseEnabled() }}
                onPress={() =>
                  void store.setWhisperPauseEnabled(
                    !store.whisperPauseEnabled(),
                  )
                }
                style={{
                  height: 30,
                  paddingHorizontal: store.theme().spacing[3],
                  borderRadius: store.theme().radius.full,
                  borderWidth: 1,
                  borderColor: store.whisperPauseEnabled()
                    ? store.theme().channel.accentBorder
                    : store.theme().surface.borderStrong,
                  backgroundColor: store.whisperPauseEnabled()
                    ? store.theme().channel.accentSoft
                    : store.theme().surface.surface,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  testID="settings-whisper-status"
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: store.whisperPauseEnabled()
                      ? store.theme().channel.accent
                      : store.theme().surface.textSecondary,
                  }}
                >
                  {store.whisperPauseEnabled() ? "已开启" : "已关闭"}
                </Text>
              </View>
            </View>

            {/* Sync Node & Token Config */}
            <View style={{ gap: store.theme().spacing[2] }}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: store.theme().surface.text,
                }}
              >
                同步节点配置
              </Text>

              <View style={{ gap: store.theme().spacing[1] }}>
                <Text
                  style={{
                    fontSize: 12,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  同步 API 地址
                </Text>
                <Input
                  testID="sync-endpoint-input"
                  value={endpointDraft()}
                  placeholder="https://koe-api.eruoo.dev"
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={(e) => endpointDraft.set(e.value)}
                  style={{
                    height: 36,
                    paddingHorizontal: store.theme().spacing[3],
                    borderRadius: store.theme().radius.md,
                    borderWidth: 1,
                    borderColor: store.theme().surface.borderStrong,
                    backgroundColor: store.theme().surface.bg,
                    color: store.theme().surface.text,
                    fontSize: 13,
                  }}
                />
              </View>

              <View style={{ gap: store.theme().spacing[1] }}>
                <Text
                  style={{
                    fontSize: 12,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  Bearer Token
                </Text>
                <Input
                  testID="sync-token-input"
                  value={tokenDraft()}
                  placeholder="输入同步密钥（仅存于本机）"
                  masked={true}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={(e) => tokenDraft.set(e.value)}
                  style={{
                    height: 36,
                    paddingHorizontal: store.theme().spacing[3],
                    borderRadius: store.theme().radius.md,
                    borderWidth: 1,
                    borderColor: store.theme().surface.borderStrong,
                    backgroundColor: store.theme().surface.bg,
                    color: store.theme().surface.text,
                    fontSize: 13,
                  }}
                />
              </View>

              <View
                style={{
                  flexDirection: "row",
                  gap: store.theme().spacing[2],
                  marginTop: store.theme().spacing[1],
                }}
              >
                <View
                  testID="sync-config-save"
                  role="button"
                  onPress={handleSave}
                  style={{
                    flex: 1,
                    height: 38,
                    borderRadius: store.theme().radius.md,
                    borderWidth: 1,
                    borderColor: store.theme().surface.borderStrong,
                    backgroundColor: store.theme().surface.bg,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: store.theme().surface.text,
                    }}
                  >
                    保存配置
                  </Text>
                </View>

                <View
                  testID="sync-now-button"
                  role="button"
                  onPress={() => void handleSyncNow()}
                  style={{
                    flex: 1,
                    height: 38,
                    borderRadius: store.theme().radius.md,
                    backgroundColor: store.theme().channel.accentFill,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: store.theme().channel.accentOn,
                    }}
                  >
                    立即同步
                  </Text>
                </View>
              </View>

              <If when={store.configMessage() !== null}>
                <Text
                  testID="sync-config-message"
                  style={{
                    fontSize: 12,
                    color: store.theme().channel.accent,
                  }}
                >
                  {store.configMessage() ?? ""}
                </Text>
              </If>

              <If when={store.syncState().lastError !== null}>
                <Text
                  testID="sync-error-hint"
                  style={{
                    fontSize: 12,
                    color: store.theme().semantic.warn,
                  }}
                >
                  {store.syncState().lastError ?? ""}
                </Text>
              </If>
            </View>

            {/* Local Storage & Sync Telemetry */}
            <View
              style={{
                padding: store.theme().spacing[3],
                borderRadius: store.theme().radius.md,
                backgroundColor: store.theme().surface.bg,
                borderWidth: 1,
                borderColor: store.theme().surface.separator,
                gap: store.theme().spacing[2],
              }}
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
                    color: store.theme().surface.textSecondary,
                  }}
                >
                  同步游标
                </Text>
                <Text
                  testID="sync-cursor-value"
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: store.theme().surface.text,
                  }}
                >
                  {`seq #${store.syncState().cursor} · 待同步 ${store.syncState().pendingCount} 条`}
                </Text>
              </View>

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
                    color: store.theme().surface.textSecondary,
                  }}
                >
                  本地存储占用
                </Text>
                <Text
                  testID="storage-usage-value"
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color:
                      store.storageUsage().level === "warning" ||
                      store.storageUsage().level === "critical"
                        ? store.theme().semantic.warn
                        : store.theme().surface.text,
                  }}
                >
                  {`${formatStorageMegabytes(store.storageUsage().totalBytes)} / ${formatStorageMegabytes(STORAGE_BUDGET_BYTES)}`}
                </Text>
              </View>

              {/* Local Storage Breakdown */}
              <View
                testID="storage-usage-breakdown"
                style={{
                  paddingTop: store.theme().spacing[2],
                  borderTopWidth: 1,
                  borderTopColor: store.theme().surface.separator,
                  gap: 6,
                }}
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
                      fontSize: 11,
                      color: store.theme().surface.textMuted,
                    }}
                  >
                    卡片快照（cards）
                  </Text>
                  <Text
                    testID="storage-breakdown-cards"
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      color: store.theme().surface.textSecondary,
                    }}
                  >
                    {formatStorageBreakdownBytes(
                      store.storageUsage().breakdown.cardsBytes,
                    )}
                  </Text>
                </View>

                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: store.theme().surface.textMuted,
                    }}
                  >
                    待同步队列（outbox）
                  </Text>
                  <Text
                    testID="storage-breakdown-outbox"
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      color: store.theme().surface.textSecondary,
                    }}
                  >
                    {formatStorageBreakdownBytes(
                      store.storageUsage().breakdown.outboxBytes,
                    )}
                  </Text>
                </View>

                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: store.theme().surface.textMuted,
                    }}
                  >
                    离线缓存 / 其他（other）
                  </Text>
                  <Text
                    testID="storage-breakdown-other"
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      color: store.theme().surface.textSecondary,
                    }}
                  >
                    {formatStorageBreakdownBytes(
                      store.storageUsage().breakdown.otherBytes,
                    )}
                  </Text>
                </View>

                <Text
                  testID="storage-budget-thresholds"
                  style={{
                    fontSize: 11,
                    lineHeight: 16,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  {`热数据预算 < ${formatStorageMegabytes(STORAGE_BUDGET_BYTES)} · 告警 ${formatStorageMiB(STORAGE_WARNING_BYTES)} · 硬顶 ${formatStorageMiB(STORAGE_HARD_LIMIT_BYTES)}`}
                </Text>
              </View>

              <If when={store.quotaAlert() !== null}>
                <Text
                  testID="storage-quota-alert"
                  style={{
                    fontSize: 12,
                    color: store.theme().semantic.warn,
                  }}
                >
                  {store.quotaAlert() ?? ""}
                </Text>
              </If>
            </View>

            {/* Quiet Attribution Footer */}
            <View
              testID="settings-voice-attribution"
              style={{
                paddingTop: store.theme().spacing[2],
                borderTopWidth: 1,
                borderTopColor: store.theme().surface.separator,
                gap: 4,
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: store.theme().surface.textSecondary,
                }}
              >
                语音素材署名
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  lineHeight: 16,
                  color: store.theme().surface.textMuted,
                }}
              >
                日语 46 清音：FUN Japanese Learning / arsalan-anwari/kana-sounds（CC BY 4.0）
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  lineHeight: 16,
                  color: store.theme().surface.textMuted,
                }}
              >
                {"日语入门词：Tofugu & WaniKani（CC BY-SA 4.0，58 词）、Lingua Libre / Fukujinzuke（CC BY 4.0，あお・ここ，详见 attribution.json）"}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  lineHeight: 16,
                  color: store.theme().surface.textMuted,
                }}
              >
                英语盲听短段：Kokoro-82M（Apache-2.0，离线生成）
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  lineHeight: 16,
                  color: store.theme().surface.textMuted,
                }}
              >
                按自己的节奏练习，随时开始与暂停。
              </Text>
            </View>
          </Scroll>
        </View>
      </Overlay>
    </If>
  );
}
