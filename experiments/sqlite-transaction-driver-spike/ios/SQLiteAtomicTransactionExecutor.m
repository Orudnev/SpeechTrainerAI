#import "SQLiteAtomicTransactionExecutor.h"
#import <CoreFoundation/CoreFoundation.h>
#import <string.h>

static NSDictionary *SQLiteFailure(NSString *phase, NSString *outcome,
                                   NSString *connection, int code,
                                   NSString *message, NSString *rollback,
                                   NSArray *statementResults) {
  return @{
    @"outcome": outcome,
    @"connection": connection,
    @"failedPhase": phase,
    @"error": @{@"code": @(code), @"message": message ?: @"SQLite operation failed"},
    @"rollback": rollback,
    @"statements": statementResults ?: @[]
  };
}

static NSString *SQLiteMessage(sqlite3 *db, int code) {
  const char *message = db ? sqlite3_errmsg(db) : NULL;
  if (message) return [NSString stringWithUTF8String:message];
  return [NSString stringWithFormat:@"SQLite error %d", code];
}

static NSString *SQLiteFirstKeyword(NSString *sql) {
  NSUInteger i = 0;
  NSUInteger length = sql.length;
  while (i < length) {
    while (i < length && [[NSCharacterSet whitespaceAndNewlineCharacterSet]
                           characterIsMember:[sql characterAtIndex:i]]) i++;
    if (i + 1 < length && [sql characterAtIndex:i] == '-' && [sql characterAtIndex:i + 1] == '-') {
      i += 2;
      while (i < length && [sql characterAtIndex:i] != '\n' && [sql characterAtIndex:i] != '\r') i++;
      continue;
    }
    if (i + 1 < length && [sql characterAtIndex:i] == '/' && [sql characterAtIndex:i + 1] == '*') {
      NSRange search = NSMakeRange(i + 2, length - i - 2);
      NSRange end = [sql rangeOfString:@"*/" options:0 range:search];
      if (end.location == NSNotFound) return @"";
      i = NSMaxRange(end);
      continue;
    }
    break;
  }
  NSUInteger start = i;
  while (i < length) {
    unichar c = [sql characterAtIndex:i];
    if (![[NSCharacterSet letterCharacterSet] characterIsMember:c]) break;
    i++;
  }
  if (i == start) return @"";
  return [[sql substringWithRange:NSMakeRange(start, i - start)] uppercaseString];
}

static BOOL SQLiteValidateStatement(NSDictionary *item, NSString **error) {
  id sqlValue = item[@"sql"];
  if (![sqlValue isKindOfClass:[NSString class]] || [(NSString *)sqlValue length] == 0) {
    if (error) *error = @"statement SQL is required";
    return NO;
  }
  NSString *keyword = SQLiteFirstKeyword((NSString *)sqlValue);
  if (!([keyword isEqualToString:@"INSERT"] || [keyword isEqualToString:@"UPDATE"] ||
        [keyword isEqualToString:@"DELETE"] || [keyword isEqualToString:@"REPLACE"])) {
    if (error) *error = @"only INSERT/UPDATE/DELETE/REPLACE are allowed in this spike";
    return NO;
  }
  id params = item[@"params"];
  if (params != nil && ![params isKindOfClass:[NSArray class]]) {
    if (error) *error = @"statement params must be an array";
    return NO;
  }
  id expectationValue = item[@"expectation"] ?: @"any";
  if (![expectationValue isKindOfClass:[NSString class]]) {
    if (error) *error = @"row-count expectation must be a string";
    return NO;
  }
  NSString *expectation = (NSString *)expectationValue;
  if (!([expectation isEqualToString:@"any"] ||
        [expectation isEqualToString:@"exactly-one-change"] ||
        [expectation isEqualToString:@"at-least-one-change"])) {
    if (error) *error = @"unsupported row-count expectation";
    return NO;
  }
  return YES;
}

