export const MEMORY_RESPONSE_BYTES = 128 * 1024;
export const unicodeSlice = (text, offset, limit) => Array.from(String(text)).slice(offset, offset + limit).join('');

export function memorySummary(memory, limit = 1000) {
  const chars = Array.from(memory.content);
  return {
    ...memory,
    content: chars.length > limit ? chars.slice(0, limit).join('') : memory.content,
    content_truncated: chars.length > limit,
    content_length: chars.length,
    content_length_unit: 'unicode_code_points',
    detail_available: true,
  };
}

// Hybrid retrieval may bound the lexical subquery and then the fused result.
// Retain diagnostics from both passes and measure the actual public projection.
export function boundMemoryResponse(result) {
  const { retrieval, conflict_presentation: conflicts } = result;
  retrieval.budget_bytes = MEMORY_RESPONSE_BYTES;
  const reasons = retrieval.budget_reasons ??= [];
  const note = reason => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  for (const conflict of conflicts.potential_conflicts) {
    if (conflict.variants.length <= 20) continue;
    conflict.variants = conflict.variants.slice(0, 20);
    conflict.memory_ids = conflict.variants.map(v => v.memory_id);
    if (conflict.workstream_ids) {
      conflict.workstream_ids = [...new Set(conflict.variants.map(v => v.workstream_id))].sort();
    }
    retrieval.conflict_truncated = true;
    note('conflict_variant_limit');
  }
  const updateCounts = () => {
    result.result_count = result.results.length;
    result.truncated = retrieval.candidate_truncated || retrieval.result_truncated || retrieval.conflict_truncated;
  };
  updateCounts();
  for (const [items, flag, reason] of [
    [conflicts.recorded_task_conflicts, 'conflict_truncated', 'recorded_conflict_byte_budget'],
    [conflicts.potential_conflicts, 'conflict_truncated', 'conflict_byte_budget'],
    [result.results, 'result_truncated', 'result_byte_budget'],
  ]) {
    while (items.length) {
      if (Buffer.byteLength(JSON.stringify(result)) <= MEMORY_RESPONSE_BYTES) return result;
      items.pop();
      retrieval[flag] = true;
      note(reason);
      updateCounts();
    }
  }
  return result;
}
