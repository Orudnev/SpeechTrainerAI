import { Alert, BackHandler, Text as NativeText, View, useColorScheme, useWindowDimensions } from 'react-native';
import { useEffect, useMemo, useState, useRef } from 'react';
import SpeechTrainerPhrase from './src/components/SpeechTrainerPhrase';
import { registerDebugApi } from './src/debug/registerDebugApi';
import {useStartup} from './src/application/useStartup';
import { BottomNavigation, Button, MD3DarkTheme, PaperProvider, Text } from 'react-native-paper';
import { Settings } from './src/components/Settings';
import {
  enterTaskTrainingFatalState,
  clearPendingTrainingCommands,
  runTaskTrainingCommand,
  saveAppSettingsToDb,
} from './src/db/settings';
import { Score } from './src/components/Score';
import { TaskEditor } from './src/components/TaskEditor';
import {AppContextStore} from './src/application/AppContext';
import {PersistenceCoordinator} from './src/application/PersistenceCoordinator';
import {TaskSnapshotRepository} from './src/application/TaskSnapshotRepository';
import type {TaskTrainingPersistencePayload} from './src/application/TaskTrainingPersistencePayload';
import {writeTaskTrainingPersistencePayload} from './src/db/taskTrainingPersistenceWriter';
import {TaskManager} from './src/application/TaskManager';
import {ApplyTaskUseCase} from './src/application/ApplyTaskUseCase';
import {TrainingController} from './src/application/TrainingController';
import {MatchedOperationUseCase} from './src/application/MatchedOperationUseCase';
import {SetTrainingDirectionUseCase} from './src/application/SetTrainingDirectionUseCase';
import {SetPhraseDifficultyUseCase} from './src/application/SetPhraseDifficultyUseCase';
import {AppContext, TPages} from './src/application/AppReactContext';

export {AppContext};
export type {TPages} from './src/application/AppReactContext';

console.log('Hermes?', (global as any).HermesInternal != null);

type AppRoute = {
  key: TPages;
  title: string;
  focusedIcon: string;
};

const APP_ROUTES: AppRoute[] = [
  { key: 'main', title: 'Trainer', focusedIcon: 'account-voice' },
  { key: 'score', title: 'Score', focusedIcon: 'chart-bar' },
  { key: 'task', title: 'Task', focusedIcon: 'playlist-edit' },
  { key: 'settings', title: 'Settings', focusedIcon: 'cog-outline' },
];

const repository = new TaskSnapshotRepository(
  new PersistenceCoordinator<TaskTrainingPersistencePayload>({
    write: writeTaskTrainingPersistencePayload,
    onFatal: enterTaskTrainingFatalState,
  }),
);

