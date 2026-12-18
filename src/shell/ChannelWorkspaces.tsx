import { Scroll, Text, View, type Accessor, type JSX } from "nsh";
import type { Channel } from "../core/sync-types.ts";
import type { KoeStorage, VoicePlayer } from "../platform/index.ts";
import type { SyncClient } from "../sync/index.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import type { ShellStore } from "./shell-store.ts";

export interface ChannelSlotContext {
  readonly channel: Channel;
  readonly theme: Accessor<ResolvedTheme>;
  readonly storage: KoeStorage;
  readonly syncClient: SyncClient;
  readonly voicePlayer: VoicePlayer;
  readonly isDesktop: Accessor<boolean>;
}

export interface AppShellSlots {
  readonly renderJaWorkspace?: (ctx: ChannelSlotContext) => JSX.Element;
  readonly renderEnWorkspace?: (ctx: ChannelSlotContext) => JSX.Element;
  readonly renderJaSidebarExtra?: (ctx: ChannelSlotContext) => JSX.Element;
  readonly renderEnSidebarExtra?: (ctx: ChannelSlotContext) => JSX.Element;
}

export interface DefaultWorkspaceProps {
  readonly store: ShellStore;
}

/**
 * Calm, strictly JA-isolated placeholder workspace for M1.
 * Replaced by PR-5 (`src/ja/`) via `AppShellSlots.renderJaWorkspace`.
 */
export function DefaultJaWorkspace(props: DefaultWorkspaceProps) {
  const { store } = props;
  return (
    <Scroll
      testID="ja-workspace"
      style={{ flex: 1 }}
      contentStyle={{
        padding: store.theme().spacing[4],
        gap: store.theme().spacing[3],
      }}
    >
      {/* Positive Cumulative Progress Card */}
      <View
        style={{
          padding: store.theme().spacing[4],
          borderRadius: store.theme().radius.lg,
          backgroundColor: store.theme().surface.surface,
          borderWidth: 1,
          borderColor: store.theme().surface.separator,
          gap: store.theme().spacing[2],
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
              fontSize: 13,
              fontWeight: 500,
              color: store.theme().surface.textSecondary,
            }}
          >
            日语频道 · 已点亮平假名
          </Text>
          <View
            style={{
              paddingHorizontal: store.theme().spacing[2],
              paddingVertical: 2,
              borderRadius: store.theme().radius.sm,
              backgroundColor: store.theme().channel.accentSoft,
              borderWidth: 1,
              borderColor: store.theme().channel.accentBorder,
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: store.theme().channel.accent,
              }}
            >
              JA Lavender
            </Text>
          </View>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            gap: store.theme().spacing[1],
          }}
        >
          <Text
            testID="ja-lit-count"
            style={{
              fontSize: 28,
              fontWeight: 600,
              color: store.theme().channel.accent,
            }}
          >
            {`${store.jaLitCount()}`}
          </Text>
          <Text
            style={{
              fontSize: 13,
              color: store.theme().surface.textMuted,
            }}
          >
            / 46 平假名
          </Text>
        </View>

        <Text
          style={{
            fontSize: 13,
            lineHeight: 20,
            color: store.theme().surface.textSecondary,
          }}
        >
          当前展示本机已同步的平假名点亮统计；完整练习视图将在后续 PR 开放。
        </Text>
      </View>

      {/* Channel Slot Placeholder for PR-5 */}
      <View
        style={{
          padding: store.theme().spacing[4],
          borderRadius: store.theme().radius.lg,
          backgroundColor: store.theme().channel.accentSoft,
          borderWidth: 1,
          borderColor: store.theme().channel.accentBorder,
          gap: store.theme().spacing[2],
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: 600,
            color: store.theme().channel.accent,
          }}
        >
          日语学习模块待接入（后续 PR-5 开放）
        </Text>
        <Text
          style={{
            fontSize: 13,
            lineHeight: 20,
            color: store.theme().surface.textSecondary,
          }}
        >
          46 平假名清音图鉴、5 音听辨快刷与入门真词将由 PR-5 接入此工作台；当前版本仅提供双频道壳、主题切换与同步底座。
        </Text>
      </View>
    </Scroll>
  );
}

