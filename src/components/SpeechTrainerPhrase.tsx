import React, { useEffect, useMemo, useState, useContext, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  useWindowDimensions,
  Image,
  ImageBackground,
  TouchableOpacity,
  Alert,
} from 'react-native';
import LinearGradient from 'react-native-linear-gradient';

import { SpeechCompareEngine, SpeechCompareSnapshot, normalizeText } from './SpeechCompare';
import { MssHintTracker } from '../tasks/mssHintTracker';
import type {DifficultyLevel} from '../tasks/mssAlgorithm';
import { trainerLog, type TrainerDiag } from '../speech/trainerDiag';
import { speakAndListen } from '../speech/flow/speechOrchestrator';
import { TtsCoordinator } from '../speech/tts/TtsCoordinator';
import { AsrService } from '../speech/asr/AsrService';
import { CommandAsrSessionManager } from '../speech/commands/CommandAsrSessionManager';
import { CommandExecutor } from '../speech/commands/CommandExecutor';
import { createTrainerActions, runNextPhraseAction, TrainerActions } from '../speech/actions/TrainerActions';
import { AsrResultEvent } from '../speech/asr/types';
import { routeAsrResultByRole } from '../speech/asr/AsrEventRouter';
import { handleTrainingAsrResult } from './trainingAsrResultHandler';
import { createMatchedIntent } from '../application/MatchedOperationUseCase';
import { SoundEffectsService } from '../speech/sound/SoundEffectsService';
import {registerDebugCommandSessionControls} from '../debug/debugSpeech';

import {
  SpItem,
  Tvariant,
  toReverse,
  saveVariantsToPhrase,
  generatePseudoUniqueId,
} from '../db/speechDb';

import { AnchoredOverlay } from './AnchoredOverlay';
import { VariantPicker } from './VariantPicker';
import Toolbar from './Toolbar';
import { Appbar, FAB, Portal, Modal, RadioButton } from 'react-native-paper';
import { AppContext } from '../../App';
import {
  LearnTask,
} from '../helpers/getNextItemUid';
import { getAsrEngineId } from '../speech/asr/AsrService';
import Svg from 'react-native-svg';
import SvgTest from './SvgTest';
import { SvgButton } from './SvgButton';
import { GradientPanel } from './GradientPanel';
import { canStartTrainerSpeech, findTrainerPhraseRowIndex, hasSelectedTrainerPhrase, subscribeToTrainerPhraseChanges,
  subscribeToTrainerTaskRevisionChanges, captureTrainerActivationGuard as captureTrainerActivationGuardImpl } from './trainerTaskSubscription';
import { runMatchedTrainerContinuation } from './matchedTrainerContinuation';
import { runTrainerSpeechStep } from './trainerSpeechStep';
/**
 * Variant statistics (UI only)
 */
export type VariantStat = {
  text: string;
  count: number;
};

type ComparisonInput = Pick<AsrResultEvent, 'type' | 'text'> & Partial<Pick<AsrResultEvent, 'engineId' | 'sessionId' | 'sessionRole'>>;

let nextComponentId = 0;
let nextRunId = 0;

