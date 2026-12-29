import type {DifficultyLevel} from './mssAlgorithm';

export type PhraseSchedulingState = Readonly<{
  uid: string;
  topic: string;
  dfcltF: DifficultyLevel;
  dfcltR: DifficultyLevel;
  mssF: number | null;
  mssR: number | null;
  tsf: number;
  tsr: number;
  intf: number;
  intr: number;
}>;
export type PhraseSchedulingSnapshot = Readonly<
  Record<string, PhraseSchedulingState>
>;
export type SelectionInput = Readonly<{
  itemUids: readonly string[];
  direction: 'forward' | 'reverse';
  now: number;
  phrases: PhraseSchedulingSnapshot;
  minimumRepeatIntervalMs: number;
}>;
export type Selection =
  | Readonly<{status: 'selected'; uid: string; index: number}>
  | Readonly<{status: 'no-eligible'}>;

export function schedulingSnapshot(
  rows: readonly (Partial<PhraseSchedulingState> & {
    uid: string;
    topic: string;
  })[],
  prior?: PhraseSchedulingSnapshot,
): PhraseSchedulingSnapshot {
  const result: Record<string, PhraseSchedulingState> = Object.create(null);
  for (const row of rows) {
    if (prior && prior[row.uid] === row) {
      result[row.uid] = prior[row.uid];
      continue;
    }
    result[row.uid] = Object.freeze({
      uid: row.uid,
      topic: row.topic,
      dfcltF: row.dfcltF ?? 4,
      dfcltR: row.dfcltR ?? 4,
      mssF: row.mssF ?? null,
      mssR: row.mssR ?? null,
      tsf: row.tsf ?? 0,
      tsr: row.tsr ?? 0,
      intf: row.intf ?? 0,
      intr: row.intr ?? 0,
    });
  }
  return Object.freeze(result);
}

export function selectPhrase(input: SelectionInput): Selection {
  const reverse = input.direction === 'reverse';
  let best: Selection = {status: 'no-eligible'};
  let priority = 0;
  let oldest = Infinity;
  for (let index = 0; index < input.itemUids.length; index++) {
    const uid = input.itemUids[index];
    const row = input.phrases[uid];
    if (!row || row.uid !== uid) continue;
    const difficulty = reverse ? row.dfcltR : row.dfcltF;
    const ts = reverse ? row.tsr : row.tsf;
    const interval = difficulty === 1 ? (reverse ? row.intr : row.intf) : 0;
    if (
      ts !== 0 &&
      input.now - ts < Math.max(interval, input.minimumRepeatIntervalMs)
    )
      continue;
    if (difficulty > priority || (difficulty === priority && ts < oldest)) {
      best = {status: 'selected', uid, index};
      priority = difficulty;
      oldest = ts;
    }
  }
  return Object.freeze(best);
}
