import { DeviceEventEmitter } from "react-native";
import {
  applyAppSettingsPayload,
  saveAppSettingsToDb,
  setAppSettingValue,
} from "../db/settings";
import type {SharedTaskSnapshot} from '../application/AppContext';
import type {SessionRole} from '../speech/asr/types';
import type {AsrSessionIdentity} from '../speech/asr/AsrService';
import {
  initSpeechDb,
  seedSpeechDbIfEmpty,
  loadAllPhrases,
  openSpeechDb,
  generatePseudoUniqueId,
  SpItem,
  syncPhrasesRows,
  MSS,
  SpItemExport,
  executeSql
} from "../db/speechDb";
import {
  ReceiveAllRowsFromCloud,
  restoreSettings,
  SendDatabaseToCloud,
} from "../helpers/webApiWrapper";
import { AsrService } from "../speech/asr/AsrService";
import { dataRows } from "./testPhraseData";
import { get } from "react-native/Libraries/TurboModule/TurboModuleRegistry";
import { SiwcStreamTest, SiwcTest } from "../OAuth/siwc";
import { TrainerActions } from "../speech/actions/TrainerActions";
import { SoundEffectsService } from "../speech/sound/SoundEffectsService";

type DebugCommandSessionControls = {
  activate: () => Promise<void>;
  deactivate: () => Promise<void>;
  getActiveSession: () => AsrSessionIdentity | null;
};

let debugCommandSessionControls: DebugCommandSessionControls | null = null;

/** Connect the dev console to the command-session manager owned by the trainer. */
export function registerDebugCommandSessionControls(controls: DebugCommandSessionControls): () => void {
  debugCommandSessionControls = controls;
  return () => {
    if (debugCommandSessionControls === controls) debugCommandSessionControls = null;
  };
}

export async function startCommandSession() {
  const controls = debugCommandSessionControls;
  if (!controls) {
    console.warn('Cannot start command session: SpeechTrainerPhrase is not mounted');
    return null;
  }
  await controls.activate();
  const identity = controls.getActiveSession();
  if (!identity) console.warn('Command session did not become active');
  else console.info('Command session active', identity);
  return identity;
}

export async function stopCommandSession() {
  const controls = debugCommandSessionControls;
  if (!controls) {
    console.warn('Cannot stop command session: SpeechTrainerPhrase is not mounted');
    return;
  }
  await controls.deactivate();
  console.info('Command session stopped');
}

export async function dropPhrasesTable() {
  const db = await openSpeechDb();

  await db.executeSql("DROP TABLE IF EXISTS phrases;");

  console.log("💥 Table phrases dropped");
}

export async function clearDb() {
  const db = await openSpeechDb();
  await db.executeSql("DELETE FROM phrases;");
  console.log("🧹 Database cleared");
}

export async function reseedDb() {
  await dropPhrasesTable();
  await initSpeechDb();
  const db = await openSpeechDb();
  for (const item of dataRows.data) {
    await db.executeSql(
      `INSERT INTO phrases(uid, topic, q, a)
         VALUES(?, ?, ?, ?);`,
      [item.Uid, item.SheetName, item.Ru, item.En]
    );
  }
  console.log("🌱 Database reseeded");
}

export async function synchCloudToLocal() {
  let response = await ReceiveAllRowsFromCloud();
  if (!response.ok) {
    throw new Error("HTTP error " + response.status);
  }
  const rows = await response.json();
  await syncPhrasesRows(rows);

  const cloudSettingsJson = await restoreSettings();
  const cloudSettings = JSON.parse(cloudSettingsJson);
  await applyAppSettingsPayload(cloudSettings);

  console.log("Cloud data synchronized to local database");
}

export async function synchLocalToCloud() {
  let rows = await loadAllPhrases();
  let rowsExp: SpItemExport[] = rows.map(r => ({
    ...r,
    mssf: MSS(r),
    mssr: MSS(r,true)
  }));
  await SendDatabaseToCloud(rowsExp);
  console.log("Local database synchronized to cloud");
}

function printRows(rows: SpItem[],allDirections:boolean,snapshot: SharedTaskSnapshot) {
  const fml = (o:any, length: number) => {
    return o.toString().padEnd(length, " ").substr(0,length);
  };
  const fmr = (o:any, length: number) => {
    return o.toString().padStart(length, " ").substr(0,length);
  };
  for (let i = 0; i < rows.length; i++) {
    let r:any = rows[i];
    let lineNum = `${fmr(i, 3)}`;
    let str1 = `${lineNum} ${fml(r.uid,15)}cntf:${fmr(r.cntf, 5)} df:${fmr(r.df.toFixed(0),5)} dwf:${fmr(r.dwf.toFixed(0),5)} correctf:${fmr(r.correctf, 5)} streakf:${fmr(r.streakf, 5)} intf:${fmr(r.intf, 10)} mssf:${fmr(MSS(r),4)} ${fml(r.q,50)}`;
    let str2 = `${fml(r.topic,15)}cntr:${fmr(r.cntr, 5)} dr:${fmr(r.dr.toFixed(0),5)} dwr:${fmr(r.dwr.toFixed(0),5)} correctr:${fmr(r.correctr, 5)} streakr:${fmr(r.streakr, 5)} intr:${fmr(r.intr, 10)} mssr:${fmr(MSS(r,true),4)} ${r.a} variants:${r.variants}`;
    if(allDirections){
      console.log(`${str1}\n    ${str2}\n`);
    } else if(snapshot.reverseMode){
      console.log(`${lineNum} ${str2}`);
    } else {  
      console.log(str1);
    }
  }
}