export default function App() {
  const isDark = useColorScheme() === 'dark';
  const screenSize = useWindowDimensions();
  const isLandscape = screenSize.width > screenSize.height;
  const taskState = useMemo(() => new AppContextStore(), []);
  const taskManager = useMemo(
    () => new TaskManager(taskState, repository),
    [taskState],
  );
  const trainingController = useMemo(() => new TrainingController(taskManager, taskState,
    {run: runTaskTrainingCommand}),
    [taskManager, taskState]);
  const setPhraseDifficulty = useMemo(
    () => new SetPhraseDifficultyUseCase(taskManager, {run: runTaskTrainingCommand}),
    [taskManager],
  );
  const setTrainingDirection = useMemo(
    () =>
      new SetTrainingDirectionUseCase(
        taskState,
        {run: runTaskTrainingCommand},
        repository.enqueueAndMirror.bind(repository),
      ),
    [taskState],
  );
  const applyTask = useMemo(() => new ApplyTaskUseCase(taskManager, taskState, trainingController),
    [taskManager, taskState, trainingController]);
  const matchedOperation = useMemo(
    () => new MatchedOperationUseCase(taskManager, trainingController),
    [taskManager, trainingController],
  );
  const {state: startup, isReady, run} = useStartup(taskManager, trainingController);
  const [currPage, setCurrPage] = useState<TPages>('main');
  const navigating = useRef(false);

  useEffect(() => {
    if (__DEV__ && startup.status === 'ready') registerDebugApi(taskState);
  }, [startup.status, taskState]);

  const compactTrainerNav = isLandscape && currPage === 'main';
  const navigationIndex = useMemo(
    () => {
      const index = APP_ROUTES.findIndex(route => route.key === currPage);
      return index >= 0 ? index : 0;
    },
    [currPage],
  );

  if (startup.status === 'fatal') {
    return (
      <PaperProvider theme={MD3DarkTheme}>
        <View style={{flex: 1, justifyContent: 'center', alignItems: 'center', padding: 28, backgroundColor: '#000'}}>
          <Text variant="headlineSmall" style={{marginBottom: 16}}>Critical application error</Text>
          <Text style={{textAlign: 'center', marginBottom: 24}}>
            A critical startup or database error occurred. Normal application operation has been blocked.
            Close the application and start it again to reload persisted state.
          </Text>
          <Button mode="contained" onPress={() => BackHandler.exitApp()}>Close application</Button>
        </View>
      </PaperProvider>
    );
  }

  if (startup.status === 'configuration-required') {
    return (
      <PaperProvider theme={MD3DarkTheme}>
        <View style={{flex: 1, backgroundColor: '#000', paddingTop: 24}}>
          <NativeText style={{padding: 16, color: '#fff'}}>Enter your OpenAI API key or choose another ASR engine to continue.</NativeText>
          <Settings onContinue={() => { void run('configuration'); }} />
        </View>
      </PaperProvider>
    );
  }

  if (startup.status !== 'ready') {
    return (
      <PaperProvider theme={MD3DarkTheme}>
        <View style={{flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#000'}}>
          <Text>Loading application data…</Text>
        </View>
      </PaperProvider>
    );
  }

  async function handlePageChange(nextPage: TPages) {
    if (!isReady() || navigating.current || currPage === nextPage) {
      return;
    }

    let pendingTrainingCommandsCleared = false;
    const clearTrainingCommands = () => {
      clearPendingTrainingCommands();
      pendingTrainingCommandsCleared = true;
    };
    if (currPage === 'settings') {
      navigating.current = true;
      try {
        try {
          await saveAppSettingsToDb(nextPage === 'task' ? clearTrainingCommands : undefined);
        } catch (error) {
          if (isReady()) {
            console.warn('Failed to save app settings', error);
            Alert.alert(
              'Settings not saved',
              'You’re still on Settings. Select the destination again to retry saving.',
            );
          }
          return;
        }
        if (!await run('settings')) {
          setCurrPage('main');
          return;
        }
      } finally {
        navigating.current = false;
      }
    }
    if (!isReady()) return;

    if (nextPage === 'task' && !pendingTrainingCommandsCleared) clearTrainingCommands();
    setCurrPage(nextPage);
  }

  return (
    <PaperProvider theme={MD3DarkTheme}>
      <AppContext.Provider value={{ currPage, setCurrPage: handlePageChange, taskState, taskManager, applyTask, trainingController, matchedOperation, setTrainingDirection, setPhraseDifficulty, startupStatus: startup.status, isStartupReady: isReady }}>
        <View
          style={{
            flex: 1,
            backgroundColor: isDark ? '#000' : '#fff',
          }}>
          <BottomNavigation
            navigationState={{ index: navigationIndex, routes: APP_ROUTES }}
            labeled={!compactTrainerNav}
            compact={compactTrainerNav}
            barStyle={
              compactTrainerNav
                ? {
                  height: 48,
                  justifyContent:'center',
                  overflow:'hidden',
                }
                : undefined
            }
            onIndexChange={index => {
              const nextRoute = APP_ROUTES[index];
              if (nextRoute) {
                handlePageChange(nextRoute.key);
              }
            }}
            renderScene={({ route }) => {
              switch (route.key) {
                case 'main':
                  return <SpeechTrainerPhrase initialItems={startup.items} />;
                case 'score':
                  return <Score />;
                case 'task':
                  return <TaskEditor />;
                case 'settings':
                  return <Settings />;
                default:
                  return null;
              }
            }}
            sceneAnimationEnabled={false}
          />
        </View>
      </AppContext.Provider>
    </PaperProvider>
  );
}
