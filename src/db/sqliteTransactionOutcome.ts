/**
 * Classifies transaction errors emitted by react-native-sqlite-storage 6.0.1.
 *
 * This intentionally relies on the exact error prefixes produced by
 * SQLitePluginTransaction.abort()/finish() in the pinned 6.0.1 driver:
 * - successful ROLLBACK forwards the original transaction failure unchanged;
 * - failed ROLLBACK prefixes it with "error while trying to roll back: ";
 * - failed COMMIT prefixes it with "error while trying to commit: ".
 *
 * Keep this contract covered by tests when changing the SQLite package version.
 */
export type SqliteTransactionFailureClassification =
  | {kind: 'not-committed'; error: unknown}
  | {kind: 'rollback-outcome-unknown'; error: unknown}
  | {kind: 'commit-outcome-unknown'; error: unknown}
  | {kind: 'unclassified-outcome'; error: unknown};

const COMMIT_FAILURE_PREFIX = 'error while trying to commit: ';
const ROLLBACK_FAILURE_PREFIX = 'error while trying to roll back: ';

function getErrorMessage(error: unknown): string | null {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' &&
      'message' in error && typeof (error as {message?: unknown}).message === 'string') {
    return (error as {message: string}).message;
  }
  return null;
}

/**
 * A non-prefixed driver error is delivered either after successful rollback,
 * before a transaction was started, or before SQL dispatch. COMMIT/ROLLBACK
 * failures have the explicit prefixes above. Missing/unknown error shape is
 * deliberately fail-closed rather than treated as a confirmed rollback.
 */
export function classifySqliteTransactionFailure(
  error: unknown,
): SqliteTransactionFailureClassification {
  const message = getErrorMessage(error);
  if (message === null || message.length === 0) {
    return {kind: 'unclassified-outcome', error};
  }
  if (message.startsWith(COMMIT_FAILURE_PREFIX)) {
    return {kind: 'commit-outcome-unknown', error};
  }
  if (message.startsWith(ROLLBACK_FAILURE_PREFIX)) {
    return {kind: 'rollback-outcome-unknown', error};
  }
  return {kind: 'not-committed', error};
}
