import { cleanup, effect, keymap, signal, View, type Accessor, type JSX } from "nsh";
import {
  createNetworkClient,
  type KoeNetworkClient,
  type KoeStorage,
  type VoicePlayer,
} from "../platform/index.ts";
import type {
  AppShellSlots,
  ChannelSlotContext,
} from "../shell/ChannelWorkspaces.tsx";
import type { SyncClient } from "../sync/index.ts";
import type { ResolvedTheme } from "../theme/index.ts";
import {
  createEnStore,
  EnStore,
  type EnBlindOutcome,
  type EnBlindSegmentRecord,
  type EnStoreState,
  type EnWorkspaceStage,
} from "./en-store.ts";
import { EnBlindView } from "./EnBlindView.tsx";
import { EnHomeView } from "./EnHomeView.tsx";
import {
  EnRevealView,
  type EnRevealShortcutBridge,
} from "./EnRevealView.tsx";
import { EnSidebarExtra } from "./EnSidebarExtra.tsx";
import { EnVaultView } from "./EnVaultView.tsx";
import {
  toBlindSegmentView,
  type EnBlindSegmentView,
  type EnResolvedSegment,
} from "./seed-loader.ts";

export interface EnRevealStepContext {
  readonly store: EnStore;
  readonly segment: EnResolvedSegment;
  readonly record: EnBlindSegmentRecord | null;
  readonly outcome: EnBlindOutcome | null;
  readonly persisted: boolean;
  readonly quotaNotice: string | null;
  readonly theme: Accessor<ResolvedTheme>;
  readonly storage: KoeStorage;
  readonly syncClient: SyncClient;
  readonly voicePlayer: VoicePlayer;
  readonly isDesktop: Accessor<boolean>;
  readonly drawerOpen?: Accessor<boolean>;
  readonly whisperPauseEnabled: Accessor<boolean>;
  readonly onBackToBlind: () => void;
  readonly onBackToQueue: () => void;
  readonly onNextSegment: () => void;
  readonly onOpenVault: () => void;
}

export interface EnWorkspaceOptions {
  /**
   * Optional override slot for Step 2/3 reveal view (used for tests or future extensions).
   * When omitted, `EnRevealView` handles word-synced reveal, gloss collection, and +3s whisper shadowing.
   */
  readonly renderRevealStep?: (ctx: EnRevealStepContext) => JSX.Element;
  readonly drawerOpen?: Accessor<boolean>;
  readonly whisperPauseEnabled?: Accessor<boolean>;
  readonly whisperPauseMs?: number;
  readonly whisperSilentSentenceMs?: number;
  readonly networkClient?: KoeNetworkClient;
  readonly manifestPath?: string;
  readonly store?: EnStore;
}

export interface EnWorkspaceProps {
  readonly context: ChannelSlotContext;
  readonly store: EnStore;
  readonly renderRevealStep?: (ctx: EnRevealStepContext) => JSX.Element;
  readonly drawerOpen?: Accessor<boolean>;
  readonly whisperPauseEnabled?: Accessor<boolean>;
  readonly whisperPauseMs?: number;
  readonly whisperSilentSentenceMs?: number;
  readonly onMount?: () => () => void;
}

interface ManagedStoreEntry {
  readonly store: EnStore;
  readonly ownsStore: boolean;
  activeMounts: number;
}

const defaultStoreByStorage = new WeakMap<KoeStorage, ManagedStoreEntry>();

function getOrCreateManagedEntry(
  registry: WeakMap<KoeStorage, ManagedStoreEntry>,
  ctx: ChannelSlotContext,
  options: EnWorkspaceOptions = {},
): ManagedStoreEntry {
  if (options.store) {
    const existing = registry.get(ctx.storage);
    if (existing && existing.store === options.store) {
      return existing;
    }
    const entry: ManagedStoreEntry = {
      store: options.store,
      ownsStore: false,
      activeMounts: 0,
    };
    registry.set(ctx.storage, entry);
    return entry;
  }

  const existing = registry.get(ctx.storage);
  if (existing) {
    return existing;
  }

  const created = createEnStore({
    storage: ctx.storage,
    voicePlayer: ctx.voicePlayer,
    syncClient: ctx.syncClient,
    networkClient: options.networkClient ?? createNetworkClient(),
    manifestPath: options.manifestPath,
  });
  const entry: ManagedStoreEntry = {
    store: created,
    ownsStore: true,
    activeMounts: 0,
  };
  registry.set(ctx.storage, entry);
  return entry;
}

/**
 * Tracks live EN UI mounts (Workspace + Sidebar) for one managed store entry (R4):
 * - Synchronous mobile <-> desktop resizes unmount and remount within the same
 *   tick, so `activeMounts` stays > 0 by the microtask check and the shared store
 *   is reused uninterrupted without re-hydrating.
 * - Channel switch (EN -> JA) or full shell unmount drops `activeMounts` to 0:
 *   stops ONLY EN-owned playback (never touches JA audio) and disposes store
 *   subscriptions (`VoicePlayer` + `SyncClient`) on final unmount.
 */
