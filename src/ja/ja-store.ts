import {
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
import type {
  JaKanaEvent,
  JaKanaListenEvent,
  JaKanaQuizEvent,
  JaKanaSnapshot,
  JaKanaState,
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
  advanceQuizSession,
  collectLitKanaIds,
  createQuizRound,
  describeFocusGroup,
  selectQuizTargets,
  submitQuizAnswer,
  type JaQuizSessionState,
} from "./ja-quiz.ts";
import {
  JA_KANA_BY_ID,
  JA_SEION_KANA,
  getUnlockedWords,
  type JaBeginnerWord,
  type JaKanaEntry,
} from "./kana-manifest.ts";

export type JaMobileView = "chart" | "quiz" | "complete";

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
  readonly navigate?: boolean;
  readonly autoPlay?: boolean;
  readonly targets?: readonly JaKanaEntry[];
}

export interface RecordJaEventResult {
  readonly ok: boolean;
  readonly event?: JaKanaEvent;
  readonly snapshot?: JaKanaSnapshot;
  readonly errorCode?: string;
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
 * Computes an optimistic local `JaKanaSnapshot` while preserving the remote sync
 * high-water mark (`last_seq`) so server sync remains strictly monotonic.
 */
export function computeOptimisticJaSnapshot(
  existing: JaKanaSnapshot | null,
  event: JaKanaEvent,
): JaKanaSnapshot {
  if (existing === null) {
    return replayJaKanaEvents(event.entity_id, [event], 0);
  }
  const nextState = applyJaKanaEvent(existing.state, event);
  return {
    channel: "ja",
    entity_type: "ja_kana",
    entity_id: existing.entity_id,
    last_seq: existing.last_seq,
    updated_at: Math.max(existing.updated_at, event.occurred_at),
    state: nextState,
  };
}

export class JaStore {
  readonly storage: KoeStorage;
  readonly syncClient: SyncClient;
  readonly voicePlayer: VoicePlayer;
  readonly audio: JaAudioService;

  readonly snapshotsById: Signal<ReadonlyMap<string, JaKanaSnapshot>>;
  readonly selectedKanaId: Signal<string>;
  readonly selectedWordId: Signal<string | null>;
  readonly hintMode: Signal<boolean>;
  readonly mobileView: Signal<JaMobileView>;
  readonly quizSession: Signal<JaQuizSessionState | null>;
  readonly lastAudioResult: Signal<JaAudioPlayResult | null>;
  readonly activeAudioItemId: Signal<string | null>;
  readonly storageNotice: Signal<string | null>;
  readonly hydrated: Signal<boolean>;

  readonly kanaStateById: Accessor<ReadonlyMap<string, JaKanaState>>;
  readonly litKanaIds: Accessor<readonly string[]>;
  readonly litCount: Accessor<number>;
  readonly learningCount: Accessor<number>;
  readonly newCount: Accessor<number>;
  readonly unlockedWords: Accessor<readonly JaBeginnerWord[]>;
  readonly selectedKana: Accessor<JaKanaEntry>;
  readonly selectedKanaState: Accessor<JaKanaState>;
  readonly focusGroupLabel: Accessor<string>;

  private readonly nowFn: () => number;
  private readonly rngFn: () => number;
  private readonly unsubSync: () => void;
  private readonly unsubAudioEnd: () => void;
  private readonly unsubAudioError: () => void;

  private eventFactoryPromise: Promise<(input: ReviewEventInput) => JaKanaEvent> | null =
    null;
  private writeQueueTail: Promise<void> = Promise.resolve();
  private roundCounter = 0;
  private hintUsedForCurrentQuestion = false;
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

    this.snapshotsById = signal<ReadonlyMap<string, JaKanaSnapshot>>(new Map());
    this.selectedKanaId = signal<string>(JA_SEION_KANA[0].id);
    this.selectedWordId = signal<string | null>(null);
    this.hintMode = signal<boolean>(false);
    this.mobileView = signal<JaMobileView>("chart");
    this.quizSession = signal<JaQuizSessionState | null>(null);
    this.lastAudioResult = signal<JaAudioPlayResult | null>(null);
    this.activeAudioItemId = signal<string | null>(null);
    this.storageNotice = signal<string | null>(null);
    this.hydrated = signal<boolean>(false);

