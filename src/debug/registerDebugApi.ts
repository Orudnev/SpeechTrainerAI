import {getSettingsValidationDiagnostics} from '../db/settings';
import { getDataForBarDiagram } from "../helpers/statistics";
import type {AppContextStore} from '../application/AppContext';
import {fireSpeechResultEvent, startCommandSession, stopCommandSession} from './debugSpeech';
import { list,listc, asrinit, asrshutdown,
grantFullAccess, getSelTopicItems,printObjectArray,test,testSiwcRefresh,testSiwcStream } from "./debugCommands";
export const testReg = ()=>{
    console.log("blablabla");
};

export function registerDebugApi(taskState: AppContextStore) {
  if (!__DEV__) return;

  // Создаём глобальный объект dbg
  (global as any).dbg = {
    taskState,
    getSnapshot: () => taskState.getTaskSnapshot(),
    getSettingsValidationDiagnostics,
    list: (predicate?: () => boolean) => list(predicate, taskState.getTaskSnapshot()),
    listc: (predicate?: () => boolean) => listc(predicate, taskState.getTaskSnapshot()),
    testReg,
    asrinit,
    asrshutdown,
    grantFullAccess,
    fireSpeechResultEvent,
    startCommandSession,
    stopCommandSession,
    getSelTopicItems: () => getSelTopicItems(taskState.getTaskSnapshot()),
    printObjectArray,
    test,
    testSiwcRefresh,
    testSiwcStream
  };

  console.log("✅ Debug API registered: globalThis.dbg");
}


