import {describe, expect, it} from '@jest/globals';
import {classifySqliteTransactionFailure} from '../src/db/sqliteTransactionOutcome';

describe('classifySqliteTransactionFailure (react-native-sqlite-storage 6.0.1)', () => {
  it('classifies a statement error forwarded after successful ROLLBACK as not-committed', () => {
    const error = Object.assign(new Error('no such table: phrases'), {code: 1});
    expect(classifySqliteTransactionFailure(error)).toEqual({kind: 'not-committed', error});
  });

  it('classifies a COMMIT callback error as an unknown transaction outcome', () => {
    const error = Object.assign(new Error('error while trying to commit: disk I/O error'), {code: 10});
    expect(classifySqliteTransactionFailure(error)).toEqual({kind: 'commit-outcome-unknown', error});
  });

  it('classifies a ROLLBACK callback error as an unknown transaction outcome', () => {
    const error = Object.assign(new Error('error while trying to roll back: disk I/O error'), {code: 10});
    expect(classifySqliteTransactionFailure(error)).toEqual({kind: 'rollback-outcome-unknown', error});
  });

  it('classifies a BEGIN failure followed by successful ROLLBACK as not-committed', () => {
    const error = new Error('unable to begin transaction: cannot start a transaction within a transaction');
    expect(classifySqliteTransactionFailure(error)).toEqual({kind: 'not-committed', error});
  });

  it('fails closed for an error without a usable message', () => {
    expect(classifySqliteTransactionFailure(null)).toEqual({kind: 'unclassified-outcome', error: null});
    expect(classifySqliteTransactionFailure({code: 10})).toEqual({
      kind: 'unclassified-outcome', error: {code: 10},
    });
    expect(classifySqliteTransactionFailure(new Error(''))).toMatchObject({kind: 'unclassified-outcome'});
  });

  it('does not mistake similarly worded ordinary errors for driver terminal-state errors', () => {
    const error = new Error('commit failed before transaction was started');
    expect(classifySqliteTransactionFailure(error)).toEqual({kind: 'not-committed', error});
  });
});
