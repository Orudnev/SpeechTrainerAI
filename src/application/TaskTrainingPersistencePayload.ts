import type {DifficultyLevel, MssHistoryRecord} from '../tasks/mssAlgorithm';
export type {DifficultyLevel, MssHistoryRecord} from '../tasks/mssAlgorithm';

type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | SettingsSnapshot;
export type SettingsSnapshot = {readonly [key: string]: JsonValue};

/** Complete snapshots with finite numeric values, validated at coordinator admission. */
export type TaskTrainingPersistencePayload =
  | Readonly<{kind: 'settings-snapshot'; settings: SettingsSnapshot}>
  | Readonly<{
      kind: 'matched-operation';
      settings: SettingsSnapshot;
      phraseUid: string;
      scheduling: import('../tasks/PhraseSchedulingPolicy').PhraseSchedulingState;
      mssHistory: MssHistoryRecord;
    }>
  | Readonly<{
      kind: 'phrase-difficulty-update';
      phraseUid: string;
      direction: 'forward' | 'reverse';
      difficulty: DifficultyLevel;
    }>;