function createMountTracker(
  registry: WeakMap<KoeStorage, ManagedStoreEntry>,
  storage: KoeStorage,
  entry: ManagedStoreEntry,
): () => () => void {
  return () => {
    entry.activeMounts += 1;
    return () => {
      entry.activeMounts = Math.max(0, entry.activeMounts - 1);
      void Promise.resolve().then(() => {
        if (entry.activeMounts > 0) {
          return;
        }
        if (entry.ownsStore) {
          if (registry.get(storage) === entry) {
            registry.delete(storage);
          }
          entry.store.dispose();
        } else {
          entry.store.stopOwnedPlayback();
        }
      });
    };
  };
}

export function EnWorkspace(props: EnWorkspaceProps) {
  const {
    context,
    store,
    renderRevealStep,
    drawerOpen,
    whisperPauseMs,
    whisperSilentSentenceMs,
    onMount,
  } = props;
  const whisperPauseEnabled: Accessor<boolean> =
    props.whisperPauseEnabled ?? (() => true);
  const initialState = store.getState();
  const state = signal<EnStoreState>(initialState);
  const stage = signal<EnWorkspaceStage>(initialState.stage);
  const selectedId = signal<string>(initialState.selectedSegmentId);
  const releaseMount = onMount?.();
  let revealShortcutBridge: EnRevealShortcutBridge | null = null;

  const unsub = store.subscribe((next) => {
    state.set(next);
    if (next.stage !== stage()) {
      stage.set(next.stage);
    }
    if (next.selectedSegmentId !== selectedId()) {
      selectedId.set(next.selectedSegmentId);
    }
  });
  // R2 / R4 / PR-C4: Hydrate once on cold start, then silently sync configured
  // remote CDN manifest in background without ever emitting unhandled rejections.
  void store
    .ensureHydrated()
    .then(() => {
      if (store.hasConfiguredRemoteManifest()) {
        return store.ensureRemoteSeedPackSynced();
      }
      return false;
    })
    .catch(() => undefined);

  // Desktop-EN keyboard shortcuts strictly scoped to active desktop EN workspace.
  // Automatically unbound when settings drawer is open, viewport < 900px,
  // channel switches away from EN (unmount), or while editing any text input.
  effect(() => {
    if (!context.isDesktop() || drawerOpen?.()) {
      return;
    }

    let unbind: (() => void) | null = null;
    try {
      unbind = keymap.bind(
        {
          space: () => {
            const s = store.getState();
            if (s.stage === "blind") {
              void store.togglePlayPause();
            } else if (s.stage === "reveal_ready") {
              if (revealShortcutBridge) {
                revealShortcutBridge.onSpace();
              } else {
                void store.togglePlayPause();
              }
            }
          },
          r: () => {
            const s = store.getState();
            if (s.stage === "blind") {
              store.rewind3Seconds();
            } else if (s.stage === "reveal_ready") {
              if (revealShortcutBridge) {
                revealShortcutBridge.onRewind();
              } else {
                store.rewind3Seconds();
              }
            }
          },
          s: () => {
            const currentStage = store.getState().stage;
            if (currentStage === "blind" || currentStage === "reveal_ready") {
              store.togglePlaybackRate();
            }
          },
          w: () => {
            if (
              store.getState().stage === "reveal_ready" &&
              whisperPauseEnabled()
            ) {
              revealShortcutBridge?.onToggleWhisper();
            }
          },
        },
        {
          when: "notEditing",
          overFocused: "pointer",
        },
      );
    } catch {
      // Ignore if rendered outside a keymap-capable window host.
      unbind = null;
    }

    return () => {
      if (unbind) {
        try {
          unbind();
        } catch {
          // Idempotent cleanup.
        }
      }
    };
  });

  cleanup(() => {
    revealShortcutBridge = null;
    unsub();
    releaseMount?.();
  });

  const selectedSegment = (): EnResolvedSegment | null => {
    const s = state();
    return (
      s.segments.find((seg) => seg.id === s.selectedSegmentId) ??
      s.segments[0] ??
      null
    );
  };

  const blindSegmentView = (): EnBlindSegmentView | null => {
    const seg = selectedSegment();
    return seg ? toBlindSegmentView(seg) : null;
  };

  const renderStage = (): JSX.Element | null => {
    const currentStage = stage();
    if (currentStage === "home") {
      return (
        <EnHomeView
          store={store}
          state={state}
          theme={context.theme}
          isDesktop={context.isDesktop}
        />
      );
    }

    if (currentStage === "blind") {
      return (
        <EnBlindView
          store={store}
          state={state}
          segment={blindSegmentView}
          theme={context.theme}
          isDesktop={context.isDesktop}
        />
      );
    }

    if (currentStage === "vault") {
      return (
        <EnVaultView
          store={store}
          state={state}
          theme={context.theme}
          isDesktop={context.isDesktop}
        />
      );
    }

    // Track segment switches while staying in reveal_ready without re-mounting on unrelated state ticks.
    const activeId = selectedId();
    const snap = store.getState();
    const seg =
      snap.segments.find((item) => item.id === activeId) ??
      snap.segments[0] ??
      null;
    if (!seg) {
      return (
        <EnHomeView
          store={store}
          state={state}
          theme={context.theme}
          isDesktop={context.isDesktop}
        />
      );
    }

    const record = snap.progressRecords[seg.id] ?? null;
    const outcome =
      snap.lastBlindOutcome?.segmentId === seg.id
        ? snap.lastBlindOutcome
        : null;
    const persisted = outcome ? outcome.persisted : record !== null;

    const revealCtx: EnRevealStepContext = {
      store,
      segment: seg,
      record,
      outcome,
      persisted,
      quotaNotice: snap.quotaNotice,
      theme: context.theme,
      storage: context.storage,
      syncClient: context.syncClient,
      voicePlayer: context.voicePlayer,
      isDesktop: context.isDesktop,
      drawerOpen,
      whisperPauseEnabled,
      onBackToBlind: () => store.reenterBlindStep(),
      onBackToQueue: () => store.returnToHome(),
      onNextSegment: () => store.goToNextSegment(),
      onOpenVault: () => store.openVault(),
    };

    if (renderRevealStep) {
      return renderRevealStep(revealCtx);
    }

    return (
      <EnRevealView
        store={store}
        state={state}
        segment={seg}
        record={record}
        outcome={outcome}
        persisted={persisted}
        quotaNotice={snap.quotaNotice}
        theme={context.theme}
        isDesktop={context.isDesktop}
        whisperPauseEnabled={whisperPauseEnabled}
        onBackToBlind={revealCtx.onBackToBlind}
        onBackToQueue={revealCtx.onBackToQueue}
        onNextSegment={revealCtx.onNextSegment}
        onOpenVault={revealCtx.onOpenVault}
        registerShortcutBridge={(bridge) => {
          revealShortcutBridge = bridge;
        }}
        whisperPauseMs={whisperPauseMs}
        whisperSilentSentenceMs={whisperSilentSentenceMs}
      />
    );
  };

  return (
    <View testID="en-workspace" style={{ flex: 1 }}>
      {() => renderStage()}
    </View>
  );
}

