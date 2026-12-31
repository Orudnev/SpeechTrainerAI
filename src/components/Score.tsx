import React, {useContext, useEffect, useState} from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {Appbar} from 'react-native-paper';
import Toolbar from './Toolbar';
import {BarChart, TBarChartDataItem} from './BarChart';
import {getDataForBarDiagram} from '../helpers/statistics';
import {AppContext} from '../application/AppReactContext';
import type {SharedTaskSnapshot} from '../application/AppContext';
import {
  SpItem,
  initSpeechDb,
  loadAllPhrases,
  toReverse,
} from '../db/speechDb';
import {
  loadAppSettingsFromDb,
} from '../db/settings';
import {useScreenScale} from '../helpers/screen';

export function Score() {
  const app = useContext(AppContext);
  const {isLandscape, sch, scw} = useScreenScale();
  const [hasData, setHasData] = useState(false);
  const [currentItem, setCurrentItem] = useState<SpItem | null>(null);
  const [barDiagramItems, setBarDiagramItems] = useState<TBarChartDataItem[]>([]);
  const [snapshot, setSnapshot] = useState<SharedTaskSnapshot | null>(
    () => app?.taskState.getTaskSnapshot() ?? null,
  );
  const [phraseItems, setPhraseItems] = useState<SpItem[] | null>(null);

  useEffect(() => {
    const taskState = app?.taskState;
    if (!taskState) {
      setSnapshot(null);
      return;
    }

    const unsubscribe = taskState.subscribeTask(setSnapshot);
    // Read after subscribing so a publication between render and this effect is not missed.
    setSnapshot(taskState.getTaskSnapshot());
    return unsubscribe;
  }, [app?.taskState]);

  useEffect(() => {
    let active = true;
    async function loadScoreScreen() {
      await initSpeechDb();
      // This is still needed to load ordinary chart grouping preferences before the first query.
      await loadAppSettingsFromDb();
      const data = await loadAllPhrases();
      if (active) setPhraseItems(data);
    }

    loadScoreScreen().catch(err => {
      console.warn('Failed to load score screen', err);
      if (active) {
        setPhraseItems([]);
        setHasData(true);
      }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    async function updateDiagram() {
      if (phraseItems === null) return;

      if (!snapshot) {
        setCurrentItem(null);
        setBarDiagramItems([]);
        setHasData(true);
        return;
      }

      const task = snapshot.taskList.find(value => value.name === snapshot.selectedTaskName);
      if (!task || !Array.isArray(task.selectedTopics) ||
        !task.selectedTopics.every(topic => typeof topic === 'string') ||
        !Array.isArray(task.itemUids) || !task.itemUids.every(uid => typeof uid === 'string')) {
        setCurrentItem(null);
        setBarDiagramItems([]);
        setHasData(true);
        return;
      }

      const reverseMode = snapshot.reverseMode;
      const data = phraseItems.filter(item => {
        if (!item.topic) return false;
        return task.selectedTopics.length === 0 || task.selectedTopics.includes(item.topic);
      });
      if (data.length === 0) {
        setCurrentItem(null);
        setBarDiagramItems([]);
        setHasData(true);
        return;
      }

      const cursor = reverseMode ? task.indr : task.indf;
      if (task.itemUids.length > 0 &&
        (!Number.isInteger(cursor) || cursor < 0 || cursor >= task.itemUids.length)) {
        setCurrentItem(null);
        setBarDiagramItems([]);
        setHasData(true);
        return;
      }
      const currItemUid = Number.isInteger(cursor) && cursor >= 0 && cursor < task.itemUids.length
        ? task.itemUids[cursor]
        : undefined;
      const initialIndex = currItemUid ? data.findIndex(item => item.uid === currItemUid) : 0;
      const rawItem = data[Math.max(initialIndex, 0)];
      const itemForChart = reverseMode ? toReverse(rawItem) : rawItem;
      const diagramItems = await getDataForBarDiagram(reverseMode, itemForChart);
      if (!active) return;
      setCurrentItem(itemForChart);
      setBarDiagramItems(diagramItems);
      setHasData(true);
    }

    return () => { active = false; }; //2do (to be removed)
    updateDiagram().catch(err => {
      console.warn('Failed to update score diagram', err);
      if (active) {
        setCurrentItem(null);
        setBarDiagramItems([]);
        setHasData(true);
      }
    });
    return () => { active = false; };
  }, [phraseItems, snapshot]);

  async function refreshDiagram(item?: SpItem | null) {
    if (!snapshot) return;
    const diagramItems = await getDataForBarDiagram(snapshot.reverseMode, item ?? undefined);
    setBarDiagramItems(diagramItems);
  }

  const selectedTask = snapshot?.taskList.find(value => value.name === snapshot.selectedTaskName);
  const taskSnapshotUnavailable = phraseItems !== null && (!snapshot || !selectedTask ||
    !Array.isArray(selectedTask.selectedTopics) ||
    !selectedTask.selectedTopics.every(topic => typeof topic === 'string') ||
    !Array.isArray(selectedTask.itemUids) ||
    !selectedTask.itemUids.every(uid => typeof uid === 'string') ||
    (selectedTask.itemUids.length > 0 && (() => {
      const cursor = snapshot.reverseMode ? selectedTask.indr : selectedTask.indf;
      return !Number.isInteger(cursor) || cursor < 0 || cursor >= selectedTask.itemUids.length;
    })()));

  return (
    <View style={styles.root}>
      <Toolbar>
        <Appbar.Action icon="chart-bar" disabled />
      </Toolbar>

      {!hasData && <Text style={styles.statusText}>Loading score...</Text>}

      {hasData && taskSnapshotUnavailable && (
        <Text style={styles.statusText}>
          {!snapshot ? 'Task snapshot is not available.' : 'Selected task is not available.'}
        </Text>
      )}

      {hasData && (
        <View style={styles.content}>
          <BarChart
            title={isLandscape ? '' : 'Memory Strength Score'}
            width={scw(100)}
            height={sch(isLandscape ? 72 : 70)}
            colorStep={25}
            colors={['#3b82f6', '#10b981', '#f59e0b', '#ef4444']}
            data={barDiagramItems}
            valueFormat="99.99"
            onGroupingsChanged={() => refreshDiagram(currentItem)}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    flex: 1,
    justifyContent: 'center',
  },
  statusText: {
    padding: 20,
  },
});