/**
 * Calm, strictly EN-isolated placeholder workspace for M1.
 * Replaced by PR-7/8/9 (`src/en/`) via `AppShellSlots.renderEnWorkspace`.
 */
export function DefaultEnWorkspace(props: DefaultWorkspaceProps) {
  const { store } = props;
  return (
    <Scroll
      testID="en-workspace"
      style={{ flex: 1 }}
      contentStyle={{
        padding: store.theme().spacing[4],
        gap: store.theme().spacing[3],
      }}
    >
      {/* Positive Cumulative Progress Card */}
      <View
        style={{
          padding: store.theme().spacing[4],
          borderRadius: store.theme().radius.lg,
          backgroundColor: store.theme().surface.surface,
          borderWidth: 1,
          borderColor: store.theme().surface.separator,
          gap: store.theme().spacing[2],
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
              fontSize: 13,
              fontWeight: 500,
              color: store.theme().surface.textSecondary,
            }}
          >
            英语频道 · 待唤醒词库
          </Text>
          <View
            style={{
              paddingHorizontal: store.theme().spacing[2],
              paddingVertical: 2,
              borderRadius: store.theme().radius.sm,
              backgroundColor: store.theme().channel.accentSoft,
              borderWidth: 1,
              borderColor: store.theme().channel.accentBorder,
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: store.theme().channel.accent,
              }}
            >
              EN Mint
            </Text>
          </View>
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "baseline",
            gap: store.theme().spacing[1],
          }}
        >
          <Text
            testID="en-vocab-count"
            style={{
              fontSize: 28,
              fontWeight: 600,
              color: store.theme().channel.accent,
            }}
          >
            {`${store.enVocabCount()}`}
          </Text>
          <Text
            style={{
              fontSize: 13,
              color: store.theme().surface.textMuted,
            }}
          >
            已收藏词块
          </Text>
        </View>

        <Text
          style={{
            fontSize: 13,
            lineHeight: 20,
            color: store.theme().surface.textSecondary,
          }}
        >
          当前展示本机已同步的待唤醒词库统计；完整盲听与词库视图将在后续 PR 开放。
        </Text>
      </View>

      {/* Channel Slot Placeholder for PR-7 / PR-8 / PR-9 */}
      <View
        style={{
          padding: store.theme().spacing[4],
          borderRadius: store.theme().radius.lg,
          backgroundColor: store.theme().channel.accentSoft,
          borderWidth: 1,
          borderColor: store.theme().channel.accentBorder,
          gap: store.theme().spacing[2],
        }}
      >
        <Text
          style={{
            fontSize: 14,
            fontWeight: 600,
            color: store.theme().channel.accent,
          }}
        >
          英语学习模块待接入（后续 PR-7 / PR-8 / PR-9 开放）
        </Text>
        <Text
          style={{
            fontSize: 13,
            lineHeight: 20,
            color: store.theme().surface.textSecondary,
          }}
        >
          技术短段盲听、揭晓拆解、复听逐词跟进与待唤醒词库将由后续 PR 接入此工作台；当前版本仅提供双频道壳、主题切换与同步底座。
        </Text>
      </View>
    </Scroll>
  );
}

/**
 * Isolated channel summary block rendered in the 248px desktop sidebar.
 */
export function DefaultSidebarSummary(props: DefaultWorkspaceProps) {
  const { store } = props;
  return (
    <View
      testID="sidebar-channel-summary"
      style={{
        padding: store.theme().spacing[3],
        borderRadius: store.theme().radius.md,
        backgroundColor: store.theme().surface.bg,
        borderWidth: 1,
        borderColor: store.theme().surface.separator,
        gap: store.theme().spacing[1],
      }}
    >
      <Text
        style={{
          fontSize: 12,
          color: store.theme().surface.textMuted,
        }}
      >
        {store.activeChannel() === "ja" ? "已点亮平假名" : "待唤醒词库"}
      </Text>
      <Text
        style={{
          fontSize: 20,
          fontWeight: 600,
          color: store.theme().channel.accent,
        }}
      >
        {store.activeChannel() === "ja"
          ? `${store.jaLitCount()} / 46`
          : `${store.enVocabCount()} 词`}
      </Text>
    </View>
  );
}
