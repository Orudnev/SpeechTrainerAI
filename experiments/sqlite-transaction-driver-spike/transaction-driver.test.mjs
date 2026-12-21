import test from 'node:test';
import assert from 'node:assert/strict';
import {executeTransaction,TerminalRegistry,validateRequest} from './transaction-driver.mjs';
import {SqliteConnection,FaultInjectingConnection} from './sqlite-adapter.mjs';
function setup(faults={}) { const sqlite=new SqliteConnection(); sqlite.database.exec('CREATE TABLE records(id INTEGER PRIMARY KEY,value TEXT NOT NULL UNIQUE)'); return {sqlite,connection:new FaultInjectingConnection(sqlite,faults)}; }
const req=statements=>({requestToken:'test-request',statements});
const ins=value=>({sql:'INSERT INTO records(value) VALUES (?)',params:[value]});
const rows=db=>db.prepare('SELECT value FROM records ORDER BY id').all().map(x=>x.value);

test('real SQLite commits all statements atomically',()=>{ const {sqlite,connection}=setup(); try { const r=executeTransaction(connection,req([ins('a'),ins('b')])); assert.equal(r.outcome,'committed'); assert.equal(r.connection,'reusable'); assert.deepEqual(rows(sqlite.database),['a','b']); assert.deepEqual(connection.trace,['begin','statement:0','statement:1','commit']); } finally {sqlite.close();} });
test('first statement failure stops later statements and rolls back',()=>{ const {sqlite,connection}=setup(); try { const r=executeTransaction(connection,req([ins('duplicate'),ins('duplicate'),ins('must-not-run')])); assert.equal(r.outcome,'not-committed'); assert.equal(r.rollback,'confirmed'); assert.equal(r.connection,'reusable'); assert.deepEqual(rows(sqlite.database),[]); assert.deepEqual(connection.trace,['begin','statement:0','statement:1','rollback']); } finally {sqlite.close();} });
test('row-count postcondition failure rolls back',()=>{ const {sqlite,connection}=setup(); try { const r=executeTransaction(connection,req([{sql:'UPDATE records SET value=? WHERE id=?',params:['x',99],expectation:{kind:'exactly-one-row'}},ins('later')])); assert.equal(r.outcome,'not-committed'); assert.equal(r.failedPhase,'postcondition'); assert.equal(r.rollback,'confirmed'); assert.deepEqual(connection.trace,['begin','statement:0','rollback']); assert.deepEqual(rows(sqlite.database),[]); } finally {sqlite.close();} });
test('BEGIN error before effect means no DML and clean connection',()=>{ const {sqlite,connection}=setup({begin:'before'}); try { const r=executeTransaction(connection,req([ins('never')])); assert.equal(r.outcome,'not-committed'); assert.equal(r.connection,'reusable'); assert.deepEqual(connection.trace,['begin']); assert.deepEqual(rows(sqlite.database),[]); } finally {sqlite.close();} });
test('BEGIN acknowledgement error after effect rolls back',()=>{ const {sqlite,connection}=setup({begin:'after'}); try { const r=executeTransaction(connection,req([ins('never')])); assert.equal(r.outcome,'not-committed'); assert.equal(r.rollback,'confirmed'); assert.equal(r.connection,'reusable'); assert.equal(sqlite.database.isTransaction,false); assert.deepEqual(rows(sqlite.database),[]); } finally {sqlite.close();} });
test('COMMIT error before effect rolls back and proves not-committed',()=>{ const {sqlite,connection}=setup({commit:'before'}); try { const r=executeTransaction(connection,req([ins('undo')])); assert.equal(r.outcome,'not-committed'); assert.equal(r.rollback,'confirmed'); assert.equal(r.connection,'reusable'); assert.deepEqual(rows(sqlite.database),[]); } finally {sqlite.close();} });
test('COMMIT acknowledgement error after effect is unknown and quarantined',()=>{ const {sqlite,connection}=setup({commit:'after'}); try { const r=executeTransaction(connection,req([ins('committed-but-unacknowledged')])); assert.equal(r.outcome,'unknown'); assert.equal(r.connection,'quarantined'); assert.equal(r.rollback,'not-attempted'); assert.deepEqual(rows(sqlite.database),['committed-but-unacknowledged']); } finally {sqlite.close();} });
test('ROLLBACK failure after statement error preserves no-commit but quarantines connection',()=>{ const {sqlite,connection}=setup({rollback:'before'}); try { const r=executeTransaction(connection,req([ins('rollback-pending'),ins('rollback-pending')])); assert.equal(r.outcome,'not-committed'); assert.equal(r.connection,'quarantined'); assert.equal(r.rollback,'failed'); assert.equal(sqlite.database.isTransaction,true); } finally {sqlite.close();} });
test('bind count and multi-statement payloads are rejected before BEGIN',()=>{ const {sqlite,connection}=setup(); try {
  assert.throws(()=>validateRequest(req([{sql:'INSERT INTO records(value) VALUES (?)',params:[]}])),/bind parameter count mismatch/);
  assert.throws(()=>validateRequest(req([{sql:'INSERT INTO records(value) VALUES (?) ; DELETE FROM records',params:['x']}])),/multiple SQL statements/);
  assert.deepEqual(connection.trace,[]);
} finally {sqlite.close();} });
test('SQL prepare failure is detected before BEGIN',()=>{ const {sqlite,connection}=setup(); try {
  const r=executeTransaction(connection,req([{sql:'INSERT INTO missing_table(value) VALUES (?)',params:['x']}])); 
  assert.equal(r.outcome,'not-committed'); assert.equal(r.failedPhase,'validation'); assert.equal(r.rollback,'not-needed');
  assert.deepEqual(connection.trace,[]); assert.deepEqual(rows(sqlite.database),[]);
} finally {sqlite.close();} });
test('invalid request is rejected before BEGIN',()=>{ const {sqlite,connection}=setup(); try { assert.throws(()=>validateRequest({requestToken:'x',statements:[{sql:''}]}),/sql is required/); assert.deepEqual(connection.trace,[]); } finally {sqlite.close();} });
test('terminal registry ignores duplicate callback and exposes terminal status',async()=>{ const registry=new TerminalRegistry(),promise=registry.register('r1'); assert.deepEqual(registry.status('r1'),{state:'pending'}); const first={requestToken:'r1',outcome:'committed',connection:'reusable'}; assert.equal(registry.deliver(first),true); assert.equal(registry.deliver({requestToken:'r1',outcome:'unknown'}),false); assert.deepEqual(await promise,first); assert.deepEqual(registry.status('r1'),{state:'terminal',result:first}); assert.deepEqual(registry.diagnostics('r1'),{state:'terminal',deliveries:2}); });
test('missing callback stays pending and status lookup does not retry',()=>{ const registry=new TerminalRegistry(); registry.register('lost-response'); assert.deepEqual(registry.status('lost-response'),{state:'pending'}); assert.deepEqual(registry.diagnostics('lost-response'),{state:'pending',deliveries:0}); });

