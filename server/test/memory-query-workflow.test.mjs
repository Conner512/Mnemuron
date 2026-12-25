import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryFixture } from './helpers/core-memory-fixture.mjs';
import { embedder } from './helpers/memory-models.mjs';
import { MockVectorStore } from './helpers/vector-mock.mjs';
import { VectorIndex } from '../lib/vector-stores/index.mjs';

async function setup(t) {
  const { store, a: { auth }, alpha, request } = await memoryFixture(t);
  const [one, two] = alpha.workstreams.map(w => w.workstream_id);
  const save = (content, fields) => store.saveMemory(auth, { content, scope: 'user', ...fields }).memory;
  const branches = [one, two].map(workstream_id => save('Router backup ' + workstream_id, {
    scope: 'workstream', task_id: alpha.task_id, workstream_id, topic: 'Routing', concepts: ['Nightly'], strength: 9,
  }));
  const shared = save('Router backup shared');
  const backend = new MockVectorStore(), model = embedder();
  const index = new VectorIndex(store, backend, new Map([[model.profile.fingerprint, model]]));
  const generation = index.begin(model.profile.fingerprint);
  await index.sync(generation);
  index.activate(generation);
  store.vectorIndex = index;
  return { store, auth, request, one, two, branches, shared, backend, model, index };
}

const modes = ['lexical', 'hybrid', 'semantic'];
const ids = result => result.results.map(m => m.memory_id).sort();

test('single and normalized list workstreams select the same rows, sharing and conflicts in every mode', async t => {
  const { store, auth, one, branches, shared } = await setup(t);
  for (const mode of modes) {
    for (const filter of [{ workstream_id: one }, { source_workstream_ids: [' ' + one + ' ', one] },
      { workstream_id: one, source_workstream_ids: [one] }]) {
      for (const include_shared of [false, true]) {
        const result = await store.searchMemories(auth, { query: 'router', mode, ...filter, include_shared });
        assert.deepEqual(ids(result), [branches[0].memory_id, ...(include_shared ? [shared.memory_id] : [])].sort(), mode);
        assert.deepEqual(result.filters.source_workstream_ids, [one]);
        assert.deepEqual(result.conflict_presentation.potential_conflicts, []);
        assert.equal(result.retrieval.effective_mode, mode);
      }
    }
  }
});

test('conflicting workstreams and invalid limits are rejected before embedding or reading candidates', async t => {
  const { store, auth, one, two, model, backend, request } = await setup(t);
  const calls = t.mock.method(model, 'mock');
  const reads = t.mock.method(store.memorySearch, 'candidates');
  for (const mode of modes) {
    for (const limit of [0, false, null, '2', -1, 1.5]) {
      await assert.rejects(store.searchMemories(auth, { query: 'router', mode, limit }), { errorCode: 'INVALID_PAYLOAD' });
    }
    for (const source_workstream_ids of [[two], [one, two]]) {
      const response = await request('POST', '/v1/memories/query', { query: 'router', mode, workstream_id: one, source_workstream_ids });
      assert.equal(response.status, 400);
      assert.equal(response.body.error_code, 'SCOPE_MISMATCH');
    }
  }
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(backend.searchCalls.length, 0);
  assert.equal(reads.mock.callCount(), 0);
});

test('hybrid performs one post-wait lexical read, retains keyword matches and audits only current rows', async t => {
  const { store, auth, backend, branches } = await setup(t);
  const original = backend.search.bind(backend);
  let withdrawn = false;
  backend.search = async (...args) => {
    const hits = await original(...args);
    if (!withdrawn) {
      withdrawn = true;
      store.retractMemory(auth, branches[1].memory_id);
    }
    return hits;
  };
  const reads = t.mock.method(store.memorySearch, 'candidates');
  const result = await store.searchMemories(auth, { query: 'Nightly', mode: 'hybrid' });
  assert.deepEqual(ids(result), [branches[0].memory_id]);
  assert.deepEqual(result.results[0].concepts, ['Nightly']);
  assert.equal(result.results[0].strength, 9);
  assert.equal(result.results[0].ranking.match_kind, 'raw_query');
  assert.equal(reads.mock.callCount(), 1);
  const audits = store.db.prepare("SELECT metadata_json FROM audit_events WHERE action='memory.query'").all();
  assert.deepEqual(audits.map(row => JSON.parse(row.metadata_json).result_refs), [[branches[0].memory_id]]);
});