export default function SpeechTrainerPhrase({initialItems}: {initialItems: SpItem[]}) {
  const instanceRef = useRef<number | null>(null);
  if (instanceRef.current === null) instanceRef.current = ++nextComponentId;
  const componentInstanceId = instanceRef.current;
  const latestRunRef = useRef<number | null>(null);
  const currentDiag = (source?: string): TrainerDiag => ({
    componentInstanceId, trainerLoopRunId: latestRunRef.current, source,
  });
  useEffect(() => {
    trainerLog(currentDiag(), 'SpeechTrainerPhrase MOUNT');
    return () => trainerLog(currentDiag(), 'SpeechTrainerPhrase UNMOUNT');
  }, []);

  const ctx = useContext(AppContext);
  const initialTaskSnapshot = ctx?.taskState.getTaskSnapshot();
  const trainerPageActive = ctx?.currPage === 'main' && ctx.startupStatus === 'ready';
  const initialActivation = useRef(true);
  const trainerActiveRef = useRef(trainerPageActive);
  const canTrain = () => trainerActiveRef.current && ctx?.isStartupReady() === true;
  const previousTrainerPageActiveRef = useRef(trainerPageActive);
  const trainerLifecycleGenerationRef = useRef(0);
  if (previousTrainerPageActiveRef.current !== trainerPageActive) {
    previousTrainerPageActiveRef.current = trainerPageActive;
    trainerLifecycleGenerationRef.current += 1;
  }
  trainerActiveRef.current = trainerPageActive;
  const commandSessionManagerRef = useRef<CommandAsrSessionManager | null>(null);
  const mssHintTrackerRef = useRef(new MssHintTracker());
  const screenSize = useWindowDimensions();
  const isLandscape = screenSize.width > screenSize.height;
  
  // ============================================================
  // Core trainer state
  // ============================================================
  const [items, setItems] = useState<SpItem[]>(initialItems);
  const itemsRef = useRef<SpItem[]>(items);
  itemsRef.current = items;
  const [phraseIndex, setPhraseIndex] = useState(() =>
    findTrainerPhraseRowIndex(initialItems, initialTaskSnapshot?.phraseUid ?? null));
  const phraseIndexRef = useRef(phraseIndex);
  phraseIndexRef.current = phraseIndex;
  const [phase, setPhase] = useState<'speaking' | 'listening' | 'idle'>('idle');
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  useEffect(() => {
    trainerLog(currentDiag(), 'PHASE', {phase, phraseIndex});
  }, [phase, phraseIndex]);
  const trainerSelectionReadyRef = useRef(phraseIndex >= 0);
  const [reverseMode, setReverseMode] = useState(() => initialTaskSnapshot?.reverseMode ?? false);
  const trainingEngineId = initialTaskSnapshot
    ? getAsrEngineId(initialTaskSnapshot.reverseMode)
    : null;
  const getConfirmedTrainingEngineId = () => {
    const snapshot = ctx?.taskState.getTaskSnapshot();
    if (!snapshot) throw new Error('Confirmed task snapshot is not loaded');
    return getAsrEngineId(snapshot.reverseMode);
  };
  const [showCurrentItem, setShowCurrentItem] = useState(false);
  const [openWordCounter, setOpenWordCounter] = useState(0); // Счетчик для принудительного обновления при открытии слова
  const [counterText,setCounterText] = useState(() => {
    const task = initialTaskSnapshot?.taskList.find(t => t.name === initialTaskSnapshot.selectedTaskName);
    return task ? `${(reverseMode ? task.indr : task.indf) + 1}/${task.itemUids.length}` : '0/0';
  });
  const updateCounterText = (task:LearnTask, directionIsReverse = reverseMode)=>{
    setCounterText(`${directionIsReverse?task.indr+1:task.indf+1}/${task.itemUids.length}`);
  };

  function idleWithoutSelectedPhrase() {
    trainerSelectionReadyRef.current = false;
    setPhraseIndex(-1);
    setListeningStartedAt(null);
    trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'noSelection'});
    setPhase('idle');
    void commandSessionManagerRef.current?.deactivate();
    void TtsCoordinator.stop(currentDiag('noSelection')).catch(err => console.warn('Failed to stop TTS without selected phrase', err));
    void AsrService.stopSession().catch(err => console.warn('Failed to stop ASR without selected phrase', err));
    void AsrService.stopAudioCapture().catch(err => console.warn('Failed to stop audio capture without selected phrase', err));
  }
  
  function captureTrainerActivationGuard() {
    return captureTrainerActivationGuardImpl(
      canTrain,
      () => trainerLifecycleGenerationRef.current,
    );
  }

  async function activateCurrentTaskItem(nextItems: SpItem[]) {
    const isCurrentActivation = captureTrainerActivationGuard();
    if (!ctx || !isCurrentActivation()) return;
    trainerSelectionReadyRef.current = false;
    setPhraseIndex(-1);
    setListeningStartedAt(null);
    trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'activateCurrentTaskItem'});
    setPhase('idle');
    const result = await ctx.trainingController.selectCurrentPhrase();
    if (!isCurrentActivation()) return;
    const snapshot = ctx.taskState.getTaskSnapshot();
    setReverseMode(snapshot?.reverseMode ?? false);
    const task = snapshot?.taskList.find(value => value.name === snapshot.selectedTaskName);
    if (task) updateCounterText(task as LearnTask, snapshot!.reverseMode);

    const phraseUid = result.status === 'selected' ? snapshot?.phraseUid : null;
    const nextIndex = findTrainerPhraseRowIndex(nextItems, phraseUid ?? null);
    if (nextIndex < 0) {
      if (phraseUid != null) console.warn(`Trainer phrase UID is missing from loaded phrase rows: ${phraseUid}`);
      idleWithoutSelectedPhrase();
      return;
    }
    trainerSelectionReadyRef.current = true;
    setPhraseIndex(nextIndex);
  }
  
  // ============================================================
  // ASR integration (SINGLE SOURCE)
  // ============================================================
  const [lastAsrResult, setLastAsrResult] = useState<ComparisonInput | null>(null);
  const lastAsrResultRoleRef = useRef<AsrResultEvent['sessionRole'] | null>(null);
  const [variantBuffer, setVariantBuffer] = useState<Map<string, VariantStat>>(
    new Map(),
  );
  // ============================================================
  // Current word (reported by SpeechCompare)
  // ============================================================
  const [currentWord, setCurrentWord] = useState('');
  const [compareSnapshot, setCompareSnapshot] = useState<SpeechCompareSnapshot>({
    asrResult: '',
    matchedWords: [],
    status: '',
  });
  const [listeningStartedAt, setListeningStartedAt] = useState<number | null>(
    null,
  );
  const handlingMatchRef = useRef(false);
  const stoppingAfterErrorRef = useRef(false);
  const compareEngineRef = useRef<SpeechCompareEngine>(new SpeechCompareEngine(''));

  // [CM_XA_01] [CS_XA_01] Проверяет Training Vosk identity перед запуском Command ASR.
  async function ensureCommandSession(
    trainingSession: Awaited<ReturnType<typeof AsrService.startSession>>,
    isCancelled: () => boolean = () => !canTrain(),
  ) {
    if (!canTrain() || !trainingSession || isCancelled() || !trainingSession.engineId.startsWith('vosk-')) return;
    if (trainingSession.engineId !== getConfirmedTrainingEngineId()
        || !AsrService.isActiveSession(trainingSession.engineId, trainingSession.sessionId, 'training')) return;
    if (isCancelled()) return;
    await commandSessionManagerRef.current?.activate();
  }

  // ============================================================
  // Current phrase
  // ============================================================
  const hasData = items.length > 0;
  const hasSelectedPhrase = hasSelectedTrainerPhrase(items, phraseIndex);
  const rawItem = hasSelectedPhrase ? items[phraseIndex] : null;
  const currentItem = useMemo(() => {
    if (!rawItem) return null;
    return reverseMode ? toReverse(rawItem) : rawItem;
  }, [rawItem, reverseMode]);
  const currentQuestion = currentItem?.q ?? '';
  const updateAnswerDifficulty = async (difficulty: DifficultyLevel) => {
    if (
      !ctx ||
      !canTrain() ||
      phaseRef.current !== 'listening' ||
      !rawItem ||
      manualDifficultyUpdateInFlightRef.current ||
      handlingMatchRef.current ||
      difficulty === answerDifficultyRef.current
    ) return;

    const phraseUid = rawItem.uid;
    const direction = reverseMode ? 'reverse' : 'forward';
    manualDifficultyUpdateInFlightRef.current = true;
    setManualDifficultyUpdatePending(true);
    let completeManualUpdate!: () => void;
    const manualUpdateCompletion = new Promise<void>(resolve => {
      completeManualUpdate = resolve;
    });
    manualDifficultyCompletionRef.current = manualUpdateCompletion;
    try {
      const result = await ctx.setPhraseDifficulty.execute({
        phraseUid,
        direction,
        difficulty,
      });
      if (result.status !== 'committed') {
        Alert.alert('Difficulty not saved', 'The previous Difficulty remains active. Try again.');
        return;
      }
      const property = reverseMode ? 'dfcltR' : 'dfcltF';
      setItems(current => {
        const updated = current.map(item =>
          item.uid === phraseUid ? {...item, [property]: difficulty} : item,
        );
        itemsRef.current = updated;
        return updated;
      });
      answerDifficultyRef.current = difficulty;
      setAnswerDifficulty(difficulty);
    } catch (error) {
      console.warn('Failed to save manual phrase Difficulty', error);
      Alert.alert('Difficulty not saved', 'The previous Difficulty remains active. Try again.');
    } finally {
      manualDifficultyUpdateInFlightRef.current = false;
      setManualDifficultyUpdatePending(false);
      if (manualDifficultyCompletionRef.current === manualUpdateCompletion) {
        manualDifficultyCompletionRef.current = null;
      }
      completeManualUpdate();
    }
  };

  const [answerDifficulty, setAnswerDifficulty] = useState<DifficultyLevel>(() =>
    (reverseMode ? rawItem?.dfcltR : rawItem?.dfcltF) ?? 4,
  );
  const answerDifficultyRef = useRef(answerDifficulty);
  answerDifficultyRef.current = answerDifficulty;
  const manualDifficultyUpdateInFlightRef = useRef(false);
  const manualDifficultyCompletionRef = useRef<Promise<void> | null>(null);
  const [manualDifficultyUpdatePending, setManualDifficultyUpdatePending] = useState(false);
  useEffect(() => {
    const nextDifficulty = (reverseMode ? rawItem?.dfcltR : rawItem?.dfcltF) ?? 4;
    answerDifficultyRef.current = nextDifficulty;
    setAnswerDifficulty(nextDifficulty);
    mssHintTrackerRef.current.reset();
  }, [rawItem?.uid, reverseMode]);
  const currentQuestionRef = useRef(currentQuestion);
  currentQuestionRef.current = currentQuestion;
  const trainerActionsRef = useRef<TrainerActions | null>(null);
  if (!trainerActionsRef.current) trainerActionsRef.current = createTrainerActions({
    getCurrentQuestion: () => currentQuestionRef.current,
    repeatQuestion: (question, engineId, isCancelled) =>
      speakAndListen(question, engineId, isCancelled, currentDiag('repeatQuestion')),
    suggestCurrentWord: async isCancelled => {
      if (!hasSelectedTrainerPhrase(itemsRef.current, phraseIndexRef.current)) return;
      const word = compareEngineRef.current.getCurrentWord();
      if (!word) return;
      mssHintTrackerRef.current.recordWordHint(normalizeText(word));
      const isCurrentActivation = captureTrainerActivationGuard();
      await speakAndListen(word, getConfirmedTrainingEngineId(), () => isCancelled() || !isCurrentActivation(), currentDiag('suggestWord'));
    },
    getTrainingEngineId: getConfirmedTrainingEngineId,
    isActive: canTrain,
    nextPhrase: isCancelled => runNextPhraseAction(async () => {
      const result = await ctx?.trainingController.nextPhrase(isCancelled);
      if (result?.status === 'no-eligible' && canTrain()) {
        Alert.alert('No phrases available', 'Try again after the repeat interval.');
      }
      return result;
    }),
  });
  if (!commandSessionManagerRef.current) {
    commandSessionManagerRef.current = new CommandAsrSessionManager(
      AsrService,
      TtsCoordinator,
      undefined,
      new CommandExecutor(trainerActionsRef.current),
    );
  }
  useEffect(() => {
    if (!__DEV__ || !trainerPageActive) return;
    const manager = commandSessionManagerRef.current;
    if (!manager) return;
    return registerDebugCommandSessionControls({
      activate: async () => {
        const trainingSession = AsrService.getActiveSessionIdentity('training');
        await ensureCommandSession(trainingSession);
      },
      deactivate: () => manager.deactivate(),
      getActiveSession: () => trainerActiveRef.current ? manager.activeSession : null,
    });
  }, [trainerPageActive]);
  const trainerActions = trainerActionsRef.current;

  useEffect(() => {
    if (!ctx) return;
    return subscribeToTrainerPhraseChanges(ctx.taskState, canTrain, snapshot => {
      setReverseMode(snapshot.reverseMode);
      const directionChanged = snapshot.reverseMode !== reverseMode;
      if (directionChanged) {
        setListeningStartedAt(null);
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'directionChanged'});
        setPhase('idle');
        void commandSessionManagerRef.current?.deactivate();
        void AsrService.stopSession().catch(err => console.warn('Failed to stop ASR after direction change', err));
        void AsrService.stopAudioCapture().catch(err => console.warn('Failed to stop audio capture after direction change', err));
      }
      if (!canTrain()) return;
      const task = snapshot.taskList.find(value => value.name === snapshot.selectedTaskName);
      if (!task) return;
      updateCounterText(task as LearnTask, snapshot.reverseMode);
      const nextIndex = findTrainerPhraseRowIndex(itemsRef.current, snapshot.phraseUid);
      if (nextIndex < 0) {
        idleWithoutSelectedPhrase();
        return;
      }
      setListeningStartedAt(null);
      setPhraseIndex(nextIndex);
    });
  }, [ctx?.taskState, reverseMode]);

  useEffect(() => {
    if (!ctx) return;
    return subscribeToTrainerTaskRevisionChanges(ctx.taskState, () => {
      if (canTrain()) {
        void activateCurrentTaskItem(itemsRef.current);
      }
    });
  }, [ctx?.taskState]);

  const currentAnswer = currentItem?.a ?? '';
  const perAnswerVariants: Tvariant[] = useMemo(
    () => rawItem?.variants ?? [],
    [rawItem?.variants],
  );




  useEffect(() => () => {
    const wasTrainerActive = trainerActiveRef.current;
    trainerActiveRef.current = false;
    void commandSessionManagerRef.current?.deactivate();
    if (wasTrainerActive) {
      void TtsCoordinator.stop(currentDiag('trainerExit')).catch(err => console.warn('Failed to stop TTS on trainer exit', err));
    }
    void AsrService.stopSession().catch(err => console.warn('Failed to stop ASR on trainer exit', err));
    void AsrService.stopAudioCapture().catch(err => console.warn('Failed to stop audio capture on trainer exit', err));
  }, []);

  useEffect(() => {
    if (initialActivation.current) {
      initialActivation.current = false;
      if (canTrain()) return; // Startup already activated the confirmed phrase.
    }
    if (!canTrain()) {
      void commandSessionManagerRef.current?.deactivate();
      if (ctx?.currPage !== 'main') {
        trainerActiveRef.current = false;
        trainerSelectionReadyRef.current = false;
        setPhraseIndex(-1);
        setListeningStartedAt(null);
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'outsideTrainer'});
        setPhase('idle');
      }
      void AsrService.stopSession().catch(err => console.warn('Failed to stop ASR outside trainer', err));
      void AsrService.stopAudioCapture().catch(err => console.warn('Failed to stop audio capture outside trainer', err));
      return;
    }

    trainerActiveRef.current = true;
    trainerSelectionReadyRef.current = false;
    if (!trainingEngineId || !trainingEngineId.startsWith('vosk-')) void commandSessionManagerRef.current?.deactivate();
    void activateCurrentTaskItem(itemsRef.current);
  }, [ctx?.currPage, trainingEngineId]);

  // ============================================================
  // ASR subscription (THE ONLY ONE)
  // ============================================================
  useEffect(() => {
    const unsubscribe = AsrService.subscribeResults(evt => {
      if (!canTrain()) return;
      routeAsrResultByRole(evt, {
        command: commandEvent => commandSessionManagerRef.current?.handleResult(commandEvent),
        training: trainingEvent => handleTrainingAsrResult(trainingEvent, phaseRef.current === 'listening', {
          isActiveSession: (engineId, sessionId) => AsrService.isActiveSession(engineId, sessionId),
          stopSession: (engineId, sessionId) => {
            if (stoppingAfterErrorRef.current) return;
            stoppingAfterErrorRef.current = true;
            AsrService.stopSession(engineId, sessionId)
              .catch(err => {
                console.warn('Failed to stop ASR session after error', err);
              })
              .finally(() => {
                stoppingAfterErrorRef.current = false;
              });
          },
          onError: () => {
            trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'trainingAsrError'});
            setPhase('idle');
            setListeningStartedAt(null);
          },
          onListeningResult: event => {
            lastAsrResultRoleRef.current = event.sessionRole;
            setLastAsrResult(event);
          },
          addPartialVariant: norm => setVariantBuffer(prev => {
            const next = new Map(prev);
            const v = next.get(norm);

            next.set(norm, {
              text: norm,
              count: v ? v.count + 1 : 1,
            });

            return next;
          }),
        }),
      });
    });
    return () => {
      // Invalidate command async work before removing the shared result subscription.
      void commandSessionManagerRef.current?.deactivate();
      unsubscribe();
    };
  }, []);

  // ============================================================
  // Reset variant buffer on new phrase
  // ============================================================
  useEffect(() => {
    setVariantBuffer(new Map());
    lastAsrResultRoleRef.current = null;
    setLastAsrResult(null);

    compareEngineRef.current.reset(currentAnswer);
    setCompareSnapshot(compareEngineRef.current.getSnapshot());
    setCurrentWord(compareEngineRef.current.getCurrentWord());
  }, [phraseIndex]);

  useEffect(() => {
    compareEngineRef.current.reset(currentAnswer);
    setCompareSnapshot(compareEngineRef.current.getSnapshot());
    setCurrentWord(compareEngineRef.current.getCurrentWord());
  }, [currentAnswer]);

  useEffect(() => {
    if (!canTrain()) return;
    const matchedWordCountBefore = compareEngineRef.current.getSnapshot().matchedWords.length;
    const phraseUidAtCompare = rawItem?.uid ?? null;
    const comparedEvent = lastAsrResult;
    const matched = compareEngineRef.current.process(
      comparedEvent?.text ?? null,
      perAnswerVariants,
      reverseMode
    );

    if (lastAsrResult?.text) {
      console.log('[PhraseMatch] Compared ASR result', {
        text: lastAsrResult.text,
        type: lastAsrResult.type,
        matched,
        status: compareEngineRef.current.getSnapshot().status,
        phase,
      });
    }

    const snapshot = compareEngineRef.current.getSnapshot();
    setCompareSnapshot(snapshot);
    setCurrentWord(compareEngineRef.current.getCurrentWord());

    if (
      snapshot.matchedWords.length > matchedWordCountBefore
      && lastAsrResultRoleRef.current === 'training'
      && phaseRef.current === 'listening'
    ) {
      void SoundEffectsService.play('keypress').catch(error => {
        console.warn('Failed to play word match sound', error);
      });
    }

    if (matched) {
      if (phraseUidAtCompare) void handleMatched(false, comparedEvent, phraseUidAtCompare).catch(() => undefined);
    }
  }, [lastAsrResult, perAnswerVariants, openWordCounter]);

  // ============================================================
  // Trainer loop
  // ============================================================
  useEffect(() => {
    const diag = {componentInstanceId, trainerLoopRunId: ++nextRunId};
    latestRunRef.current = diag.trainerLoopRunId;
    const gate = {
      startupReady: canTrain(),
      hasSelectedPhrase,
      trainerActive: trainerPageActive,
      activationReady: trainerSelectionReadyRef.current,
    };
    const allowed = canStartTrainerSpeech(gate);
    const state = {
      phraseIndex, currentQuestion, hasSelectedPhrase, trainerPageActive,
      trainerSelectionReady: gate.activationReady, canTrain: gate.startupReady,
      canStartTrainerSpeech: allowed, currPage: ctx?.currPage, startupStatus: ctx?.startupStatus,
    };
    trainerLog(diag, '[TrainerLoop] EFFECT', state);
    if (!allowed) {
      trainerLog(diag, '[TrainerLoop] START BLOCKED', state);
      if (!hasSelectedPhrase && ctx?.currPage === 'main') {
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'startBlocked'});
        setPhase('idle');
      }
      return;
    }

    let cancelled = false;
    const isCurrentTrainerActivation = captureTrainerActivationGuard();
    const isCancelled = () => cancelled || !isCurrentTrainerActivation();
    const timerId = setTimeout(() => {
      trainerLog(diag, '[TrainerLoop] TIMER FIRED', {phraseIndex, cancelled});
      void runTrainerSpeechStep({
        diag,
        question: currentQuestion,
        engineId: getConfirmedTrainingEngineId(),
        isCancelled,
        speakAndListen,
        ensureCommandSession,
        onSpeaking: () => setPhase('speaking'),
        onListening: startedAt => {
          setListeningStartedAt(startedAt);
          setPhase('listening');
        },
        onError: error => {
          console.warn('Failed to run speak/listen step', error);
          setListeningStartedAt(null);
          trainerLog(diag, 'IDLE_REQUEST', {source: 'speechStepError'});
          setPhase('idle');
        },
        onCommandSessionError: error => console.warn('Failed to start Command ASR', error),
      });
    }, 300);
    trainerLog(diag, '[TrainerLoop] START SCHEDULED', {phraseIndex, delayMs: 300});

    return () => {
      cancelled = true;
      clearTimeout(timerId);
      trainerLog(diag, '[TrainerLoop] EFFECT CLEANUP', {
        phraseIndex: phraseIndexRef.current, scheduledPhraseIndex: phraseIndex,
        cancelled, trainerActive: trainerActiveRef.current,
      });
      // Let an utterance finish when leaving for TaskEditor. The cancellation
      // predicate above prevents its continuation from allocating training ASR.
      if (trainerActiveRef.current) {
        void TtsCoordinator.stop({...diag, source: 'effectCleanup'}).catch(err => console.warn('Failed to cancel trainer TTS', err));
      }
    };
  }, [phraseIndex, hasSelectedPhrase, currentQuestion, ctx?.currPage, ctx?.startupStatus]);



  // ============================================================
  // Variant UI helpers
  // ============================================================
  const savedVariantsForCurrentWord: string[] = useMemo(() => {
    if (!currentWord) return [];
    if (!perAnswerVariants || perAnswerVariants.length === 0) {
      return [];
    }
    const entry = perAnswerVariants.find(v => v.word === currentWord);

    return entry?.variants ?? [];
  }, [perAnswerVariants, currentWord]);

  // ============================================================
  // Phrase matched callback
  // ============================================================
  async function handleMatched(
    resetStreakOnError: boolean = false,
    matchedEvent: ComparisonInput | null = null,
    capturedPhraseUid: string | null = rawItem?.uid ?? null,
  ) {
    const isCurrentTrainerActivation = captureTrainerActivationGuard();
    if (!isCurrentTrainerActivation()) return;
    const matchedItem = rawItem;
    console.log('[PhraseMatch] handleMatched called', {
      uid: matchedItem?.uid,
      phase,
      alreadyHandling: handlingMatchRef.current,
      resetStreakOnError,
      listeningStartedAt,
    });
    if (!matchedItem || !capturedPhraseUid || phase !== 'listening' || handlingMatchRef.current) {
      console.warn('[PhraseMatch] handleMatched skipped', {
        hasRawItem: Boolean(rawItem),
        phase,
        alreadyHandling: handlingMatchRef.current,
      });
      return;
    }
    handlingMatchRef.current = true;
    const matchedDiag = currentDiag('confirmation');

    try {
      const pendingDifficultyUpdate = manualDifficultyCompletionRef.current;
      if (pendingDifficultyUpdate) await pendingDifficultyUpdate;
      if (!isCurrentTrainerActivation()) return;
      const difficultyForAnswer = answerDifficultyRef.current;
      setPhase('speaking');
      await AsrService.stopSession();
      if (!isCurrentTrainerActivation()) return;
      console.log('[PhraseMatch] Submitting matched intent', { uid: matchedItem.uid });

      const totalWordCount = normalizeText(currentAnswer).split(' ').filter(Boolean).length;
      const hints = mssHintTrackerRef.current.snapshot(totalWordCount);
      const intent = createMatchedIntent({
        phraseUid: capturedPhraseUid,
        item: matchedItem,
        currentAnswer,
        listeningStartedAt,
        direction: reverseMode ? 'reverse' : 'forward',
        difficultyAtAnswer: difficultyForAnswer,
        hints,
        resetStreakOnError,
        asrEvent: matchedEvent,
      });
      const result = await runMatchedTrainerContinuation(
        () => ctx?.matchedOperation.execute(intent),
        operationResult => operationResult.status === 'committed',
        isCurrentTrainerActivation,
        async result => {
          if (result.status !== 'committed') return;
      const updatedItems = itemsRef.current.map(it =>
        it.uid === matchedItem.uid ? { ...it, ...result.itemPatch } : it,
      );
      console.log('[PhraseMatch] Advanced task cursor', {
        nextUid: result.snapshot.phraseUid,
      });

      setItems(updatedItems);
      setListeningStartedAt(null);
      const currTask = result.snapshot.taskList.find(task => task.name === result.snapshot.selectedTaskName);
      if (!currTask) {
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'missingTask'});
        setPhase('idle');
        return;
      }
      updateCounterText(currTask as LearnTask);
      const nextIndex = result.snapshot.phraseUid
        ? updatedItems.findIndex(item => item.uid === result.snapshot.phraseUid)
        : -1;
      if (nextIndex < 0) {
        console.warn('[PhraseMatch] Next phrase not found in loaded items', {
          nextUid: result.snapshot.phraseUid,
        });
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'nextPhraseMissing'});
        setPhase('idle');
        await AsrService.stopAudioCapture();
        return;
      }

      console.log('[PhraseMatch] Moving to next phrase', { nextIndex });
      if (!isCurrentTrainerActivation()) return;
      setPhraseIndex(nextIndex);
      if (!resetStreakOnError) {
        console.log('✅ Phrase complete!');
        console.log('[PhraseMatch] Starting confirmation TTS', { text: 'Correct!' });
        if (!isCurrentTrainerActivation()) return;
        await TtsCoordinator.speakAndWait('Correct!', matchedDiag);
        console.log('[PhraseMatch] Confirmation TTS finished');
      }
        },
      );
      if (!isCurrentTrainerActivation()) return;
      if (!result || result.status !== 'committed') {
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'notCommitted'});
        setPhase('idle');
        if (result?.status === 'not-committed') console.warn('Matched operation was not committed', result.reason);
        return;
      }
      console.log('[PhraseMatch] Matched operation committed', { uid: matchedItem.uid });

    } catch (err) {
      console.error('[PhraseMatch] Failed while completing phrase', err);
      throw err;
    } finally {
      handlingMatchRef.current = false;
      console.log('[PhraseMatch] handleMatched finished');
      trainerLog(matchedDiag, 'MATCHED_FINISHED', {
        phraseIndex: phraseIndexRef.current, phase: phaseRef.current, latestRun: latestRunRef.current,
      });
    }
  }

  async function handleSaveVariants(selected: string[]) {
    if (!canTrain()) return;
    if (!rawItem || !currentWord) return;

    const prev = rawItem.variants ?? [];
    let updated: Tvariant[];

    const existing = prev.find(v => v.word === currentWord);

    if (existing) {
      updated = prev.map(v =>
        v.word === currentWord
          ? {
            ...v,
            variants: Array.from(new Set([...v.variants, ...selected])),
          }
          : v,
      );
    } else {
      updated = [...prev, { word: currentWord, variants: selected }];
    }

    // 1️⃣ DB
    await saveVariantsToPhrase(rawItem.uid, updated);

    // 2️⃣ React state (немедленно)
    setItems(prevItems =>
      prevItems.map(it =>
        it.uid === rawItem.uid ? { ...it, variants: updated } : it,
      ),
    );
  }

  const variantStatsFromASR: VariantStat[] = useMemo(() => {
    return Array.from(variantBuffer.values())
      .filter(v => v.count >= 2)
      .sort((a, b) => b.count - a.count);
  }, [variantBuffer]);

  const showVariantButton =
    savedVariantsForCurrentWord.length > 0 || variantStatsFromASR.length > 0;

  async function handleStartListeningPress() {
    if (phase !== 'idle' || !rawItem || !canTrain()) {
      return;
    }
    const isCurrentTrainerActivation = captureTrainerActivationGuard();

    try {
      setPhase('listening');
      mssHintTrackerRef.current.reset();
      setAnswerDifficulty((reverseMode ? rawItem.dfcltR : rawItem.dfcltF) ?? 4);
      await AsrService.stopSession();
      if (!isCurrentTrainerActivation()) return;
      const trainingSession = await AsrService.startSession({ engineId: getConfirmedTrainingEngineId() });
      if (!isCurrentTrainerActivation()) {
        if (trainingSession) {
          await AsrService.stopSession(trainingSession.engineId, trainingSession.sessionId, 'training');
        }
        return;
      }
      void ensureCommandSession(trainingSession, () => !isCurrentTrainerActivation())
        .catch(err => console.warn('Failed to start Command ASR', err));
      setListeningStartedAt(Date.now());
    } catch (e) {
      if (isCurrentTrainerActivation()) {
        trainerLog(currentDiag(), 'IDLE_REQUEST', {source: 'manualListenError'});
        setPhase('idle');
      }
      console.warn('Failed to start ASR session manually', e);
    }
  }

  const openWordDisabled = phase !== 'listening';
  const styles = isLandscape ? lStyles : pStyles;
  const openWordStyle = openWordDisabled ? { opacity: 0.5 } : {};
  const matchedText = compareSnapshot.matchedWords.join(' ');
  const matchedTextDlm = matchedText ? "  " : "";
  // ============================================================
  // Render
  // ============================================================
  return (
    <View style={[styles.root, { width: screenSize.width }]}>
      {!hasData && <Text>Loading phrases...</Text>}

      {hasData && (
        <>
          <Toolbar>
            {(savedVariantsForCurrentWord.length > 0 ||
              variantStatsFromASR.length > 0) && (

                <AnchoredOverlay
                  anchor={({ onPress }) => (
                    <Appbar.Action icon="list-status" onPress={onPress} />
                  )}>
                  {({ close }) => (
                    <VariantPicker
                      variantsFromDatabase={savedVariantsForCurrentWord}
                      variantsFromASR={variantStatsFromASR}
                      currentWord={currentWord}
                      onCancel={close}
                      onSave={selected => {
                        handleSaveVariants(selected);
                        close();
                      }}
                    />
                  )}
                </AnchoredOverlay>
              )}
          </Toolbar>
          {/* Всплывающее окно с подсказкой */}
          <Portal>
            <Modal visible={showCurrentItem} onDismiss={() => setShowCurrentItem(false)} contentContainerStyle={{ justifyContent: 'center', alignItems: 'center' }}>
              <LinearGradient
                style={[fieldStylesCommon.modalDetailsOfItem, { width: screenSize.width * 0.9 }]}
                colors={['rgba(20,30,48,1)', 'rgba(36,59,85,0.95)']}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}>
                <View style={{ width: screenSize.width * 0.9, padding: 20 }}>
                  <Text style={[pFieldstyles.fieldCaption, fieldStylesCommon.fldCaptionColor]}>Current question:</Text>
                  <Text style={pFieldstyles.fieldValue}>{currentQuestion}</Text>
                  <Text style={[pFieldstyles.fieldCaption, fieldStylesCommon.fldCaptionColor, { marginTop: 20 }]}>Current answer:</Text>
                  <Text style={pFieldstyles.fieldValue}>{currentAnswer}</Text>
                </View>
              </LinearGradient>
            </Modal>
          </Portal>
          <View style={styles.questionSection}>
            <GradientPanel label="Current question:" mainText={currentQuestion} counterText={counterText}

            onPress={() => {
              if (phaseRef.current === 'listening') {
                mssHintTrackerRef.current.recordFullPhraseHint();
              }
              setShowCurrentItem(true);
            }} />
          </View>
        </>
      )}
      <View style={styles.asrResultSection}>
        <GradientPanel label="Current ASR result:"
          mainText={matchedText}
          suffixText={compareSnapshot.asrResult}
          statusText={compareSnapshot.status}
          onPress={async () => { 
            const isCurrentTrainerActivation = captureTrainerActivationGuard();
            if (phaseRef.current === 'listening') mssHintTrackerRef.current.recordFullPhraseHint();
            if(currentItem && isCurrentTrainerActivation()){
              await speakAndListen(currentItem.a, getConfirmedTrainingEngineId(), () => !isCurrentTrainerActivation(), currentDiag('answer'));
            }
          }}
          />
      </View>
      <View style={styles.buttonSection}>
        {phase === 'idle' && (
          <View style={styles.manualStartButton}>
            <FAB
              icon="microphone"
              size="large"
              onPress={handleStartListeningPress}
            />
          </View>
        )}
        <SvgButton title="Skip Phrase" iconId='skipPhrase' onPress={() => {
          trainerActions.nextPhrase().catch(err => {
            console.warn('Failed to skip phrase', err);
          });
        }} width={isLandscape ? 120 : 150} />
        {rawItem && (
          <RadioButton.Group
            value={String(answerDifficulty)}
            onValueChange={value => {
              if (value === '1' || value === '2' || value === '3' || value === '4') {
                void updateAnswerDifficulty(Number(value) as DifficultyLevel);
              }
            }}
          >
            <View style={{flexDirection: 'row', alignItems: 'center', justifyContent: 'center'}}>
              <Text style={{marginRight: 6}}>Difficulty</Text>
              {([4, 3, 2, 1] as const).map(difficulty => (
                <View key={difficulty} style={{flexDirection: 'row', alignItems: 'center'}}>
                  <RadioButton value={String(difficulty)} disabled={phase !== 'listening' || manualDifficultyUpdatePending} />
                  <Text>D{difficulty}</Text>
                </View>
              ))}
            </View>
          </RadioButton.Group>
        )}
        <SvgButton title="Open Word" iconId='openWord' onPress={() => {
          if (!canTrain() || !currentWord || phaseRef.current !== 'listening') return;
          mssHintTrackerRef.current.recordWordHint(normalizeText(currentWord));
          lastAsrResultRoleRef.current = null;
          setLastAsrResult({
            type: 'final',
            text: currentWord,
          });
          setOpenWordCounter(prev => prev + 1); // Увеличиваем счетчик при открытии слова
        }} width={isLandscape ? 120 : 150} />
        <SvgButton title="Say Word" iconId='sayWord' onPress={async () => {
          await trainerActions.suggestCurrentWord();
        }} width={isLandscape ? 120 : 150} />
      </View>
    </View>
  );
}

