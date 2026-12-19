import {
  batch,
  computed,
  signal,
  type Accessor,
  type Signal,
} from "nsh";
import {
  applyJaKanaEvent,
  createInitialJaKanaState,
  replayJaKanaEvents,
} from "../core/ja-leitner.ts";
import {
  normalizeReviewEvents,
  type JaKanaEvent,
  type JaKanaListenEvent,
  type JaKanaQuizEvent,
  type JaKanaSnapshot,
  type JaKanaState,
  type ReviewEvent,
} from "../core/sync-types.ts";
import {
  createReviewEventFactory,
  getOrCreateDeviceId,
  type KoeStorage,
  type ReviewEventInput,
  type VoicePlayer,
} from "../platform/index.ts";
import type { SyncClient, SyncState } from "../sync/index.ts";
import {
  JaAudioService,
  type JaAudioAssetMap,
  type JaAudioAssetResolver,
  type JaAudioPlayResult,
  type JaClipPlayOptions,
  type JaClipPlayer,
} from "./ja-audio.ts";
import {
  JA_GROUP_LABELS,
  advanceQuizSession,
  collectLitKanaIds,
  createQuizRound,
  deriveClearedRowsFromState,
  getFirstUnclearedRow,
  isAllRowsCleared,
  isJaKanaGroup,
  submitQuizAnswer,
  type JaQuizMode,
  type JaQuizSessionState,
} from "./ja-quiz.ts";
import {
  JA_KANA_BY_ID,
  JA_KANA_GROUPS,
  JA_SEION_KANA,
  getUnlockedWords,
  type JaBeginnerWord,
  type JaKanaEntry,
  type JaKanaGroup,
} from "./kana-manifest.ts";

export const JA_ROW_PROGRESS_STORAGE_KEY = "ja:row_progress" as const;
export const JA_ROW_PROGRESS_SCHEMA_VERSION = 1 as const;

export type JaMobileView = "chart" | "quiz" | "complete";

export type JaPlaybackState =
  | "idle"
  | "playing"
  | "muted"
  | "missing_asset"
  | "error";

export interface PersistedJaRowProgress {
  readonly schemaVersion: 1;
  readonly clearedRows: readonly JaKanaGroup[];
  readonly preferredMode: JaQuizMode;
  readonly selectedRowGroup?: JaKanaGroup;
}

export interface JaStoreOptions {
  readonly storage: KoeStorage;
  readonly syncClient: SyncClient;
  readonly voicePlayer: VoicePlayer;
  readonly assets?:
    | JaAudioAssetMap
    | ReadonlyMap<string, string>
    | JaAudioAssetResolver;
  readonly now?: () => number;
  readonly rng?: () => number;
}

export interface StartQuizRoundOptions {
  readonly mode?: JaQuizMode;
  readonly rowGroup?: JaKanaGroup;
  readonly navigate?: boolean;
  readonly autoPlay?: boolean;
  readonly targets?: readonly JaKanaEntry[];
}

export interface SetQuizModeOptions {
  readonly startRound?: boolean;
  readonly navigate?: boolean;
  readonly autoPlay?: boolean;
}

export interface RecordJaEventResult {
  readonly ok: boolean;
  readonly event?: JaKanaEvent;
  readonly errorCode?: string;
}

interface ParsedRowProgress {
  readonly clearedRows: readonly JaKanaGroup[];
  readonly preferredMode: JaQuizMode | null;
  readonly selectedRowGroup: JaKanaGroup | null;
}