static BOOL SQLiteBindValue(sqlite3_stmt *statement, int index, id value, int *code, NSString **message) {
  int rc = SQLITE_OK;
  if (value == [NSNull null]) {
    rc = sqlite3_bind_null(statement, index);
  } else if ([value isKindOfClass:[NSString class]]) {
    NSData *data = [(NSString *)value dataUsingEncoding:NSUTF8StringEncoding];
    rc = sqlite3_bind_text(statement, index, data.bytes, (int)data.length, SQLITE_TRANSIENT);
  } else if ([value isKindOfClass:[NSData class]]) {
    NSData *data = (NSData *)value;
    rc = sqlite3_bind_blob(statement, index, data.bytes, (int)data.length, SQLITE_TRANSIENT);
  } else if ([value isKindOfClass:[NSNumber class]]) {
    NSNumber *number = (NSNumber *)value;
    if (CFGetTypeID((__bridge CFTypeRef)number) == CFBooleanGetTypeID()) {
      rc = sqlite3_bind_int(statement, index, number.boolValue ? 1 : 0);
    } else {
      const char *type = number.objCType;
      if (strcmp(type, @encode(float)) == 0 || strcmp(type, @encode(double)) == 0) {
        rc = sqlite3_bind_double(statement, index, number.doubleValue);
      } else {
        rc = sqlite3_bind_int64(statement, index, number.longLongValue);
      }
    }
  } else {
    if (code) *code = SQLITE_MISMATCH;
    if (message) *message = @"unsupported SQLite bind value type";
    return NO;
  }
  if (rc != SQLITE_OK) {
    if (code) *code = rc;
    if (message) *message = @"SQLite parameter binding failed";
    return NO;
  }
  return YES;
}

static BOOL SQLiteBindParameters(sqlite3 *db, sqlite3_stmt *statement,
                                 NSArray *params, int *code, NSString **message) {
  int expected = sqlite3_bind_parameter_count(statement);
  if (expected != (int)params.count) {
    if (code) *code = SQLITE_RANGE;
    if (message) *message = [NSString stringWithFormat:@"expected %d bind values, received %lu",
                             expected, (unsigned long)params.count];
    return NO;
  }
  for (NSUInteger i = 0; i < params.count; i++) {
    if (!SQLiteBindValue(statement, (int)i + 1, params[i], code, message)) return NO;
  }
  return YES;
}

/// Prepare exactly one SQL statement. sqlite3_prepare_v2's tail pointer is
/// checked by preparing the remaining text; a second statement is rejected.
static sqlite3_stmt *SQLitePrepareSingle(sqlite3 *db, NSString *sql,
                                         int *code, NSString **message) {
  sqlite3_stmt *statement = NULL;
  const char *tail = NULL;
  int rc = sqlite3_prepare_v2(db, sql.UTF8String, -1, &statement, &tail);
  if (rc != SQLITE_OK || statement == NULL) {
    if (code) *code = rc == SQLITE_OK ? SQLITE_MISUSE : rc;
    if (message) *message = rc == SQLITE_OK ? @"empty SQL statement" : SQLiteMessage(db, rc);
    if (statement) sqlite3_finalize(statement);
    return NULL;
  }

  sqlite3_stmt *extra = NULL;
  int tailRc = sqlite3_prepare_v2(db, tail ?: "", -1, &extra, NULL);
  if (tailRc != SQLITE_OK || extra != NULL) {
    if (extra) sqlite3_finalize(extra);
    sqlite3_finalize(statement);
    if (code) *code = tailRc == SQLITE_OK ? SQLITE_MISUSE : tailRc;
    if (message) *message = tailRc == SQLITE_OK
        ? @"multiple SQL statements are not allowed"
        : SQLiteMessage(db, tailRc);
    return NULL;
  }
  return statement;
}