// ============================================================
// Styles
// ============================================================
const fieldStylesCommon = StyleSheet.create({
  modalDetailsOfItem: {
    borderRadius: 18,
    overflow: 'hidden',

    // glass / modern look
    borderWidth: 2,
    minHeight: 300,
    borderColor: "gray",

    marginTop: 15,
    marginLeft: 15,
    marginRight: 15,
  },
  fldCaptionColor: {
    color: '#9AA3B2',
  },
});

const pStyles = StyleSheet.create({
  root: {
    flex: 1,
  },
  questionSection: {
    flex: 40,
  },
  asrResultSection: {
    flex: 40,
  },
  buttonSection: {
    flex: 20,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 10
  },
  manualStartButton: {
    position: 'absolute',
    alignSelf: 'center',
    top: '50%',
    marginTop: -28,
    zIndex: 2,
  },
});

const lStyles = StyleSheet.create({
  root: {
    flex: 1,
  },
  questionSection: {
    flex: 50,
    width: "85%",
  },
  asrResultSection: {
    flex: 50,
    width: "85%",
  },
  buttonSection: {
    flex: 1,
    position: "absolute",
    top: 60,
    right: 25,
    width: 100,
    gap: 10,
  },
  manualStartButton: {
    position: 'absolute',
    alignSelf: 'center',
    top: '50%',
    marginTop: -28,
    zIndex: 2,
  },
});