function parsePersistedRowProgress(raw: string | null): ParsedRowProgress | null {
  if (raw === null || raw.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (
    rec.schemaVersion !== undefined &&
    rec.schemaVersion !== JA_ROW_PROGRESS_SCHEMA_VERSION
  ) {
    return null;
  }

  const seen = new Set<JaKanaGroup>();
  if (Array.isArray(rec.clearedRows)) {
    for (const item of rec.clearedRows) {
      if (isJaKanaGroup(item)) {
        seen.add(item);
      }
    }
  }
  const clearedRows = JA_KANA_GROUPS.filter((group) => seen.has(group));

  const preferredMode: JaQuizMode | null =
    rec.preferredMode === "random" || rec.preferredMode === "row"
      ? rec.preferredMode
      : null;

  const selectedRowGroup: JaKanaGroup | null = isJaKanaGroup(
    rec.selectedRowGroup,
  )
    ? rec.selectedRowGroup
    : null;

  return {
    clearedRows,
    preferredMode,
    selectedRowGroup,
  };
}

/**
 * Adapts the platform `VoicePlayer` to `JaAudioService`'s `JaClipPlayer` contract.
 *
 * Uses `restart: true` so repeated clicks / `Space` replays always restart cleanly
 * while `VoicePlayer` strictly disposes any superseded `AudioPlayer` instance.
 * `dispose()` only stops active playback and never disposes the shell-owned `VoicePlayer`.
 */
export function createVoicePlayerClipAdapter(
  voicePlayer: VoicePlayer,
): JaClipPlayer {
  return {
    async play(src: string, options?: JaClipPlayOptions): Promise<void> {
      await voicePlayer.play(src, {
        loop: false,
        restart: true,
        ...(options?.volume !== undefined ? { volume: options.volume } : {}),
        ...(options?.rate !== undefined ? { rate: options.rate } : {}),
      });
    },
    stop(): void {
      voicePlayer.stop();
    },
    dispose(): void {
      voicePlayer.stop();
    },
    getActiveSrc(): string | null {
      const state = voicePlayer.state;
      if (state === "playing" || state === "loading") {
        return voicePlayer.src;
      }
      return null;
    },
  };
}

/**
 * Projects live 46-kana learning states by layering pending `ja_kana` Outbox events
 * (sorted deterministically by `(occurred_at ASC, event_id ASC)`) on top of
 * server-authoritative `cards:xx` snapshots without mutating persisted snapshots.
 */
export function projectJaKanaStates(
  authoritativeSnapshots: ReadonlyMap<string, JaKanaSnapshot>,
  outboxEvents: readonly ReviewEvent[],
): Map<string, JaKanaState> {
  const jaEvents: JaKanaEvent[] = [];
  for (const event of outboxEvents) {
    if (event.channel === "ja" && event.entity_type === "ja_kana") {
      jaEvents.push(event);
    }
  }

  const ordered = jaEvents.length > 0 ? normalizeReviewEvents(jaEvents) : [];
  const pendingByEntity = new Map<string, JaKanaEvent[]>();
  for (const event of ordered) {
    const list = pendingByEntity.get(event.entity_id);
    if (list) {
      list.push(event);
    } else {
      pendingByEntity.set(event.entity_id, [event]);
    }
  }

  const projected = new Map<string, JaKanaState>();
  for (const entry of JA_SEION_KANA) {
    const baseSnap = authoritativeSnapshots.get(entry.id) ?? null;
    const pending = pendingByEntity.get(entry.id);

    if (!pending || pending.length === 0) {
      projected.set(
        entry.id,
        baseSnap ? baseSnap.state : createInitialJaKanaState(),
      );
      continue;
    }

    if (baseSnap === null) {
      projected.set(
        entry.id,
        replayJaKanaEvents(entry.id, pending, 0).state,
      );
      continue;
    }

    let nextState = baseSnap.state;
    for (const event of pending) {
      nextState = applyJaKanaEvent(nextState, event);
    }
    projected.set(entry.id, nextState);
  }

  return projected;
}

function filterJaOutboxEvents(events: readonly ReviewEvent[]): JaKanaEvent[] {
  const result: JaKanaEvent[] = [];
  for (const event of events) {
    if (event.channel === "ja" && event.entity_type === "ja_kana") {
      result.push(event);
    }
  }
  return result;
}

export class JaStore {
  readonly storage: KoeStorage;
  readonly syncClient: SyncClient;
  readonly voicePlayer: VoicePlayer;
  readonly audio: JaAudioService;

  readonly authoritativeSnapshotsById: Signal<
    ReadonlyMap<string, JaKanaSnapshot>
  >;
  readonly pendingOutboxEvents: Signal<readonly JaKanaEvent[]>;
  readonly persistedClearedRows: Signal<ReadonlySet<JaKanaGroup>>;
  readonly preferredQuizMode: Signal<JaQuizMode>;
  readonly selectedReviewRow: Signal<JaKanaGroup | null>;
  readonly selectedKanaId: Signal<string>;
  readonly selectedWordId: Signal<string | null>;
  readonly hintMode: Signal<boolean>;
  readonly mobileView: Signal<JaMobileView>;
  readonly quizSession: Signal<JaQuizSessionState | null>;
  readonly lastAudioResult: Signal<JaAudioPlayResult | null>;
  readonly playbackState: Signal<JaPlaybackState>;
  readonly activeAudioItemId: Signal<string | null>;
  readonly chartStorageNotice: Signal<string | null>;
  readonly failedAnswerKeys: Signal<ReadonlySet<string>>;
  readonly roundSaveFailureCount: Signal<number>;
  readonly roundLastSaveErrorCode: Signal<string | null>;
  readonly hydrated: Signal<boolean>;

  readonly storageNotice: Accessor<string | null>;
  readonly quizSaveFailureNotice: Accessor<string | null>;
  readonly currentAnswerSaveFailed: Accessor<boolean>;
  readonly kanaStateById: Accessor<ReadonlyMap<string, JaKanaState>>;
  readonly litKanaIds: Accessor<readonly string[]>;
  readonly litCount: Accessor<number>;
  readonly learningCount: Accessor<number>;
  readonly newCount: Accessor<number>;
  readonly unlockedWords: Accessor<readonly JaBeginnerWord[]>;
  readonly selectedKana: Accessor<JaKanaEntry>;
  readonly selectedKanaState: Accessor<JaKanaState>;
  readonly clearedRows: Accessor<ReadonlySet<JaKanaGroup>>;
  readonly clearedRowCount: Accessor<number>;
  readonly allRowsCleared: Accessor<boolean>;
  readonly nextUnclearedRow: Accessor<JaKanaGroup | null>;
  readonly quizMode: Accessor<JaQuizMode>;
  readonly activeRowGroup: Accessor<JaKanaGroup>;
  readonly focusGroupLabel: Accessor<string>;

  private readonly nowFn: () => number;
  private readonly rngFn: () => number;
  private readonly unsubSync: () => void;
  private readonly unsubAudioEnd: () => void;
  private readonly unsubAudioError: () => void;
  private readonly unsubAudioState: () => void;

  private eventFactoryPromise: Promise<
    (input: ReviewEventInput) => JaKanaEvent
  > | null = null;
  private initialHydratePromise: Promise<void> | null = null;
  private writeQueueTail: Promise<void> = Promise.resolve();
  private roundCounter = 0;
  private audioOpSeq = 0;
  private navigationEpoch = 0;
  private activeSettlingEpoch: number | null = null;
  private hintUsedForCurrentQuestion = false;
  private sawSyncing = false;
  private rowProgressHydrated = false;
  private lastObservedSyncKey: string;
  private disposed = false;

  constructor(options: JaStoreOptions) {
    this.storage = options.storage;
    this.syncClient = options.syncClient;
    this.voicePlayer = options.voicePlayer;
    this.nowFn = options.now ?? (() => Date.now());
    this.rngFn = options.rng ?? (() => Math.random());

    this.audio = new JaAudioService({
      player: createVoicePlayerClipAdapter(this.voicePlayer),
      assets: options.assets,
    });

    this.authoritativeSnapshotsById = signal<
      ReadonlyMap<string, JaKanaSnapshot>
    >(new Map());
    this.pendingOutboxEvents = signal<readonly JaKanaEvent[]>([]);
    this.persistedClearedRows = signal<ReadonlySet<JaKanaGroup>>(new Set());
    this.preferredQuizMode = signal<JaQuizMode>("row");
    this.selectedReviewRow = signal<JaKanaGroup | null>(null);
    this.selectedKanaId = signal<string>(JA_SEION_KANA[0].id);
    this.selectedWordId = signal<string | null>(null);
    this.hintMode = signal<boolean>(false);
    this.mobileView = signal<JaMobileView>("chart");
    this.quizSession = signal<JaQuizSessionState | null>(null);
    this.lastAudioResult = signal<JaAudioPlayResult | null>(null);
    this.playbackState = signal<JaPlaybackState>("idle");
    this.activeAudioItemId = signal<string | null>(null);
    this.chartStorageNotice = signal<string | null>(null);
    this.failedAnswerKeys = signal<ReadonlySet<string>>(new Set());
    this.roundSaveFailureCount = signal<number>(0);
    this.roundLastSaveErrorCode = signal<string | null>(null);
    this.hydrated = signal<boolean>(false);

    this.quizSaveFailureNotice = computed(() => {
      const count = this.roundSaveFailureCount();
      if (count <= 0) {
        return null;
      }
      const code = this.roundLastSaveErrorCode() ?? "STORAGE_ERROR";
      return `本局有 ${count} 条答题记录未能保存（${code}），已保留此前进度`;
    });

    this.storageNotice = computed(
      () => this.quizSaveFailureNotice() ?? this.chartStorageNotice(),
    );

    this.currentAnswerSaveFailed = computed(() => {
      const session = this.quizSession();
      if (
        !session ||
        session.phase !== "question" ||
        session.currentAnswer === null
      ) {
        return false;
      }
      const question = session.questions[session.currentIndex];
      if (!question) {
        return false;
      }
      return this.failedAnswerKeys().has(
        quizAnswerKey(session.roundId, question.id),
      );
    });

    this.kanaStateById = computed(() =>
      projectJaKanaStates(
        this.authoritativeSnapshotsById(),
        this.pendingOutboxEvents(),
      ),
    );

    this.litKanaIds = computed(() => collectLitKanaIds(this.kanaStateById()));

    this.litCount = computed(() => this.litKanaIds().length);

    this.learningCount = computed(() => {
      let count = 0;
      const states = this.kanaStateById();
      for (const entry of JA_SEION_KANA) {
        if (states.get(entry.id)?.status === "learning") {
          count += 1;
        }
      }
      return count;
    });

    this.newCount = computed(
      () => JA_SEION_KANA.length - this.litCount() - this.learningCount(),
    );

    this.unlockedWords = computed(() => getUnlockedWords(this.litKanaIds()));

    this.selectedKana = computed(() => {
      const id = this.selectedKanaId();
      return JA_KANA_BY_ID.get(id) ?? JA_SEION_KANA[0];
    });

    this.selectedKanaState = computed(() => {
      const entry = this.selectedKana();
      return this.kanaStateById().get(entry.id) ?? createInitialJaKanaState();
    });

    this.clearedRows = computed<ReadonlySet<JaKanaGroup>>(() => {
      const merged = new Set<JaKanaGroup>(this.persistedClearedRows());
      for (const group of deriveClearedRowsFromState(this.kanaStateById())) {
        merged.add(group);
      }
      return merged;
    });

    this.clearedRowCount = computed(() => this.clearedRows().size);

    this.allRowsCleared = computed(() => isAllRowsCleared(this.clearedRows()));

    this.nextUnclearedRow = computed(() =>
      getFirstUnclearedRow(this.clearedRows()),
    );

    this.quizMode = computed<JaQuizMode>(() =>
      this.allRowsCleared() ? this.preferredQuizMode() : "row",
    );

    this.activeRowGroup = computed<JaKanaGroup>(() => {
      const session = this.quizSession();
      if (session && session.mode === "row" && session.rowGroup !== null) {
        if (
          session.phase === "question" ||
          (session.phase === "complete" &&
            session.summary !== null &&
            !session.summary.perfectRound &&
            !this.clearedRows().has(session.rowGroup))
        ) {
          return session.rowGroup;
        }
      }
      if (this.allRowsCleared()) {
        return this.selectedReviewRow() ?? JA_KANA_GROUPS[0];
      }
      return this.nextUnclearedRow() ?? JA_KANA_GROUPS[0];
    });

    this.focusGroupLabel = computed(() => {
      const session = this.quizSession();
      if (session && session.phase === "question") {
        return session.focusGroupLabel;
      }
      if (this.quizMode() === "random" && this.allRowsCleared()) {
        return "全表随机";
      }
      return JA_GROUP_LABELS[this.activeRowGroup()];
    });

    const initialSync = this.syncClient.getState();
    this.lastObservedSyncKey = syncWatermarkKey(initialSync);
    this.sawSyncing = initialSync.status === "syncing";

    this.unsubSync = this.syncClient.subscribe((nextSync) => {
      if (this.disposed) {
        return;
      }
      if (nextSync.status === "syncing") {
        this.sawSyncing = true;
        return;
      }
      const key = syncWatermarkKey(nextSync);
      if (this.sawSyncing || key !== this.lastObservedSyncKey) {
        this.sawSyncing = false;
        this.lastObservedSyncKey = key;
        void this.reloadFromStorage();
      }
    });

    this.unsubAudioEnd = this.voicePlayer.onEnd(() => {
      if (!this.disposed) {
        this.clearActivePlaybackIfStopped();
      }
    });

    this.unsubAudioError = this.voicePlayer.onError(() => {
      if (!this.disposed) {
        this.clearActivePlaybackIfStopped();
      }
    });

    this.unsubAudioState = this.voicePlayer.onStateChange((snap) => {
      if (this.disposed) {
        return;
      }
      if (snap.state === "idle" || snap.state === "ended") {
        this.clearActivePlaybackIfStopped();
      }
    });
  }

  /**
   * Ensures initial persisted hydration runs at most once across concurrent or
   * repeated mount callers (e.g. desktop `JaWorkspace` + `JaSidebarExtra`).
   * Shares the in-flight initial Promise and returns immediately once hydrated,
   * while preserving explicit `reloadFromStorage()` and sync subscriber reloads.
   */
  ensureHydrated(): Promise<void> {
    if (this.disposed || this.hydrated()) {
      return Promise.resolve();
    }
    if (this.initialHydratePromise !== null) {
      return this.initialHydratePromise;
    }
    const promise = this.hydrate().finally(() => {
      if (this.initialHydratePromise === promise) {
        this.initialHydratePromise = null;
      }
    });
    this.initialHydratePromise = promise;
    return promise;
  }

  async hydrate(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.reloadFromStorage();
    if (!this.disposed) {
      this.hydrated.set(true);
    }
  }

  private async readPersistedRowProgressSafe(): Promise<ParsedRowProgress | null> {
    try {
      const raw = await this.storage.getRaw(JA_ROW_PROGRESS_STORAGE_KEY);
      return parsePersistedRowProgress(raw);
    } catch {
      return null;
    }
  }

  private async writeRowProgressSafe(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const clearedList = JA_KANA_GROUPS.filter((group) =>
      this.clearedRows().has(group),
    );
    const payload: PersistedJaRowProgress = {
      schemaVersion: JA_ROW_PROGRESS_SCHEMA_VERSION,
      clearedRows: clearedList,
      preferredMode: this.preferredQuizMode(),
      ...(this.selectedReviewRow() !== null
        ? { selectedRowGroup: this.selectedReviewRow()! }
        : {}),
    };
    try {
      await this.storage.writeJsonSafe(JA_ROW_PROGRESS_STORAGE_KEY, payload);
    } catch {
      // Never crash JA quiz or chart flow on row-progress storage I/O failure.
    }
  }

  private persistRowProgressQueued(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const task = this.writeQueueTail.then(() => this.writeRowProgressSafe());
    this.writeQueueTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async readPersistedProjectionDirectly(): Promise<void> {
    if (this.disposed) {
      return;
    }
    // Single critical section strictly following `withOutboxLock -> withCardsLock`
    // (via `getSnapshotsByChannel`) so projections never observe half-committed
    // `(snapshots, outbox)` states during SyncClient commits or rollbacks (N1/N2).
    const { snapshots, outbox } = await this.storage.withOutboxLock(
      async () => {
        const jaSnapshots = await this.storage.getSnapshotsByChannel("ja");
        const rawOutbox = await this.storage.readOutbox();
        return { snapshots: jaSnapshots, outbox: rawOutbox };
      },
    );
    const parsedRowProgress = await this.readPersistedRowProgressSafe();
    if (this.disposed) {
      return;
    }

    const nextSnaps = new Map<string, JaKanaSnapshot>();
    for (const snap of snapshots) {
      if (snap.channel === "ja" && snap.entity_type === "ja_kana") {
        nextSnaps.set(snap.entity_id, snap);
      }
    }
    const nextPending = filterJaOutboxEvents(outbox);

    const projected = projectJaKanaStates(nextSnaps, nextPending);
    const derivedFromState = deriveClearedRowsFromState(projected);
    const mergedPersisted = new Set<JaKanaGroup>(this.persistedClearedRows());
    if (parsedRowProgress) {
      for (const group of parsedRowProgress.clearedRows) {
        mergedPersisted.add(group);
      }
    }
    const effectiveClearedAfterMerge = new Set<JaKanaGroup>(mergedPersisted);
    for (const group of derivedFromState) {
      effectiveClearedAfterMerge.add(group);
    }
    const allClearedAfterMerge = isAllRowsCleared(effectiveClearedAfterMerge);

    batch(() => {
      this.authoritativeSnapshotsById.set(nextSnaps);
      this.pendingOutboxEvents.set(nextPending);
      this.persistedClearedRows.set(mergedPersisted);
      if (!this.rowProgressHydrated) {
        this.rowProgressHydrated = true;
        if (parsedRowProgress?.selectedRowGroup) {
          this.selectedReviewRow.set(parsedRowProgress.selectedRowGroup);
        }
        if (parsedRowProgress?.preferredMode) {
          this.preferredQuizMode.set(parsedRowProgress.preferredMode);
        } else if (allClearedAfterMerge) {
          this.preferredQuizMode.set("random");
        }
      } else if (
        allClearedAfterMerge &&
        parsedRowProgress?.preferredMode === "random"
      ) {
        this.preferredQuizMode.set("random");
      }
    });
  }

  reloadFromStorage(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const task = this.writeQueueTail.then(() =>
      this.readPersistedProjectionDirectly(),
    );
    this.writeQueueTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  getKanaState(entityId: string): JaKanaState {
    return this.kanaStateById().get(entityId) ?? createInitialJaKanaState();
  }

  isRowCleared(group: JaKanaGroup): boolean {
    return this.clearedRows().has(group);
  }

  flushPendingWrites(): Promise<void> {
    return this.writeQueueTail;
  }

  setHintMode(enabled: boolean): void {
    this.hintMode.set(enabled);
    this.audio.setMuted(enabled);
    if (enabled) {
      this.audioOpSeq += 1;
      this.activeAudioItemId.set(null);
      this.playbackState.set("muted");
      const session = this.quizSession();
      if (
        session &&
        session.phase === "question" &&
        session.currentAnswer === null
      ) {
        this.hintUsedForCurrentQuestion = true;
      }
    } else if (this.playbackState() === "muted") {
      this.playbackState.set("idle");
    }
  }

  toggleHintMode(): void {
    this.setHintMode(!this.hintMode());
  }

  setQuizMode(mode: JaQuizMode, options: SetQuizModeOptions = {}): boolean {
    if (mode === "random" && !this.allRowsCleared()) {
      return false;
    }
    this.preferredQuizMode.set(mode);
    void this.persistRowProgressQueued();

    if (options.startRound) {
      this.startQuizRound({
        mode,
        ...(mode === "row"
          ? { rowGroup: this.selectedReviewRow() ?? JA_KANA_GROUPS[0] }
          : {}),
        navigate: options.navigate ?? false,
        autoPlay: options.autoPlay ?? false,
      });
    }
    return true;
  }

  selectRowForDrill(
    rowGroup: JaKanaGroup,
    options: {
      readonly startRound?: boolean;
      readonly navigate?: boolean;
      readonly autoPlay?: boolean;
    } = {},
  ): void {
    this.selectedReviewRow.set(rowGroup);
    if (this.allRowsCleared()) {
      this.preferredQuizMode.set("row");
    }
    void this.persistRowProgressQueued();

    if (options.startRound) {
      this.startQuizRound({
        mode: "row",
        rowGroup,
        navigate: options.navigate ?? false,
        autoPlay: options.autoPlay ?? false,
      });
    }
  }

  async selectAndPlayKana(
    kanaId: string,
    source: "chart" | "drill" = "chart",
  ): Promise<{
    readonly audio: JaAudioPlayResult;
    readonly eventResult: RecordJaEventResult;
  }> {
    const entry = JA_KANA_BY_ID.get(kanaId);
    if (!entry) {
      this.stopAudio();
      return {
        audio: { ok: false, reason: "unknown_item", query: kanaId },
        eventResult: { ok: false, errorCode: "UNKNOWN_KANA" },
      };
    }

    this.selectedKanaId.set(entry.id);
    this.selectedWordId.set(null);

    const [audio, eventResult] = await Promise.all([
      this.playKanaAudioOnly(entry.id),
      this.enqueueJaEvent({
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: entry.id,
        kind: "ja_kana_listen",
        payload: { source },
      }),
    ]);

    return { audio, eventResult };
  }

  async playSelectedKana(): Promise<JaAudioPlayResult> {
    return this.playKanaAudioOnly(this.selectedKana().id);
  }

  async playWord(wordIdOrKana: string): Promise<JaAudioPlayResult> {
    const opSeq = this.beginExclusiveAudioOp();
    const res = await this.audio.playWord(wordIdOrKana);
    if (this.disposed || this.audioOpSeq !== opSeq) {
      return res;
    }
    this.applyAudioResult(res, true);
    return res;
  }

  isQuizAnswerSaveFailed(roundId: number, questionId: string): boolean {
    return this.failedAnswerKeys().has(quizAnswerKey(roundId, questionId));
  }

  clearStorageNotice(): void {
    batch(() => {
      this.chartStorageNotice.set(null);
      this.roundSaveFailureCount.set(0);
      this.roundLastSaveErrorCode.set(null);
      this.failedAnswerKeys.set(new Set());
    });
  }

  startQuizRound(options: StartQuizRoundOptions = {}): JaQuizSessionState {
    const prevSession = this.quizSession();
    const roundId = ++this.roundCounter;
    this.navigationEpoch += 1;
    this.activeSettlingEpoch = null;

    const unlockedRandom = this.allRowsCleared();
    const requestedMode: JaQuizMode =
      options.mode ??
      (options.rowGroup !== undefined ? "row" : this.quizMode());
    const effectiveMode: JaQuizMode =
      requestedMode === "random" && unlockedRandom ? "random" : "row";

    let effectiveRowGroup: JaKanaGroup | null = null;
    if (effectiveMode === "row") {
      if (options.rowGroup !== undefined) {
        effectiveRowGroup = options.rowGroup;
      } else if (
        !unlockedRandom &&
        prevSession?.phase === "complete" &&
        prevSession.summary !== null &&
        prevSession.summary.mode === "row" &&
        !prevSession.summary.perfectRound &&
        prevSession.summary.rowGroup !== null &&
        !this.clearedRows().has(prevSession.summary.rowGroup)
      ) {
        effectiveRowGroup = prevSession.summary.rowGroup;
      } else if (unlockedRandom) {
        effectiveRowGroup = this.selectedReviewRow() ?? JA_KANA_GROUPS[0];
      } else {
        effectiveRowGroup = this.nextUnclearedRow() ?? JA_KANA_GROUPS[0];
      }
    }

    let modePreferenceChanged = false;
    batch(() => {
      this.failedAnswerKeys.set(new Set());
      this.roundSaveFailureCount.set(0);
      this.roundLastSaveErrorCode.set(null);
      if (options.mode !== undefined && unlockedRandom) {
        if (this.preferredQuizMode() !== effectiveMode) {
          this.preferredQuizMode.set(effectiveMode);
          modePreferenceChanged = true;
        }
      }
      if (
        effectiveMode === "row" &&
        effectiveRowGroup !== null &&
        options.rowGroup !== undefined
      ) {
        if (this.selectedReviewRow() !== effectiveRowGroup) {
          this.selectedReviewRow.set(effectiveRowGroup);
          modePreferenceChanged = true;
        }
      }
    });

    if (modePreferenceChanged) {
      void this.persistRowProgressQueued();
    }

    const session = createQuizRound(this.kanaStateById(), {
      roundId,
      mode: effectiveMode,
      rowGroup: effectiveRowGroup,
      clearedRows: this.clearedRows(),
      rng: this.rngFn,
      targets: options.targets,
    });
    this.hintUsedForCurrentQuestion = this.hintMode();
    this.quizSession.set(session);
    if (options.navigate !== false) {
      this.mobileView.set("quiz");
    }

    if (options.autoPlay !== false) {
      const firstQuestion = session.questions[0];
      if (firstQuestion) {
        void this.playKanaAudioOnly(firstQuestion.target.id);
      }
    }

    return session;
  }

  /**
   * Starts the contextually recommended next round from a completed summary
   * (retry missed row, advance to next uncleared row, enter newly unlocked random mode,
   * or continue random 5-sound practice).
   */
  startNextRecommendedRound(
    options: { readonly navigate?: boolean; readonly autoPlay?: boolean } = {},
  ): JaQuizSessionState {
    const session = this.quizSession();
    const summary = session?.phase === "complete" ? session.summary : null;
    if (summary) {
      if (summary.mode === "row") {
        if (!summary.perfectRound && summary.rowGroup !== null) {
          return this.startQuizRound({
            mode: "row",
            rowGroup: summary.rowGroup,
            navigate: options.navigate,
            autoPlay: options.autoPlay,
          });
        }
        if (summary.allRowsClearedAfter) {
          return this.startQuizRound({
            mode: "random",
            navigate: options.navigate,
            autoPlay: options.autoPlay,
          });
        }
        if (summary.nextRowGroup !== null) {
          return this.startQuizRound({
            mode: "row",
            rowGroup: summary.nextRowGroup,
            navigate: options.navigate,
            autoPlay: options.autoPlay,
          });
        }
      }
      if (summary.mode === "random" && this.allRowsCleared()) {
        return this.startQuizRound({
          mode: "random",
          navigate: options.navigate,
          autoPlay: options.autoPlay,
        });
      }
    }

    return this.startQuizRound({
      navigate: options.navigate,
      autoPlay: options.autoPlay,
    });
  }

  ensureDesktopQuizReady(): void {
    if (this.quizSession() === null) {
      this.startQuizRound({ navigate: false, autoPlay: false });
    }
  }

  async replayQuizPrompt(): Promise<JaAudioPlayResult | null> {
    const session = this.quizSession();
    if (!session || session.phase !== "question") {
      return null;
    }
    const current = session.questions[session.currentIndex];
    if (!current) {
      return null;
    }
    return this.playKanaAudioOnly(current.target.id);
  }

  async answerQuizOption(
    optionIndex: number,
  ): Promise<RecordJaEventResult | null> {
    const currentSession = this.quizSession();
    if (
      !currentSession ||
      currentSession.phase !== "question" ||
      currentSession.currentAnswer !== null
    ) {
      return null;
    }

    const currentQuestion = currentSession.questions[currentSession.currentIndex];
    if (!currentQuestion) {
      return null;
    }

    const hintUsed = this.hintMode() || this.hintUsedForCurrentQuestion;
    const { session: nextSession, outcome } = submitQuizAnswer(
      currentSession,
      optionIndex,
      hintUsed,
      this.rngFn,
    );
    if (!outcome) {
      return null;
    }

    const answerRoundId = currentSession.roundId;
    const answerQuestionId = currentQuestion.id;
    this.quizSession.set(nextSession);

    const res = await this.enqueueJaEvent(
      {
        channel: "ja",
        entity_type: "ja_kana",
        entity_id: outcome.target.id,
        kind: "ja_kana_quiz",
        payload: {
          correct: outcome.correct,
          hint_used: outcome.hintUsed,
        },
      },
      { scope: "quiz" },
    );

    if (!this.disposed && !res.ok) {
      // N4: bind failure strictly to `(roundId, question.id)` and accumulate round-level
      // failures independently so later successful answers never erase earlier failures
      // or get polluted by a prior question's delayed failure.
      if (this.quizSession()?.roundId === answerRoundId) {
        batch(() => {
          const nextFailed = new Set(this.failedAnswerKeys());
          nextFailed.add(quizAnswerKey(answerRoundId, answerQuestionId));
          this.failedAnswerKeys.set(nextFailed);
          this.roundSaveFailureCount.update((n) => n + 1);
          this.roundLastSaveErrorCode.set(res.errorCode ?? "STORAGE_ERROR");
        });
      }
    }

    return res;
  }

  async advanceQuiz(
    options: { readonly autoPlay?: boolean } = {},
  ): Promise<void> {
    const currentSession = this.quizSession();
    if (
      !currentSession ||
      currentSession.phase !== "question" ||
      currentSession.currentAnswer === null ||
      this.activeSettlingEpoch !== null
    ) {
      return;
    }

    const isCompletingRound =
      currentSession.currentIndex + 1 >= currentSession.questions.length;

    if (isCompletingRound) {
      // R3 & N3 invariants: await all queued persistence writes before computing JA-3
      // summary, and capture `navigationEpoch` so returning to chart / restarting /
      // disposing during settlement never lets a stale async task hijack `mobileView`.
      const expectedNavEpoch = this.navigationEpoch;
      const expectedRoundId = currentSession.roundId;
      this.activeSettlingEpoch = expectedNavEpoch;
      try {
        await this.flushPendingWrites();
      } finally {
        if (this.activeSettlingEpoch === expectedNavEpoch) {
          this.activeSettlingEpoch = null;
        }
      }

      if (this.disposed || this.navigationEpoch !== expectedNavEpoch) {
        return;
      }
      const latestSession = this.quizSession();
      if (
        !latestSession ||
        latestSession.roundId !== expectedRoundId ||
        latestSession.phase !== "question" ||
        latestSession.currentAnswer === null
      ) {
        return;
      }

      const clearedBefore = this.clearedRows();
      const completedSession = advanceQuizSession(
        latestSession,
        this.kanaStateById(),
        { clearedRowsBefore: clearedBefore },
      );

      const summary = completedSession.summary;
      const shouldPersistRowProgress = Boolean(
        summary && summary.rowNewlyCleared && summary.rowGroup !== null,
      );

      this.hintUsedForCurrentQuestion = this.hintMode();
      batch(() => {
        if (shouldPersistRowProgress && summary && summary.rowGroup !== null) {
          const nextPersisted = new Set<JaKanaGroup>(this.persistedClearedRows());
          nextPersisted.add(summary.rowGroup);
          this.persistedClearedRows.set(nextPersisted);
          if (summary.allRowsClearedAfter) {
            this.preferredQuizMode.set("random");
          }
        }
        this.quizSession.set(completedSession);
        this.mobileView.set("complete");
      });
      this.stopAudio();

      if (shouldPersistRowProgress) {
        await this.persistRowProgressQueued();
      }
      return;
    }

    const nextSession = advanceQuizSession(
      currentSession,
      this.kanaStateById(),
    );
    this.hintUsedForCurrentQuestion = this.hintMode();
    this.quizSession.set(nextSession);

    if (options.autoPlay !== false) {
      const nextQuestion = nextSession.questions[nextSession.currentIndex];
      if (nextQuestion) {
        void this.playKanaAudioOnly(nextQuestion.target.id);
      }
    }
  }

  returnToChart(): void {
    this.navigationEpoch += 1;
    this.activeSettlingEpoch = null;
    this.stopAudio();
    this.mobileView.set("chart");
  }

  stopAudio(): void {
    this.audioOpSeq += 1;
    this.audio.stop();
    if (!this.disposed) {
      this.activeAudioItemId.set(null);
      this.playbackState.set(this.hintMode() ? "muted" : "idle");
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.initialHydratePromise = null;
    this.navigationEpoch += 1;
    this.activeSettlingEpoch = null;
    this.audioOpSeq += 1;
    this.unsubSync();
    this.unsubAudioEnd();
    this.unsubAudioError();
    this.unsubAudioState();
    this.audio.dispose();
  }

  private beginExclusiveAudioOp(): number {
    this.audioOpSeq += 1;
    // R5 invariant: every new playback request (including muted / missing-asset paths)
    // immediately invalidates and stops any previous active clip.
    this.audio.stop();
    if (!this.disposed) {
      this.activeAudioItemId.set(null);
    }
    return this.audioOpSeq;
  }

  private clearActivePlaybackIfStopped(): void {
    this.activeAudioItemId.set(null);
    if (this.playbackState() === "playing") {
      this.playbackState.set(this.hintMode() ? "muted" : "idle");
    }
  }

  private applyAudioResult(res: JaAudioPlayResult, isWord: boolean): void {
    this.lastAudioResult.set(res);
    if (res.ok) {
      if (isWord) {
        this.selectedWordId.set(res.itemId);
      }
      const vpState = this.voicePlayer.state;
      if (vpState === "playing" || vpState === "loading") {
        this.activeAudioItemId.set(res.itemId);
        this.playbackState.set("playing");
      } else {
        this.activeAudioItemId.set(null);
        this.playbackState.set(this.hintMode() ? "muted" : "idle");
      }
      return;
    }

    if (isWord && res.itemId) {
      this.selectedWordId.set(res.itemId);
    }
    this.activeAudioItemId.set(null);
    if (res.reason === "muted") {
      this.playbackState.set("muted");
    } else if (res.reason === "missing_asset") {
      this.playbackState.set("missing_asset");
    } else if (res.reason === "preempted" || res.reason === "disposed") {
      this.playbackState.set(this.hintMode() ? "muted" : "idle");
    } else {
      this.playbackState.set("error");
    }
  }

  private async playKanaAudioOnly(kanaId: string): Promise<JaAudioPlayResult> {
    const opSeq = this.beginExclusiveAudioOp();
    const res = await this.audio.playKana(kanaId);
    if (this.disposed || this.audioOpSeq !== opSeq) {
      return res;
    }
    this.applyAudioResult(res, false);
    return res;
  }

  private getEventFactory(): Promise<(input: ReviewEventInput) => JaKanaEvent> {
    if (this.eventFactoryPromise === null) {
      this.eventFactoryPromise = getOrCreateDeviceId(this.storage).then(
        (res) => {
          const factory = createReviewEventFactory({
            deviceId: res.deviceId,
            now: this.nowFn,
          });
          return (input: ReviewEventInput) => factory(input) as JaKanaEvent;
        },
      );
    }
    return this.eventFactoryPromise;
  }

  private enqueueJaEvent(
    input:
      | {
          readonly channel: "ja";
          readonly entity_type: "ja_kana";
          readonly entity_id: string;
          readonly kind: "ja_kana_listen";
          readonly payload: JaKanaListenEvent["payload"];
        }
      | {
          readonly channel: "ja";
          readonly entity_type: "ja_kana";
          readonly entity_id: string;
          readonly kind: "ja_kana_quiz";
          readonly payload: JaKanaQuizEvent["payload"];
        },
    options: { readonly scope?: "chart" | "quiz" } = {},
  ): Promise<RecordJaEventResult> {
    const scope = options.scope ?? "chart";
    const occurredAt = this.nowFn();

    const task = this.writeQueueTail.then(
      async (): Promise<RecordJaEventResult> => {
        if (this.disposed) {
          return { ok: false, errorCode: "DISPOSED" };
        }

        const buildEvent = await this.getEventFactory();
        const event = buildEvent({
          ...input,
          occurred_at: occurredAt,
        });

        let enqueueRes: Awaited<ReturnType<SyncClient["enqueueEvent"]>>;
        try {
          enqueueRes = await this.syncClient.enqueueEvent(event);
        } catch (err) {
          const code =
            typeof err === "object" &&
            err !== null &&
            "code" in err &&
            typeof (err as { code?: unknown }).code === "string"
              ? (err as { code: string }).code
              : "ENQUEUE_ERROR";
          if (!this.disposed && scope === "chart") {
            this.chartStorageNotice.set(
              `进度保存失败，已保留原有进度（${code}）`,
            );
          }
          return { ok: false, errorCode: code };
        }

        if (!enqueueRes.ok) {
          if (!this.disposed && scope === "chart") {
            this.chartStorageNotice.set(
              `进度保存失败：本地存储空间不足，已保留原有进度（${enqueueRes.code}）`,
            );
          }
          return { ok: false, errorCode: enqueueRes.code };
        }

        if (!this.disposed) {
          // Only clear chart notice on chart success; never silently erase unacknowledged
          // quiz round save failures when a later question succeeds (N4).
          if (scope === "chart") {
            this.chartStorageNotice.set(null);
          }
          const current = this.pendingOutboxEvents();
          if (!current.some((e) => e.event_id === event.event_id)) {
            this.pendingOutboxEvents.set([...current, event]);
          }
        }

        return {
          ok: true,
          event,
        };
      },
    );

    this.writeQueueTail = task.then(
      () => undefined,
      () => undefined,
    );

    return task;
  }
}

function quizAnswerKey(roundId: number, questionId: string): string {
  return `${roundId}:${questionId}`;
}

function syncWatermarkKey(state: SyncState): string {
  return `${state.cursor}:${state.lastServerSeq}:${state.lastSyncedAt ?? "none"}`;
}

export function createJaStore(options: JaStoreOptions): JaStore {
  return new JaStore(options);
}
