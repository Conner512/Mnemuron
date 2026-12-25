import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareTool} from '../src/tools.mjs';
import {ReadonlyCoreClient} from '../src/core-client.mjs';

// Exercise the gateway boundary with synthetic Core replies that pass the field schemas.
const read = (name, args, result) => prepareTool(name, args, {
  config: {tool_profile:'readonly', tools:{mnemuron_get_summary:{}}, limits:{tool_response_bytes:131072}},
  auth: {scopes:new Set(['memory:read'])}, id:1, core:{call:async()=>result}
});
const invalid = {code:'CORE_RESPONSE_INVALID'};

test('memory and operation IDs preserve legal namespaces without accepting extra path or query components', async () => {
  const client=Object.create(ReadonlyCoreClient.prototype);
  client.checkIdentity=async()=>({});
  client.writeBinding={connection_id:'a'.repeat(64)};
  client.request=async route=>route;
  assert.equal(await client.call('mnemuron_get_memory',{memory_id:'synthetic:memory',content_limit:4}),
    '/v1/memories/synthetic:memory?content_limit=4');
  for(const operation_id of ['invalid/path','invalid?extra','invalid%3Avalue','..']){
    await assert.rejects(client.call('mnemuron_get_operation',{operation_id}),{code:'CORE_ROUTE_DENIED'});
  }
});

test('memory reads pin ID, revision and manifest and advance only one Unicode or source offset at a time', async () => {
  const args={memory_id:'synthetic',include_history:false,revision:2,source_version:'a'.repeat(64),
    content_offset:3,content_limit:2,source_offset:20};
  const page={read_only:true,memory:{memory_id:args.memory_id,status:'active',content:'合🙂'},revision:2,sources:[],
    content_offset:3,content_length:6,content_length_unit:'unicode_code_points',content_complete:false,next_offset:5,
    source_manifest:{revision:2,source_version:args.source_version,evidence_kind:'explicit',independently_fact_checked:false,
      sources:Array.from({length:20},()=>({})),next_source_offset:40},
    next_request:{...args,content_offset:5},next_source_request:{...args,source_offset:40}};
  const call=result=>read('mnemuron_get_memory',args,result);
  assert.deepEqual(await call(page),page);
  for(const change of [
    {memory:{...page.memory,memory_id:'other'}}, {revision:3}, {content_offset:0}, {content_complete:true},
    {source_manifest:{...page.source_manifest,source_version:'b'.repeat(64)}},
    {next_request:null}, {next_request:{...page.next_request,include_history:true}},
    {next_offset:6,next_request:{...page.next_request,content_offset:6}},
    {next_source_request:{...page.next_source_request,content_offset:5}},
    {next_source_request:args,source_manifest:{...page.source_manifest,next_source_offset:20}},
  ]) await assert.rejects(call({...page,...change}),invalid);
  const terminal={...page,content_length:5,content_complete:true,next_offset:null,
    source_manifest:null,next_request:null,next_source_request:null};
  assert.deepEqual(await read('mnemuron_get_memory',{memory_id:'synthetic',revision:2,content_offset:3},terminal),terminal);
  await assert.rejects(call(terminal),invalid);
});

test('summary continuation preserves the exact request and advances the opaque cursor', async () => {
  const args={scope:'project',project_id:'synthetic',category:'example',limit:2,cursor:'before'};
  const page={read_only:true,results:[],complete:false,next_cursor:'after',next_request:{...args,cursor:'after'}};
  const call=result=>read('mnemuron_get_summary',args,result);
  assert.deepEqual(await call(page),page);
  for(const change of [
    {next_request:null}, {next_request:{...page.next_request,scope:'user'}},
    {next_request:{...page.next_request,category:'other'}}, {next_request:args,next_cursor:'before'},
    {complete:true}, {next_cursor:'different'},
  ]) await assert.rejects(call({...page,...change}),invalid);
  const terminal={read_only:true,results:[],complete:true,next_cursor:null,next_offset:null};
  assert.deepEqual(await call(terminal),terminal);
});

test('a lexical fallback can only satisfy a requested hybrid search with an explicit public reason', async () => {
  const args={query:'synthetic',mode:'hybrid'};
  const retrieval={requested_mode:'hybrid',effective_mode:'lexical',degraded:true,fallback:'lexical',degradation_code:'VECTOR_STALE'};
  const page={read_only:true,query:args.query,effective_scope:{},results:[],retrieval};
  const call=(request,result)=>read('mnemuron_search_memories',request,result);
  assert.deepEqual(await call(args,page),page);
  await assert.rejects(call({...args,project_id:'other'},page),invalid);
  await assert.rejects(call({...args,mode:'semantic'},page),invalid);
  for(const change of [{degraded:false},{degradation_code:'PRIVATE_DIAGNOSTIC'},{requested_mode:'lexical'}]){
    await assert.rejects(call(args,{...page,retrieval:{...retrieval,...change}}),invalid);
  }
});

test('an omitted search mode still requires a consistent configured mode in the response', async () => {
  const args = {query:'synthetic'};
  const retrieval = {mode:'lexical', requested_mode:'lexical', effective_mode:'lexical', degraded:false};
  const page = {read_only:true, query:args.query, effective_scope:{}, results:[], retrieval};
  const call = metadata => read('mnemuron_search_memories', args, {...page, retrieval:metadata});
  assert.deepEqual(await call(retrieval), page);
  for (const invalidMode of [{}, {...retrieval, mode:'hybrid'}, {...retrieval, degraded:'no'},
    {...retrieval, fallback:'lexical'}, {requested_mode:'unknown', effective_mode:'unknown', degraded:false}]) {
    await assert.rejects(call(invalidMode), invalid);
  }
});
