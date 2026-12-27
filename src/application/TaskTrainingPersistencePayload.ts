import type {DifficultyLevel, MssHistoryRecord} from '../tasks/mssAlgorithm';
export type {DifficultyLevel, MssHistoryRecord} from '../tasks/mssAlgorithm';

type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | SettingsSnapshot;
type SettingsSnapshot = {readonly [key: string]: JsonValue};

type PhraseStatistics = Readonly<{
  cntf: number;
  cntr: number;
  df: number;
  dr: number;
  dwf: number;
  dwr: number;
  tsf: number;
  tsr: number;
  correctf: number;
  correctr: number;
  streakf: number;
  streakr: number;
  intf: number;
  intr: number;
  dfcltF: DifficultyLevel;
  dfcltR: DifficultyLevel;
  mssF: number | null;
  mssR: number | null;
}>;

/** Complete snapshots with finite numeric values, validated at coordinator admission. */
export type TaskTrainingPersistencePayload =
  | Readonly<{kind: 'settings-snapshot'; settings: SettingsSnapshot}>
  | Readonly<{
      kind: 'matched-operation';
      settings: SettingsSnapshot;
      phraseUid: string;
      statistics: PhraseStatistics;
      mssHistory: MssHistoryRecord;
    }>
  | Readonly<{
      kind: 'phrase-difficulty-update';
      phraseUid: string;
      direction: 'forward' | 'reverse';
      difficulty: DifficultyLevel;
    }>;
