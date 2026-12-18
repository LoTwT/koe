import { cleanup, signal, View, type Accessor, type JSX } from "nsh";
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
  type EnBlindSegmentRecord,
  type EnStoreState,
  type EnWorkspaceStage,
} from "./en-store.ts";
import { EnBlindView } from "./EnBlindView.tsx";
import { EnHomeView } from "./EnHomeView.tsx";
import { EnRevealPlaceholder } from "./EnRevealPlaceholder.tsx";
import { EnSidebarExtra } from "./EnSidebarExtra.tsx";
import {
  toBlindSegmentView,
  type EnBlindSegmentView,
  type EnResolvedSegment,
} from "./seed-loader.ts";

export interface EnRevealStepContext {
  readonly segment: EnResolvedSegment;
  readonly record: EnBlindSegmentRecord | null;
  readonly theme: Accessor<ResolvedTheme>;
  readonly storage: KoeStorage;
  readonly syncClient: SyncClient;
  readonly voicePlayer: VoicePlayer;
  readonly isDesktop: Accessor<boolean>;
  readonly onBackToBlind: () => void;
  readonly onBackToQueue: () => void;
  readonly onNextSegment: () => void;
}

export interface EnWorkspaceOptions {
  /**
   * Extension point for PR-8 (`M3-en-reveal`) to mount word-synced reveal,
   * contextual vocabulary saving, and +3s whisper shadowing.
   */
  readonly renderRevealStep?: (ctx: EnRevealStepContext) => JSX.Element;
  readonly networkClient?: KoeNetworkClient;
  readonly manifestPath?: string;
  readonly store?: EnStore;
}

export interface EnWorkspaceProps {
  readonly context: ChannelSlotContext;
  readonly store: EnStore;
  readonly renderRevealStep?: (ctx: EnRevealStepContext) => JSX.Element;
}

const defaultStoreByStorage = new WeakMap<KoeStorage, EnStore>();
const activeWorkspaceMounts = new WeakMap<EnStore, number>();

function getOrCreateStoreForRegistry(
  registry: WeakMap<KoeStorage, EnStore>,
  ctx: ChannelSlotContext,
  options: EnWorkspaceOptions = {},
): EnStore {
  if (options.store) {
    return options.store;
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
  registry.set(ctx.storage, created);
  return created;
}

export function EnWorkspace(props: EnWorkspaceProps) {
  const { context, store, renderRevealStep } = props;
  const initialState = store.getState();
  const state = signal<EnStoreState>(initialState);
  const stage = signal<EnWorkspaceStage>(initialState.stage);
  const selectedId = signal<string>(initialState.selectedSegmentId);

  const currentMounts = activeWorkspaceMounts.get(store) ?? 0;
  activeWorkspaceMounts.set(store, currentMounts + 1);

  const unsub = store.subscribe((next) => {
    state.set(next);
    if (next.stage !== stage()) {
      stage.set(next.stage);
    }
    if (next.selectedSegmentId !== selectedId()) {
      selectedId.set(next.selectedSegmentId);
    }
  });
  void store.hydrate();

  cleanup(() => {
    unsub();
    const remaining = Math.max(0, (activeWorkspaceMounts.get(store) ?? 1) - 1);
    activeWorkspaceMounts.set(store, remaining);
    // Pause playback if workspace left the tree (e.g. EN -> JA switch), while
    // preserving uninterrupted playback across synchronous mobile <-> desktop resizes.
    void Promise.resolve().then(() => {
      if ((activeWorkspaceMounts.get(store) ?? 0) === 0) {
        store.pausePlayback();
      }
    });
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
    const revealCtx: EnRevealStepContext = {
      segment: seg,
      record,
      theme: context.theme,
      storage: context.storage,
      syncClient: context.syncClient,
      voicePlayer: context.voicePlayer,
      isDesktop: context.isDesktop,
      onBackToBlind: () => store.reenterBlindStep(),
      onBackToQueue: () => store.returnToHome(),
      onNextSegment: () => store.goToNextSegment(),
    };

    if (renderRevealStep) {
      return renderRevealStep(revealCtx);
    }

    return (
      <EnRevealPlaceholder
        segment={seg}
        record={record}
        theme={context.theme}
        isDesktop={context.isDesktop}
        onBackToBlind={revealCtx.onBackToBlind}
        onBackToQueue={revealCtx.onBackToQueue}
        onNextSegment={revealCtx.onNextSegment}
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
  const store = getOrCreateStoreForRegistry(defaultStoreByStorage, ctx, options);
  return (
    <EnWorkspace
      context={ctx}
      store={store}
      renderRevealStep={options.renderRevealStep}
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
  const store = getOrCreateStoreForRegistry(defaultStoreByStorage, ctx, options);
  return <EnSidebarExtra store={store} theme={ctx.theme} />;
}

/**
 * Creates a coordinated pair of EN `AppShellSlots` (`renderEnWorkspace` +
 * `renderEnSidebarExtra`) that share one `EnStore` per `KoeStorage` instance.
 */
export function createEnShellSlots(
  options: EnWorkspaceOptions = {},
): Pick<AppShellSlots, "renderEnWorkspace" | "renderEnSidebarExtra"> {
  const registry = new WeakMap<KoeStorage, EnStore>();
  return {
    renderEnWorkspace: (ctx) => {
      const store = getOrCreateStoreForRegistry(registry, ctx, options);
      return (
        <EnWorkspace
          context={ctx}
          store={store}
          renderRevealStep={options.renderRevealStep}
        />
      );
    },
    renderEnSidebarExtra: (ctx) => {
      const store = getOrCreateStoreForRegistry(registry, ctx, options);
      return <EnSidebarExtra store={store} theme={ctx.theme} />;
    },
  };
}
