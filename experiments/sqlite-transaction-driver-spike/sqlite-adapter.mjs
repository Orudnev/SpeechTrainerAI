import {DatabaseSync} from 'node:sqlite';
export class SqliteConnection {
  constructor(filename=':memory:') { this.database=new DatabaseSync(filename); }
  get isTransaction() { return this.database.isTransaction; }
  begin() { this.database.exec('BEGIN IMMEDIATE'); }
  prepare(sql) { return this.database.prepare(sql); }
  executePrepared(statement,params) { return statement.run(...params); }
  execute(sql,params) { return this.database.prepare(sql).run(...params); }
  commit() { this.database.exec('COMMIT'); }
  rollback() { this.database.exec('ROLLBACK'); }
  close() { this.database.close(); }
}
export class FaultInjectingConnection {
  constructor(inner,faults={}) { this.inner=inner; this.faults={...faults}; this.trace=[]; }
  get isTransaction() { return this.inner.isTransaction; }
  #run(phase,action) {
    this.trace.push(phase);
    const fault=this.faults[phase];
    if(fault==='before') throw new Error(`injected ${phase} failure before effect`);
    const result=action();
    if(fault==='after') throw new Error(`injected ${phase} failure after effect`);
    return result;
  }
  begin() { return this.#run('begin',()=>this.inner.begin()); }
  prepare(sql) { return this.inner.prepare(sql); }
  executePrepared(statement,params) {
    const index=this.trace.filter(x=>x.startsWith('statement:')).length;
    return this.#run(`statement:${index}`,()=>this.inner.executePrepared(statement,params));
  }
  execute(sql,params) {
    return this.executePrepared(this.prepare(sql),params);
  }
  commit() { return this.#run('commit',()=>this.inner.commit()); }
  rollback() { return this.#run('rollback',()=>this.inner.rollback()); }
  close() { return this.inner.close(); }
}
