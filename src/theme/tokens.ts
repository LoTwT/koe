import { setColorScheme } from "nsh";
import type { Channel } from "../core/sync-types.ts";
import type { ThemePreference } from "../platform/storage.ts";

export type ResolvedAppearance = "light" | "dark";

export interface SurfaceTokens {
  readonly bg: string;
  readonly panel: string;
  readonly surface: string;
  readonly fill: string;
  readonly fillStrong: string;
  readonly separator: string;
  readonly borderStrong: string;
  readonly text: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly backdrop: string;
}

export interface ChannelAccentTokens {
  readonly accent: string;
  readonly accentFill: string;
  readonly accentHover: string;
  readonly accentOn: string;
  readonly accentSoft: string;
  readonly accentBorder: string;
}

export interface SemanticTokens {
  readonly learning: string;
  readonly learningSoft: string;
  readonly learningBorder: string;
  readonly sync: string;
  readonly syncOffline: string;
  readonly syncError: string;
  readonly warn: string;
}

export interface AppearancePalette {
  readonly appearance: ResolvedAppearance;
  readonly label: string;
  readonly surface: SurfaceTokens;
  readonly channels: Readonly<Record<Channel, ChannelAccentTokens>>;
  readonly semantic: SemanticTokens;
}

/**
 * 4px base spacing grid aligned with `@ayingott/theme`.
 */
export const SPACING = {
  0: 0,
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
  10: 40,
  12: 48,
} as const;

/**
 * Nested corner radii aligned with Paper & Ink (`tokens.css`).
 */
export const RADIUS = {
  none: 0,
  xs: 2,
  sm: 6,
  md: 8,
  lg: 12,
  xl: 16,
  full: 9999,
} as const;

/**
 * Responsive shell geometry constants.
 */
export const LAYOUT = {
  desktopBreakpoint: 900,
  sidebarWidth: 248,
  topBarHeight: 44,
  syncDotSize: 7,
  minTouchTarget: 36,
} as const;

export const PAPER_LIGHT_PALETTE: AppearancePalette = {
  appearance: "light",
  label: "Paper",
  surface: {
    bg: "#F8F8F7",
    panel: "#F3F2F1",
    surface: "#FDFCFB",
    fill: "#EEEEED",
    fillStrong: "#E2E1E0",
    separator: "rgba(22, 22, 21, 0.10)",
    borderStrong: "rgba(22, 22, 21, 0.16)",
    text: "#161615",
    textSecondary: "#4E4D4B",
    textMuted: "#646361",
    backdrop: "rgba(22, 22, 21, 0.24)",
  },
  channels: {
    ja: {
      accent: "#66569D",
      accentFill: "#C7B6F5",
      accentHover: "#AFA1E8",
      accentOn: "#3D345D",
      accentSoft: "#EEE8FF",
      accentBorder: "#DED4FF",
    },
    en: {
      accent: "#1D6F55",
      accentFill: "#84DFBD",
      accentHover: "#4FC79B",
      accentOn: "#18493B",
      accentSoft: "#D9F7EA",
      accentBorder: "#B7EED8",
    },
  },
  semantic: {
    learning: "#944B0F",
    learningSoft: "#FFEDBD",
    learningBorder: "#FFDC7A",
    sync: "#16764F",
    syncOffline: "#81807E",
    syncError: "#A76107",
    warn: "#A76107",
  },
};

export const INK_DARK_PALETTE: AppearancePalette = {
  appearance: "dark",
  label: "Ink",
  surface: {
    bg: "#131318",
    panel: "#1A191F",
    surface: "#222127",
    fill: "#2B2A30",
    fillStrong: "#36363D",
    separator: "rgba(232, 231, 236, 0.10)",
    borderStrong: "rgba(232, 231, 236, 0.16)",
    text: "#E8E7EC",
    textSecondary: "#CACAD0",
    textMuted: "#A4A3AC",
    backdrop: "rgba(0, 0, 0, 0.56)",
  },
  channels: {
    ja: {
      accent: "#C7B6F5",
      accentFill: "#66569D",
      accentHover: "#51457C",
      accentOn: "#FFFFFF",
      accentSoft: "#2C2644",
      accentBorder: "#51457C",
    },
    en: {
      accent: "#84DFBD",
      accentFill: "#1D6F55",
      accentHover: "#1B5846",
      accentOn: "#FFFFFF",
      accentSoft: "#103328",
      accentBorder: "#1B5846",
    },
  },
  semantic: {
    learning: "#FFC94A",
    learningSoft: "#3A230D",
    learningBorder: "#793D12",
    sync: "#84DFBD",
    syncOffline: "#A4A3AC",
    syncError: "#FFDC7A",
    warn: "#FFDC7A",
  },
};

export const PALETTES: Readonly<Record<ResolvedAppearance, AppearancePalette>> =
  {
    light: PAPER_LIGHT_PALETTE,
    dark: INK_DARK_PALETTE,
  };

export interface ResolvedTheme {
  readonly appearance: ResolvedAppearance;
  readonly appearanceLabel: string;
  readonly activeChannel: Channel;
  readonly surface: SurfaceTokens;
  readonly channel: ChannelAccentTokens;
  readonly channels: Readonly<Record<Channel, ChannelAccentTokens>>;
  readonly semantic: SemanticTokens;
  readonly spacing: typeof SPACING;
  readonly radius: typeof RADIUS;
  readonly layout: typeof LAYOUT;
}

/**
 * Resolves the active appearance from Q1 preference (`system` | `light` | `dark`)
 * and the current system color scheme.
 */
export function resolveAppearance(
  preference: ThemePreference,
  systemScheme: ResolvedAppearance,
): ResolvedAppearance {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  return systemScheme;
}

/**
 * Resolves the full A1 theme tokens strictly scoped to `activeChannel`.
 */
export function resolveTheme(
  appearance: ResolvedAppearance,
  activeChannel: Channel,
): ResolvedTheme {
  const palette = PALETTES[appearance];
  return {
    appearance,
    appearanceLabel: palette.label,
    activeChannel,
    surface: palette.surface,
    channel: palette.channels[activeChannel],
    channels: palette.channels,
    semantic: palette.semantic,
    spacing: SPACING,
    radius: RADIUS,
    layout: LAYOUT,
  };
}

/**
 * Applies the user's Q1 theme preference to the NSH runtime so `colorScheme()`
 * and native platform controls stay synchronized.
 */
export function applyColorSchemePreference(preference: ThemePreference): void {
  try {
    setColorScheme(preference);
  } catch {
    // Ignore outside a mounted UI surface (e.g., pure unit tests).
  }
}
