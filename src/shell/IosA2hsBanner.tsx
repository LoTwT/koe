import { cleanup, signal, Text, View, type Accessor } from "nsh";
import type { KoeStorage } from "../platform/index.ts";
import type { ResolvedTheme } from "../theme/index.ts";

export const IOS_A2HS_DISMISSED_STORAGE_KEY = "ui:ios_a2hs_dismissed" as const;

export interface IosA2hsDetectionEnv {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly standalone?: boolean;
  readonly matchMedia?: (
    query: string,
  ) => { readonly matches: boolean } | null | undefined;
}

interface GlobalWebLike {
  readonly navigator?: {
    readonly userAgent?: unknown;
    readonly platform?: unknown;
    readonly maxTouchPoints?: unknown;
    readonly standalone?: unknown;
  };
  readonly matchMedia?: unknown;
  readonly window?: {
    readonly matchMedia?: unknown;
  };
}

const NON_SAFARI_IOS_UA_PATTERN =
  /(?:CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|YaBrowser|DuckDuckGo|MicroMessenger|Weibo|QQ\/|MQQBrowser|Line\/|FBAN|FBAV|FBIOS|Instagram|Twitter|TikTok|BytedanceWebview|DingTalk|AlipayClient|UCBrowser|Quark|baiduboxapp|GSA\/)/i;

/**
 * Pure, runtime-safe detector for iOS / iPadOS Safari running in a non-standalone
 * browser tab (where Safari ITP 7-day storage eviction applies).
 *
 * Strictly excludes non-Safari iOS browsers (CriOS, FxiOS, EdgiOS, OPiOS, etc.),
 * in-app WebViews (MicroMessenger, Weibo, QQ, Line, FBAN/FBAV, Instagram, etc.),
 * QuickJS, macOS desktop, Android, standalone PWA, or any environment without
 * `navigator` without ever throwing.
 */
export function detectIosNonStandaloneWeb(env?: IosA2hsDetectionEnv): boolean {
  try {
    let ua = "";
    let platform = "";
    let maxTouchPoints = 0;
    let standalone = false;
    let matchMediaFn:
      | ((query: string) => { readonly matches: boolean } | null | undefined)
      | undefined;

    if (env !== undefined) {
      ua = typeof env.userAgent === "string" ? env.userAgent : "";
      platform = typeof env.platform === "string" ? env.platform : "";
      maxTouchPoints =
        typeof env.maxTouchPoints === "number" &&
        Number.isFinite(env.maxTouchPoints)
          ? env.maxTouchPoints
          : 0;
      standalone = env.standalone === true;
      matchMediaFn =
        typeof env.matchMedia === "function" ? env.matchMedia : undefined;
    } else {
      const g = globalThis as unknown as GlobalWebLike;
      if (typeof g.navigator !== "object" || g.navigator === null) {
        return false;
      }
      ua =
        typeof g.navigator.userAgent === "string" ? g.navigator.userAgent : "";
      platform =
        typeof g.navigator.platform === "string" ? g.navigator.platform : "";
      maxTouchPoints =
        typeof g.navigator.maxTouchPoints === "number" &&
        Number.isFinite(g.navigator.maxTouchPoints)
          ? g.navigator.maxTouchPoints
          : 0;
      standalone = g.navigator.standalone === true;

      if (typeof g.matchMedia === "function") {
        matchMediaFn = g.matchMedia.bind(globalThis) as (
          query: string,
        ) => { readonly matches: boolean } | null | undefined;
      } else if (
        typeof g.window === "object" &&
        g.window !== null &&
        typeof g.window.matchMedia === "function"
      ) {
        matchMediaFn = g.window.matchMedia.bind(g.window) as (
          query: string,
        ) => { readonly matches: boolean } | null | undefined;
      }
    }

    const isIosUa = /iPhone|iPad|iPod/i.test(ua);
    const isIpadOsDesktop =
      (platform === "MacIntel" || /Macintosh/i.test(ua)) && maxTouchPoints > 1;
    if (!isIosUa && !isIpadOsDesktop) {
      return false;
    }

    // R5: Strictly require Safari browser token and exclude non-Safari iOS
    // browsers and in-app WebViews.
    if (!/Safari\//i.test(ua) || NON_SAFARI_IOS_UA_PATTERN.test(ua)) {
      return false;
    }

    if (standalone) {
      return false;
    }

    if (matchMediaFn) {
      try {
        if (matchMediaFn("(display-mode: standalone)")?.matches === true) {
          return false;
        }
      } catch {
        // Treat matchMedia error safely as non-standalone.
      }
    }

    return true;
  } catch {
    return false;
  }
}

export interface IosA2hsBannerProps {
  readonly storage: KoeStorage;
  readonly theme: Accessor<ResolvedTheme>;
  readonly eligible: boolean;
}

/**
 * Quiet, dismissible iOS Safari "Add to Home Screen" hint banner.
 * Persists dismissal to `ui:ios_a2hs_dismissed` via `writeJsonSafe` and tolerates
 * storage quota errors without crashing.
 */
export function IosA2hsBanner(props: IosA2hsBannerProps) {
  const { storage, theme, eligible } = props;
  const visible = signal<boolean>(false);
  let active = true;
  let dismissedInSession = false;

  cleanup(() => {
    active = false;
  });

  if (eligible) {
    void storage
      .readJson<unknown>(IOS_A2HS_DISMISSED_STORAGE_KEY)
      .then((saved) => {
        if (!active || dismissedInSession) {
          return;
        }
        const alreadyDismissed =
          typeof saved === "object" &&
          saved !== null &&
          (saved as { dismissed?: unknown }).dismissed === true;
        if (!alreadyDismissed) {
          visible.set(true);
        }
      })
      .catch(() => {
        if (active && !dismissedInSession) {
          visible.set(true);
        }
      });
  }

  const handleDismiss = (): void => {
    dismissedInSession = true;
    visible.set(false);
    void storage
      .writeJsonSafe(IOS_A2HS_DISMISSED_STORAGE_KEY, { dismissed: true })
      .catch(() => undefined);
  };

  return (
    <If when={visible()}>
      <View
        style={{
          paddingHorizontal: theme().spacing[4],
          paddingTop: theme().spacing[3],
        }}
      >
        <View
          testID="ios-a2hs-banner"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: theme().spacing[3],
            paddingHorizontal: theme().spacing[3],
            paddingVertical: theme().spacing[2],
            borderRadius: theme().radius.md,
            backgroundColor: theme().surface.surface,
            borderWidth: 1,
            borderColor: theme().surface.separator,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: theme().surface.text,
              }}
            >
              建议添加到主屏幕
            </Text>
            <Text
              style={{
                fontSize: 11,
                lineHeight: 16,
                color: theme().surface.textSecondary,
              }}
            >
              轻点 Safari「分享 → 添加到主屏幕」，可豁免 Safari 7 天存储清理，让本地离线数据与练习记录更稳妥。
            </Text>
          </View>

          <View
            testID="ios-a2hs-dismiss-btn"
            role="button"
            accessibilityLabel="暂不提示添加到主屏幕"
            onPress={handleDismiss}
            style={{
              height: 30,
              paddingHorizontal: theme().spacing[3],
              borderRadius: theme().radius.sm,
              borderWidth: 1,
              borderColor: theme().surface.borderStrong,
              backgroundColor: theme().surface.bg,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                fontSize: 11,
                fontWeight: 500,
                color: theme().surface.textSecondary,
              }}
            >
              暂不提示
            </Text>
          </View>
        </View>
      </View>
    </If>
  );
}
