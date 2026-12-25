import { MATCH_PRIORITY, acceptsSemanticScore, memorySearchText, querySubjectsMatch } from '../search-query.mjs';
import { originalMatchKind } from '../memory-retrieval.mjs';
import { boundMemoryResponse, memorySummary } from '../memory-projection.mjs';
import { isWebReader } from '../memory/web-visibility.mjs';

export const SEMANTIC_CANDIDATE_LIMIT = 100;
const reciprocalRank = index => 1 / (60 + index + 1);

// Smaller distances and larger similarities rank first. Keep the original score in the response.
function vectorOrder(score, relevance) {
  if (!Number.isFinite(score)) return -Infinity;
  return relevance.direction === 'maximum' ? -score : score;
}

function collectCandidates(store, auth, { mode, query, lexical, plan, hits, currentHits, relevance }) {
  const candidates = new Map();
  if (mode === 'hybrid') {
    lexical.results.forEach((item, index) => {
      candidates.set(item.memory_id, {
        item, kind: item.ranking.match_kind, rrf: reciprocalRank(index), methods: ['lexical'],
      });
    });
  }

  // Only hydrated, authorized hits count towards diagnostics. A multi-chunk document
  // earns one semantic rank, from its best qualifying chunk.
  let accepted = 0, rejected = 0;
  const ordered = hits.toSorted((a, b) => vectorOrder(b.score, relevance) - vectorOrder(a.score, relevance));
  for (const hit of ordered) {
    const current = currentHits.get(String(hit.id));
    if (!current) continue;
    if (!acceptsSemanticScore(hit.score, relevance)
      || (plan.authority_ids && !plan.authority_ids.includes(current.source.memory_id))) {
      rejected++;
      continue;
    }
    const memory = store.memoryFromRow(current.row);
    if (!querySubjectsMatch(plan, memorySearchText(memory))) {
      rejected++;
      continue;
    }
    const existing = candidates.get(memory.memory_id);
    if (existing?.semanticScore !== undefined) continue;

    // Retain the lexical proof (including aliases) on overlap. Classify new matches
    // on full text before trimming the preview and applying the Web projection.
    const kind = existing?.kind ?? originalMatchKind(query, memory) ?? 'semantic';
    let item = existing?.item;
    if (!item) {
      const summary = memorySummary(memory);
      item = isWebReader(auth) ? store.webVisibility.project(auth, summary) : summary;
    }
    candidates.set(memory.memory_id, {
      item, kind, semanticScore: hit.score,
      rrf: (existing?.rrf ?? 0) + reciprocalRank(accepted),
      methods: existing ? ['lexical', 'semantic'] : ['semantic'],
    });
    accepted++;
  }
  return { candidates, accepted, rejected };
}

function rankCandidates(store, auth, candidates, { mode, documentSimilarity, relevance, limit }) {
  const similarity = mode === 'semantic' && documentSimilarity;
  const salience = store.salience.of(auth.user_id, [...candidates.keys()]);
  const ranked = [...candidates.values()].map(entry => {
    const weight = salience.get(entry.item.memory_id);
    const score = similarity ? entry.semanticScore : entry.rrf * weight.factor;
    const tier = mode === 'semantic' ? Number(entry.kind !== 'raw_query') : MATCH_PRIORITY[entry.kind];
    return { ...entry, weight, score, tier };
  });
  ranked.sort((a, b) => {
    // Save-time duplicate hints must prefer the nearest document regardless of popularity.
    const order = similarity
      ? vectorOrder(b.score, relevance) - vectorOrder(a.score, relevance)
      : a.tier - b.tier || b.score - a.score;
    return order || a.item.memory_id.localeCompare(b.item.memory_id);
  });
  return ranked.slice(0, limit).map(({ item, kind, methods, weight, score, rrf, semanticScore }) => ({
    ...item,
    ranking: {
      ...item.ranking,
      method: similarity ? 'semantic-score-v1' : 'rrf-salience-v2',
      score, rrf_score: rrf, strength_score: weight.strength_term, read_score: weight.read_term,
      match_kind: kind, matched_by: methods,
      ...(semanticScore !== undefined ? { semantic_score: semanticScore } : {}),
    },
  }));
}

/** Merge the post-wait lexical response with the current, scope-checked vector hits. */
export function rankVectorResults(store, auth, search) {
  const { lexical, mode, limit, snapshot, relevance, normalization, plan, candidateWindowFull } = search;
  const { candidates, accepted, rejected } = collectCandidates(store, auth, search);
  const results = rankCandidates(store, auth, candidates, search);
  return boundMemoryResponse({
    ...lexical, results, result_count: results.length,
    retrieval: {
      ...lexical.retrieval,
      engine: 'memory-hybrid-v1', mode, requested_mode: mode, effective_mode: mode, degraded: false,
      profile: snapshot.profile, generation: snapshot.generation,
      semantic_candidates: accepted, semantic_rejected: rejected,
      semantic_threshold: relevance.threshold, semantic_threshold_direction: relevance.direction,
      semantic_distance: relevance.distance, semantic_normalization: normalization,
      relevance_policy: 'query-relevance-v1',
      alias_expanded: plan.expanded, alias_ambiguous: plan.ambiguous, alias_source_truncated: plan.source_truncated,
      // A full backend window may hide further matches even if hydration rejected some hits.
      semantic_candidate_limit: SEMANTIC_CANDIDATE_LIMIT, semantic_candidates_truncated: candidateWindowFull,
      result_truncated: lexical.retrieval.result_truncated || candidates.size > limit || candidateWindowFull,
    },
  });
}
