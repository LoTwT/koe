import {
  colorScheme,
  computed,
  signal,
  windowSize,
  type Accessor,
  type Signal,
} from "nsh";
import type { Channel } from "../core/sync-types.ts";
import {
  createKoeStorage,
  createNetworkClient,
  createVoicePlayer,
  DEFAULT_APP_SETTINGS,
  KoeNetworkClient,
  KoeStorage,
  STORAGE_BUDGET_BYTES,
  STORAGE_HARD_LIMIT_BYTES,
  STORAGE_WARNING_BYTES,
  validateSyncApiUrl,
  VoicePlayer,
  type AppSettings,
  type StorageUsage,
  type ThemePreference,
} from "../platform/index.ts";
import {
  createSyncClient,
  SyncClient,
  type SyncRunResult,
  type SyncState,
} from "../sync/index.ts";
import {
  applyColorSchemePreference,
  LAYOUT,
  resolveAppearance,
  resolveTheme,
  type ResolvedAppearance,
  type ResolvedTheme,
} from "../theme/index.ts";

const EMPTY_STORAGE_USAGE: StorageUsage = {
  totalBytes: 0,
  keyCount: 0,
  budgetBytes: STORAGE_BUDGET_BYTES,
  warningBytes: STORAGE_WARNING_BYTES,
  hardLimitBytes: STORAGE_HARD_LIMIT_BYTES,
  level: "ok",
  breakdown: {
    cardsBytes: 0,
    outboxBytes: 0,
    metaBytes: 0,
    settingsBytes: 0,
    otherBytes: 0,
  },
};

export interface ShellStoreOptions {
  readonly storage?: KoeStorage;
  readonly networkClient?: KoeNetworkClient;
  readonly voicePlayer?: VoicePlayer;
  readonly syncClient?: SyncClient;
}

export class ShellStore {
  readonly storage: KoeStorage;
  readonly networkClient: KoeNetworkClient;
  readonly voicePlayer: VoicePlayer;
  readonly syncClient: SyncClient;

  readonly activeChannel: Signal<Channel>;
  readonly themePreference: Signal<ThemePreference>;
  readonly drawerOpen: Signal<boolean>;
  readonly syncApiUrl: Signal<string>;
  readonly syncToken: Signal<string>;
  readonly whisperPauseEnabled: Signal<boolean>;
  readonly syncState: Signal<SyncState>;
  readonly storageUsage: Signal<StorageUsage>;
  readonly jaLitCount: Signal<number>;
  readonly enVocabCount: Signal<number>;
  readonly configMessage: Signal<string | null>;
  readonly quotaAlert: Signal<string | null>;
  readonly hydrated: Signal<boolean>;

  readonly appearance: Accessor<ResolvedAppearance>;
  readonly theme: Accessor<ResolvedTheme>;
  readonly isDesktop: Accessor<boolean>;

  private readonly unsubSync: () => void;

  constructor(options: ShellStoreOptions = {}) {
    this.quotaAlert = signal<string | null>(null);
    this.storage =
      options.storage ??
      createKoeStorage({
        onQuotaExceeded: (error) => {
          this.quotaAlert.set(
            `本地存储已达上限，已有数据已保留（${error.code}）`,
          );
        },
      });
    this.networkClient = options.networkClient ?? createNetworkClient();
    this.voicePlayer = options.voicePlayer ?? createVoicePlayer();
    this.syncClient =
      options.syncClient ??
      createSyncClient({
        storage: this.storage,
        networkClient: this.networkClient,
        apiBaseUrl: DEFAULT_APP_SETTINGS.syncApiUrl,
        token: DEFAULT_APP_SETTINGS.syncToken,
      });

    this.activeChannel = signal<Channel>(DEFAULT_APP_SETTINGS.activeChannel);
    this.themePreference = signal<ThemePreference>(
      DEFAULT_APP_SETTINGS.themePreference,
    );
    this.drawerOpen = signal<boolean>(false);
    this.syncApiUrl = signal<string>(DEFAULT_APP_SETTINGS.syncApiUrl);
    this.syncToken = signal<string>(DEFAULT_APP_SETTINGS.syncToken);
    this.whisperPauseEnabled = signal<boolean>(
      DEFAULT_APP_SETTINGS.whisperPauseEnabled,
    );
    this.syncState = signal<SyncState>(this.syncClient.getState());
    this.storageUsage = signal<StorageUsage>(EMPTY_STORAGE_USAGE);
    this.jaLitCount = signal<number>(0);
    this.enVocabCount = signal<number>(0);
    this.configMessage = signal<string | null>(null);
    this.hydrated = signal<boolean>(false);

    this.appearance = computed(() =>
      resolveAppearance(this.themePreference(), colorScheme()),
    );
    this.theme = computed(() =>
      resolveTheme(this.appearance(), this.activeChannel()),
    );
    this.isDesktop = computed(
      () => windowSize().width >= LAYOUT.desktopBreakpoint,
    );

    this.unsubSync = this.syncClient.subscribe((next) => {
      this.syncState.set(next);
    });
  }

