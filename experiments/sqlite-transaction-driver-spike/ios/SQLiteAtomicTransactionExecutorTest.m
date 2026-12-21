#import <Foundation/Foundation.h>
#import <sqlite3.h>
#import <stdlib.h>
#import "SQLiteAtomicTransactionExecutor.h"

static void Assert(BOOL condition, NSString *message) {
  if (!condition) {
    NSLog(@"FAILED: %@", message);
    exit(1);
  }
}

static sqlite3_int64 CountRows(sqlite3 *db) {
  sqlite3_stmt *statement = NULL;
  sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM records", -1, &statement, NULL);
  sqlite3_step(statement);
  sqlite3_int64 count = sqlite3_column_int64(statement, 0);
  sqlite3_finalize(statement);
  return count;
}

int main(void) {
  @autoreleasepool {
    sqlite3 *db = NULL;
    Assert(sqlite3_open(":memory:", &db) == SQLITE_OK, @"open in-memory database");
    Assert(sqlite3_exec(db, "CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT UNIQUE NOT NULL)",
                        NULL, NULL, NULL) == SQLITE_OK, @"create table");

    NSArray *commitStatements = @[
      @{@"sql": @"INSERT INTO records(value) VALUES (?)", @"params": @[@"one"]},
      @{@"sql": @"INSERT INTO records(value) VALUES (?)", @"params": @[@"two"]}
    ];
    NSDictionary *committed = [SQLiteAtomicTransactionExecutor executeStatements:commitStatements onDatabase:db];
    Assert([committed[@"outcome"] isEqualToString:@"committed"], @"two inserts commit");
    Assert(CountRows(db) == 2, @"both committed rows exist");

    sqlite3_exec(db, "DELETE FROM records", NULL, NULL, NULL);
    NSArray *rollbackStatements = @[
      @{@"sql": @"INSERT INTO records(value) VALUES (?)", @"params": @[@"duplicate"]},
      @{@"sql": @"INSERT INTO records(value) VALUES (?)", @"params": @[@"duplicate"]}
    ];
    NSDictionary *rolledBack = [SQLiteAtomicTransactionExecutor executeStatements:rollbackStatements onDatabase:db];
    Assert([rolledBack[@"outcome"] isEqualToString:@"not-committed"], @"constraint failure is not committed");
    Assert([rolledBack[@"rollback"] isEqualToString:@"confirmed"], @"statement error rollback confirmed");
    Assert(CountRows(db) == 0, @"first insert was rolled back");

    NSArray *postconditionStatements = @[
      @{@"sql": @"UPDATE records SET value=? WHERE id=?", @"params": @[@"missing", @99],
        @"expectation": @"exactly-one-change"}
    ];
    NSDictionary *postcondition = [SQLiteAtomicTransactionExecutor executeStatements:postconditionStatements onDatabase:db];
    Assert([postcondition[@"outcome"] isEqualToString:@"not-committed"], @"zero-row postcondition fails");
    Assert([postcondition[@"failedPhase"] isEqualToString:@"postcondition"], @"postcondition phase reported");

    NSArray *multiStatement = @[
      @{@"sql": @"INSERT INTO records(value) VALUES ('x'); DELETE FROM records"}
    ];
    NSDictionary *rejected = [SQLiteAtomicTransactionExecutor executeStatements:multiStatement onDatabase:db];
    Assert([rejected[@"failedPhase"] isEqualToString:@"validation"], @"multiple statements rejected during preflight");
    Assert(CountRows(db) == 0, @"invalid request did not execute DML");

    NSArray *missingBind = @[
      @{@"sql": @"INSERT INTO records(value) VALUES (?)"}
    ];
    NSDictionary *bindRejected = [SQLiteAtomicTransactionExecutor executeStatements:missingBind onDatabase:db];
    Assert([bindRejected[@"failedPhase"] isEqualToString:@"validation"], @"missing bind value rejected before BEGIN");
    Assert(CountRows(db) == 0, @"bind mismatch did not execute DML");

    Assert(sqlite3_get_autocommit(db) != 0, @"connection left in autocommit mode");
    sqlite3_close(db);
    NSLog(@"5 Objective-C SQLite transaction smoke tests passed");
  }
  return 0;
}
