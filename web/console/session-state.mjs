// A late response belongs to the request's account epoch, never to the next login.
export class SessionState {
  constructor(account){this.account=account;this.epoch=0;this.controllers=new Set();}
  ticket(readSignal){
    const controller=new AbortController();
    this.controllers.add(controller);
    const signal=readSignal?AbortSignal.any([controller.signal,readSignal]):controller.signal;
    return {account:this.account,epoch:this.epoch,controller,signal};
  }
  accepts(ticket){return !!this.account&&ticket.account===this.account&&ticket.epoch===this.epoch&&!ticket.signal.aborted;}
  acceptsResponse(ticket,account){return this.accepts(ticket)&&typeof account==='string'&&account===ticket.account;}
  finish(ticket){this.controllers.delete(ticket.controller);}
  clear(){this.epoch++;this.account=null;for(const c of this.controllers)c.abort();this.controllers.clear();}
}

// Each independent view owns one group of reads. Superseding it cancels pending
// fetches and fences already-resolved replies without aborting unrelated writes.
export class LatestRead {
  #controller;
  get signal(){return this.#controller?.signal;}
  begin(){
    this.cancel();
    this.#controller=new AbortController();
    return this.signal;
  }
  cancel(){
    this.#controller?.abort();
    this.#controller=undefined;
  }
}

// A batch always refers to explicitly reviewed rows, potentially from different
// pages. Keep the shown text for confirmation only, separate from the wire payload.
export const SELECTION_LIMIT=50;
export class MemorySelection {
  #rows=new Map();
  get size(){return this.#rows.size;}
  ids(){return [...this.#rows.keys()];}
  snapshot(){return [...this.#rows.values()];}
  clear(){this.#rows.clear();}
  remove(id){this.#rows.delete(id);}
  select(row,snippet){
    if(!row?.memory_id||row.status!=='active')return false;
    if(this.#rows.has(row.memory_id))return true;
    if(this.size>=SELECTION_LIMIT)return false;
    const {memory_id,revision}=row;
    this.#rows.set(memory_id,Object.freeze({memory_id,revision,snippet}));
    return true;
  }
  reconcile(rows){
    for(const row of rows){
      const picked=this.#rows.get(row.memory_id);
      if(picked&&(row.status!=='active'||picked.revision!==row.revision))this.remove(row.memory_id);
    }
  }
}

// Old Core versions omitted revisions from unfiltered lists. Resolve only
// those IDs. Never substitute a newer revision for an existing snapshot.
export async function selectedRevisions(rows,api){
  if(!rows.length||rows.length>SELECTION_LIMIT||new Set(rows.map(row=>row.memory_id)).size!==rows.length)
    throw new Error('BATCH_SELECTION_REQUIRED');
  return Promise.all(rows.map(async ({memory_id,revision})=>{
    if(revision===undefined){
      const meta=await api('memory-meta',{memory_id});
      if(meta.memory_id!==memory_id||meta.status&&meta.status!=='active')throw new Error('MEMORY_VERSION_CHANGED');
      revision=meta.revision;
    }
    if(!Number.isSafeInteger(revision)||revision<1)throw new Error('MEMORY_VERSION_CHANGED');
    return {memory_id,revision};
  }));
}

// Detail and metadata run concurrently. A known disagreement requires a fresh
// read. An unavailable optional label does not prevent viewing the pinned body.
export async function readMemoryDetail(api,params,cached,signal){
  const {memory_id,revision}=params;
  const useCache=cached?.memory_id===memory_id&&cached.revision===Number(revision);
  const [data,meta]=await Promise.all([
    api('memory',params,signal),
    useCache?cached:api('memory-meta',{memory_id},signal).catch(error=>{
      if(error.message==='STALE_ACCOUNT'||error.name==='AbortError')throw error;
      return null;
    }),
  ]);
  if(data.memory.memory_id!==memory_id||revision!==undefined&&Number(revision)!==data.revision||
    meta&&(meta.memory_id!==memory_id||meta.revision!==data.revision))throw new Error('MEMORY_VERSION_CHANGED');
  return {data,meta};
}
