import {useCallback, useEffect, useRef, useState} from 'react';
import {enterTaskTrainingFatalState, getTaskTrainingFatalState, runTaskTrainingCommand,
  saveAppSettingsToDb, subscribeTaskTrainingFatalState} from '../db/settings';
import {loadAllPhrases, SpItem} from '../db/speechDb';
import {AsrConfiguration, AsrService, readAsrConfiguration} from '../speech/asr/AsrService';
import {TtsService} from '../speech/tts/TtsService';
import type {TaskManager} from './TaskManager';
import type {TrainingController} from './TrainingController';

export type StartupState =
  | {status: 'loading' | 'configuration-required' | 'fatal'}
  | {status: 'ready'; items: SpItem[]};

function sameConfiguration(a: AsrConfiguration | undefined, b: AsrConfiguration) {
  return a?.engineId === b.engineId && a.apiKey === b.apiKey;
}

async function activateCurrentTaskItem(items: SpItem[], controller: TrainingController) {
  const result = await controller.selectCurrentPhrase();
  if (result.status === 'empty' && result.phraseUid === null) return;
  if (result.status !== 'selected' || !items.some(row => row.uid === result.phraseUid)) {
    throw new Error(`Startup phrase activation failed: ${result.status === 'selected' ? 'missing row' : result.status}`);
  }
}

export function useStartup(manager: TaskManager, controller: TrainingController) {
  const [state, setState] = useState<StartupState>(() =>
    ({status: getTaskTrainingFatalState() ? 'fatal' : 'loading'}));
  const mounted = useRef(false);
  const running = useRef(false);
  const prepared = useRef<AsrConfiguration>();
  const ttsConfirmed = useRef(false);
  const current = useRef(state);
  const isReady = useCallback(() => mounted.current && current.current.status === 'ready'
    && !getTaskTrainingFatalState(), []);

  const run = useCallback(async (source: 'initial' | 'configuration' | 'settings') => {
    const active = () => mounted.current && !getTaskTrainingFatalState();
    if (!active() || running.current) return false;
    if (source === 'configuration' && current.current.status !== 'configuration-required') return false;
    if (source === 'settings' && !isReady()) return false;
    running.current = true;
    const publish = (next: StartupState) => {
      if (!active()) return;
      current.current = next;
      setState(next);
    };
    const configuration = () => {
      const snapshot = manager.getSnapshot();
      if (!snapshot) throw new Error('Missing confirmed startup task');
      return readAsrConfiguration(snapshot.reverseMode);
    };
    try {
      if (source === 'initial') {
        await runTaskTrainingCommand('load-task-manager-snapshot', async context => {
          try {
            await manager.load(context, true);
          } catch (error) {
            enterTaskTrainingFatalState(error);
            throw error;
          }
        });
      } else {
        if (source === 'settings' && sameConfiguration(prepared.current, configuration())) return true;
        publish({status: 'loading'});
        if (source === 'configuration') await saveAppSettingsToDb();
      }

      while (active()) {
        const config = configuration();
        if (config.engineId.startsWith('openai-') && !config.apiKey) {
          prepared.current = undefined;
          publish({status: 'configuration-required'});
          return false;
        }
        await AsrService.initializeSelectedEngine(config);
        if (!active()) return false;
        if (!sameConfiguration(config, configuration())) continue;
        if (!ttsConfirmed.current) {
          await TtsService.waitReady();
          if (!active()) return false;
          ttsConfirmed.current = true;
        }
        if (!sameConfiguration(config, configuration())) continue;
        const items = await loadAllPhrases();
        if (!active()) return false;
        if (!sameConfiguration(config, configuration())) continue;
        // A settings refresh must not revive the cursor after Matched no-eligible.
        if (source !== 'settings' || manager.getSnapshot()?.phraseUid !== null) {
          await activateCurrentTaskItem(items, controller);
        }
        if (!active()) return false;
        if (!sameConfiguration(config, configuration())) continue;
        prepared.current = config;
        publish({status: 'ready', items});
        return true;
      }
    } catch (error) {
      if (active()) enterTaskTrainingFatalState(error);
    } finally {
      running.current = false;
    }
    return false;
  }, [manager, controller, isReady]);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = subscribeTaskTrainingFatalState(() => {
      current.current = {status: 'fatal'};
      setState(current.current);
    });
    void run('initial');
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, [run]);

  return {state, isReady, run};
}