test('a provider outage preserves normalized scope and hybrid degradation on the fresh lexical read', async t => {
  const { store, auth, one, branches, backend } = await setup(t);
  backend.down = true;
  const reads = t.mock.method(store.memorySearch, 'candidates');
  const result = await store.searchMemories(auth, { query: 'router', mode: 'hybrid', workstream_id: one, include_shared: false });
  assert.deepEqual(ids(result), [branches[0].memory_id]);
  assert.equal(result.retrieval.degraded, true);
  assert.equal(result.retrieval.effective_mode, 'lexical');
  assert.equal(reads.mock.callCount(), 1);
});

test('ranked rows carry their traits without per-result SQL, including unmarked records', async t => {
  const { store, auth, shared } = await setup(t);
  const traits = t.mock.method(store.traits, 'get');
  for (const mode of modes) {
    const result = await store.searchMemories(auth, { query: 'router', mode });
    assert.equal(result.result_count, 3);
    for (const memory of result.results) {
      const unmarked = memory.memory_id === shared.memory_id;
      assert.deepEqual(memory.concepts, unmarked ? [] : ['Nightly']);
      assert.equal(memory.strength, unmarked ? null : 9);
      assert.equal(memory.kind, null);
      assert.equal(memory.ranking.match_kind, 'raw_query');
    }
  }
  assert.equal(traits.mock.callCount(), 0);
});

test('selected task conflicts are read without materializing the whole task catalog', async t => {
  const { store, auth, branches } = await setup(t);
  const { task_id } = branches[0];
  store.db.prepare('UPDATE tasks SET conflicts_json=? WHERE user_id=? AND task_id=?')
    .run(JSON.stringify(['Synthetic review item']), auth.user_id, task_id);
  const catalog = t.mock.method(store, 'listTasks');
  const result = await store.searchMemories(auth, { query: 'router', task_id, mode: 'hybrid' });
  assert.deepEqual(result.conflict_presentation.recorded_task_conflicts, ['Synthetic review item']);
  assert.equal(result.conflict_presentation.potential_conflicts.length, 1);
  const web = await store.searchMemories({ ...auth, agent_id: 'chatgpt-web' }, { query: 'router', task_id, mode: 'lexical' });
  assert.deepEqual(web.conflict_presentation.recorded_task_conflicts, []);
  assert.equal(catalog.mock.callCount(), 0);
});

test('index failures propagate without a silent retry or a provider warning on either model path', async t => {
  const { store, model, index, request } = await setup(t);
  const prepare = store.db.prepare.bind(store.db);
  let busy = false;
  store.db.prepare = sql => {
    if (busy && sql.includes('FROM memory_search_fts')) {
      busy = false;
      throw Object.assign(new Error('synthetic busy'), { errcode: 5 });
    }
    return prepare(sql);
  };
  for (const personal of [false, true]) {
    if (personal) {
      store.consoleService.models.raw = () => model.profile;
      store.consoleService.vector = () => index;
    }
    for (const mode of modes) {
      busy = true;
      const query = () => request('POST', '/v1/memories/query', { query: 'router', mode });
      const response = await query();
      assert.deepEqual([response.status, response.body.error_code], [503, 'SEARCH_RETRYABLE'], mode);
      assert.equal(response.body.degradation_code, undefined);
      assert.equal(store.memorySearch.status().state, 'ready');
      assert.equal((await query()).status, 200);
      store.memorySearch.enabled = false;
      const unavailable = await query();
      assert.deepEqual([unavailable.status, unavailable.body.error_code], [503, 'SEARCH_UNAVAILABLE']);
      store.memorySearch.enabled = true;
    }
  }
});