/**
 * Renders the EN channel workspace for `AppShellSlots.renderEnWorkspace`.
 */
export function renderEnWorkspace(
  ctx: ChannelSlotContext,
  options: EnWorkspaceOptions = {},
): JSX.Element {
  const entry = getOrCreateManagedEntry(defaultStoreByStorage, ctx, options);
  return (
    <EnWorkspace
      context={ctx}
      store={entry.store}
      renderRevealStep={options.renderRevealStep}
      drawerOpen={options.drawerOpen}
      whisperPauseEnabled={options.whisperPauseEnabled}
      whisperPauseMs={options.whisperPauseMs}
      whisperSilentSentenceMs={options.whisperSilentSentenceMs}
      onMount={createMountTracker(defaultStoreByStorage, ctx.storage, entry)}
    />
  );
}

/**
 * Renders the EN desktop sidebar extra block for `AppShellSlots.renderEnSidebarExtra`.
 */
export function renderEnSidebarExtra(
  ctx: ChannelSlotContext,
  options: EnWorkspaceOptions = {},
): JSX.Element {
  const entry = getOrCreateManagedEntry(defaultStoreByStorage, ctx, options);
  return (
    <EnSidebarExtra
      store={entry.store}
      theme={ctx.theme}
      onMount={createMountTracker(defaultStoreByStorage, ctx.storage, entry)}
    />
  );
}

/**
 * Creates a coordinated pair of EN `AppShellSlots` (`renderEnWorkspace` +
 * `renderEnSidebarExtra`) that share one `EnStore` per `KoeStorage` instance.
 */
export function createEnShellSlots(
  options: EnWorkspaceOptions = {},
): Pick<AppShellSlots, "renderEnWorkspace" | "renderEnSidebarExtra"> {
  const registry = new WeakMap<KoeStorage, ManagedStoreEntry>();
  return {
    renderEnWorkspace: (ctx) => {
      const entry = getOrCreateManagedEntry(registry, ctx, options);
      return (
        <EnWorkspace
          context={ctx}
          store={entry.store}
          renderRevealStep={options.renderRevealStep}
          drawerOpen={options.drawerOpen}
          whisperPauseEnabled={options.whisperPauseEnabled}
          whisperPauseMs={options.whisperPauseMs}
          whisperSilentSentenceMs={options.whisperSilentSentenceMs}
          onMount={createMountTracker(registry, ctx.storage, entry)}
        />
      );
    },
    renderEnSidebarExtra: (ctx) => {
      const entry = getOrCreateManagedEntry(registry, ctx, options);
      return (
        <EnSidebarExtra
          store={entry.store}
          theme={ctx.theme}
          onMount={createMountTracker(registry, ctx.storage, entry)}
        />
      );
    },
  };
}