  async hydrate(): Promise<void> {
    const settings = await this.storage.readSettings();
    this.activeChannel.set(settings.activeChannel);
    this.themePreference.set(settings.themePreference);
    this.syncApiUrl.set(settings.syncApiUrl);
    this.syncToken.set(settings.syncToken);
    this.whisperPauseEnabled.set(settings.whisperPauseEnabled);

    applyColorSchemePreference(settings.themePreference);
    this.syncClient.configure({
      apiBaseUrl: settings.syncApiUrl,
      token: settings.syncToken,
    });

    await this.syncClient.hydrate();
    await this.refreshMetrics();
    this.hydrated.set(true);
  }

  async refreshMetrics(): Promise<void> {
    let usage: StorageUsage;
    let allSnapshots: Awaited<ReturnType<KoeStorage["getAllSnapshots"]>>;
    try {
      [usage, allSnapshots] = await Promise.all([
        this.storage.estimateUsage(),
        this.storage.getAllSnapshots(),
      ]);
    } catch {
      return;
    }

    this.storageUsage.set(usage);

    let litCount = 0;
    let vocabCount = 0;
    for (const snap of allSnapshots) {
      if (snap.channel === "ja" && snap.state?.status === "lit") {
        litCount += 1;
      } else if (snap.channel === "en" && snap.state && !snap.state.archived) {
        vocabCount += 1;
      }
    }
    this.jaLitCount.set(litCount);
    this.enVocabCount.set(vocabCount);

    if (usage.level === "critical") {
      this.quotaAlert.set("本地存储接近 5 MiB 硬上限，请先同步后再继续写入");
    } else if (usage.level === "warning") {
      this.quotaAlert.set("本地存储已超过 3.5 MiB 告警水位");
    } else if (this.storage.lastQuotaError === null) {
      this.quotaAlert.set(null);
    }
  }

  private currentSettings(): AppSettings {
    return {
      activeChannel: this.activeChannel(),
      themePreference: this.themePreference(),
      syncApiUrl: this.syncApiUrl(),
      syncToken: this.syncToken(),
      whisperPauseEnabled: this.whisperPauseEnabled(),
    };
  }

  private async persistCurrentSettings(): Promise<boolean> {
    const result = await this.storage.writeSettings(this.currentSettings());
    if (!result.ok) {
      this.quotaAlert.set(`设置保存失败，已有数据已保留（${result.code}）`);
      return false;
    }
    await this.refreshMetrics();
    return true;
  }

  async setChannel(channel: Channel): Promise<void> {
    if (this.activeChannel() === channel) {
      return;
    }
    this.activeChannel.set(channel);
    await this.persistCurrentSettings();
  }

  async setThemePreference(preference: ThemePreference): Promise<void> {
    this.themePreference.set(preference);
    applyColorSchemePreference(preference);
    await this.persistCurrentSettings();
  }

  async saveSyncConfig(apiUrl: string, token: string): Promise<boolean> {
    const trimmedUrl = apiUrl.trim();
    const trimmedToken = token.trim();
    const check = validateSyncApiUrl(trimmedUrl, {
      allowLocalDevOrigins: this.networkClient.allowLocalDevOrigins,
    });
    if (!check.ok) {
      this.configMessage.set(
        this.networkClient.allowLocalDevOrigins
          ? "同步节点仅允许 https://koe-api.eruoo.dev 或本地开发地址（http://127.0.0.1:<port> / http://localhost:<port>）"
          : "同步节点仅允许 https://koe-api.eruoo.dev",
      );
      return false;
    }

    const normalizedBase = trimmedUrl
      .replace(/\/+$/, "")
      .replace(/\/sync$/i, "");
    this.syncApiUrl.set(normalizedBase);
    this.syncToken.set(trimmedToken);
    this.syncClient.configure({
      apiBaseUrl: normalizedBase,
      token: trimmedToken,
    });

    const saved = await this.persistCurrentSettings();
    if (saved) {
      this.configMessage.set("同步配置已保存");
    }
    return saved;
  }

  async setWhisperPauseEnabled(enabled: boolean): Promise<void> {
    this.whisperPauseEnabled.set(enabled);
    await this.persistCurrentSettings();
  }

  async triggerSync(): Promise<SyncRunResult> {
    const result = await this.syncClient.syncNow();
    await this.refreshMetrics();
    return result;
  }

  openDrawer(): void {
    this.configMessage.set(null);
    this.drawerOpen.set(true);
    void this.refreshMetrics();
  }

  closeDrawer(): void {
    this.drawerOpen.set(false);
  }

  toggleDrawer(): void {
    if (this.drawerOpen()) {
      this.closeDrawer();
    } else {
      this.openDrawer();
    }
  }

  dispose(): void {
    this.unsubSync();
    this.voicePlayer.dispose();
  }
}

export function createShellStore(
  options: ShellStoreOptions = {},
): ShellStore {
  return new ShellStore(options);
}
