import { BackHandler, View, useColorScheme, useWindowDimensions } from 'react-native';
import { useEffect, useMemo, useState } from 'react';
import SpeechTrainerPhrase from './src/components/SpeechTrainerPhrase';
import { registerDebugApi } from './src/debug/registerDebugApi';
import { AsrService } from './src/speech/asr/AsrService';
import { BottomNavigation, Button, MD3DarkTheme, PaperProvider, Text } from 'react-native-paper';
import { Settings } from './src/components/Settings';
import { clearPendingTrainingCommands, enterTaskTrainingFatalState, getTaskTrainingFatalState, runTaskTrainingCommand, saveAppSettingsToDb, subscribeTaskTrainingFatalState } from './src/db/settings';
import { Score } from './src/components/Score';
import { TaskEditor } from './src/components/TaskEditor';
import {AppContextStore} from './src/application/AppContext';
import {TaskManager} from './src/application/TaskManager';
import {ApplyTaskUseCase} from './src/application/ApplyTaskUseCase';
import {TrainingController} from './src/application/TrainingController';
import {MatchedOperationUseCase} from './src/application/MatchedOperationUseCase';
import {SetTrainingDirectionUseCase} from './src/application/SetTrainingDirectionUseCase';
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

export default function App() {
  const isDark = useColorScheme() === 'dark';
  const screenSize = useWindowDimensions();
  const isLandscape = screenSize.width > screenSize.height;
  const taskState = useMemo(() => new AppContextStore(), []);
  const taskManager = useMemo(() => new TaskManager(taskState), [taskState]);
  const trainingController = useMemo(() => new TrainingController(taskManager, taskState,
    {run: runTaskTrainingCommand}),
    [taskManager, taskState]);
  const setTrainingDirection = useMemo(() => new SetTrainingDirectionUseCase(taskState), [taskState]);
  const applyTask = useMemo(() => new ApplyTaskUseCase(taskManager, taskState, trainingController),
    [taskManager, taskState, trainingController]);
  const matchedOperation = useMemo(() => new MatchedOperationUseCase(taskManager, trainingController),
    [taskManager, trainingController, taskState]);
  const [fatalState, setFatalState] = useState(() => getTaskTrainingFatalState());
  const [startupReady, setStartupReady] = useState(false);
  const [trainerDataReady, setTrainerDataReady] = useState(false);
  const [currPage, setCurrPage] = useState<TPages>('main');

  useEffect(() => subscribeTaskTrainingFatalState(setFatalState), []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const snapshot = await runTaskTrainingCommand(
          'load-task-manager-snapshot', context => taskManager.load(context),
        );
        await AsrService.initAllEngines(snapshot.reverseMode);
        if (active) setStartupReady(true);
      } catch (error) {
        enterTaskTrainingFatalState(error);
      }
    })();
    if (__DEV__) {
      registerDebugApi(taskState);
    }
    return () => { active = false; };
  }, [taskManager, taskState]);

  const reportTrainerDataReady = () => setTrainerDataReady(true);
  const reportStartupFailure = (reason: unknown) => enterTaskTrainingFatalState(reason);
  const compactTrainerNav = isLandscape && currPage === 'main';
  const navigationIndex = useMemo(
    () => {
      const index = APP_ROUTES.findIndex(route => route.key === currPage);
      return index >= 0 ? index : 0;
    },
    [currPage],
  );

  if (fatalState) {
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

  if (!startupReady) {
    return (
      <PaperProvider theme={MD3DarkTheme}>
        <View style={{flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#000'}}>
          <Text>Loading application data…</Text>
        </View>
      </PaperProvider>
    );
  }

  async function handlePageChange(nextPage: TPages) {
    if (currPage === nextPage) {
      return;
    }

    let pendingTrainingCommandsCleared = false;
    const clearTrainingCommands = () => {
      clearPendingTrainingCommands();
      pendingTrainingCommandsCleared = true;
    };
    if (currPage === 'settings') {
      try {
        await saveAppSettingsToDb(nextPage === 'task' ? clearTrainingCommands : undefined);
      } catch (err) {
        console.warn('Failed to save app settings', err);
      }
    }

    if (nextPage === 'task' && !pendingTrainingCommandsCleared) clearTrainingCommands();
    setCurrPage(nextPage);
  }

  return (
    <PaperProvider theme={MD3DarkTheme}>
      <AppContext.Provider value={{ currPage, setCurrPage: handlePageChange, taskState, taskManager, applyTask, trainingController, matchedOperation, setTrainingDirection, reportTrainerDataReady, reportStartupFailure }}>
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
                  return <SpeechTrainerPhrase />;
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
          {!trainerDataReady && (
            <View style={{position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
              justifyContent: 'center', alignItems: 'center', backgroundColor: '#000', zIndex: 100}}>
              <Text>Loading training data…</Text>
            </View>
          )}
        </View>
      </AppContext.Provider>
    </PaperProvider>
  );
}
