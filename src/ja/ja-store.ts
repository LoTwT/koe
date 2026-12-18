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

export type JaPlaybackState =
  | "idle"
  | "playing"
  | "muted"
  | "missing_asset"
  | "error";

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
  readonly selectedKanaId: Signal<string>;
  readonly selectedWordId: Signal<string | null>;
  readonly hintMode: Signal<boolean>;
  readonly mobileView: Signal<JaMobileView>;
  readonly quizSession: Signal<JaQuizSessionState | null>;
  readonly lastAudioResult: Signal<JaAudioPlayResult | null>;
  readonly playbackState: Signal<JaPlaybackState>;
  readonly activeAudioItemId: Signal<string | null>;
  readonly storageNotice: Signal<string | null>;
  readonly lastAnswerSaveFailed: Signal<boolean>;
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
  private readonly unsubAudioState: () => void;

  private eventFactoryPromise: Promise<
    (input: ReviewEventInput) => JaKanaEvent
  > | null = null;
  private writeQueueTail: Promise<void> = Promise.resolve();
  private roundCounter = 0;
  private audioOpSeq = 0;
  private hintUsedForCurrentQuestion = false;
  private settlingQuiz = false;
  private sawSyncing = false;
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
    this.selectedKanaId = signal<string>(JA_SEION_KANA[0].id);
    this.selectedWordId = signal<string | null>(null);
    this.hintMode = signal<boolean>(false);
    this.mobileView = signal<JaMobileView>("chart");
    this.quizSession = signal<JaQuizSessionState | null>(null);
    this.lastAudioResult = signal<JaAudioPlayResult | null>(null);
    this.playbackState = signal<JaPlaybackState>("idle");
    this.activeAudioItemId = signal<string | null>(null);
    this.storageNotice = signal<string | null>(null);
    this.lastAnswerSaveFailed = signal<boolean>(false);
    this.hydrated = signal<boolean>(false);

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

  async hydrate(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.reloadFromStorage();
    if (!this.disposed) {
      this.hydrated.set(true);
    }
  }

  private async readPersistedProjectionDirectly(): Promise<void> {
    if (this.disposed) {
      return;
    }
    // Acquire the outbox lock so authoritative snapshots and pending outbox events
    // are read consistently without intersecting an in-flight outbox mutation.
    const { snapshots, outbox } = await this.storage.withOutboxLock(
      async () => {
        const [jaSnapshots, rawOutbox] = await Promise.all([
          this.storage.getSnapshotsByChannel("ja"),
          this.storage.readOutbox(),
        ]);
        return { snapshots: jaSnapshots, outbox: rawOutbox };
      },
    );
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

    batch(() => {
      this.authoritativeSnapshotsById.set(nextSnaps);
      this.pendingOutboxEvents.set(nextPending);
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

  startQuizRound(options: StartQuizRoundOptions = {}): JaQuizSessionState {
    const roundId = ++this.roundCounter;
    this.settlingQuiz = false;
    this.lastAnswerSaveFailed.set(false);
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

    this.lastAnswerSaveFailed.set(false);
    this.quizSession.set(nextSession);

    const res = await this.enqueueJaEvent({
      channel: "ja",
      entity_type: "ja_kana",
      entity_id: outcome.target.id,
      kind: "ja_kana_quiz",
      payload: {
        correct: outcome.correct,
        hint_used: outcome.hintUsed,
      },
    });

    if (!this.disposed && !res.ok) {
      this.lastAnswerSaveFailed.set(true);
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
      this.settlingQuiz
    ) {
      return;
    }

    const isCompletingRound =
      currentSession.currentIndex + 1 >= currentSession.questions.length;

    if (isCompletingRound) {
      // R3 invariant: await all queued persistence writes in this round before
      // computing JA-3 mastery gains so failed enqueues never produce fake lit/unlock claims.
      this.settlingQuiz = true;
      try {
        await this.flushPendingWrites();
      } finally {
        this.settlingQuiz = false;
      }

      if (this.disposed) {
        return;
      }
      const latestSession = this.quizSession();
      if (
        !latestSession ||
        latestSession.roundId !== currentSession.roundId ||
        latestSession.phase !== "question" ||
        latestSession.currentAnswer === null
      ) {
        return;
      }

      const completedSession = advanceQuizSession(
        latestSession,
        this.kanaStateById(),
      );
      this.hintUsedForCurrentQuestion = this.hintMode();
      this.lastAnswerSaveFailed.set(false);
      this.quizSession.set(completedSession);
      this.stopAudio();
      this.mobileView.set("complete");
      return;
    }

    const nextSession = advanceQuizSession(
      currentSession,
      this.kanaStateById(),
    );
    this.hintUsedForCurrentQuestion = this.hintMode();
    this.lastAnswerSaveFailed.set(false);
    this.quizSession.set(nextSession);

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
  ): Promise<RecordJaEventResult> {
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
          if (!this.disposed) {
            this.storageNotice.set(
              `进度保存失败，已保留原有进度（${code}）`,
            );
          }
          return { ok: false, errorCode: code };
        }

        if (!enqueueRes.ok) {
          if (!this.disposed) {
            this.storageNotice.set(
              `进度保存失败：本地存储空间不足，已保留原有进度（${enqueueRes.code}）`,
            );
          }
          return { ok: false, errorCode: enqueueRes.code };
        }

        if (!this.disposed) {
          this.storageNotice.set(null);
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

function syncWatermarkKey(state: SyncState): string {
  return `${state.cursor}:${state.lastServerSeq}:${state.lastSyncedAt ?? "none"}`;
}

export function createJaStore(options: JaStoreOptions): JaStore {
  return new JaStore(options);
}
