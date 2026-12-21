export function validateRequest(request) {
  if (!request || typeof request !== 'object') throw new TypeError('request must be an object');
  if (typeof request.requestToken !== 'string' || !request.requestToken) throw new TypeError('requestToken is required');
  if (!Array.isArray(request.statements) || !request.statements.length) throw new TypeError('at least one statement is required');
  const statements = request.statements.map((s, i) => {
    if (!s || typeof s.sql !== 'string' || !s.sql.trim()) throw new TypeError(`statement[${i}].sql is required`);
    if (s.params !== undefined && !Array.isArray(s.params)) throw new TypeError(`statement[${i}].params must be an array`);
    const kind = s.expectation?.kind ?? 'any';
    if (!['any', 'exactly-one-row', 'at-least-one-row'].includes(kind)) throw new TypeError(`statement[${i}] has invalid expectation`);
    return Object.freeze({sql:s.sql, params:Object.freeze([...(s.params ?? [])]), expectation:Object.freeze({kind})});
  });
  return Object.freeze({requestToken:request.requestToken, statements:Object.freeze(statements)});
}
const terminal = (r, outcome, connection, extra={}) => Object.freeze({requestToken:r.requestToken,outcome,connection,...extra});
const active = c => { try { return c.isTransaction === true; } catch { return null; } };

export function executeTransaction(connection, rawRequest) {
  const request = validateRequest(rawRequest);
  const results = [];
  try { connection.begin(); }
  catch (cause) {
    const state = active(connection);
    if (state === true) {
      try {
        connection.rollback();
        if (active(connection) === false) return terminal(request,'not-committed','reusable',{failedPhase:'begin',cause,rollback:'confirmed',statements:results});
      } catch (rollbackError) {
        return terminal(request,'not-committed','quarantined',{failedPhase:'begin',cause,rollback:'failed',rollbackError,transactionActive:active(connection),statements:results});
      }
    }
    return terminal(request,'not-committed',state === false ? 'reusable':'quarantined',{failedPhase:'begin',cause,rollback:state === false?'not-needed':'not-confirmed',transactionActive:state,statements:results});
  }

  try {
    for (let i=0;i<request.statements.length;i++) {
      const s=request.statements[i], result=connection.execute(s.sql,s.params);
      results.push(Object.freeze({index:i,changes:result?.changes ?? null}));
      const n=result?.changes, kind=s.expectation.kind;
      const ok=kind==='any'||(kind==='exactly-one-row'&&n===1)||(kind==='at-least-one-row'&&typeof n==='number'&&n>=1);
      if (!ok) { const e=new Error(`statement[${i}] row-count expectation failed: ${kind}`); e.name='PostconditionError'; throw e; }
    }
  } catch (cause) {
    const phase=cause.name==='PostconditionError'?'postcondition':'statement', state=active(connection);
    if (state===true) {
      try {
        connection.rollback();
        if (active(connection)===false) return terminal(request,'not-committed','reusable',{failedPhase:phase,cause,rollback:'confirmed',statements:results});
      } catch (rollbackError) {
        return terminal(request,'not-committed','quarantined',{failedPhase:phase,cause,rollback:'failed',rollbackError,transactionActive:active(connection),statements:results});
      }
    }
    return terminal(request,'not-committed','quarantined',{failedPhase:phase,cause,rollback:'not-confirmed',transactionActive:state,statements:results});
  }

  try {
    connection.commit();
    if (active(connection)!==false) return terminal(request,'unknown','quarantined',{failedPhase:'commit',cause:new Error('COMMIT returned but transaction remains active'),rollback:'not-attempted',transactionActive:active(connection),statements:results});
    return terminal(request,'committed','reusable',{failedPhase:null,commit:'confirmed',statements:results});
  } catch (cause) {
    const state=active(connection);
    if (state===true) {
      try {
        connection.rollback();
        if (active(connection)===false) return terminal(request,'not-committed','reusable',{failedPhase:'commit',cause,rollback:'confirmed',transactionActive:false,statements:results});
      } catch (rollbackError) {
        return terminal(request,'unknown','quarantined',{failedPhase:'commit',cause,rollback:'failed',rollbackError,transactionActive:active(connection),statements:results});
      }
    }
    return terminal(request,'unknown','quarantined',{failedPhase:'commit',cause,rollback:'not-attempted',transactionActive:state,statements:results});
  }
}

/** Ephemeral callback correlation only; never retries SQL or releases pending ownership. */
export class TerminalRegistry {
  #entries=new Map();
  register(token) {
    if(this.#entries.has(token)) throw new Error('duplicate requestToken');
    let resolve;
    const promise=new Promise(r=>{resolve=r;});
    this.#entries.set(token,{state:'pending',resolve,promise,result:null,deliveries:0});
    return promise;
  }
  deliver(result) {
    const e=this.#entries.get(result?.requestToken);
    if(!e) return false;
    e.deliveries++;
    if(e.state!=='pending') return false;
    e.state='terminal'; e.result=Object.freeze({...result}); e.resolve(e.result); return true;
  }
  status(token) {
    const e=this.#entries.get(token);
    if(!e) return Object.freeze({state:'unknown-request'});
    return e.state==='pending'?Object.freeze({state:'pending'}):Object.freeze({state:'terminal',result:e.result});
  }
  diagnostics(token) {
    const e=this.#entries.get(token);
    return e?Object.freeze({state:e.state,deliveries:e.deliveries}):null;
  }
}

/**
 * JS-side ownership model for the harness.
 * It serializes requests, keeps a pending request's slot until its executor
 * actually settles, and permanently blocks the connection after quarantine.
 * A native adapter must enforce the equivalent rule on its DBRunner/queue.
 */
export class SerializedConnectionOwner {
  #connection;
  #execute;
  #tail=Promise.resolve();
  #state='available';

  constructor(connection, executor=executeTransaction) {
    this.#connection=connection;
    this.#execute=executor;
  }

  get state() { return this.#state; }

  run(rawRequest) {
    const task=this.#tail.then(async()=>{
      if(this.#state==='quarantined') throw new Error('connection is quarantined; request was not executed');
      this.#state='busy';
      try {
        const result=await this.#execute(this.#connection,rawRequest);
        if(result?.connection==='quarantined') this.#state='quarantined';
        return result;
      } catch(error) {
        // An unexpected executor failure gives no proof that the connection is clean.
        this.#state='quarantined';
        throw error;
      } finally {
        if(this.#state==='busy') this.#state='available';
      }
    });
    // Keep the queue usable after a rejected request; state controls admission.
    this.#tail=task.then(()=>undefined,()=>undefined);
    return task;
  }
}
