import test from 'node:test';
import assert from 'node:assert/strict';
import {SessionState,LatestRead,MemorySelection,SELECTION_LIMIT,readMemoryDetail,selectedRevisions} from '../../../web/console/session-state.mjs';
import {libraryView} from '../../../web/console/visuals.mjs';

const row=(i,revision=1)=>({memory_id:'synthetic-'+i,revision,status:'active',content:'Synthetic row '+i});
const render=(selection,...results)=>libraryView(key=>key,{
  data:{results},selected:selection.ids(),allowedActions:['memory.batch_retract','processing.preview'],
});

test('Library, detail and graph cancel superseded parallel reads independently of writes and account exit',()=>{
  const session=new SessionState('synthetic-owner');
  const page=new LatestRead(),detail=new LatestRead(),graph=new LatestRead();
  const first=page.begin(),list=session.ticket(first),facets=session.ticket(first);
  const body=session.ticket(detail.begin()),map=session.ticket(graph.begin()),write=session.ticket();
  session.finish(list); // The response resolved but its sibling read is still pending.
  const next=session.ticket(page.begin());
  for(const old of [list,facets]){
    assert.equal(old.signal.aborted,true);
    assert.equal(session.acceptsResponse(old,'synthetic-owner'),false);
  }
  for(const live of [next,body,map,write])assert.equal(session.accepts(live),true);
  detail.cancel();
  assert.equal(session.accepts(body),false);
  graph.begin();
  assert.equal(session.accepts(map),false);
  for(const live of [next,write])assert.equal(session.accepts(live),true);
  session.clear();
  for(const old of [next,write])assert.equal(old.signal.aborted,true);
  assert.equal(session.controllers.size,0);
});

test('After two full pages, selected items stay removable and the next page cannot exceed the Core limit',async()=>{
  const selection=new MemorySelection();
  assert.equal(SELECTION_LIMIT,50);
  for(let i=0;i<50;i++)assert.equal(selection.select(row(i,3),'Synthetic snippet'),true);
  assert.equal(selection.select(row(50)),false);
  const html=render(selection,row(49,3),row(50,3));
  assert.match(html,/data-selection-count>50<\/strong> \/ 50/);
  assert.match(html,/data-batch-memory="synthetic-49" checked data-i18n/);
  assert.match(html,/data-batch-memory="synthetic-50" disabled/);
  assert.match(html,/data-memory="synthetic-50" data-revision="3"/);
  const snapshot=selection.snapshot();
  selection.remove(row(49).memory_id);
  assert.equal(selection.select(row(50,4)),true);
  selection.clear();
  const items=await selectedRevisions(snapshot,()=>assert.fail('known revisions need no per-row reads'));
  assert.equal(items.length,50);
  assert.deepEqual(items[49],{memory_id:'synthetic-49',revision:3});
  assert.ok(items.every(item=>!Object.hasOwn(item,'snippet')));
});

test('A changed or inactive row is never silently selected at a newer revision across pages',()=>{
  const selection=new MemorySelection();
  for(const i of [1,2,3])selection.select(row(i));
  selection.reconcile([row(1,2),{...row(2,2),status:'retracted'}]);
  assert.deepEqual(selection.ids(),['synthetic-3']);
  assert.equal(selection.select({...row(4),status:'superseded'}),false);
  assert.match(render(selection,{...row(4),status:'superseded'}),/data-clear-selection>/,'clear works on pages without active rows');
});

test('Batch compatibility resolves only missing revisions and rejects duplicates, invalid revisions and foreign replies',async()=>{
  const calls=[];
  const items=await selectedRevisions([row(1,2),{memory_id:'synthetic-2'}],async(view,params)=>{
    calls.push([view,params]);return row(2,7);
  });
  assert.deepEqual(calls,[['memory-meta',{memory_id:'synthetic-2'}]]);
  assert.deepEqual(items,[{memory_id:'synthetic-1',revision:2},{memory_id:'synthetic-2',revision:7}]);
  for(const invalid of [[],[row(1),row(1,2)],Array.from({length:51},(_,i)=>row(i))])
    await assert.rejects(selectedRevisions(invalid),/BATCH_SELECTION_REQUIRED/);
  await assert.rejects(selectedRevisions([row(1,0)]),/MEMORY_VERSION_CHANGED/);
  await assert.rejects(selectedRevisions([{memory_id:'synthetic-2'}],async()=>row(3)),/MEMORY_VERSION_CHANGED/);
});

test('Detail, title and continuation must agree on the reviewed memory and revision',async()=>{
  const params={memory_id:'synthetic-1',revision:'3'},data={memory:row(1,3),revision:3},meta=row(1,3);
  const signal=new LatestRead().begin(),calls=[];
  const api=async(view,values,readSignal)=>{
    calls.push(view);assert.equal(readSignal,signal);return view==='memory'?data:meta;
  };
  assert.deepEqual(await readMemoryDetail(api,params,row(1,2),signal),{data,meta});
  assert.deepEqual(calls,['memory','memory-meta']);
  calls.length=0;
  await readMemoryDetail(api,{...params,content_offset:1024},meta,signal);
  assert.deepEqual(calls,['memory']);
  for(const mismatch of [row(1,4),row(2,3)])
    await assert.rejects(readMemoryDetail(async view=>view==='memory'?data:mismatch,params),/MEMORY_VERSION_CHANGED/);
  await assert.rejects(readMemoryDetail(api,{...params,revision:4},null,signal),/MEMORY_VERSION_CHANGED/);
  const fail=message=>readMemoryDetail(async view=>{if(view==='memory')return data;throw new Error(message);},params);
  assert.deepEqual(await fail('UNAVAILABLE'),{data,meta:null});
  await assert.rejects(fail('STALE_ACCOUNT'),/STALE_ACCOUNT/);
});