static BOOL SQLitePreflight(sqlite3 *db, NSArray<NSDictionary *> *statements,
                            BOOL *mustQuarantine, int *code, NSString **message) {
  for (NSDictionary *item in statements) {
    sqlite3_stmt *statement = SQLitePrepareSingle(db, item[@"sql"], code, message);
    if (!statement) return NO;
    NSArray *params = item[@"params"] ?: @[];
    BOOL bound = SQLiteBindParameters(db, statement, params, code, message);
    int finalizeCode = sqlite3_finalize(statement);
    if (!bound) {
      if (finalizeCode != SQLITE_OK) *mustQuarantine = YES;
      return NO;
    }
    if (finalizeCode != SQLITE_OK) {
      *mustQuarantine = YES;
      if (code) *code = finalizeCode;
      if (message) *message = SQLiteMessage(db, finalizeCode);
      return NO;
    }
  }
  return YES;
}

static BOOL SQLiteExecuteDML(sqlite3 *db, NSDictionary *item,
                             sqlite3_int64 *changes, int *code, NSString **message) {
  sqlite3_stmt *statement = SQLitePrepareSingle(db, item[@"sql"], code, message);
  if (!statement) return NO;
  NSArray *params = item[@"params"] ?: @[];
  if (!SQLiteBindParameters(db, statement, params, code, message)) {
    sqlite3_finalize(statement);
    return NO;
  }

  int rc;
  do {
    rc = sqlite3_step(statement);
  } while (rc == SQLITE_ROW);

  if (rc != SQLITE_DONE) {
    if (code) *code = rc;
    if (message) *message = SQLiteMessage(db, rc);
    sqlite3_finalize(statement);
    return NO;
  }

  if (changes) *changes = sqlite3_changes(db);
  int finalizeCode = sqlite3_finalize(statement);
  if (finalizeCode != SQLITE_OK) {
    if (code) *code = finalizeCode;
    if (message) *message = SQLiteMessage(db, finalizeCode);
    return NO;
  }
  return YES;
}

static int SQLiteExecControl(sqlite3 *db, const char *sql, NSString **message) {
  char *errorMessage = NULL;
  int rc = sqlite3_exec(db, sql, NULL, NULL, &errorMessage);
  if (rc != SQLITE_OK && message) {
    *message = errorMessage ? [NSString stringWithUTF8String:errorMessage] : SQLiteMessage(db, rc);
  }
  if (errorMessage) sqlite3_free(errorMessage);
  return rc;
}

static NSDictionary *SQLiteQuarantine(sqlite3 *db, NSString *phase, NSString *outcome,
                                       int code, NSString *message, NSString *rollback,
                                       NSArray *results) {
  // The caller owns openDBs and must check sqlite3_close's return code before
  // dropping its NSValue pointer. This helper only reports quarantine intent.
  return SQLiteFailure(phase, outcome, @"quarantined", code, message, rollback, results);
}

static NSDictionary *SQLiteRollbackAfterFailure(sqlite3 *db, NSString *phase,
                                                 int primaryCode, NSString *primaryMessage,
                                                 NSArray *results) {
  if (sqlite3_get_autocommit(db) != 0) {
    // SQLite may already have auto-rolled back. No COMMIT was confirmed for
    // BEGIN/statement/postcondition failures, but connection health is uncertain.
    return SQLiteQuarantine(db, phase, @"not-committed", primaryCode,
                            primaryMessage, @"already-in-autocommit", results);
  }

  NSString *rollbackMessage = nil;
  int rollbackCode = SQLiteExecControl(db, "ROLLBACK", &rollbackMessage);
  if (rollbackCode == SQLITE_OK && sqlite3_get_autocommit(db) != 0) {
    return SQLiteFailure(phase, @"not-committed", @"reusable", primaryCode,
                         primaryMessage, @"confirmed", results);
  }

  NSString *combined = rollbackMessage ?: @"ROLLBACK did not restore autocommit mode";
  if ([phase isEqualToString:@"commit"]) {
    return SQLiteQuarantine(db, phase, @"unknown", rollbackCode,
                            combined, @"failed", results);
  }
  return SQLiteQuarantine(db, phase, @"not-committed", rollbackCode,
                          combined, @"failed", results);
}

@implementation SQLiteAtomicTransactionExecutor

