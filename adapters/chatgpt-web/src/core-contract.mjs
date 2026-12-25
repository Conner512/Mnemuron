import {isDeepStrictEqual} from 'node:util';
import {BoundaryError} from '../../../shared/oauth-common.mjs';
import {isRetrievalDegradation} from '../../../shared/retrieval-diagnostics.mjs';

export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

// Core matches the raw URL pathname before decoding it. A legal ':' must stay literal.
// This alphabet excludes separators, percent escapes and relative path segments.
export function pathIdentifier(value) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new BoundaryError(403, 'CORE_ROUTE_DENIED');
  return value;
}

// Schemas validate individual fields. These checks bind a successful reply to the
// request and make sure clients can follow the returned page links unchanged.
export function matchesMemoryPage(request, page) {
  const {memory, revision, source_manifest: manifest} = page;
  if (memory.memory_id !== request.memory_id || page.content_offset !== request.content_offset
    || (request.revision !== undefined && revision !== request.revision)
    || (memory.revision !== undefined && memory.revision !== revision)
    || (manifest && manifest.revision !== revision)
    || (request.source_version !== undefined && request.source_version !== manifest?.source_version)) return false;

  const count = Array.from(memory.content).length;
  const end = request.content_offset + count;
  const complete = end === page.content_length;
  if (count > request.content_limit || end > page.content_length || (!count && !complete)
    || page.content_complete !== complete || page.next_offset !== (complete ? null : end)) return false;

  // The two cursors are independent. Advancing one must preserve the other.
  const pinned = {...request, revision};
  if (manifest) pinned.source_version = manifest.source_version;
  const sourceEnd = manifest?.next_source_offset ?? null;
  if (sourceEnd !== null && (!manifest.sources.length || sourceEnd !== request.source_offset + manifest.sources.length)) return false;
  return isDeepStrictEqual(page.next_request, complete ? null : {...pinned, content_offset: end})
    && isDeepStrictEqual(page.next_source_request, sourceEnd === null ? null : {...pinned, source_offset: sourceEnd});
}

export function matchesSummaryPage(request, page) {
  if (page.results.length > request.limit) return false;
  if (page.complete) return page.next_cursor === null && page.next_request == null;
  const cursor = page.next_cursor;
  return !!cursor && cursor.length <= 2048 && cursor !== request.cursor
    && isDeepStrictEqual(page.next_request, {...request, cursor});
}

export function matchesSearch(request, page) {
  if (request.query !== page.query || page.results.length > request.limit) return false;
  for (const key of ['project_id', 'task_id', 'session_id']) {
    if (request[key] && page.effective_scope[key] !== request[key]) return false;
  }
  if (request.source_workstream_ids &&
    !isDeepStrictEqual(page.effective_scope.source_workstream_ids, [...new Set(request.source_workstream_ids)])) return false;
  const {requested_mode, effective_mode, degraded, fallback, degradation_code} = page.retrieval;
  if (!['lexical', 'hybrid', 'semantic'].includes(requested_mode)
    || (request.mode && request.mode !== requested_mode)
    || (page.retrieval.mode !== undefined && page.retrieval.mode !== requested_mode)) return false;
  if (requested_mode === effective_mode) return degraded === false && fallback == null && degradation_code == null;
  return requested_mode === 'hybrid' && effective_mode === 'lexical' && degraded === true
    && fallback === 'lexical' && isRetrievalDegradation(degradation_code);
}