const pFieldstyles = StyleSheet.create({
  fieldCaption: {
    fontSize: 13,
    marginBottom: 6,
    backgroundColor: 'transparent',
  },
  fieldValue: {
    fontSize: 18,
    fontWeight: '600',
    color: '#E6F1FF',
    lineHeight: 24,
  },
});



// data={[
//   { bottomLabel: "01", value: 10 },
//   { bottomLabel: "02", value: 15 },
//   { bottomLabel: "03", value: 20 },
//   { bottomLabel: "04", value: 88 },
//   { bottomLabel: "05", value: 60 },
//   { bottomLabel: "06", value: 45 },
//   { bottomLabel: "07", value: 72 },
//   { bottomLabel: "08", value: 30 },
//   { bottomLabel: "09", value: 88 },
//   { bottomLabel: "10", value: 60 },
//   isLandscape?"Feb 26":"Feb 2026",
//   { bottomLabel: "11", value: 60 },
//   { bottomLabel: "12", value: 45 },
//   { bottomLabel: "13", value: 72 },
//   { bottomLabel: "14", value: 30 },
//   { bottomLabel: "15", value: 88 },
//   { bottomLabel: "16", value: 10 },
//   { bottomLabel: "17", value: 15 },
//   { bottomLabel: "18", value: 20 },
//   { bottomLabel: "19", value: 88 },
//   { bottomLabel: "20", value: 60 },
//   { bottomLabel: "21", value: 45 },
//   { bottomLabel: "22", value: 72 },
//   { bottomLabel: "23", value: 30 },
//   { bottomLabel: "24", value: 88 },
//   { bottomLabel: "25", value: 60 },
//   { bottomLabel: "26", value: 60 },
//   { bottomLabel: "27", value: 45 },
//   { bottomLabel: "28", value: 72 },
//   { bottomLabel: "29", value: 30 },
//   { bottomLabel: "30", value: 88 }

// ]}

