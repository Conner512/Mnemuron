import { createHash } from "node:crypto";
import { INDEX_VERSION, lexicalScore } from "../memory-retrieval.mjs";
import { SCOPE_LIFECYCLE } from "../memory-scope.mjs";
import { MATCH_PRIORITY } from "../search-query.mjs";
import { memorySummary, boundMemoryResponse } from "../memory-projection.mjs";
import { isWebReader, webReadPolicy } from "./web-visibility.mjs";
import { AUDIT_QUERY_REFS } from "../../../shared/console-queries.mjs";
import {
  STRUCTURED_MEMORY_RETRIEVAL_SCHEMA_VERSION, STRUCTURED_MEMORY_RETRIEVAL_CANDIDATE_LIMIT,
  memoryScopeScore, memoryRecencyScore, normalize, boundedStrings, fromJson,
} from "../store/helpers.mjs";

// FTS rows already have the score for this plan. Graph-only members may have no lexical match.
function rankCandidates(store, auth, query, { rows, plan }) {
  const currentTime = Date.now();
  const salience = store.salience.of(auth.user_id, rows.map((row) => row.memory_id), currentTime);
  return rows
    .map((row) => {
      const memory = store.memoryFromRow(row);
      const lexical = row.search_relevance ?? lexicalScore(query, memory, plan);
      const match = row._entity_match ?? { match_kind: "original_terms" };
      if (lexical <= 0 && match.match_kind !== "alias") return null;
      const confidence = Number.isFinite(memory.generation.confidence)
        ? memory.generation.confidence
        : 0.5;
      const scope = memoryScopeScore(memory);
      const recency = memoryRecencyScore(memory, currentTime);
      // Strength and recent assistant reads scale the score slightly (memory/salience.mjs).
      const weight = salience.get(memory.memory_id);
      const score = Number(((
        lexical * 0.72
        + confidence * 0.12
        + scope * 0.1
        + recency * 0.06
      ) * weight.factor).toFixed(6));
      return {
        ...memory,
        ranking: {
          score,
          lexical_score: Number(lexical.toFixed(6)),
          ...match,
          confidence_score: Number(confidence.toFixed(6)),
          scope_score: Number(scope.toFixed(6)),
          recency_score: Number(recency.toFixed(6)),
          strength_score: weight.strength_term,
          read_score: weight.read_term,
          method: "literal-fts-scope-confidence-recency-salience-v0.3",
        },
      };
    })
    .filter(Boolean)
    .sort((left, right) =>
      MATCH_PRIORITY[left.ranking.match_kind] - MATCH_PRIORITY[right.ranking.match_kind]
      || right.ranking.score - left.ranking.score
      || right.updated_at.localeCompare(left.updated_at)
      || left.memory_id.localeCompare(right.memory_id));
}

function conflictsFor(candidates) {
  const topicGroups = new Map();
  for (const memory of candidates.filter((candidate) =>
    candidate.status === "active" && candidate.topic_key && candidate.workstream_id)) {
    const key = [memory.project_id, memory.task_id, memory.memory_type, memory.topic_key]
      .map((value) => value || "").join("\u0000");
    const group = topicGroups.get(key) || [];
    group.push(memory);
    topicGroups.set(key, group);
  }
  return [...topicGroups.entries()].flatMap(([key, group]) => {
    const contents = new Set(group.map((memory) => normalize(memory.content)));
    const workstreams = new Set(group.map((memory) => memory.workstream_id));
    if (contents.size < 2 || workstreams.size < 2) return [];
    return [{
      conflict_id: `memory-divergence:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`,
      classification: "potential_conflict",
      memory_type: group[0].memory_type,
      topic: group[0].topic,
      topic_key: group[0].topic_key,
      memory_ids: group.map((memory) => memory.memory_id),
      workstream_ids: [...workstreams].sort(),
      variants: group.map((memory) => ({
        memory_id: memory.memory_id,
        ...memorySummary({content:memory.content}, 600),
        status: memory.status,
        workstream_id: memory.workstream_id,
        source_event_ids: memory.source_event_ids,
        source_checkpoint_id: memory.source_checkpoint_id,
        provenance: memory.provenance,
      })),
      source_preserved: true,
      automatic_resolution_performed: false,
    }];
  });
}