    this.kanaStateById = computed(() => {
      const snaps = this.snapshotsById();
      const map = new Map<string, JaKanaState>();
      for (const entry of JA_SEION_KANA) {
        const snap = snaps.get(entry.id);
        map.set(entry.id, snap ? snap.state : createInitialJaKanaState());
      }
      return map;
    });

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

    this.focusGroupLabel = computed(() => {
      const session = this.quizSession();
      if (session && session.phase === "question") {
        return session.focusGroupLabel;
      }
      const nextTargets = selectQuizTargets(this.kanaStateById());
      return describeFocusGroup(nextTargets);
    });

    const initialSync = this.syncClient.getState();
    this.lastObservedSyncKey = syncWatermarkKey(initialSync);

    this.unsubSync = this.syncClient.subscribe((nextSync) => {
      if (this.disposed) {
        return;
      }
      const key = syncWatermarkKey(nextSync);
      if (key !== this.lastObservedSyncKey) {
        this.lastObservedSyncKey = key;
        void this.reloadFromStorage();
      }
    });

    this.unsubAudioEnd = this.voicePlayer.onEnd(() => {
      if (!this.disposed) {
        this.activeAudioItemId.set(null);
      }
    });

    this.unsubAudioError = this.voicePlayer.onError(() => {
      if (!this.disposed) {
        this.activeAudioItemId.set(null);
      }
    });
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

  private async readSnapshotsDirectly(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const snapshots = await this.storage.getSnapshotsByChannel("ja");
    if (this.disposed) {
      return;
    }
    const nextMap = new Map<string, JaKanaSnapshot>();
    for (const snap of snapshots) {
      if (snap.channel === "ja" && snap.entity_type === "ja_kana") {
        nextMap.set(snap.entity_id, snap);
      }
    }
    this.snapshotsById.set(nextMap);
  }

