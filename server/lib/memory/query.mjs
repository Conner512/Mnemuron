import { ValidationError, isDeterministicReadError } from "../errors.mjs";
import { ModelError } from "../model-providers/contracts.mjs";
import { isRetrievalDegradation } from "../../../shared/retrieval-diagnostics.mjs";
import { resolveMemoryScope } from "../memory-scope.mjs";
import { MEMORY_TYPES } from "../memory-validation.mjs";
import { MEMORY_SEARCH_CONTEXT } from "./search-context.mjs";
import { lexicalResponse } from "./query-results.mjs";
import {
  assertIdentifier, assertStringArray, requestedSourceWorkstreamIds,
  STRUCTURED_MEMORY_STATUSES, STRUCTURED_MEMORY_RETRIEVAL_RESULT_LIMIT,
} from "../store/helpers.mjs";

// All engines use these exact filters. A resolved lifecycle scope is valid for a synchronous
// read only. Vector callers resolve it again after network waits, including the fallback path.
export function prepareMemoryQuery(store, auth, payload) {
  store.requireScope(auth, "memory:read");
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ValidationError("Memory query must be an object.");
  }
  if (typeof payload.query !== "string" || !payload.query.trim()
      || payload.query.length > 4_096) {
    throw new ValidationError("query is required and must be at most 4096 characters.");
  }
  for (const key of ["project_id", "task_id", "session_id"]) {
    if (payload[key] !== undefined) assertIdentifier(payload[key], key);
  }
  const requested = requestedSourceWorkstreamIds(payload);
  const single = payload.workstream_id;
  if (single != null) {
    assertIdentifier(single, "workstream_id");
    if (requested && (requested.length !== 1 || requested[0] !== single)) {
      throw new ValidationError("Workstream filters disagree.", "SCOPE_MISMATCH");
    }
  }
  const workstreamIds = requested ?? (single ? [single] : null);
  const statuses = payload.statuses === undefined ? ["active"] : payload.statuses;
  assertStringArray(statuses, "statuses", { maxItems: 3, maxLength: 32 });
  if (!statuses.length) throw new ValidationError("statuses must not be empty.");
  if (statuses.some((status) => !STRUCTURED_MEMORY_STATUSES.has(status))) {
    throw new ValidationError("statuses contains an invalid memory status.");
  }
  const memoryTypes = payload.memory_types === undefined
    ? [...MEMORY_TYPES]
    : payload.memory_types;
  assertStringArray(memoryTypes, "memory_types", { maxItems: 8, maxLength: 32 });
  if (!memoryTypes.length) throw new ValidationError("memory_types must not be empty.");
  if (memoryTypes.some((memoryType) => !MEMORY_TYPES.has(memoryType))) {
    throw new ValidationError("memory_types contains an invalid memory type.");
  }
  if (payload.limit !== undefined
      && (!Number.isInteger(payload.limit) || payload.limit < 1)) {
    throw new ValidationError("limit must be a positive integer.");
  }
  if (payload.include_shared !== undefined && typeof payload.include_shared !== "boolean") {
    throw new ValidationError("include_shared must be boolean.");
  }
  const limit = Math.min(payload.limit ?? 10, STRUCTURED_MEMORY_RETRIEVAL_RESULT_LIMIT);
  const includeShared = payload.include_shared !== false;
  const effectiveScope = resolveMemoryScope(store.db, auth.user_id, payload, { workstreamIds });
  const options = { workstreamIds, includeShared, statuses, memoryTypes, auth, searchContext: payload[MEMORY_SEARCH_CONTEXT] };
  return { effectiveScope, limit, options };
}

export function readLexical(store, auth, payload, diagnostics) {
  const request = prepareMemoryQuery(store, auth, payload);
  const selection = store.memorySearch.candidates(auth.user_id, payload.query, request.effectiveScope, request.options);
  return { result: lexicalResponse(store, auth, payload, request, selection, diagnostics), plan: selection.plan };
}

function lexicalMode(store, auth, payload, mode, degradation) {
  const diagnostics = { mode, requested_mode: mode, effective_mode: "lexical" };
  if (degradation) {
    Object.assign(diagnostics, { degraded: true, fallback: "lexical", degradation_code: degradation });
  }
  return readLexical(store, auth, payload, diagnostics).result;
}

// Provider outages can degrade hybrid search. An authoritative refusal or local search
// failure must reach the caller unchanged, even if a second read would have succeeded.
export function vectorFallback(store, auth, payload, mode, error) {
  if (isDeterministicReadError(error)
      || ["SEARCH_UNAVAILABLE", "SEARCH_RETRYABLE"].includes(error.errorCode)) throw error;
  const candidate = error.degradation_code || error.code || error.errorCode;
  const code = isRetrievalDegradation(candidate) ? candidate : "VECTOR_UNAVAILABLE";
  if (mode === "semantic") {
    const { options } = prepareMemoryQuery(store, auth, payload);
    store.memorySearch.assertSearchable(payload.query, options);
    throw Object.assign(new ModelError("SEMANTIC_UNAVAILABLE"), { degradation_code: code });
  }
  return lexicalMode(store, auth, payload, mode, code);
}

export async function searchMemories(store, auth, payload) {
  store.requireScope(auth, "memory:read");
  if (payload?.personal_model_only !== undefined && typeof payload.personal_model_only !== "boolean") {
    throw new ValidationError("Invalid model allocation guard.");
  }
  const mode = payload?.mode ?? store.defaultRetrievalMode(auth);
  if (!["lexical", "hybrid", "semantic"].includes(mode)) throw new ValidationError("Invalid retrieval mode.");
  if (mode === "lexical") return lexicalMode(store, auth, payload, mode);

  const personal = store.consoleService.models.raw(auth.user_id, "embedder");
  let index;
  try {
    if (personal) index = store.consoleService.vector(auth.user_id);
    else if (payload?.personal_model_only) throw new ModelError("NOT_CONFIGURED");
    else if (store.vectorIndex) index = store.vectorIndex;
    else throw new ModelError("VECTOR_DISABLED");
  } catch (error) {
    return vectorFallback(store, auth, payload, mode, error);
  }
  // The index handles failures during the actual search. Never retry its fallback.
  return index.search(auth, { ...payload, mode });
}
