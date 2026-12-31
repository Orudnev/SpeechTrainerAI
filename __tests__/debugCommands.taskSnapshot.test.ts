import {jest,it,expect,describe,beforeEach,afterEach} from '@jest/globals';
import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
jest.mock('../src/db/settings', () => ({
  applyAppSettingsPayload: jest.fn(),
  getAppSettingValue: jest.fn(() => { throw new Error('legacy settings mirror must not be read'); }),
  saveAppSettingsToDb: jest.fn(),
  setAppSettingValue: jest.fn(),
}));

jest.mock('../src/db/speechDb', () => ({
  executeSql: jest.fn(),
  initSpeechDb: jest.fn(),
  seedSpeechDbIfEmpty: jest.fn(),
  loadAllPhrases: jest.fn(),
  openSpeechDb: jest.fn(),
  generatePseudoUniqueId: jest.fn(),
  syncPhrasesRows: jest.fn(),
  MSS: jest.fn((_item: unknown, reverse = false) => reverse ? 2 : 1),
}));

jest.mock('../src/helpers/statistics', () => ({getDataForBarDiagram: jest.fn()}));
jest.mock('../src/speech/asr/AsrService', () => ({AsrService: {}}));
jest.mock('../src/OAuth/siwc', () => ({SiwcStreamTest: jest.fn(), SiwcTest: jest.fn()}));
jest.mock('../src/speech/sound/SoundEffectsService', () => ({SoundEffectsService: {play: jest.fn()}}));

import {AppContextStore, SharedTaskSnapshot} from '../src/application/AppContext';
import {getAppSettingValue} from '../src/db/settings';
import {openSpeechDb} from '../src/db/speechDb';
import {registerDebugApi} from '../src/debug/registerDebugApi';

const phrase = {
  uid: 'phrase-1', topic: 'blue', q: 'question text', a: 'answer text', variants: '',
};

async function flushCommandWork(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

function snapshot(reverseMode: boolean, selectedTopics: string[], revision: number): SharedTaskSnapshot {
  return Object.freeze({
    phraseScheduling:schedulingSnapshot([phrase]), phraseSchedulingRevision:1, revision,
    commandGeneration: revision,
    reverseMode,
    taskList: Object.freeze([Object.freeze({
      name: 'Selected', selectedTopics: Object.freeze(selectedTopics), itemUids: Object.freeze(['phrase-1']),
      plannedDayItemCount: 1, indf: 0, indr: 0,
    })]),
    selectedTaskName: 'Selected',
    phraseUid: 'phrase-1',
  });
}

describe('debug task-state consumers use the current AppContext snapshot', () => {
  const db = {executeSql: jest.fn<() => Promise<unknown[]>>()};
  let store: AppContextStore;
  let log: jest.SpiedFunction<typeof console.log>;
  let warn: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    jest.clearAllMocks();
    store = new AppContextStore();
    jest.mocked(openSpeechDb).mockResolvedValue(db as unknown as Awaited<ReturnType<typeof openSpeechDb>>);
    db.executeSql.mockResolvedValue([{rows: {length: 1, item: () => phrase}}]);
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    registerDebugApi(store);
  });

  afterEach(() => {
    log.mockRestore();
    warn.mockRestore();
    delete (globalThis as any).dbg;
  });

  it('exposes the active store and reads the latest snapshot on every call', () => {
    const {taskState, getSnapshot} = (globalThis as any).dbg;
    expect(taskState).toBe(store);
    expect(getSnapshot()).toBeNull();
    const first = store.publishTaskSnapshot(snapshot(false, ['blue'], 1));
    expect(getSnapshot()).toBe(first);
    const next = store.publishPhraseSelection(first.revision, null);
    expect(getSnapshot()).toBe(next);
  });

  it('uses the latest published reverseMode for listc and preserves the row output format', async () => {
    store.publishTaskSnapshot(snapshot(false, ['blue'], 1));
    log.mockClear();
    await (globalThis as any).dbg.listc();
    await flushCommandWork();
    const forwardOutput = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(forwardOutput).toContain('question text');
    expect(forwardOutput).not.toContain('answer text');

    log.mockClear();
    store.publishTaskSnapshot(snapshot(true, ['blue'], 2));
    await (globalThis as any).dbg.listc();
    await flushCommandWork();
    const reverseOutput = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(reverseOutput).toContain('answer text');
    expect(reverseOutput).not.toContain('question text');
    expect(getAppSettingValue).not.toHaveBeenCalled();

    log.mockClear();
    await (globalThis as any).dbg.list();
    await flushCommandWork();
    const bothDirectionsOutput = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(bothDirectionsOutput).toContain('question text');
    expect(bothDirectionsOutput).toContain('answer text');
  });

  it('queries selected topics from the latest snapshot regardless of legacy mirror state', async () => {
    store.publishTaskSnapshot(snapshot(false, ['blue'], 1));
    await (globalThis as any).dbg.getSelTopicItems();
    expect(db.executeSql).toHaveBeenLastCalledWith(
      'SELECT * FROM phrases WHERE topic IN (?)', ['blue'],
    );

    store.publishTaskSnapshot(snapshot(false, ['green', 'amber'], 2));
    await (globalThis as any).dbg.getSelTopicItems();
    expect(db.executeSql).toHaveBeenLastCalledWith(
      'SELECT * FROM phrases WHERE topic IN (?,?)', ['green', 'amber'],
    );
  });

  it('keeps debug API names and safely stops task-reading commands before snapshot publication', async () => {
    const api = (globalThis as any).dbg;
    expect(api).toEqual(expect.objectContaining({list: expect.any(Function), listc: expect.any(Function), getSelTopicItems: expect.any(Function)}));

    await api.listc();
    await expect(api.getSelTopicItems()).resolves.toEqual([]);
    expect(openSpeechDb).not.toHaveBeenCalled();
    expect(db.executeSql).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No confirmed task snapshot'));
    expect(getAppSettingValue).not.toHaveBeenCalled();
  });

  it('skips the topic query when the snapshot has no valid selected task or topic list', async () => {
    store.publishTaskSnapshot({
      taskList: snapshot(false, ['blue'], 1).taskList,
      phraseScheduling:{}, selectedTaskName: 'missing', revision: 1, commandGeneration: 1, reverseMode: false, phraseUid: 'phrase-1',
    });
    await expect((globalThis as any).dbg.getSelTopicItems()).resolves.toEqual([]);
    expect(db.executeSql).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no valid selected task topics'));
  });
});

it('blocks both Cloud Sync APIs before any transfer',async()=>{
  const cloud = require('../src/helpers/webApiWrapper');
  const debug = require('../src/debug/debugCommands');
  for(const operation of [cloud.SendDatabaseToCloud,cloud.ReceiveAllRowsFromCloud,debug.synchCloudToLocal,debug.synchLocalToCloud]){
    await expect(operation()).rejects.toThrow('temporarily unavailable');
  }
});
