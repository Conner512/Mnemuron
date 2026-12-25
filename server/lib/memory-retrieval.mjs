import { STRUCTURED_MEMORY_RETRIEVAL_CANDIDATE_LIMIT as CANDIDATE_LIMIT } from './store/helpers.mjs';
import { ValidationError } from './errors.mjs';
import { memoryScopeSql, SCOPE_LIFECYCLE } from './memory-scope.mjs';
import {webMemorySql,isWebReader} from './memory/web-visibility.mjs';
import {memorySearchFilterSql} from './memory/search-context.mjs';
import {storedTraits} from './memory/traits.mjs';

// Keywords (memory_traits.concepts_json) are indexed with the body and topic. That needs no version change: a memory
// without keywords keeps its v3 document, and validate() rebuilds on open when any stored document differs.
export const INDEX_VERSION = 'memory-search-v3';
export {normalizeSearch,searchTokens,lexicalScore} from './search-query.mjs';
import {MATCH_PRIORITY,normalizeSearch,normalizeConcept,searchTokens,lexicalScore,memorySearchText,queryTokens,containsTerm,declaredAliases,makeQueryPlan,aliasSubjectMatches,wordVariants} from './search-query.mjs';
const encode = token => 't' + Buffer.from(token).toString('hex');
const indexText = text => searchTokens(text).map(encode).join(' ');
// SQL for a memory's indexed text (see memorySearchText): body, topic and space-joined keywords.
const conceptsSql = a => `coalesce((SELECT group_concat(c.value,' ') FROM memory_traits t, json_each(t.concepts_json) c WHERE t.user_id=${a}.user_id AND t.memory_id=${a}.memory_id),'')`;
const docSql = a => `${a}.content || char(10) || coalesce(${a}.topic,'') || coalesce(char(10) || nullif(${conceptsSql(a)},''),'')`;
export function originalMatchKind(query,memory){
  const score=lexicalScore(query,memory);
  return score===1?'raw_query':score>0?'original_terms':null;
}
export const searchUnavailable = () => Object.assign(new Error('Memory search index is unavailable; rebuild or enable it before querying.'), {statusCode:503,errorCode:'SEARCH_UNAVAILABLE'});
export function transientSql(error){return [5,6,9].includes(Number(error?.errcode)&255) || ['SQLITE_BUSY','SQLITE_LOCKED','SQLITE_INTERRUPT'].includes(error?.code);}
const searchBusy=()=>Object.assign(new Error('Memory search is temporarily busy; retry the read.'),{statusCode:503,errorCode:'SEARCH_RETRYABLE'});

