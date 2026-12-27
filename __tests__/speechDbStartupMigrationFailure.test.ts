import React from 'react';
import {DeviceEventEmitter, NativeModules} from 'react-native';
import renderer, {act} from 'react-test-renderer';
import {AppContextStore} from '../src/application/AppContext';
import {PersistenceCoordinator} from '../src/application/PersistenceCoordinator';
import {TaskManager} from '../src/application/TaskManager';
import {TaskSnapshotRepository} from '../src/application/TaskSnapshotRepository';
import {useStartup} from '../src/application/useStartup';
import * as SettingsApi from '../src/db/settings';
const {getAppSettingsSnapshot, getTaskTrainingFatalState} = SettingsApi;
import * as SpeechDb from '../src/db/speechDb';
import {AsrService} from '../src/speech/asr/AsrService';
import {TtsService} from '../src/speech/tts/TtsService';

var mockSqlTrace: string[] = [];
var mockInjectedFailureCount = 0;

jest.mock('react-native', () => ({
  NativeModules: {
    SQLite: {
      open: jest.fn((_options: unknown, success: () => void) => setTimeout(success, 0)),
      backgroundExecuteSqlBatch: jest.fn(
        (
          {executes}: {executes: Array<{sql: string}>},
          finish: (responses: Array<{
            type: 'success' | 'error';
            result: {rows?: unknown[]; rowsAffected?: number; message?: string};
          }>) => void,
        ) => {
          const responses = executes.map(({sql}) => {
            mockSqlTrace.push(sql);
            if (sql === 'PRAGMA user_version;') {
              return {type: 'success' as const, result: {rows: [{user_version: 0}]}};
            }
            if (sql.startsWith('CREATE TABLE IF NOT EXISTS appSettings')) {
              mockInjectedFailureCount += 1;
              return {
                type: 'error' as const,
                result: {message: 'Injected schema migration failure'},
              };
            }
            return {type: 'success' as const, result: {rowsAffected: 1}};
          });
          // Match the asynchronous callback contract of the native SQLite bridge.
          setTimeout(() => finish(responses), 0);
        },
      ),
    },
    RnJavaConnector: {},
  },
  DeviceEventEmitter: {
    addListener: jest.fn(() => ({remove: jest.fn()})),
  },
}));

type StartupProbe = ReturnType<typeof useStartup>;

let startup: StartupProbe;
let tree: renderer.ReactTestRenderer | undefined;

function Probe({manager, controller}: {manager: TaskManager; controller: {selectCurrentPhrase: jest.Mock}}) {
  startup = useStartup(manager, controller as any);
  return null;
}

describe('startup when SQLite schema migration fails', () => {
  beforeEach(() => {
    jest.useRealTimers();
    mockSqlTrace = [];
    mockInjectedFailureCount = 0;
    tree = undefined;
  });

  afterEach(() => {
    if (tree) {
      act(() => tree?.unmount());
      tree = undefined;
    }
    jest.useRealTimers();
  });

  it('keeps startup fatal and publishes neither settings nor an AppContext snapshot', async () => {
    const appContext = new AppContextStore();
    const writePersistence = jest.fn(async () => ({status: 'committed'} as const));
    const persistence = new PersistenceCoordinator({
      write: writePersistence,
      maxRetries: 0,
      retryDelayMs: 0,
    });
    const repository = new TaskSnapshotRepository(persistence);
    const manager = new TaskManager(appContext, repository);
    const controller = {selectCurrentPhrase: jest.fn()};
    const settingsBefore = getAppSettingsSnapshot();
    const loadTask = jest.spyOn(manager, 'load');
    const enterFatal = jest.spyOn(SettingsApi, 'enterTaskTrainingFatalState');
    const loadPhrases = jest.spyOn(SpeechDb, 'loadAllPhrases');
    const initializeAsr = jest.spyOn(AsrService, 'initializeSelectedEngine');
    const waitForTts = jest.spyOn(TtsService, 'waitReady');

    expect(appContext.getTaskSnapshot()).toBeNull();
    expect(getTaskTrainingFatalState()).toBeNull();

    await act(async () => {
      tree = renderer.create(React.createElement(Probe, {manager, controller}));
      // useStartup starts its initial command from a detached effect; allow the
      // async command/open/migration chain to settle before asserting its outcome.
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    });

    if (mockInjectedFailureCount !== 1) {
      throw new Error(`SQLite bridge diagnostic: ${JSON.stringify({
        sqlTrace: mockSqlTrace,
        fatalState: getTaskTrainingFatalState(),
        enterFatalCalls: enterFatal.mock.calls,
        taskManagerLoadCalls: loadTask.mock.calls.length,
        sqliteOpenCalls: NativeModules.SQLite.open.mock.calls.length,
        nativeBatchCalls: NativeModules.SQLite.backgroundExecuteSqlBatch.mock.calls.length,
        settingsSnapshotUnchanged: getAppSettingsSnapshot().every((item, index) =>
          JSON.stringify(item) === JSON.stringify(settingsBefore[index])),
      })}`);
    }
    expect(mockSqlTrace.some(sql => sql.startsWith('CREATE TABLE IF NOT EXISTS phrases'))).toBe(true);
    expect(mockSqlTrace.some(sql => sql.startsWith('CREATE TABLE IF NOT EXISTS appSettings'))).toBe(true);
    expect(mockSqlTrace).toContain('ROLLBACK');

    expect(getTaskTrainingFatalState()).not.toBeNull();
    expect(String(getTaskTrainingFatalState()?.reason)).toContain(
      'SQLite migration 0 -> 1 failed',
    );
    expect(startup.state.status).toBe('fatal');

    // Initial hydration must fail before either settings or task state is published.
    expect(getAppSettingsSnapshot()).toEqual(settingsBefore);
    expect(appContext.getTaskSnapshot()).toBeNull();
    expect(manager.getSnapshot()).toBeNull();
    expect(persistence.getPendingCount()).toBe(0);
    expect(writePersistence).not.toHaveBeenCalled();

    // Startup must not advance to ASR/TTS preparation or phrase activation.
    expect(initializeAsr).not.toHaveBeenCalled();
    expect(waitForTts).not.toHaveBeenCalled();
    expect(loadPhrases).not.toHaveBeenCalled();
    expect(controller.selectCurrentPhrase).not.toHaveBeenCalled();
  });
});
