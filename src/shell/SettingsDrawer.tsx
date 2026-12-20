import { effect, Overlay, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  formatStorageMegabytes,
  STORAGE_BUDGET_BYTES,
  STORAGE_HARD_LIMIT_BYTES,
  STORAGE_WARNING_BYTES,
  type ThemePreference,
} from "../platform/index.ts";
import { LAYOUT, VectorIcon } from "../theme/index.ts";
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
  { id: "light", label: "浅色", testID: "theme-mode-light" },
  { id: "dark", label: "深色", testID: "theme-mode-dark" },
];

export interface SettingsDrawerProps {
  readonly store: ShellStore;
}

export function SettingsDrawer(props: SettingsDrawerProps) {
  const { store } = props;
  const endpointDraft = signal(store.syncApiUrl());
  const tokenDraft = signal(store.syncToken());
  const showToken = signal(false);

  effect(() => {
    if (store.drawerOpen()) {
      endpointDraft.set(store.syncApiUrl());
      tokenDraft.set(store.syncToken());
      showToken.set(false);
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

  const themeSummaryLabel = (): string => {
    const pref = store.themePreference();
    const resolved = store.appearance() === "dark" ? "深色" : "浅色";
    if (pref === "system") {
      return `当前：跟随系统（${resolved}）`;
    }
    return pref === "light" ? "当前：浅色" : "当前：深色";
  };

  const storagePercent = (): `${number}%` => {
    const total = store.storageUsage().totalBytes;
    const pct = Math.min(
      100,
      Math.max(0, Math.round((total / STORAGE_BUDGET_BYTES) * 100)),
    );
    return `${pct}%`;
  };

  const isSuccessConfigMessage = (): boolean => {
    const msg = store.configMessage();
    return msg !== null && msg.includes("已保存");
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
          flexDirection: store.isDesktop() ? "row" : "column",
          justifyContent: "flex-end",
          alignItems: "stretch",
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
            width: store.isDesktop() ? 420 : "100%",
            height: store.isDesktop() ? "100%" : undefined,
            maxHeight: store.isDesktop() ? "100%" : "88%",
            overflow: "hidden",
          }}
        >
          {/* Drawer grabber for mobile */}
          <If when={!store.isDesktop()}>
            <View
              style={{
                paddingTop: store.theme().spacing[2],
                alignItems: "center",
              }}
            >
              <View
                style={{
                  width: 36,
                  height: 4,
                  borderRadius: store.theme().radius.xs,
                  backgroundColor: store.theme().surface.fillStrong,
                }}
              />
            </View>
          </If>

          {/* Header */}
          <View
            style={{
              height: 48,
              paddingHorizontal: store.theme().spacing[5],
              borderBottomWidth: 1,
              borderBottomColor: store.theme().surface.separator,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: store.theme().spacing[3],
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: store.theme().spacing[3],
              }}
            >
              <Text
                style={{
                  fontSize: 16,
                  fontWeight: 600,
                  color: store.theme().surface.text,
                }}
              >
                设置
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: store.theme().spacing[2],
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
                    fontSize: 12,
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
                width: 28,
                height: 28,
                borderRadius: store.theme().radius.md,
                borderWidth: 1,
                borderColor: "transparent",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "transparent",
              }}
              hoverStyle={{
                backgroundColor: store.theme().surface.fill,
                borderColor: store.theme().surface.separator,
              }}
            >
              <VectorIcon
                name="close"
                size={14}
                color={store.theme().surface.textMuted}
              />
            </View>
          </View>

          <Scroll
            style={{ flex: 1, minHeight: 0 }}
            contentStyle={{
              paddingVertical: store.theme().spacing[3],
              paddingHorizontal: store.theme().spacing[5],
              gap: store.theme().spacing[3],
            }}
          >
            {/* 1. 外观与练习 */}
            <View style={{ gap: store.theme().spacing[1] }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: store.theme().surface.textMuted,
                  paddingHorizontal: store.theme().spacing[1],
                }}
              >
                外观与练习
              </Text>

              <View
                style={{
                  backgroundColor: store.theme().surface.bg,
                  borderWidth: 1,
                  borderColor: store.theme().surface.separator,
                  borderRadius: store.theme().radius.lg,
                  paddingVertical: store.theme().spacing[3],
                  paddingHorizontal: store.theme().spacing[4],
                  gap: store.theme().spacing[3],
                }}
              >
                {/* Theme Preference (Q1) */}
                <View style={{ gap: store.theme().spacing[2] }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: store.theme().spacing[2],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: 500,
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
                      {themeSummaryLabel()}
                    </Text>
                  </View>

                  <View
                    style={{
                      flexDirection: "row",
                      padding: store.theme().spacing[1],
                      borderRadius: store.theme().radius.md,
                      backgroundColor: store.theme().surface.fill,
                      borderWidth: 1,
                      borderColor: store.theme().surface.separator,
                      gap: store.theme().spacing[1],
                    }}
                  >
                    {THEME_OPTIONS.map((option) => {
                      const active = () => store.themePreference() === option.id;
                      return (
                        <View
                          testID={option.testID}
                          role="button"
                          accessibilityState={{ selected: active() }}
                          onPress={() =>
                            void store.setThemePreference(option.id)
                          }
                          style={{
                            flex: 1,
                            height: 28,
                            borderRadius: 4,
                            alignItems: "center",
                            justifyContent: "center",
                            backgroundColor: active()
                              ? store.theme().surface.surface
                              : "transparent",
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: active() ? 600 : 500,
                              color: active()
                                ? store.theme().channel.accent
                                : store.theme().surface.textSecondary,
                            }}
                          >
                            {option.label}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                </View>

                {/* Divider */}
                <View
                  style={{
                    height: 1,
                    backgroundColor: store.theme().surface.separator,
                  }}
                />

                {/* Whisper Shadowing (+3s) Switch (Q4) */}
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: store.theme().spacing[3],
                  }}
                >
                  <View style={{ flex: 1, gap: store.theme().spacing[1] }}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: 500,
                        color: store.theme().surface.text,
                      }}
                    >
                      小声跟读（+3s 留白）
                    </Text>
                    <Text
                      style={{
                        fontSize: 12,
                        lineHeight: 17,
                        color: store.theme().surface.textMuted,
                      }}
                    >
                      英语揭晓页逐句播原声后留白 3 秒，零录音打分
                    </Text>
                  </View>

                  <View
                    testID="settings-whisper-toggle"
                    role="switch"
                    accessibilityLabel="切换小声跟读 3 秒留白开关"
                    accessibilityState={{
                      checked: store.whisperPauseEnabled(),
                    }}
                    onPress={() =>
                      void store.setWhisperPauseEnabled(
                        !store.whisperPauseEnabled(),
                      )
                    }
                    style={{
                      width: 44,
                      height: 24,
                      borderRadius: store.theme().radius.full,
                      borderWidth: 1,
                      borderColor: store.whisperPauseEnabled()
                        ? store.theme().channel.accentFill
                        : store.theme().surface.borderStrong,
                      backgroundColor: store.whisperPauseEnabled()
                        ? store.theme().channel.accentFill
                        : store.theme().surface.fillStrong,
                      padding: store.theme().spacing[1],
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: store.whisperPauseEnabled()
                        ? "flex-end"
                        : "flex-start",
                    }}
                  >
                    <View
                      testID="settings-whisper-thumb"
                      style={{
                        width: 14,
                        height: 14,
                        borderRadius: store.theme().radius.full,
                        backgroundColor: "#FFFFFF",
                      }}
                    />
                  </View>
                </View>
              </View>
            </View>

            {/* 2. 云端同步 */}
            <View style={{ gap: store.theme().spacing[1] }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: store.theme().surface.textMuted,
                  paddingHorizontal: store.theme().spacing[1],
                }}
              >
                云端同步
              </Text>

              <View
                style={{
                  backgroundColor: store.theme().surface.bg,
                  borderWidth: 1,
                  borderColor: store.theme().surface.separator,
                  borderRadius: store.theme().radius.lg,
                  paddingVertical: store.theme().spacing[3],
                  paddingHorizontal: store.theme().spacing[4],
                  gap: store.theme().spacing[2],
                }}
              >
                <Text
                  testID="sync-cursor-value"
                  style={{
                    fontSize: 12,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  {`同步游标 seq #${store.syncState().cursor} · 待同步 ${store.syncState().pendingCount} 条`}
                </Text>

                <View style={{ gap: store.theme().spacing[1] }}>
                  <Text
                    style={{
                      fontSize: 12,
                      color: store.theme().surface.textSecondary,
                    }}
                  >
                    同步节点地址
                  </Text>
                  <Input
                    testID="sync-endpoint-input"
                    value={endpointDraft()}
                    placeholder="https://koe-api.eruoo.dev"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={(e) => endpointDraft.set(e.value)}
                    style={{
                      height: 32,
                      paddingHorizontal: store.theme().spacing[3],
                      borderRadius: store.theme().radius.md,
                      borderWidth: 1,
                      borderColor: store.theme().surface.borderStrong,
                      backgroundColor: store.theme().surface.surface,
                      color: store.theme().surface.text,
                      fontSize: 12,
                    }}
                  />
                </View>

                <View style={{ gap: store.theme().spacing[1] }}>
                  <Text
                    style={{
                      fontSize: 12,
                      color: store.theme().surface.textSecondary,
                    }}
                  >
                    访问令牌（仅存本机）
                  </Text>
                  {/* Sibling Flex Row Container (no absolute overlap over native Input) */}
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      height: 32,
                      paddingLeft: store.theme().spacing[3],
                      paddingRight: store.theme().spacing[1],
                      gap: store.theme().spacing[1],
                      borderRadius: store.theme().radius.md,
                      borderWidth: 1,
                      borderColor: store.theme().surface.borderStrong,
                      backgroundColor: store.theme().surface.surface,
                    }}
                  >
                    <Input
                      testID="sync-token-input"
                      value={tokenDraft()}
                      placeholder="输入同步密钥（仅存于本机）"
                      masked={!showToken()}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={(e) => tokenDraft.set(e.value)}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 28,
                        borderWidth: 0,
                        paddingHorizontal: 0,
                        backgroundColor: "transparent",
                        color: store.theme().surface.text,
                        fontSize: 12,
                      }}
                    />
                    <View
                      testID="sync-token-visibility-toggle"
                      role="button"
                      accessibilityLabel={
                        showToken() ? "隐藏访问令牌" : "显示访问令牌"
                      }
                      accessibilityState={{ pressed: showToken() }}
                      onPress={() => showToken.set(!showToken())}
                      style={{
                        width: 24,
                        height: 24,
                        borderRadius: 4,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: "transparent",
                      }}
                      hoverStyle={{
                        backgroundColor: store.theme().surface.fill,
                      }}
                    >
                      <VectorIcon
                        name={showToken() ? "eyeOff" : "eye"}
                        size={14}
                        color={store.theme().surface.textMuted}
                      />
                    </View>
                  </View>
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
                      height: 32,
                      borderRadius: store.theme().radius.md,
                      borderWidth: 1,
                      borderColor: store.theme().surface.borderStrong,
                      backgroundColor: store.theme().surface.surface,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    hoverStyle={{
                      backgroundColor: store.theme().surface.fill,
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
                      height: 32,
                      borderRadius: store.theme().radius.md,
                      backgroundColor: store.theme().channel.accentFill,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: store.theme().spacing[2],
                    }}
                    hoverStyle={{
                      backgroundColor: store.theme().channel.accentHover,
                    }}
                  >
                    <VectorIcon
                      name="sync"
                      size={12}
                      color={store.theme().channel.accentOn}
                    />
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
                      lineHeight: 17,
                      color: isSuccessConfigMessage()
                        ? store.theme().semantic.sync
                        : store.theme().semantic.warn,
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
                      lineHeight: 17,
                      color: store.theme().semantic.warn,
                    }}
                  >
                    {store.syncState().lastError ?? ""}
                  </Text>
                </If>
              </View>
            </View>

            {/* 3. 本地存储 */}
            <View style={{ gap: store.theme().spacing[1] }}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: store.theme().surface.textMuted,
                  paddingHorizontal: store.theme().spacing[1],
                }}
              >
                本地存储
              </Text>

              <View
                style={{
                  backgroundColor: store.theme().surface.bg,
                  borderWidth: 1,
                  borderColor: store.theme().surface.separator,
                  borderRadius: store.theme().radius.lg,
                  paddingVertical: store.theme().spacing[3],
                  paddingHorizontal: store.theme().spacing[4],
                  gap: store.theme().spacing[2],
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: store.theme().spacing[2],
                  }}
                >
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      color: store.theme().surface.text,
                    }}
                  >
                    热数据占用
                  </Text>
                  <Text
                    testID="storage-usage-value"
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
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

                {/* Usage Progress Track */}
                <View
                  style={{
                    height: 5,
                    borderRadius: store.theme().radius.xs,
                    backgroundColor: store.theme().surface.fillStrong,
                    overflow: "hidden",
                  }}
                >
                  <View
                    style={{
                      width: storagePercent(),
                      height: 5,
                      borderRadius: store.theme().radius.xs,
                      backgroundColor:
                        store.storageUsage().level === "warning" ||
                        store.storageUsage().level === "critical"
                          ? store.theme().semantic.warn
                          : store.theme().channel.accent,
                    }}
                  />
                </View>

                {/* 3-Column Compact Breakdown Cards */}
                <View
                  testID="storage-usage-breakdown"
                  style={{
                    flexDirection: "row",
                    gap: store.theme().spacing[2],
                  }}
                >
                  <View
                    style={{
                      flex: 1,
                      backgroundColor: store.theme().surface.surface,
                      borderWidth: 1,
                      borderColor: store.theme().surface.separator,
                      borderRadius: store.theme().radius.md,
                      paddingVertical: store.theme().spacing[2],
                      paddingHorizontal: store.theme().spacing[2],
                      gap: store.theme().spacing[1],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        color: store.theme().surface.textMuted,
                      }}
                    >
                      学习进度
                    </Text>
                    <Text
                      testID="storage-breakdown-cards"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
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
                      flex: 1,
                      backgroundColor: store.theme().surface.surface,
                      borderWidth: 1,
                      borderColor: store.theme().surface.separator,
                      borderRadius: store.theme().radius.md,
                      paddingVertical: store.theme().spacing[2],
                      paddingHorizontal: store.theme().spacing[2],
                      gap: store.theme().spacing[1],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        color: store.theme().surface.textMuted,
                      }}
                    >
                      待同步队列
                    </Text>
                    <Text
                      testID="storage-breakdown-outbox"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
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
                      flex: 1,
                      backgroundColor: store.theme().surface.surface,
                      borderWidth: 1,
                      borderColor: store.theme().surface.separator,
                      borderRadius: store.theme().radius.md,
                      paddingVertical: store.theme().spacing[2],
                      paddingHorizontal: store.theme().spacing[2],
                      gap: store.theme().spacing[1],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        color: store.theme().surface.textMuted,
                      }}
                    >
                      离线缓存
                    </Text>
                    <Text
                      testID="storage-breakdown-other"
                      style={{
                        fontSize: 12,
                        fontWeight: 600,
                        color: store.theme().surface.textSecondary,
                      }}
                    >
                      {formatStorageBreakdownBytes(
                        store.storageUsage().breakdown.otherBytes,
                      )}
                    </Text>
                  </View>
                </View>

                <Text
                  testID="storage-budget-thresholds"
                  style={{
                    fontSize: 12,
                    lineHeight: 17,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  {`热数据预算 < ${formatStorageMegabytes(STORAGE_BUDGET_BYTES)} · 告警 ${formatStorageMiB(STORAGE_WARNING_BYTES)} · 硬顶 ${formatStorageMiB(STORAGE_HARD_LIMIT_BYTES)}`}
                </Text>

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
            </View>

            {/* 4. 语音素材署名 */}
            <View
              testID="settings-voice-attribution"
              style={{
                gap: store.theme().spacing[1],
                paddingBottom: store.theme().spacing[2],
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: store.theme().surface.textMuted,
                  paddingHorizontal: store.theme().spacing[1],
                }}
              >
                语音素材署名
              </Text>
              <View
                style={{
                  gap: store.theme().spacing[1],
                  paddingHorizontal: store.theme().spacing[1],
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 17,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  日语 46 清音：FUN Japanese Learning / arsalan-anwari/kana-sounds（CC BY 4.0）
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 17,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  日语入门词：Tofugu &amp; WaniKani（CC BY-SA 4.0，57 词）、Lingua Libre / Fukujinzuke（CC BY 4.0，あい・あお・ここ，详见 attribution.json）
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    lineHeight: 17,
                    color: store.theme().surface.textMuted,
                  }}
                >
                  英语短段：Kokoro-82M（Apache-2.0，离线生成）
                </Text>
              </View>
            </View>
          </Scroll>
        </View>
      </Overlay>
    </If>
  );
}
