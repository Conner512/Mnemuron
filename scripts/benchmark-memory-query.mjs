// Synthetic, local-only benchmark for high-match queries with marked memories.
// Compare identical runs under the same Node version. No provider credentials are read.
import assert from 'node:assert/strict';
import { fixture, embedder } from '../server/test/helpers/memory-models.mjs';
import { MockVectorStore } from '../server/test/helpers/vector-mock.mjs';
import { VectorIndex } from '../server/lib/vector-stores/index.mjs';

const size = 500;
const cleanups = [];
const { s: store, auth, save } = fixture({ after: callback => cleanups.push(callback) });
try {
  store.memoryTransaction(() => {
    for (let i = 0; i < size; i++) {
      save(`Synthetic router ${i} nightly backup ` + 'configuration version 17.9.8 routing protocol '.repeat(6), {
        kind: 'workflow', strength: 1 + i % 10, concepts: ['Nightly', '网络配置'],
      });
    }
    store.db.exec("UPDATE memories SET updated_at='2026-01-01T00:00:00.000Z'");
  });
  const model = embedder(), profile = model.profile.fingerprint;
  const index = new VectorIndex(store, new MockVectorStore(), new Map([[profile, model]]));
  store.vectorIndex = index;
  const generation = index.begin(profile);
  await index.sync(generation);
  index.activate(generation);

  let traitReads, candidateReads;
  const get = store.traits.get.bind(store.traits), candidates = store.memorySearch.candidates.bind(store.memorySearch);
  store.traits.get = (...args) => { traitReads++; return get(...args); };
  store.memorySearch.candidates = (...args) => { candidateReads++; return candidates(...args); };
  for (const mode of ['lexical', 'hybrid']) {
    const times = [];
    for (let i = 0; i <= 5; i++) {
      traitReads = candidateReads = 0;
      const start = performance.now();
      const result = await store.searchMemories(auth, { query: 'router backup', mode, limit: 20 });
      if (i > 0) times.push(Math.round(performance.now() - start));
      assert.equal(result.result_count, 20);
      assert.equal(result.matched_candidate_count, size);
      assert.equal(result.retrieval.effective_mode, mode);
      assert.equal(result.retrieval.degraded, false);
    }
    console.log(JSON.stringify({
      mode, size, node: process.version, synthetic: true, times_ms: times,
      median_ms: times.toSorted((a, b) => a - b)[2],
      last_query_trait_lookups: traitReads, last_query_candidate_reads: candidateReads,
    }));
  }
} finally {
  for (const cleanup of cleanups.reverse()) cleanup();
}