export class MemorySearch {
  constructor(db, { enabled = true, entities = null } = {}) {
    this.db = db;
    this.enabled = enabled;
    this.entities = entities;
    db.function('memory_search_tokens', {deterministic:true}, indexText);
    db.function('memory_search_normalize', {deterministic:true}, normalizeSearch);
    db.function('memory_concept_key', {deterministic:true}, normalizeConcept);
    db.function('memory_search_contains', {deterministic:true}, (text,term)=>Number(containsTerm(text,term)));
    db.function('memory_search_alias_seed', {deterministic:true}, (text,query)=>Number(declaredAliases(text).some(group=>group.some(term=>containsTerm(query,term)))));
    let cachedJSON,cachedPlan;
    db.function('memory_search_relevance', {deterministic:true}, (content,topic,concepts,json)=>{
      if(cachedJSON!==json){cachedPlan=JSON.parse(json);cachedJSON=json;}
      return lexicalScore(cachedPlan.queries[0],{content,topic,concepts_text:concepts},cachedPlan);
    });
    this.state = 'unavailable';
    try { this.initialize(); } catch { this.state = 'unavailable'; }
  }
  initialize() {
    const db=this.db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_search_state (id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL, state TEXT NOT NULL);
      INSERT OR IGNORE INTO memory_search_state VALUES(1,'${INDEX_VERSION}','building');
      CREATE TABLE IF NOT EXISTS memory_search_docs (doc_id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL UNIQUE REFERENCES memories(memory_id) ON DELETE CASCADE, normalized TEXT NOT NULL, tokens TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_search_fts USING fts5(tokens, content='memory_search_docs',content_rowid='doc_id');
      CREATE TRIGGER IF NOT EXISTS memory_search_doc_insert AFTER INSERT ON memory_search_docs BEGIN
        INSERT INTO memory_search_fts(rowid,tokens) VALUES(new.doc_id,new.tokens); END;
      CREATE TRIGGER IF NOT EXISTS memory_search_doc_delete AFTER DELETE ON memory_search_docs BEGIN
        INSERT INTO memory_search_fts(memory_search_fts,rowid,tokens) VALUES('delete',old.doc_id,old.tokens); END;
      CREATE TRIGGER IF NOT EXISTS memory_search_doc_update AFTER UPDATE ON memory_search_docs BEGIN
        INSERT INTO memory_search_fts(memory_search_fts,rowid,tokens) VALUES('delete',old.doc_id,old.tokens);
        INSERT INTO memory_search_fts(rowid,tokens) VALUES(new.doc_id,new.tokens); END;
      DROP TRIGGER IF EXISTS memory_search_insert;
      DROP TRIGGER IF EXISTS memory_search_update;
      CREATE TRIGGER memory_search_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memory_search_docs(memory_id,normalized,tokens) VALUES(new.memory_id,memory_search_normalize(${docSql('new')}),memory_search_tokens(${docSql('new')})); END;
      CREATE TRIGGER memory_search_update AFTER UPDATE OF content,topic ON memories BEGIN
        INSERT INTO memory_search_docs(memory_id,normalized,tokens) VALUES(new.memory_id,memory_search_normalize(${docSql('new')}),memory_search_tokens(${docSql('new')}))
        ON CONFLICT(memory_id) DO UPDATE SET normalized=excluded.normalized,tokens=excluded.tokens; END;
      CREATE TRIGGER IF NOT EXISTS memory_search_delete AFTER DELETE ON memories BEGIN
        DELETE FROM memory_search_docs WHERE memory_id=old.memory_id; END;
    `);
    // Keywords are written after the memory row (and changed later by the keyword fill or a correction): refresh its doc.
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_traits'").get())db.exec(`
      DROP TRIGGER IF EXISTS memory_search_traits_insert;
      DROP TRIGGER IF EXISTS memory_search_traits_update;
      CREATE TRIGGER memory_search_traits_insert AFTER INSERT ON memory_traits BEGIN
        UPDATE memory_search_docs SET normalized=(SELECT memory_search_normalize(${docSql('m')}) FROM memories m WHERE m.memory_id=new.memory_id),
          tokens=(SELECT memory_search_tokens(${docSql('m')}) FROM memories m WHERE m.memory_id=new.memory_id) WHERE memory_id=new.memory_id; END;
      CREATE TRIGGER memory_search_traits_update AFTER UPDATE OF concepts_json ON memory_traits BEGIN
        UPDATE memory_search_docs SET normalized=(SELECT memory_search_normalize(${docSql('m')}) FROM memories m WHERE m.memory_id=new.memory_id),
          tokens=(SELECT memory_search_tokens(${docSql('m')}) FROM memories m WHERE m.memory_id=new.memory_id) WHERE memory_id=new.memory_id; END;
    `);
    const state=db.prepare('SELECT * FROM memory_search_state WHERE id=1').get();
    if (state.state!=='ready' || state.version!==INDEX_VERSION || !this.validate()) this.rebuild();
    this.state='ready';
  }
  validate() {
    try {
      const mismatch=this.db.prepare(`SELECT 1 FROM memories m LEFT JOIN memory_search_docs d USING(memory_id)
        WHERE d.doc_id IS NULL OR d.normalized != memory_search_normalize(${docSql('m')})
        OR d.tokens != memory_search_tokens(${docSql('m')}) LIMIT 1`).get();
      this.db.exec("INSERT INTO memory_search_fts(memory_search_fts,rank) VALUES('integrity-check',1)");
      const orphan=this.db.prepare('SELECT 1 FROM memory_search_docs d LEFT JOIN memories m USING(memory_id) WHERE m.memory_id IS NULL LIMIT 1').get();
      return !mismatch && !orphan;
    } catch(error) { if(transientSql(error))throw searchBusy();return false; }
  }
  rebuild({afterBatch = () => {}} = {}) {
    const db=this.db;
    this.state='building';
    db.prepare("UPDATE memory_search_state SET state='building' WHERE id=1").run();
    let after='';
    try {
      // Recreate a dropped/corrupt FTS projection before update triggers delete old tokens.
      db.exec("INSERT INTO memory_search_fts(memory_search_fts) VALUES('rebuild')");
      db.exec('DELETE FROM memory_search_docs WHERE memory_id NOT IN (SELECT memory_id FROM memories)');
      for (;;) {
        const rows=db.prepare(`SELECT m.memory_id,m.content,m.topic,${conceptsSql('m')} AS concepts_text FROM memories m WHERE m.memory_id>? ORDER BY m.memory_id LIMIT 250`).all(after);
        if (!rows.length) break;
        db.exec('BEGIN IMMEDIATE');
        try {
          const insert=db.prepare(`INSERT INTO memory_search_docs(memory_id,normalized,tokens) VALUES(?,?,?) ON CONFLICT(memory_id) DO UPDATE SET normalized=excluded.normalized,tokens=excluded.tokens`);
          for (const row of rows) { const text=memorySearchText(row); insert.run(row.memory_id,normalizeSearch(text),indexText(text)); }
          db.exec('COMMIT');
        } catch(error) { db.exec('ROLLBACK'); throw error; }
        after=rows.at(-1).memory_id;
        afterBatch(after);
      }
      db.exec("INSERT INTO memory_search_fts(memory_search_fts) VALUES('rebuild')");
      if (!this.validate()) throw searchUnavailable();
      db.prepare("UPDATE memory_search_state SET state='ready',version=? WHERE id=1").run(INDEX_VERSION);
      this.state='ready';
    } catch(error) { this.state='unavailable'; throw error; }
  }
  status() {
    try {
      const row=this.db.prepare('SELECT * FROM memory_search_state WHERE id=1').get();
      const tables=this.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('memory_search_fts','memory_search_docs','memory_search_insert','memory_search_update','memory_search_delete','memory_search_doc_insert','memory_search_doc_update','memory_search_doc_delete')").get();
      return {index_version:INDEX_VERSION,state:this.enabled && this.state==='ready' && row?.state==='ready' && row.version===INDEX_VERSION && tables.n===8 ? 'ready':'unavailable',enabled:this.enabled};
    } catch { return {index_version:INDEX_VERSION,state:'unavailable',enabled:this.enabled}; }
  }
  plan(userId,query,scope,options) {
    const tokens=queryTokens(query),filter=memoryScopeSql(scope,options),groups=[];
    const auth=options.auth||{user_id:userId},authority=this.entities?.queryAuthority(auth,scope,options);
    let limited=authority?.truncated===true;
    if(tokens.length) {
      // Only current, authorized declarations are evidence for aliases. This is a bounded
      // FTS probe, not a full-memory scan, and it never follows a chain of new aliases.
      const seeds=this.db.prepare(`SELECT m.content FROM memory_search_fts
        JOIN memory_search_docs d ON d.doc_id=memory_search_fts.rowid JOIN memories m USING(memory_id)
        WHERE memory_search_fts MATCH ? AND m.user_id=? AND m.status='active'
          AND ${filter.sql} AND ${webMemorySql(options.auth)} AND memory_search_alias_seed(m.content,?)
        ORDER BY memory_search_fts.rank,m.memory_id LIMIT 65`).all(
          tokens.map(t=>'"'+encode(t)+'"').join(' OR '),userId,...filter.params,query);
      limited ||= seeds.length>64;for(const seed of seeds.slice(0,64))groups.push(...declaredAliases(seed.content));
    }
    // Internal project aliases are not part of the Web visibility grant. Cloud clients may
    // expand only explicit aliases contained in records they can actually read.
    if(!isWebReader(options.auth))for(const [table,name,id] of [['projects','name','project_id'],['tasks','title','task_id']]) {
      const lifecycle=scope[SCOPE_LIFECYCLE],live=lifecycle.live.sql('project_id');
      const members=scope.project_id?JSON.stringify(lifecycle.members||[scope.project_id]):null;
      const rows=this.db.prepare(`SELECT ${name} name,aliases_json FROM ${table} WHERE user_id=?
        AND (? IS NULL OR project_id IN (SELECT value FROM json_each(?))) ${table==='tasks'?'AND (? IS NULL OR task_id=?)':''} AND ${live.sql}
        AND (memory_search_contains(?,${name}) OR EXISTS(SELECT 1 FROM json_each(aliases_json) a WHERE memory_search_contains(?,a.value)))
        ORDER BY ${id} LIMIT 65`).all(userId,members,members,
          ...(table==='tasks'?[scope.task_id||null,scope.task_id||null]:[]),...live.params,query,query);
      limited ||= rows.length>64;for(const row of rows.slice(0,64))groups.push([row.name,...JSON.parse(row.aliases_json)]);
    }
    const reserved=authority?.terms||[];
    const plan=makeQueryPlan(query,groups.filter(g=>!g.some(term=>reserved.includes(normalizeSearch(term)))),limited);
    // Names the query mentions must match exactly even where ordinary words may be relaxed. This
    // includes names of deleted projects: their aliases never expand, and must not be dropped either.
    const names=new Set(reserved.filter(term=>containsTerm(query,term)));
    for(const group of groups)if(group.some(term=>containsTerm(query,term)))for(const term of group)names.add(normalizeSearch(term).trim());
    if(!isWebReader(options.auth))for(const [table,name] of [['projects','name'],['tasks','title']])
      for(const row of this.db.prepare(`SELECT ${name} name,aliases_json FROM ${table} WHERE user_id=?
        AND (memory_search_contains(?,${name}) OR EXISTS(SELECT 1 FROM json_each(aliases_json) a WHERE memory_search_contains(?,a.value))) LIMIT 64`).all(userId,query,query))
        for(const term of [row.name,...JSON.parse(row.aliases_json)])if(containsTerm(query,term))names.add(normalizeSearch(term).trim());
    plan.required=[...names].filter(term=>term.length>=2);
    const known=reserved.some(term=>containsTerm(query,term));
    if(known){
      plan.authority_terms=reserved.filter(term=>containsTerm(query,term));
      const expansion=this.entities.expand(auth,query,scope,options);
      plan.authority_ids=[...expansion.matches].filter(([,m])=>aliasSubjectMatches(query,m.explanation.matched_name,m.row)).map(([id])=>id);
    }
    return plan;
  }
  assertSearchable(query, options) {
    if (options.searchContext?.documentSimilarity) return;
    if (this.status().state !== 'ready') throw searchUnavailable();
    if (searchTokens(query).length > 64) throw new ValidationError('Query exceeds the 64 search-term budget.', 'QUERY_TOO_COMPLEX');
  }
  candidates(userId, query, scope, options) {
    // A save-time similarity probe uses the full bounded document as vector input. It still
    // passes the Store's normal query/scope/authorization validation but needs no lexical candidates.
    if(options.searchContext?.documentSimilarity)return {rows:[],truncated:false,plan:makeQueryPlan(query)};
    this.assertSearchable(query, options);
    const filter=memoryScopeSql(scope,options),library=memorySearchFilterSql(options.searchContext?.filter);
    try {
      let plan;
      // Alias expansion is optional evidence: a bad alias row must not disable the whole index.
      try{plan=this.plan(userId,query,scope,options);}catch(error){if(transientSql(error))throw error;plan=makeQueryPlan(query,[],true);}
      const terms = q => {
        const words = queryTokens(q);
        return words.length ? words : searchTokens(q);
      };
      let tokens = [...new Set(plan.queries.flatMap(terms))];
      if (tokens.length > 256) {
        plan = makeQueryPlan(query, [], true);
        tokens = terms(query);
      }
      if(!tokens.length)return {rows:[],truncated:false,plan};
      const variants=[...new Set(tokens.flatMap(wordVariants))];if(variants.length<=512)tokens=variants;
      const json=JSON.stringify(plan);
      // Rank only row IDs and scores. Scores are nonnegative, so removing zeroes AFTER
      // the ordered window cannot displace a match. Materializing the bounded window
      // keeps SQLite from evaluating the scoring function in both WHERE and ORDER BY.
      const rows=this.db.prepare(`WITH ranked AS MATERIALIZED (
          SELECT m.rowid AS record_id,
            memory_search_relevance(m.content,m.topic,${conceptsSql('m')},?) AS search_relevance
          FROM memory_search_fts
          JOIN memory_search_docs d ON d.doc_id=memory_search_fts.rowid JOIN memories m USING(memory_id)
          WHERE memory_search_fts MATCH ? AND m.user_id=? AND ${filter.sql} AND ${webMemorySql(options.auth)} AND ${library.sql}
            AND m.status IN (${options.statuses.map(()=>'?').join(',')}) AND m.memory_type IN (${options.memoryTypes.map(()=>'?').join(',')})
          ORDER BY search_relevance DESC, memory_search_fts.rank, coalesce(m.updated_at,m.created_at) DESC,m.memory_id
          LIMIT ${CANDIDATE_LIMIT + 1}
        )
        SELECT m.*, traits.kind, traits.concepts_json, traits.strength, ranked.search_relevance
        FROM ranked JOIN memories m ON m.rowid=ranked.record_id
        LEFT JOIN memory_traits traits ON traits.user_id=m.user_id AND traits.memory_id=m.memory_id
        WHERE ranked.search_relevance>0`
      ).all(json,tokens.map(token=>'"'+encode(token)+'"').join(' OR '),userId,...filter.params,...library.params,...options.statuses,...options.memoryTypes);
      const expansion=this.entities?.expand(options.auth||{user_id:userId},query,scope,options);
      // Reuse the score during sorting. With no expansion a positive score can only
      // be an original match. Expanded rows still need a separate original-query check.
      const matches = new Map();
      for (const row of rows) {
        const kind = row.search_relevance === 1 ? 'raw_query'
          : plan.expanded ? originalMatchKind(query, { ...row, ...storedTraits(row) }) || 'alias'
          : 'original_terms';
        matches.set(row.memory_id, { row, kind, score: row.search_relevance });
      }
      for (const [id, match] of expansion?.matches || []) {
        if (matches.has(id) || !aliasSubjectMatches(query, match.explanation.matched_name, match.row)) continue;
        matches.set(id, { row: match.row, kind: 'alias', explanation: match.explanation, score: lexicalScore(query, match.row, plan) });
      }
      const ordered = [...matches.values()].sort((a, b) =>
        MATCH_PRIORITY[a.kind] - MATCH_PRIORITY[b.kind] || b.score - a.score
        || String(b.row.updated_at || b.row.created_at).localeCompare(String(a.row.updated_at || a.row.created_at))
        || a.row.memory_id.localeCompare(b.row.memory_id));
      return { plan, rows: ordered.slice(0, CANDIDATE_LIMIT).map(({ row, kind, explanation }) => ({
          ...row, _entity_match: { match_kind: kind, ...(explanation ? { alias: explanation } : {}) },
        })),
        truncated: ordered.length > CANDIDATE_LIMIT || expansion?.truncated === true,
        aliases:{expanded:!!expansion?.matches.size,truncated:expansion?.truncated===true,ambiguous:expansion?.ambiguous===true,ambiguity_complete:expansion?.ambiguity_complete!==false},dependency_token:expansion?.dependency_token||null};
    } catch(error) { if(transientSql(error))throw searchBusy();if(error?.errorCode==='ENTITY_PROOF_INVALID'||error?.errorCode?.startsWith('PROJECT_'))throw error;this.state='unavailable'; throw searchUnavailable(); }
  }
}
