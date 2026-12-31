import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  PanResponder,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  useWindowDimensions,
} from 'react-native';
import { Appbar, Button, Chip, DataTable, TextInput } from 'react-native-paper';
import Toolbar from './Toolbar';
import {AppContext} from '../application/AppReactContext';
import type {SharedTaskSnapshot} from '../application/AppContext';
import { runTaskTrainingCommand } from '../db/settings';
import {
  loadAllPhrases,
  SpItem,
} from '../db/speechDb';
import { Dropdown } from 'react-native-element-dropdown';
import {
  LearnTask,
} from '../helpers/getNextItemUid';
import { buildTaskItems } from '../tasks/taskBuilder';

import type {PhraseSchedulingState} from '../tasks/PhraseSchedulingPolicy';
type PreviewRow = PhraseSchedulingState & {a:string; q:string};
function convertToTaskDisplayItem(item:PreviewRow, reverse:boolean) {
  const ts = reverse ? item.tsr : item.tsf;
  const difficulty = reverse ? item.dfcltR : item.dfcltF;
  return {uid:item.uid, a:reverse ? item.q : item.a, difficulty,
    mss:reverse ? item.mssR : item.mssF, scheduledTime:new Date(ts)};
}
type TaskDisplayItem = ReturnType<typeof convertToTaskDisplayItem>;

type CalculatedTaskState = {
  tableData: TaskDisplayItem[];
  taskList: LearnTask[];
};

// The editor may unmount while AppContext still holds the pre-Apply snapshot.
// Keep the retry lock for that store's lifetime so navigation/Reload cannot
// silently re-enable persistence against the same confirmed state.
const applyPublicationFailedStores = new WeakSet<object>();

type TaskSliderProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  onComplete?: () => void;
};

function clampSliderValue(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function getPreviewText(value: string, maxLength: number) {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function updateTaskDraft(
  sourceTaskList: LearnTask[],
  taskName: string,
  patch: Partial<LearnTask>,
): LearnTask[] {
  return sourceTaskList.map(task =>
    task.name === taskName
      ? {
        ...task,
        ...patch,
        selectedTopics: patch.selectedTopics
          ? [...patch.selectedTopics]
          : [...task.selectedTopics],
        itemUids: patch.itemUids ? [...patch.itemUids] : [...task.itemUids],
      }
      : task,
  );
}

function calculateTaskEditorTableData(
  allItems: PreviewRow[],
  sourceTaskList: LearnTask[],
  selectedTaskName: string,
  plannedDayItemCountInput: number,
  isReverse: boolean,
): CalculatedTaskState {
  const currentTask = sourceTaskList.find(
    task => task.name === selectedTaskName,
  );
  const selectedTopics = currentTask?.selectedTopics ?? [];
  const nextTaskItems = buildTaskItems({
    items: allItems,
    selectedTopics,
    plannedDayItemCount: plannedDayItemCountInput,
    isReverse,
  });
  const nextTaskList = updateTaskDraft(sourceTaskList, selectedTaskName, {
    plannedDayItemCount: plannedDayItemCountInput,
    itemUids: nextTaskItems.map(item => item.uid),
  });

  return {
    tableData: nextTaskItems.map(item =>
      convertToTaskDisplayItem(item, isReverse),
    ),
    taskList: nextTaskList,
  };
}

function resetCurrentTaskIndices(
  sourceTaskList: LearnTask[],
  selectedTaskName: string,
): LearnTask[] {
  return sourceTaskList.map(task =>
    task.name === selectedTaskName
      ? {
        ...task,
        indf: 0,
        indr: 0,
      }
      : task,
  );
}

function TaskSlider({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
  onComplete,
}: TaskSliderProps) {
  const [trackWidth, setTrackWidth] = useState(0);
  const [localValue, setLocalValue] = useState(value);

  useEffect(() => {
    setLocalValue(value);
  }, [value]);

  const panResponder = useMemo(() => {
    function updateValue(locationX: number) {
      if (trackWidth <= 0) {
        return;
      }

      const ratio = clampSliderValue(locationX / trackWidth, 0, 1);
      const rawValue = min + ratio * (max - min);
      const steppedValue = Math.round(rawValue / step) * step;
      setLocalValue(clampSliderValue(steppedValue, min, max));
    }

    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: event => {
        updateValue(event.nativeEvent.locationX);
      },
      onPanResponderMove: event => {
        updateValue(event.nativeEvent.locationX);
      },
      onPanResponderRelease: () => {
        onChange(localValue);
        onComplete?.();
      },
      onPanResponderTerminate: () => {
        onChange(localValue);
        onComplete?.();
      },
    });
  }, [localValue, max, min, onChange, onComplete, step, trackWidth]);

  function handleTrackLayout(event: LayoutChangeEvent) {
    setTrackWidth(event.nativeEvent.layout.width);
  }

  const ratio = max === min ? 0 : (localValue - min) / (max - min);

  return (
    <View style={styles.sliderBlock}>
      <View style={styles.sliderHeader}>
        <Text style={styles.sliderLabel}>{label}</Text>
        <Text style={styles.sliderValue}>{localValue}</Text>
      </View>
      <View
        style={styles.sliderTouchArea}
        onLayout={handleTrackLayout}
        {...panResponder.panHandlers}>
        <View style={styles.sliderTrack}>
          <View
            style={[
              styles.sliderFill,
              { width: `${clampSliderValue(ratio * 100, 0, 100)}%` },
            ]}
          />
          <View
            style={[
              styles.sliderThumb,
              { left: `${clampSliderValue(ratio * 100, 0, 100)}%` },
            ]}
          />
        </View>
      </View>
    </View>
  );
}

