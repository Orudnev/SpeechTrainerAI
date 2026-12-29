import {getAppSettingsSnapshot} from '../db/settings';
export function requireCloudSync(): void {
  throw new Error('Cloud Sync temporarily unavailable');
}
const API_URL = "https://script.google.com/macros/s/AKfycbz4WxbxI8mHZZFF70H2awGjtF_7JvvwmOoXEIcESlMh1sfQzz-FZROtADzhZcwvCf_mKw/exec";


async function backupSettings(){ 
  const settings = getAppSettingsSnapshot();
  requireCloudSync();
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      methodName: "BackupSettings",
      payload: settings
    }),
  });
  
}

export async function restoreSettings(){ 
  requireCloudSync();
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      methodName: "GetSettings",
    }),
  });

  if (!response.ok) {
    throw new Error("HTTP error " + response.status);
  }

  return response.json();
}


export async function SendDatabaseToCloud(Payload: any) {
  requireCloudSync();
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      methodName: "UpdateRows",
      payload: Payload
    }),
  });

  if (!response.ok) {
    throw new Error("HTTP error " + response.status);
  }

  const data = await response.json();
  console.log(data);
  await backupSettings();
}

export async function ReceiveAllRowsFromCloud() {
  requireCloudSync();
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      methodName: "GetAllRows",
    }),
  });
  return response;
}
