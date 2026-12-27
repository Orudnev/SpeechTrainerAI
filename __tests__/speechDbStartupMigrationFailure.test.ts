import React from 'react';
import {DeviceEventEmitter, NativeModules} from 'react-native';
import renderer, {act} from 'react-test-renderer';
import {AppContextStore} from '../src/application/AppContext';
import {PersistenceCoordinator} from '../src/application/PersistenceCoordinator';
import {TaskManager} from '../src/application/TaskManager';
import {TaskSnapshotRepository} from '../src/application/TaskSnapshotRepository';
import {useStartup} from '../src/application/useStartup';
import {
  getAppSettingsSnapshot,
  getTaskTrainingFatalState,
} from '../src/db/settings';
import * as SpeechDb from '../src/db/speechDb';
import {AsrService} from '../src/speech/asr/AsrService';
import {TtsService} from '../src/speech/tts/TtsService';

jest.mock('react-native', () => ({
  NativeModules: {
    SQLite: {
      open: jest.fn(),
      backgroundExecuteSqlBatch: jest.fn(),
    },
    RnJavaConnector: {},
  },
  DeviceEventEmitter: {
    addListener: jest.fn(() => ({remove: jest.fn()})),
  },
}));

let startup: ReturnType<typeof useStartup>;
let tree: renderer.ReactTestRenderer | undefined;

function Probe({manager, controller}: {
  manager: TaskManager;
  controller: {selectCurrentPhrase: jest.Mock};
}) {
  startup = useStartup(manager, controller as any);
  return null;
}

describe('startup when SQLite schema migration fails', () => {
  beforeEach(() => {
    jest.useRealTimers();
    tree = undefined;
  });

  afterEach(() => {
    if (tree) {
      act(() => tree?.unmount());
      tree = undefined;
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('keeps startup fatal and publishes neither settings nor an AppContext snapshot', async () => {
    const migrationError = new Error('Injected schema migration failure');
    const initializeDatabase = jest.spyOn(SpeechDb, 'initSpeechDb')
      .mockRejectedValue(migrationError);

    const appContext = new AppContextStore();
    const writePersistence = jest.fn(async () => ({status: 'committed'} as const));
    const persistence = new PersistenceCoordinator({
      write: writePersistence,
      maxRetries: 0,
      retryDelayMs: 0,
    });
    const repository = new TaskSnapshotRepository(persistence);
    const manager = new TaskManager(appContext, repository);
    const loadTask = jest.spyOn(manager, 'load');
    const controller = {selectCurrentPhrase: jest.fn()};

    const settingsBefore = getAppSettingsSnapshot();
    const loadPhrases = jest.spyOn(SpeechDb, 'loadAllPhrases');
    const initializeAsr = jest.spyOn(AsrService, 'initializeSelectedEngine');
    const waitForTts = jest.spyOn(TtsService, 'waitReady');

    expect(appContext.getTaskSnapshot()).toBeNull();
    expect(getTaskTrainingFatalState()).toBeNull();

    await act(async () => {
      tree = renderer.create(React.createElement(Probe, {manager, controller}));
    });

    expect(loadTask).toHaveBeenCalledTimes(1);
    const hydration = loadTask.mock.results[0]?.value as Promise<unknown>;
    await expect(hydration).rejects.toBe(migrationError);
    await act(async () => {
      await hydration.catch(() => undefined);
    });

    expect(initializeDatabase).toHaveBeenCalledTimes(1);
    expect(getTaskTrainingFatalState()?.reason).toBe(migrationError);
    expect(startup.state.status).toBe('fatal');

    // Migration failure must happen before settings or task state publication.
    expect(getAppSettingsSnapshot()).toEqual(settingsBefore);
    expect(appContext.getTaskSnapshot()).toBeNull();
    expect(manager.getSnapshot()).toBeNull();
    expect(persistence.getPendingCount()).toBe(0);
    expect(writePersistence).not.toHaveBeenCalled();

    // The startup pipeline must not proceed to speech or phrase activation.
    expect(initializeAsr).not.toHaveBeenCalled();
    expect(waitForTts).not.toHaveBeenCalled();
    expect(loadPhrases).not.toHaveBeenCalled();
    expect(controller.selectCurrentPhrase).not.toHaveBeenCalled();
  });
});