export function TaskEditor() {
  const appContext = React.useContext(AppContext);
  const screenSize = useWindowDimensions();
  const [hasData, setHasData] = useState(false);
  const [selectedTopics, setSelectedTopics] = useState<string[]>([]);
  const [taskList, setTaskList] = useState<LearnTask[]>([]);
  const [selectedTaskName, setSelectedTaskName] = useState('Default Task');
  const [plannedDayItemCountInput, setPlannedDayItemCountInput] = useState(0);
  const [tableData, setTableData] = useState<TaskDisplayItem[]>([]);
  const [showPreview, setShowPreview] = useState(false);
  const [isPreviewDirty, setIsPreviewDirty] = useState(false);
  const [showSaveAs, setShowSaveAs] = useState(false);
  const [newTaskName, setNewTaskName] = useState('');
  const [saveAsError, setSaveAsError] = useState('');
  const [applyError, setApplyError] = useState('');
  const [applyLocked, setApplyLocked] = useState(() => Boolean(
    appContext && applyPublicationFailedStores.has(appContext.taskState),
  ));
  const [draftStale, setDraftStale] = useState(false);
  const [confirmedSnapshot, setConfirmedSnapshot] = useState<SharedTaskSnapshot | null>(
    () => appContext?.taskManager.getSnapshot() ?? null,
  );
  const [phrasesLoaded, setPhrasesLoaded] = useState(false);
  const [isReverse, setIsReverse] = useState(false);
  const hasDataRef = useRef(hasData);
  const content = useRef(new Map<string, Pick<SpItem,'a'|'q'>>());
  const previewRevision = useRef(0);
  function previewRows(snapshot = appContext?.taskManager.getSnapshot()): PreviewRow[] {
    if (!snapshot) return [];
    previewRevision.current = snapshot.phraseSchedulingRevision;
    return Object.values(snapshot.phraseScheduling).map(row => ({
      ...row, a:content.current.get(row.uid)?.a ?? '', q:content.current.get(row.uid)?.q ?? '',
    }));
  }
  const isReverseRef = useRef(isReverse);
  hasDataRef.current = hasData;
  isReverseRef.current = isReverse;
  const draftBaseRevisionRef = useRef<number | null>(null);
  const applyingRef = useRef(false);
  const taskListRef = useRef<LearnTask[]>([]);
  const selectedTaskNameRef = useRef('Default Task');
  const plannedDayItemCountInputRef = useRef(0);

  // Navigation can leave the editor mounted. Keep the draft when returning
  // from Trainer, but start by showing the task currently being trained.
  useEffect(() => {
    if (appContext?.currPage === 'task') setShowPreview(false);
  }, [appContext?.currPage]);

  useEffect(() => {
    if (!appContext) return;
    const taskState = appContext.taskState;
    const acceptSnapshot = (snapshot: SharedTaskSnapshot) => {
      setConfirmedSnapshot(snapshot);
      const baseRevision = draftBaseRevisionRef.current;
      if (baseRevision !== null && snapshot.revision !== baseRevision && !applyingRef.current) {
        setDraftStale(true);
        setApplyError('Task state changed while this draft was open. Reload before applying it.');
      }
      // Initial loading builds the first preview when phrase content is ready.
      if (!hasDataRef.current) return;
      const schedulingChanged = previewRevision.current !== snapshot.phraseSchedulingRevision;
      if (!schedulingChanged && isReverseRef.current === snapshot.reverseMode) return;
      isReverseRef.current = snapshot.reverseMode;
      setIsReverse(snapshot.reverseMode);

      const recalculated = calculateTaskEditorTableData(
        previewRows(snapshot),
        taskListRef.current,
        selectedTaskNameRef.current,
        plannedDayItemCountInputRef.current,
        snapshot.reverseMode,
      );
      applyLocalTaskState(recalculated.taskList, recalculated.tableData);
    };
    const unsubscribe = taskState.subscribeTask(acceptSnapshot);
    const latest = appContext.taskManager.getSnapshot();
    if (latest) acceptSnapshot(latest);
    return unsubscribe;
  }, [appContext?.taskState]);

  function formatScheduledTime(date: Date): string {
    if (!(date instanceof Date) || isNaN(date.getTime())) {
      return '';
    }
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    return `${day}.${month} ${hours}:${minutes}`;
  }

  function applyLocalTaskState(
    nextTaskList: LearnTask[],
    nextTableData?: TaskDisplayItem[],
  ) {
    setTaskList(nextTaskList);
    taskListRef.current = nextTaskList;
    if (nextTableData) {
      setTableData(nextTableData);
    }
  }

  function syncCurrentTaskInputs(
    nextTaskList: LearnTask[],
    nextSelectedTaskName: string,
  ) {
    const nextTask = nextTaskList.find(
      task => task.name === nextSelectedTaskName,
    );
    const nextSelectedTopics = [...(nextTask?.selectedTopics ?? [])];
    const nextPlannedDayItemCountInput = nextTask?.plannedDayItemCount ?? 0;

    setSelectedTopics(nextSelectedTopics);
    setPlannedDayItemCountInput(nextPlannedDayItemCountInput);
    plannedDayItemCountInputRef.current = nextPlannedDayItemCountInput;
  }

  function recalculateTaskEditorState(
    sourceTaskList: LearnTask[],
    nextSelectedTaskName: string,
    nextPlannedDayItemCountInput: number,
  ): LearnTask[] {
    const calculatedState = calculateTaskEditorTableData(
      previewRows(),
      sourceTaskList,
      nextSelectedTaskName,
      nextPlannedDayItemCountInput,
      isReverseRef.current,
    );

    applyLocalTaskState(calculatedState.taskList, calculatedState.tableData);
    return calculatedState.taskList;
  }

  useEffect(() => {
    async function load() {
      const loadedItems = await loadAllPhrases();
      content.current = new Map(loadedItems.map(({uid,q,a}) => [uid,{q,a}]));
      setPhrasesLoaded(true);
    }

    load().catch(err => {
      console.warn('Failed to load task editor settings', err);
    });
  }, []);

  useEffect(() => {
    if (!phrasesLoaded || hasDataRef.current || !appContext) return;
    const latest = appContext.taskManager.getSnapshot();
    if (!latest) return;

    setConfirmedSnapshot(latest);
    const initialTask = latest.taskList.find(task => task.name === latest.selectedTaskName);
    if (!initialTask) {
      setApplyError('The confirmed selected task is unavailable.');
      return;
    }
    const taskListSnapshot: LearnTask[] = latest.taskList.map(task => ({
      ...task,
      selectedTopics: [...task.selectedTopics],
      itemUids: [...task.itemUids],
    }));
    const selectedName = latest.selectedTaskName;
    const selectedTask = taskListSnapshot.find(task => task.name === selectedName)!;
    const direction = latest.reverseMode;
    const calculated = calculateTaskEditorTableData(
      previewRows(latest),
      taskListSnapshot,
      selectedName,
      selectedTask.plannedDayItemCount,
      direction,
    );
    isReverseRef.current = direction;
    setIsReverse(direction);
    setSelectedTaskName(selectedName);
    selectedTaskNameRef.current = selectedName;
    syncCurrentTaskInputs(calculated.taskList, selectedName);
    applyLocalTaskState(calculated.taskList, calculated.tableData);
    draftBaseRevisionRef.current = latest.revision;
    setDraftStale(false);
    setIsPreviewDirty(false);
    hasDataRef.current = true;
    setHasData(true);
  }, [appContext, confirmedSnapshot, phrasesLoaded]);

  const topics = [...new Set(Object.values(confirmedSnapshot?.phraseScheduling ?? {}).map(row => row.topic))].sort();
  const selectedTopicsSet = new Set(selectedTopics);
  const currentTask = taskList.find(task => task.name === selectedTaskName);
  const activeTask = confirmedSnapshot?.taskList.find(task => task.name === confirmedSnapshot.selectedTaskName);
  const activeRows = useMemo(() => {
    if (!hasData || !confirmedSnapshot || !activeTask) return [];
    // The trainer uses the confirmed UID order, regardless of preview ranking.
    return activeTask.itemUids.flatMap(uid => {
      const row = confirmedSnapshot.phraseScheduling[uid];
      if (!row) return [];
      const text = content.current.get(uid);
      return [convertToTaskDisplayItem({...row, a: text?.a ?? '', q: text?.q ?? ''}, confirmedSnapshot.reverseMode)];
    });
  }, [activeTask, confirmedSnapshot, hasData]);
  const displayedRows = showPreview ? tableData : activeRows;
  const membershipChanged = activeTask?.itemUids.length !== tableData.length ||
    tableData.some((row, index) => row.uid !== activeTask?.itemUids[index]);
  const previewStale = confirmedSnapshot?.phraseSchedulingRevision !== previewRevision.current;
  const canApply = showPreview && !applyLocked && !draftStale &&
    (isPreviewDirty || membershipChanged || previewStale);
  const taskOptions = useMemo(
    () =>
      taskList.map(task => ({
        label: task.name,
        value: task.name,
      })),
    [taskList],
  );

  function toggleTopic(topic: string) {
    setShowPreview(true);
    const nextSelectedTopics = selectedTopicsSet.has(topic)
      ? selectedTopics.filter(currTopic => currTopic !== topic)
      : [...selectedTopics, topic];
    const nextTaskList = updateTaskDraft(
      taskListRef.current,
      selectedTaskNameRef.current,
      { selectedTopics: nextSelectedTopics },
    );

    setSelectedTopics(nextSelectedTopics);
    const recalculatedTaskList = recalculateTaskEditorState(
      nextTaskList,
      selectedTaskNameRef.current,
      plannedDayItemCountInputRef.current,
    );
    syncCurrentTaskInputs(recalculatedTaskList, selectedTaskNameRef.current);
    setIsPreviewDirty(true);
  }

  function handleTaskSelectionChange(nextSelectedTaskName: string) {
    setShowPreview(true);
    console.log(nextSelectedTaskName);
    setSelectedTaskName(nextSelectedTaskName);
    selectedTaskNameRef.current = nextSelectedTaskName;
    const nextTask = taskListRef.current.find(
      task => task.name === nextSelectedTaskName,
    );
    const nextPlannedDayItemCountInput = nextTask?.plannedDayItemCount ?? 0;

    syncCurrentTaskInputs(taskListRef.current, nextSelectedTaskName);
    const recalculatedTaskList = recalculateTaskEditorState(
      taskListRef.current,
      nextSelectedTaskName,
      nextPlannedDayItemCountInput,
    );
    const resetTaskList = resetCurrentTaskIndices(
      recalculatedTaskList,
      nextSelectedTaskName,
    );
    applyLocalTaskState(resetTaskList);
    setIsPreviewDirty(true);
  }

  function handlePlannedDayItemCountChange(value: number) {
    setShowPreview(true);
    setPlannedDayItemCountInput(value);
    plannedDayItemCountInputRef.current = value;
    recalculateTaskEditorState(
      taskListRef.current,
      selectedTaskNameRef.current,
      value,
    );
    setIsPreviewDirty(true);
  }

  async function applyTaskPreview() {
    if (!showPreview) return;
    if (appContext && applyPublicationFailedStores.has(appContext.taskState)) {
      setApplyLocked(true);
      return;
    }
    if (applyingRef.current) return;
    setApplyError('');
    try {
      if (!appContext) throw new Error('Task application services are unavailable');
      const currentRevision = appContext.taskState.getTaskSnapshot()?.revision ?? null;
      if (draftStale || (draftBaseRevisionRef.current !== null && currentRevision !== draftBaseRevisionRef.current)) {
        setDraftStale(true);
        setApplyError('Task state changed while this draft was open. Reload before applying it.');
        return;
      }
      const projection = appContext.taskManager.prepareProjection({
        draft: {
          taskName: selectedTaskNameRef.current,
          selectedTopics: [...selectedTopics],
          plannedDayItemCount: plannedDayItemCountInputRef.current,
        },
      });
      if (projection.reverseMode !== isReverseRef.current) {
        const recalculated = calculateTaskEditorTableData(
          previewRows(),
          taskListRef.current,
          selectedTaskNameRef.current,
          plannedDayItemCountInputRef.current,
          projection.reverseMode,
        );
        isReverseRef.current = projection.reverseMode;
        setIsReverse(projection.reverseMode);
        applyLocalTaskState(recalculated.taskList, recalculated.tableData);
        setApplyError('Training direction changed. The preview was refreshed; review it before applying.');
        return;
      }
      applyingRef.current = true;
      const submitted = {...projection, phraseSchedulingRevision: previewRevision.current};
      const result = await appContext.applyTask.execute(submitted);
      applyingRef.current = false;

      if (result.status === 'stale-preview') {
        // The subscription normally refreshed the draft while Apply was queued.
        if (previewRevision.current === submitted.phraseSchedulingRevision) {
          recalculateTaskEditorState(taskListRef.current, selectedTaskNameRef.current, plannedDayItemCountInputRef.current);
        }
        setIsPreviewDirty(true);
        setApplyError('Preview refreshed. Review the new phrases and press Apply again.');
        return;
      }
      if (result.status === 'cancelled') return;
      if (result.status === 'failed') {
        const messages = {
          stale: 'Task state changed after this preview. Reload before applying it.',
          'not-committed': 'Task changes were not saved. You can retry after reviewing the preview.',
          unknown: 'The save result is unknown. Reload the task state before trying again.',
          error: result.error instanceof Error ? result.error.message : 'Task changes could not be applied.',
        };
        setApplyError(messages[result.kind]);
        return;
      }
      if (result.status === 'persisted-publication-failed') {
        applyPublicationFailedStores.add(appContext.taskState);
        setApplyLocked(true);
        setApplyError('Task changes were saved, but the app could not publish the new state. Do not retry automatically.');
        return;
      }
      if (result.status === 'applied-mirror-publication-failed') {
        console.warn('Task was applied and published to AppContext, but the compatibility mirror update failed', result.error);
      }

      // A later scheduling publication may already have refreshed the preview.
      if (previewRevision.current !== result.snapshot.phraseSchedulingRevision) {
        draftBaseRevisionRef.current = result.snapshot.revision;
        setIsPreviewDirty(true);
        setApplyError('Preview refreshed. Review the new phrases and press Apply again.');
        return;
      }
      const confirmedTasks: LearnTask[] = result.snapshot.taskList.map(task => ({
        ...task,
        selectedTopics: [...task.selectedTopics],
        itemUids: [...task.itemUids],
      }));
      const activeTask = confirmedTasks.find(task => task.name === result.snapshot.selectedTaskName);
      const itemsByUid = new Map(previewRows(result.snapshot).map(item => [item.uid, item]));
      const confirmedTable = (activeTask?.itemUids ?? []).flatMap(uid => {
        const item = itemsByUid.get(uid);
        return item ? [convertToTaskDisplayItem(item, result.snapshot.reverseMode)] : [];
      });

      isReverseRef.current = result.snapshot.reverseMode;
      setIsReverse(result.snapshot.reverseMode);
      applyLocalTaskState(confirmedTasks, confirmedTable);
      setSelectedTaskName(result.snapshot.selectedTaskName);
      selectedTaskNameRef.current = result.snapshot.selectedTaskName;
      syncCurrentTaskInputs(confirmedTasks, result.snapshot.selectedTaskName);
      setShowPreview(false);
      setIsPreviewDirty(false);
      draftBaseRevisionRef.current = result.snapshot.revision;
      setDraftStale(false);
    } catch (err) {
      applyingRef.current = false;
      setApplyError(err instanceof Error ? err.message : 'Task changes could not be applied.');
    }
  }

  async function reloadTaskPreview() {
    try {
      const baseSnapshot = appContext?.taskManager.getSnapshot() ?? null;
      if (!baseSnapshot) {
        setApplyError('Task state is not loaded yet.');
        return;
      }
      const baseRevision = baseSnapshot.revision;
      const taskListSnapshot: LearnTask[] = baseSnapshot.taskList.map(task => ({
        ...task,
        selectedTopics: [...task.selectedTopics],
        itemUids: [...task.itemUids],
      }));
      const currentDirection = baseSnapshot.reverseMode;
      isReverseRef.current = currentDirection;
      setIsReverse(currentDirection);
      const selectedName = baseSnapshot.selectedTaskName;
      setSelectedTaskName(selectedName);
      selectedTaskNameRef.current = selectedName;
      const selectedTask = taskListSnapshot.find(task => task.name === selectedName);
      if (!selectedTask) throw new Error('The confirmed selected task is unavailable.');
      syncCurrentTaskInputs(
        taskListSnapshot,
        selectedName,
      );
      const calculatedState = calculateTaskEditorTableData(
        previewRows(baseSnapshot),
        taskListSnapshot,
        selectedName,
        selectedTask.plannedDayItemCount,
        currentDirection,
      );
      applyLocalTaskState(calculatedState.taskList, calculatedState.tableData);
      syncCurrentTaskInputs(calculatedState.taskList, selectedName);
      setIsPreviewDirty(false);
      const currentRevision = appContext?.taskManager.getSnapshot()?.revision ?? null;
      if (currentRevision !== baseRevision) {
        draftBaseRevisionRef.current = baseRevision;
        setDraftStale(true);
        setApplyError('Task state changed while this draft was loading. Reload before applying it.');
      } else {
        draftBaseRevisionRef.current = baseRevision;
        setDraftStale(false);
        setApplyError('');
      }
    } catch (err) {
      console.warn('Failed to refresh task editor preview', err);
    }
  }

  async function saveTaskAs() {
    const trimmedTaskName = newTaskName.trim();
    if (!trimmedTaskName) {
      setSaveAsError('Task name is required.');
      return;
    }

    if (taskList.some(task => task.name === trimmedTaskName)) {
      setSaveAsError('Task with this name already exists.');
      return;
    }
    const baseRevision = draftBaseRevisionRef.current;
    if (!appContext || baseRevision === null || draftStale) {
      setSaveAsError('Task state changed or is not loaded. Reload before saving a new task.');
      return;
    }

    try {
      applyingRef.current = true;
      const result = await runTaskTrainingCommand('task-editor-save-as', async context => {
        const confirmed = appContext.taskManager.getSnapshot();
        if (!confirmed || confirmed.revision !== baseRevision) {
          throw new Error('Task state changed before Save As. Reload before saving a new task.');
        }
        if (confirmed.taskList.some(task => task.name === trimmedTaskName)) {
          throw new Error('Task with this name already exists.');
        }
        const projection = appContext.taskManager.prepareProjection({
          draft: {
            taskName: trimmedTaskName,
            selectedTopics: [...selectedTopics],
            plannedDayItemCount: plannedDayItemCountInputRef.current,
          },
        });
        return appContext.taskManager.saveAs({
          name: trimmedTaskName,
          projection,
          selection: 'preserve-current',
        }, context);
      });
      if (result.status !== 'committed') {
        throw result.status === 'unknown'
          ? result.error
          : new Error('Task was not saved. You can retry after reviewing the draft.');
      }

      const savedSnapshot = result.snapshot;
      const savedTaskList: LearnTask[] = savedSnapshot.taskList.map(task => ({
        ...task,
        selectedTopics: [...task.selectedTopics],
        itemUids: [...task.itemUids],
      }));
      const createdTask = savedTaskList.find(task => task.name === trimmedTaskName);
      if (!createdTask) throw new Error('Saved task is missing from the confirmed snapshot.');
      const itemsByUid = new Map(previewRows(savedSnapshot).map(item => [item.uid, item]));
      const savedTable = createdTask.itemUids.flatMap(uid => {
        const item = itemsByUid.get(uid);
        return item ? [convertToTaskDisplayItem(item, savedSnapshot.reverseMode)] : [];
      });
      isReverseRef.current = savedSnapshot.reverseMode;
      setIsReverse(savedSnapshot.reverseMode);
      applyLocalTaskState(savedTaskList, savedTable);
      setSelectedTaskName(trimmedTaskName);
      selectedTaskNameRef.current = trimmedTaskName;
      syncCurrentTaskInputs(savedTaskList, trimmedTaskName);
      draftBaseRevisionRef.current = savedSnapshot.revision;
      setDraftStale(false);
      setIsPreviewDirty(false);
      setShowSaveAs(false);
      setNewTaskName('');
      setSaveAsError('');
    } catch (err) {
      if (appContext.taskManager.getSnapshot()?.revision !== baseRevision) {
        setDraftStale(true);
        setApplyError('Task state changed while this draft was open. Reload before applying it.');
      }
      setSaveAsError(err instanceof Error ? err.message : 'Task could not be saved.');
    } finally {
      applyingRef.current = false;
    }
  }

  return (
    <View style={[styles.root, { width: screenSize.width }]}>
      {!hasData && <Text>Loading task editor...</Text>}

      {hasData && (
        <>
          <Toolbar>
            <Appbar.Action icon="playlist-edit" disabled />
          </Toolbar>
          <ScrollView contentContainerStyle={styles.content}>
            <Text style={styles.sectionTitle}>Selected Topics</Text>
            <View style={styles.chipWrap}>
              {topics.map(topic => (
                <Chip
                  key={topic}
                  selected={selectedTopicsSet.has(topic)}
                  onPress={() => toggleTopic(topic)}
                  style={styles.topicChip}>
                  {topic}
                </Chip>
              ))}
            </View>
            <Text style={styles.sectionTitle}>Selected Task</Text>
            <Dropdown
              style={styles.dropdown}
              containerStyle={styles.dropdownContainer}
              activeColor={styles.activeItem.backgroundColor}
              placeholderStyle={styles.dropdownText}
              selectedTextStyle={styles.dropdownText}
              itemTextStyle={styles.dropdownText}
              itemContainerStyle={styles.dropdownItemContainer}
              data={taskOptions}
              labelField="label"
              valueField="value"
              value={selectedTaskName}
              onChange={item => {
                handleTaskSelectionChange(item.value); 
              }}
            />
            {currentTask && (
              <>
                <Text style={styles.sectionTitle}>Task Limits</Text>
                <TaskSlider
                  label="Planned day item count"
                  value={plannedDayItemCountInput}
                  min={0}
                  max={100}
                  onChange={handlePlannedDayItemCountChange}
                />
                <View style={styles.tableModes}>
                  <Button
                    style={styles.modeButton}
                    mode={!showPreview ? 'contained' : 'outlined'}
                    accessibilityState={{selected: !showPreview}}
                    onPress={() => setShowPreview(false)}>
                    Current Task
                  </Button>
                  <Button
                    style={styles.modeButton}
                    mode={showPreview ? 'contained' : 'outlined'}
                    accessibilityState={{selected: showPreview}}
                    onPress={() => setShowPreview(true)}>
                    Task Preview
                  </Button>
                </View>
                {showPreview && previewStale && <Text>Preview is stale. Press Apply to refresh.</Text>}
                <View style={styles.previewActions}>
                  <Button
                    mode="contained"
                    disabled={!canApply}
                    onPress={() => {
                      applyTaskPreview().catch(err => {
                        console.warn(
                          'Failed to save task editor settings',
                          err,
                        );
                      });
                    }}>
                    Apply
                  </Button>
                  <Button
                    mode="contained-tonal"
                    onPress={() => {
                      setShowPreview(true);
                      setShowSaveAs(prev => !showPreview || !prev);
                      setSaveAsError('');
                    }}>
                    Save as
                  </Button>
                  <Button
                    mode="outlined"
                    onPress={() => {
                      reloadTaskPreview().catch(err => {
                        console.warn(
                          'Failed to reload task editor settings',
                          err,
                        );
                      });
                    }}>
                    Reload
                  </Button>
                </View>
                {!!applyError && <Text accessibilityRole="alert" style={styles.errorText}>{applyError}</Text>}
                {showPreview && showSaveAs && (
                  <View style={styles.saveAsBox}>
                    <TextInput
                      mode="outlined"
                      label="New task name"
                      value={newTaskName}
                      onChangeText={text => {
                        setNewTaskName(text);
                        if (saveAsError) {
                          setSaveAsError('');
                        }
                      }}
                    />
                    <Button
                      mode="contained"
                      onPress={() => {
                        saveTaskAs().catch(err => {
                          console.warn(
                            'Failed to save task editor settings',
                            err,
                          );
                        });
                      }}>
                      OK
                    </Button>
                    {!!saveAsError && (
                      <Text style={styles.errorText}>{saveAsError}</Text>
                    )}
                  </View>
                )}
                <Text style={styles.sectionTitle}>
                  {showPreview ? selectedTaskName : activeTask?.name} · {displayedRows.length}
                </Text>
                <ScrollView horizontal>
                  <DataTable style={styles.table}>
                    <View style={[styles.gridRow, styles.gridHeader]}>
                      <View style={[styles.indexColumn, styles.cellBox]}>
                        <Text style={styles.headerTextRight}>#</Text>
                      </View>
                      <View style={[styles.uidColumn, styles.cellBox]}>
                        <Text style={styles.headerTextLeft}>uid</Text>
                      </View>
                      <View style={[styles.answerColumn, styles.cellBox]}>
                        <Text style={styles.headerTextLeft}>a</Text>
                      </View>
                      <View style={[styles.mssColumn, styles.cellBox]}>
                        <Text style={styles.headerTextRight}>mss</Text>
                      </View>
                      <View style={[styles.typeColumn, styles.cellBox]}>
                        <Text style={styles.headerTextLeft}>difficulty</Text>
                      </View>
                      <View style={[styles.typeColumn, styles.cellBox]}>
                        <Text style={styles.headerTextLeft}>Last seen</Text>
                      </View>
                    </View>
                    {displayedRows.map((item, index) => (
                      <View key={item.uid} style={styles.gridRow}>
                        <View style={[styles.indexColumn, styles.cellBox]}>
                          <Text style={styles.cellTextRight}>
                            {String(index + 1)}
                          </Text>
                        </View>
                        <View style={[styles.uidColumn, styles.cellBox]}>
                          <Text style={styles.cellTextLeft}>{item.uid}</Text>
                        </View>
                        <View style={[styles.answerColumn, styles.cellBox]}>
                          <Text style={styles.cellTextLeft}>
                            {getPreviewText(item.a, 20)}
                          </Text>
                        </View>
                        <View style={[styles.mssColumn, styles.cellBox]}>
                          <Text style={styles.cellTextRight}>
                            {item.mss?.toFixed(2) ?? '—'}
                          </Text>
                        </View>
                        <View style={[styles.typeColumn, styles.cellBox]}>
                          <Text style={styles.cellTextLeft}>
                            {item.difficulty}
                          </Text>
                        </View>
                        <View style={[styles.schdTimeColumn, styles.cellBox]}>
                          <Text style={styles.cellTextLeft}>
                            {item.scheduledTime.getTime() ? formatScheduledTime(item.scheduledTime) : '—'}
                          </Text>
                        </View>
                      </View>
                    ))}
                  </DataTable>
                </ScrollView>
              </>
            )}
          </ScrollView>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    paddingLeft: 20,
    paddingRight: 20,
    paddingBottom: 20,
    gap: 14,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '600',
  },
  dropdown: {
    borderWidth: 1,
    borderColor: '#777',
    borderRadius: 8,
    paddingHorizontal: 12,
    minHeight: 48,
    backgroundColor: '#1f1f1f',
  },
  dropdownContainer: {
    borderRadius: 8,
    backgroundColor: '#1f1f1f',
    borderWidth: 1,
    borderColor: '#777',
  },
  dropdownText: {
    fontSize: 16,
    color: '#f5f5f5',
  },
  dropdownItemContainer: {
    backgroundColor: '#1f1f1f',
  },
  activeItem: {
    backgroundColor: '#2c2c2c',
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  sliderBlock: {
    gap: 8,
  },
  tableModes: {
    flexDirection: 'row',
    gap: 8,
  },
  modeButton: {
    flex: 1,
  },
  previewActions: {
    flexDirection: 'row',
    gap: 10,
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  saveAsBox: {
    gap: 10,
  },
  sliderHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  sliderLabel: {
    fontSize: 16,
    color: '#f5f5f5',
  },
  sliderValue: {
    minWidth: 40,
    textAlign: 'right',
    fontSize: 16,
    fontWeight: '600',
    color: '#f5f5f5',
  },
  sliderTouchArea: {
    paddingVertical: 10,
  },
  sliderTrack: {
    height: 6,
    borderRadius: 999,
    backgroundColor: '#3a3a3a',
    justifyContent: 'center',
  },
  sliderFill: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    borderRadius: 999,
    backgroundColor: '#8ab4f8',
  },
  sliderThumb: {
    position: 'absolute',
    width: 20,
    height: 20,
    marginLeft: -10,
    borderRadius: 10,
    backgroundColor: '#d7e3ff',
    borderWidth: 2,
    borderColor: '#8ab4f8',
  },
  table: {
    minWidth: 350,
    borderWidth: 1,
    borderColor: '#3a3a3a',
    borderRadius: 8,
    overflow: 'hidden',
  },
  gridHeader: {
    backgroundColor: '#232323',
  },
  gridRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: '#2f2f2f',
  },
  cellBox: {
    justifyContent: 'center',
    paddingVertical: 5,
  },
  indexColumn: {
    width: 40,
    paddingLeft: 8,
    paddingRight: 12,
  },
  uidColumn: {
    width: 95,
    paddingLeft: 0,
    paddingRight: 0,
  },
  answerColumn: {
    width: 150,
    paddingLeft: 0,
    paddingRight: 0,
  },
  mssColumn: {
    width: 92,
    paddingLeft: 12,
    paddingRight: 16,
  },
  typeColumn: {
    width: 60,
    paddingLeft: 0,
    paddingRight: 0,
  },
  schdTimeColumn: {
    width: 160,
    paddingLeft: 0,
    paddingRight: 0,
  },
  headerTextLeft: {
    textAlign: 'left',
    color: '#f5f5f5',
    fontWeight: '600',
  },
  headerTextRight: {
    textAlign: 'right',
    color: '#f5f5f5',
    fontWeight: '600',
  },
  cellTextLeft: {
    textAlign: 'left',
    color: '#f5f5f5',
  },
  cellTextRight: {
    textAlign: 'right',
    color: '#f5f5f5',
  },
  errorText: {
    color: '#ff8a80',
  },
  topicChip: {
    marginRight: 8,
    marginBottom: 8,
  },
});
