const mockSqlStatements: Array<{sql: string; params: unknown[]}> = [];
let mockFailAt = -1;
const mockTransaction = jest.fn((work: (tx: any) => void, onError: (error: Error) => void, onSuccess: () => void) => {
  try {
    work({executeSql: (sql: string, params: unknown[] = []) => {
      mockSqlStatements.push({sql, params});
      if (mockSqlStatements.length - 1 === mockFailAt) throw new Error('statement failed');
    }});
    onSuccess();
  } catch (error) {
    onError(error as Error);
  }
});

jest.mock('react-native-sqlite-storage', () => ({
  __esModule: true,
  default: {enablePromise: jest.fn(), openDatabase: jest.fn(async () => ({transaction: mockTransaction}))},
}));

import {persistMatchedOperationTransaction} from '../src/db/speechDb';

const item = {uid: 'phrase-a', topic: 'topic', q: 'question', a: 'answer'};
const result = {cntf: 1, cntr: 0, df: 10, dr: 0, dwf: 10, dwr: 0, tsf: 10, tsr: 0,
  correctf: 1, correctr: 0, streakf: 1, streakr: 0, intf: 60000, intr: 0};

describe('persistMatchedOperationTransaction', () => {
  beforeEach(() => {
    mockSqlStatements.length = 0;
    mockFailAt = -1;
    jest.clearAllMocks();
  });

  it('writes phrase stats, history, and settings through one SQLite transaction', async () => {
    const outcome = await persistMatchedOperationTransaction(item, result, {taskList: [{name: 'Practice', indf: 1}]});
    expect(outcome.status).toBe('committed');
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSqlStatements.map(statement => statement.sql)).toEqual([
      expect.stringContaining('UPDATE phrases'),
      expect.stringContaining('INSERT INTO result'),
      'DELETE FROM appSettings;',
      'INSERT INTO appSettings(settings) VALUES(?);',
    ]);
    expect(mockSqlStatements[3].params[0]).toContain('Practice');
  });

  it.each([0, 1, 2, 3])('returns not-committed when statement %i fails so candidate state is not published', async failAt => {
    mockFailAt = failAt;
    const outcome = await persistMatchedOperationTransaction(item, result, {taskList: []});
    expect(outcome.status).toBe('not-committed');
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockSqlStatements).toHaveLength(failAt + 1);
  });
});