test('missing personal models do not mask invalid queries or authorize the global model', async t => {
  const { request, backend, one, two } = await setup(t);
  for (const mode of modes) {
    const query = extra => request('POST', '/v1/memories/query', { query: 'router', mode, personal_model_only: true, ...extra });
    for (const [extra, status, code] of [
      [{ limit: 0 }, 400, 'INVALID_PAYLOAD'],
      [{ workstream_id: one, source_workstream_ids: [two] }, 400, 'SCOPE_MISMATCH'],
      [{ project_id: 'unknown-project' }, 404, 'PROJECT_NOT_FOUND'],
    ]) {
      const res = await query(extra);
      assert.deepEqual([res.status, res.body.error_code], [status, code], mode);
    }
    const res = await query({});
    if (mode === 'semantic') assert.deepEqual([res.status, res.body.degradation_code], [503, 'NOT_CONFIGURED']);
    if (mode === 'hybrid') assert.equal(res.body.retrieval.degradation_code, 'NOT_CONFIGURED');
  }
  assert.equal(backend.searchCalls.length, 0);
});

test('the 128 KiB limit includes retrieval mode and fallback metadata on the wire', async t => {
  const { store, a: { auth }, request } = await memoryFixture(t);
  for (let i = 0; i < 20; i++) {
    store.saveMemory(auth, {
      content: 'router ' + i + ' ' + '🙂'.repeat(990), topic: '测'.repeat(50), scope: 'user',
      concepts: Array.from({ length: 8 }, (_, n) => '測'.repeat(39) + n),
    });
  }
  for (const mode of ['lexical', 'hybrid']) {
    const { status, body } = await request('POST', '/v1/memories/query', { query: 'router', mode, limit: 20 });
    assert.equal(status, 200);
    const bytes = Buffer.byteLength(JSON.stringify(body));
    assert.ok(bytes <= 128 * 1024, mode + ' bytes: ' + bytes);
    assert.ok(body.result_count >= 18 && body.result_count === body.results.length);
    if (body.result_count < 20) assert.ok(body.retrieval.budget_reasons.includes('result_byte_budget'));
    if (mode === 'hybrid') assert.equal(body.retrieval.degraded, true);
  }
});

test('semantic fusion preserves earlier conflict truncation evidence', async t => {
  const { store, auth, index, branches } = await setup(t);
  for (let i = 0; i < 22; i++) {
    const { task_id, workstream_id } = branches[i % 2];
    store.saveMemory(auth, { content: 'Router variant ' + i, scope: 'workstream', task_id, workstream_id, topic: 'Routing' });
  }
  await index.sync(index.snapshot().generation);
  for (const mode of modes) {
    const result = await store.searchMemories(auth, { query: 'router', mode });
    assert.equal(result.retrieval.effective_mode, mode);
    assert.equal(result.conflict_presentation.potential_conflicts[0].variants.length, 20);
    assert.equal(result.retrieval.conflict_truncated, true);
    assert.deepEqual(result.retrieval.budget_reasons, ['conflict_variant_limit']);
  }
});

test('SQL scores eligible FTS rows once and drops zero-score neighbors without truncating valid matches', async t => {
  const { store, a: { auth }, other } = await memoryFixture(t);
  const save = (actor, content) => store.saveMemory(actor, { scope: 'user', content }).memory.memory_id;
  const target = save(auth, 'Router backup');
  save(other.auth, 'Router backup');
  store.memoryTransaction(() => {
    for (let i = 0; i < 510; i++) save(auth, 'Router ' + i);
  });
  let calls = 0;
  store.db.function('memory_search_relevance', { deterministic: true }, (content, topic, concepts, plan) => {
    calls++;
    return Number(content === 'Router backup');
  });
  const result = store.queryMemories(auth, { query: 'router backup' });
  assert.deepEqual(ids(result), [target]);
  assert.equal(result.retrieval.candidate_truncated, false);
  assert.equal(calls, 511);
});
