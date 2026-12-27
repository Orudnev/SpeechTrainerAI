type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | SettingsSnapshot;
type SettingsSnapshot = {readonly [key: string]: JsonValue};

export type DifficultyLevel = 1 | 2 | 3 | 4;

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

export type MssHistoryRecord = Readonly<{
  answeredAt: number;
  direction: 'forward' | 'reverse';
  difficulty: DifficultyLevel;
  mss: number;
  hintedWordCount: number;
  totalWordCount: number;
  fullPhraseHint: boolean;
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
    }>;