async function listimpl(predicate: (() => boolean) | undefined,allDirections:boolean,snapshot: SharedTaskSnapshot | null) {
  if (!snapshot) {
    console.warn('No confirmed task snapshot is available; rows were not printed');
    return;
  }
  const db = await openSpeechDb();
  const res = await db.executeSql(`SELECT * FROM phrases ORDER BY topic;`);
  let allRows = res[0].rows;
  let rows: SpItem[] = [];
  for (let i = 0; i < allRows.length; i++){
    rows.push(allRows.item(i));
  }
  if(predicate){
    rows = rows.filter(predicate);
  } 
  printRows(rows,allDirections,snapshot);
}

export async function list(predicate?:()=>boolean,snapshot: SharedTaskSnapshot | null = null) {
  listimpl(predicate,true,snapshot);
}

export async function listc(predicate?:()=>boolean,snapshot: SharedTaskSnapshot | null = null) {
  listimpl(predicate,false,snapshot);
}

export async function fireSpeechResultEvent(recognizedText: string, sessionRole: SessionRole = "training") {
  let activeSession = AsrService.getActiveSessionIdentity(sessionRole);
  if (!activeSession && sessionRole === "command") {
    const started = await startCommandSession();
    if (!started) return;
    activeSession = AsrService.getActiveSessionIdentity(sessionRole);
  }
  if (!activeSession) {
    console.warn(`Cannot fire synthetic SpeechResult: no active ${sessionRole} session`);
    return;
  }
  console.log("fireSpeechResultEvent", {sessionRole, engineId: activeSession.engineId, sessionId: activeSession.sessionId});
  DeviceEventEmitter.emit("SpeechResult", JSON.stringify({
    engineId: activeSession.engineId,
    sessionId: activeSession.sessionId,
    sessionRole: activeSession.sessionRole,
    type: "partial",
    text: recognizedText,
    isError: false,
  }));
}

export async function getSelTopicItems(snapshot: SharedTaskSnapshot | null = null): Promise<SpItem[]> {
  if (!snapshot) {
    console.warn('No confirmed task snapshot is available; selected-topic query was skipped');
    return [];
  }
  const selectedTasks = snapshot.taskList.filter(task => task.name === snapshot.selectedTaskName);
  if (selectedTasks.length !== 1 || !Array.isArray(selectedTasks[0].selectedTopics) ||
    !selectedTasks[0].selectedTopics.every(topic => typeof topic === 'string')) {
    console.warn('Confirmed task snapshot has no valid selected task topics; query was skipped');
    return [];
  } 
  const selectedTopics = selectedTasks[0].selectedTopics;
  if (selectedTopics.length === 0) return [];
  
  // Build the SQL query with placeholders for IN clause
  const placeholders = selectedTopics.map(() => '?').join(',');
  const sql = `SELECT * FROM phrases WHERE topic IN (${placeholders})`;
  
  // Execute the query
  const db = await openSpeechDb();
  const res = await db.executeSql(sql, [...selectedTopics]);
  // Extract rows

  let rows: SpItem[] = [];
  for (let i = 0; i < res[0].rows.length; i++) {
    rows.push(res[0].rows.item(i));
  }  
  return rows;
}

export async function test(){
  //let allItems = (await loadAllPhrases()).filter(itm=>itm.topic == 'IntrvAnsw');
  //let allItems = (await loadAllPhrases());
  //console.log(allItems); 
  //await SiwcTest();
  //await testGrammar();
  playSound();
}

async function playSound(){
  await SoundEffectsService.play("keypress");
}

async function testGrammar(){
  const result = await require('react-native')
  .NativeModules.VoskGrammarDebug.runWavTests();

  console.log(JSON.stringify(result, null, 2));
}


export async function testSiwcRefresh(bypassEarliestRefreshAt = false) {
  await SiwcTest({ refreshScenario: true, bypassEarliestRefreshAt });
}

export async function testSiwcStream() {
  await SiwcStreamTest();
}


export function printObjectArray(objArray: any[]) {
  console.log("printObjectArray:");

  if (!Array.isArray(objArray)) {
    console.log("input is not an array");
    return;
  }

  if (objArray.length === 0) {
    console.log("[]");
    return;
  }

  const columns = Array.from(
    new Set(
      objArray.flatMap((item) =>
        item && typeof item === "object" ? Object.keys(item) : []
      )
    )
  );

  if (columns.length === 0) {
    console.log("array contains no object properties");
    return;
  }

  const stringifyCell = (value: unknown) => {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") {
      return String(value);
    }

    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };

  const widths = columns.map((column) => {
    const cellWidth = Math.max(
      ...objArray.map((item) => stringifyCell(item?.[column]).length)
    );
    return Math.max(column.length, cellWidth);
  });

  const pad = (value: string, width: number) => value.padEnd(width, " ");

  const header = columns
    .map((column, index) => pad(column, widths[index]))
    .join(" | ");

  const separator = widths
    .map((width) => "-".repeat(width))
    .join("-+-");

  console.log(header);
  console.log(separator);

  for (const item of objArray) {
    const row = columns
      .map((column, index) => pad(stringifyCell(item?.[column]), widths[index]))
      .join(" | ");
    console.log(row);
  }
}

export async function asrinit(reverseMode: boolean) {
  if (typeof reverseMode !== 'boolean') throw new Error('Pass the confirmed reverseMode explicitly');
  await AsrService.initAllEngines(reverseMode);
}

export async function asrshutdown() {
  console.log("shutdown");
  await AsrService.shutdownAllEngines();
}

export async function grantFullAccess() {
  await setAppSettingValue("fullAccess", true);
  await saveAppSettingsToDb();
  console.log("Full access granted");
}
