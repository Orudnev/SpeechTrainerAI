#import <Foundation/Foundation.h>
#import <sqlite3.h>

NS_ASSUME_NONNULL_BEGIN

@interface SQLiteAtomicTransactionExecutor : NSObject

/// Executes one immutable DML batch on the supplied connection.
/// Caller must hold the iOS SQLite module's @synchronized(self) lock for the
/// entire call and must handle QUARANTINED by preventing future use of db.
+ (NSDictionary<NSString *, id> *)executeStatements:(NSArray<NSDictionary *> *)statements
                                          onDatabase:(sqlite3 *)db;

@end

NS_ASSUME_NONNULL_END