+ (NSDictionary<NSString *,id> *)executeStatements:(NSArray<NSDictionary *> *)statements
                                        onDatabase:(sqlite3 *)db {
  NSMutableArray *results = [NSMutableArray array];
  if (!db || ![statements isKindOfClass:[NSArray class]] || statements.count == 0) {
    return SQLiteFailure(@"validation", @"not-committed", @"reusable",
                         SQLITE_MISUSE, @"statements and database are required",
                         @"not-needed", results);
  }

  for (NSDictionary *item in statements) {
    NSString *validationError = nil;
    if (![item isKindOfClass:[NSDictionary class]] ||
        !SQLiteValidateStatement(item, &validationError)) {
      return SQLiteFailure(@"validation", @"not-committed", @"reusable",
                           SQLITE_MISUSE, validationError ?: @"invalid statement",
                           @"not-needed", results);
    }
  }

  if (sqlite3_get_autocommit(db) == 0) {
    return SQLiteQuarantine(db, @"begin", @"not-committed", SQLITE_MISUSE,
                            @"connection already has an active transaction",
                            @"not-attempted", results);
  }

  BOOL mustQuarantine = NO;
  int code = SQLITE_OK;
  NSString *message = nil;
  if (!SQLitePreflight(db, statements, &mustQuarantine, &code, &message)) {
    if (mustQuarantine) {
      return SQLiteQuarantine(db, @"validation", @"not-committed", code,
                              message, @"not-needed", results);
    }
    return SQLiteFailure(@"validation", @"not-committed", @"reusable",
                         code, message, @"not-needed", results);
  }

  message = nil;
  code = SQLiteExecControl(db, "BEGIN IMMEDIATE", &message);
  if (code != SQLITE_OK) {
    return SQLiteRollbackAfterFailure(db, @"begin", code, message, results);
  }
  if (sqlite3_get_autocommit(db) != 0) {
    return SQLiteQuarantine(db, @"begin", @"not-committed", SQLITE_MISUSE,
                            @"BEGIN returned but autocommit remains enabled",
                            @"not-confirmed", results);
  }

  for (NSUInteger i = 0; i < statements.count; i++) {
    NSDictionary *item = statements[i];
    sqlite3_int64 changed = 0;
    code = SQLITE_OK;
    message = nil;
    if (!SQLiteExecuteDML(db, item, &changed, &code, &message)) {
      return SQLiteRollbackAfterFailure(db, @"statement", code, message, results);
    }

    NSString *expectation = item[@"expectation"] ?: @"any";
    BOOL matches = [expectation isEqualToString:@"any"] ||
        ([expectation isEqualToString:@"exactly-one-change"] && changed == 1) ||
        ([expectation isEqualToString:@"at-least-one-change"] && changed >= 1);
    [results addObject:@{@"index": @(i), @"changes": @(changed)}];
    if (!matches) {
      return SQLiteRollbackAfterFailure(db, @"postcondition", SQLITE_CONSTRAINT,
          [NSString stringWithFormat:@"statement[%lu] row-count expectation failed",
             (unsigned long)i], results);
    }
  }

  message = nil;
  code = SQLiteExecControl(db, "COMMIT", &message);
  if (code != SQLITE_OK) {
    if (sqlite3_get_autocommit(db) != 0) {
      return SQLiteQuarantine(db, @"commit", @"unknown", code, message,
                              @"not-attempted", results);
    }
    NSDictionary *rollbackResult = SQLiteRollbackAfterFailure(db, @"commit", code, message, results);
    if ([rollbackResult[@"outcome"] isEqualToString:@"not-committed"] &&
        [rollbackResult[@"connection"] isEqualToString:@"reusable"]) return rollbackResult;
    return SQLiteQuarantine(db, @"commit", @"unknown", code, message,
                            rollbackResult[@"rollback"] ?: @"failed", results);
  }

  if (sqlite3_get_autocommit(db) != 0) {
    return @{@"outcome": @"committed", @"connection": @"reusable",
             @"failedPhase": [NSNull null], @"commit": @"confirmed",
             @"statements": results};
  }
  return SQLiteQuarantine(db, @"commit", @"unknown", SQLITE_MISUSE,
                          @"COMMIT returned but autocommit remains disabled",
                          @"not-needed", results);
}

@end