  reloadFromStorage(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const task = this.writeQueueTail.then(() => this.readSnapshotsDirectly());
    this.writeQueueTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  getKanaState(entityId: string): JaKanaState {
    return this.kanaStateById().get(entityId) ?? createInitialJaKanaState();
  }

  flushPendingWrites(): Promise<void> {
    return this.writeQueueTail;
  }

  setHintMode(enabled: boolean): void {
    this.hintMode.set(enabled);
    this.audio.setMuted(enabled);
    if (enabled) {
      this.activeAudioItemId.set(null);
      const session = this.quizSession();
      if (session && session.phase === "question" && session.currentAnswer === null) {
        this.hintUsedForCurrentQuestion = true;
      }
    }
  }

  toggleHintMode(): void {
    this.setHintMode(!this.hintMode());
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
      return {
        audio: { ok: false, reason: "unknown_item", query: kanaId },
        eventResult: { ok: false, errorCode: "UNKNOWN_KANA" },
      };
    }

    this.selectedKanaId.set(entry.id);
    this.selectedWordId.set(null);

    const [audio, eventResult] = await Promise.all([
      this.playKanaAudioOnly(entry.id),
      this.enqueueAndApplyEvent({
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
    const res = await this.audio.playWord(wordIdOrKana);
    if (!this.disposed) {
      this.lastAudioResult.set(res);
      if (res.ok) {
        this.selectedWordId.set(res.itemId);
        this.activeAudioItemId.set(res.itemId);
      } else {
        if (res.itemId) {
          this.selectedWordId.set(res.itemId);
        }
        this.activeAudioItemId.set(null);
      }
    }
    return res;
  }

  startQuizRound(options: StartQuizRoundOptions = {}): JaQuizSessionState {
    const roundId = ++this.roundCounter;
    const session = createQuizRound(this.kanaStateById(), {
      roundId,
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

  async answerQuizOption(optionIndex: number): Promise<RecordJaEventResult | null> {
    const currentSession = this.quizSession();
    if (
      !currentSession ||
      currentSession.phase !== "question" ||
      currentSession.currentAnswer !== null
    ) {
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

    this.quizSession.set(nextSession);

    return this.enqueueAndApplyEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: outcome.target.id,
      kind: "ja_kana_quiz",
      payload: {
        correct: outcome.correct,
        hint_used: outcome.hintUsed,
      },
    });
  }

  advanceQuiz(options: { readonly autoPlay?: boolean } = {}): void {
    const currentSession = this.quizSession();
    if (
      !currentSession ||
      currentSession.phase !== "question" ||
      currentSession.currentAnswer === null
    ) {
      return;
    }

    const nextSession = advanceQuizSession(
      currentSession,
      this.kanaStateById(),
    );
    this.hintUsedForCurrentQuestion = this.hintMode();
    this.quizSession.set(nextSession);

    if (nextSession.phase === "complete") {
      this.stopAudio();
      this.mobileView.set("complete");
      return;
    }

    if (options.autoPlay !== false) {
      const nextQuestion = nextSession.questions[nextSession.currentIndex];
      if (nextQuestion) {
        void this.playKanaAudioOnly(nextQuestion.target.id);
      }
    }
  }

  returnToChart(): void {
    this.stopAudio();
    this.mobileView.set("chart");
  }

  stopAudio(): void {
    this.audio.stop();
    if (!this.disposed) {
      this.activeAudioItemId.set(null);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubSync();
    this.unsubAudioEnd();
    this.unsubAudioError();
    this.audio.dispose();
  }

  private async playKanaAudioOnly(kanaId: string): Promise<JaAudioPlayResult> {
    const res = await this.audio.playKana(kanaId);
    if (!this.disposed) {
      this.lastAudioResult.set(res);
      this.activeAudioItemId.set(res.ok ? res.itemId : null);
    }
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

  private enqueueAndApplyEvent(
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
  ): Promise<RecordJaEventResult> {
    const occurredAt = this.nowFn();

    // Immediate in-memory optimistic preview so rapid UI interactions (e.g. Answer -> Enter)
    // observe the updated kana status right away while persistence runs serialized below.
    if (!this.disposed && this.hydrated()) {
      const currentMap = this.snapshotsById();
      const previewEvent = {
        event_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        device_id: "preview",
        schema_version: 1 as const,
        channel: input.channel,
        entity_type: input.entity_type,
        entity_id: input.entity_id,
        kind: input.kind,
        payload: input.payload,
        occurred_at: occurredAt,
      } as JaKanaEvent;
      const existingInMemory = currentMap.get(input.entity_id) ?? null;
      const previewSnapshot = computeOptimisticJaSnapshot(
        existingInMemory,
        previewEvent,
      );
      const nextMap = new Map(currentMap);
      nextMap.set(input.entity_id, previewSnapshot);
      this.snapshotsById.set(nextMap);
    }

    const task = this.writeQueueTail.then(async (): Promise<RecordJaEventResult> => {
      const buildEvent = await this.getEventFactory();
      const event = buildEvent({
        ...input,
        occurred_at: occurredAt,
      });

      const enqueueRes = await this.syncClient.enqueueEvent(event);
      if (!enqueueRes.ok) {
        if (!this.disposed) {
          this.storageNotice.set(
            `本地存储空间不足，已保留原有进度（${enqueueRes.code}）`,
          );
          await this.readSnapshotsDirectly();
        }
        return { ok: false, errorCode: enqueueRes.code };
      }

      const rawExisting = await this.storage.getSnapshot(event.entity_id);
      const existing: JaKanaSnapshot | null =
        rawExisting &&
        rawExisting.channel === "ja" &&
        rawExisting.entity_type === "ja_kana"
          ? rawExisting
          : null;

      const nextSnapshot = computeOptimisticJaSnapshot(existing, event);
      const writeRes = await this.storage.putSnapshot(nextSnapshot);
      if (!writeRes.ok) {
        if (!this.disposed) {
          this.storageNotice.set(
            `快照保存达到存储上限，已有数据已保留（${writeRes.code}）`,
          );
          await this.readSnapshotsDirectly();
        }
        return { ok: false, errorCode: writeRes.code };
      }

      if (!this.disposed) {
        this.storageNotice.set(null);
        const nextMap = new Map(this.snapshotsById());
        nextMap.set(nextSnapshot.entity_id, nextSnapshot);
        this.snapshotsById.set(nextMap);
      }

      return {
        ok: true,
        event,
        snapshot: nextSnapshot,
      };
    });

    this.writeQueueTail = task.then(
      () => undefined,
      () => undefined,
    );

    return task;
  }
}

function syncWatermarkKey(state: SyncState): string {
  return `${state.cursor}:${state.lastServerSeq}:${state.lastSyncedAt ?? "none"}`;
}

export function createJaStore(options: JaStoreOptions): JaStore {
  return new JaStore(options);
}
