declare module "react-native-sqlite-storage" {
  export interface SQLiteDatabase {
    executeSql(
      statement: string,
      params?: any[]
    ): Promise<[any]>;
    transaction(
      callback: (transaction: SQLiteTransaction) => void,
      error?: (error: any) => void,
      success?: (...args: any[]) => void,
    ): Promise<any>;
  }

  export interface SQLiteTransaction {
    executeSql(
      statement: string,
      params?: any[],
      success?: (transaction: SQLiteTransaction, result: any) => void,
      error?: (error: any) => boolean | void,
    ): void;
  }

  export interface OpenDatabaseParams {
    name: string;
    location?: string;
  }

  export function enablePromise(value: boolean): void;

  export function openDatabase(
    params: OpenDatabaseParams,
    success?: (db: SQLiteDatabase) => void,
    error?: (error: unknown) => void,
  ): Promise<SQLiteDatabase>;

  const SQLite: {
    enablePromise: typeof enablePromise;
    openDatabase: typeof openDatabase;
  };

  export default SQLite;
}