function taskConflicts(store, auth, scope) {
  if (!scope.task_id || isWebReader(auth)) return [];
  const live = scope[SCOPE_LIFECYCLE].live.sql("project_id");
  const row = store.db.prepare(`SELECT conflicts_json FROM tasks
    WHERE user_id=? AND task_id=? AND ${live.sql}`).get(auth.user_id, scope.task_id, ...live.params);
  return fromJson(row?.conflicts_json, []);
}

// Report conflicts across eligible candidates before cutting the display window.
export function lexicalResponse(store, auth, payload, request, selection, diagnostics) {
  const { effectiveScope, limit, options } = request;
  const { workstreamIds, includeShared, memoryTypes, statuses } = options;
  const candidates = rankCandidates(store, auth, payload.query, selection);
  const potentialConflicts = conflictsFor(candidates);
  const recorded = taskConflicts(store, auth, effectiveScope);
  const result = {
    schema_version: STRUCTURED_MEMORY_RETRIEVAL_SCHEMA_VERSION,
    read_only: true,
    effective_scope: effectiveScope,
    query: payload.query.trim(),
    filters: {
      project_id: payload.project_id || null,
      task_id: payload.task_id || null,
      source_workstream_ids: workstreamIds || [],
      session_id: payload.session_id || null,
      memory_types: memoryTypes,
      statuses,
      include_shared: includeShared,
    },
    results: candidates.slice(0, limit).map(memory => memorySummary(memory)),
    retrieval: {
      engine: 'sqlite_fts5', index_version: INDEX_VERSION, coverage: 'authorized_scope',
      relevance_policy:'query-relevance-v1', alias_expanded:selection.plan.expanded,
      alias_ambiguous:selection.plan.ambiguous, alias_source_truncated:selection.plan.source_truncated,
      execution_complete: true, degraded: false, candidate_limit: STRUCTURED_MEMORY_RETRIEVAL_CANDIDATE_LIMIT,
      aliases:selection.aliases,
      candidate_truncated: selection.truncated, result_truncated: candidates.length > limit,
      conflict_truncated: selection.truncated || potentialConflicts.length > 20 || recorded.length > 20,
      conflict_coverage: 'ranked_candidates_only', total_matching_count: null,
      ...diagnostics,
    },
    result_count: Math.min(candidates.length, limit),
    matched_candidate_count: candidates.length,
    candidate_limit: STRUCTURED_MEMORY_RETRIEVAL_CANDIDATE_LIMIT,
    result_limit: limit,
    truncated: candidates.length > limit,
    conflict_presentation: {
      potential_conflicts: potentialConflicts.slice(0, 20),
      recorded_task_conflicts: boundedStrings(recorded, {
        limit: 20,
        textLimit: 600,
      }),
      unscoped_differences_classified_as_conflicts: false,
      automatic_merge_performed: false,
      automatic_resolution_performed: false,
    },
    safety: {
      resume_created: false,
      task_scope_changed: false,
      context_injected: false,
      canonical_task_state_overwritten: false,
      memory_lifecycle_changed: false,
    },
  };
  if (isWebReader(auth)) {
    result.effective_scope={project_id:payload.project_id || null,task_id:payload.task_id || null,
      session_id:payload.session_id || null,source_workstream_ids:workstreamIds || []};
    result.results=result.results.map(memory=>store.webVisibility.project(auth,memory));
    result.conflict_presentation.potential_conflicts=result.conflict_presentation.potential_conflicts.map(conflict=>({
      classification:conflict.classification,memory_type:conflict.memory_type,memory_ids:conflict.memory_ids,
      variants:conflict.variants.map(memory=>store.webVisibility.project(auth,memory)),automatic_resolution_performed:false,
    }));
    result.visibility_policy=webReadPolicy(auth);
  }
  boundMemoryResponse(result);
  store.audit({
    auth,
    action: "memory.query",
    targetType: "memory",
    metadata: {
      result_count: result.result_count,
      matched_candidate_count: result.matched_candidate_count,
      potential_conflict_count: potentialConflicts.length,
      // IDs this lexical query returned (bounded). Under semantic/hybrid search this is one subquery, not the
      // final delivered result set, and does not record query text.
      result_refs_kind: "lexical_subquery",
      result_refs: result.results.slice(0, AUDIT_QUERY_REFS).map((memory) => memory.memory_id),
      result_refs_truncated: result.results.length > AUDIT_QUERY_REFS,
    },
  });
  return result;
}
