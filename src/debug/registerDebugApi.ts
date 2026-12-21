import { executeSql } from "../db/speechDb";
import { getDataForBarDiagram } from "../helpers/statistics";
import type {AppContextStore} from '../application/AppContext';
import {startCommandSession, stopCommandSession} from './debugCommands';
import { clearDb, reseedDb, list,listc, asrinit, asrshutdown,
grantFullAccess, fireSpeechResultEvent,getSelTopicItems,printObjectArray,test,testSiwcRefresh,testSiwcStream } from "./debugCommands";
export const testReg = ()=>{
    console.log("blablabla");
};

export function registerDebugApi(taskState: AppContextStore) {
  if (!__DEV__) return;

  // Создаём глобальный объект dbg
  (global as any).dbg = {
    clearDb,
    reseedDb,
    list: (predicate?: () => boolean) => list(predicate, taskState.getTaskSnapshot()),
    listc: (predicate?: () => boolean) => listc(predicate, taskState.getTaskSnapshot()),
    testReg,
    asrinit,
    asrshutdown,
    grantFullAccess,
    fireSpeechResultEvent,
    startCommandSession,
    stopCommandSession,
    executeSql,
    getSelTopicItems: () => getSelTopicItems(taskState.getTaskSnapshot()),
    printObjectArray,
    test,
    testSiwcRefresh,
    testSiwcStream
  };

  console.log("✅ Debug API registered: globalThis.dbg");
}