test('serialized owner retains its slot while native execution is pending',async()=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const calls=[];
  const owner=new (await import('./transaction-driver.mjs')).SerializedConnectionOwner(null,async(_connection,request)=>{
    calls.push(request.requestToken);
    if(request.requestToken==='slow') await gate;
    return {requestToken:request.requestToken,outcome:'committed',connection:'reusable'};
  });
  const first=owner.run({requestToken:'slow',statements:[{sql:'SELECT 1'}]});
  await Promise.resolve();
  assert.equal(owner.state,'busy');
  const second=owner.run({requestToken:'next',statements:[{sql:'SELECT 1'}]});
  await Promise.resolve();
  assert.deepEqual(calls,['slow']);
  assert.equal(owner.state,'busy'); // observing a timeout does not release the owner
  release();
  assert.equal((await first).outcome,'committed');
  assert.equal((await second).outcome,'committed');
  assert.deepEqual(calls,['slow','next']);
  assert.equal(owner.state,'available');
});

test('serialized owner blocks all queued requests after connection quarantine',async()=>{
  const calls=[];
  const owner=new (await import('./transaction-driver.mjs')).SerializedConnectionOwner(null,async(_connection,request)=>{
    calls.push(request.requestToken);
    return {requestToken:request.requestToken,outcome:'not-committed',connection:'quarantined'};
  });
  const first=await owner.run({requestToken:'bad-rollback',statements:[{sql:'SELECT 1'}]});
  assert.equal(first.connection,'quarantined');
  assert.equal(owner.state,'quarantined');
  await assert.rejects(owner.run({requestToken:'must-not-run',statements:[{sql:'SELECT 2'}]}),/quarantined/);
  assert.deepEqual(calls,['bad-rollback']);
  assert.equal(owner.state,'quarantined');
});

test('unexpected executor exception quarantines connection conservatively',async()=>{
  const owner=new (await import('./transaction-driver.mjs')).SerializedConnectionOwner(null,async()=>{throw new Error('native state unavailable');});
  await assert.rejects(owner.run({requestToken:'native-error',statements:[{sql:'SELECT 1'}]}),/native state unavailable/);
  assert.equal(owner.state,'quarantined');
});
