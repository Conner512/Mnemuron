// Query-time relevance only: the lossless v3 token projection and stored memories stay intact.
export const MATCH_PRIORITY = Object.freeze({ raw_query: 0, original_terms: 1, alias: 2, semantic: 3 });
export const normalizeSearch = value => String(value ?? '').normalize('NFKC').toLowerCase();
// Exact concept identity across the graph, library facets, lexical filters and vector hydration. This only
// folds presentation differences; it never stems a keyword or treats an identifier prefix as an equal label.
export const normalizeConcept = value => normalizeSearch(value).replace(/\s+/gu,' ').trim();
export function searchTokens(value) {
  const text=normalizeSearch(value),tokens=new Set();
  for(const segment of text.split(/(\p{Script=Han}+)/u)) {
    if(/^\p{Script=Han}/u.test(segment)) {
      const chars=Array.from(segment);chars.forEach((char,i)=>{tokens.add(char);if(chars[i+1])tokens.add(char+chars[i+1]);});
    } else for(const word of segment.match(/[\p{L}\p{N}]+(?:[._:/-][\p{L}\p{N}]+)*/gu)||[]) {
      tokens.add(word);for(const part of word.split(':'))tokens.add(part);
    }
  }
  for(const symbol of text.match(/\p{S}/gu)||[])tokens.add(symbol);
  return [...tokens];
}
const stopWords=new Set(('a an the of to in on for and or is are was were be been being what which how please find search show me my about tell '
  +'do does did done we us our you your i it its this that these those there here where when who whom whose why with from by at as '
  +'can could should would will shall may might must has have had any some all get got give know need want let any other into onto over').split(' '));
// Light inflection folding for plain Latin words only; identifiers, versions and short names stay exact.
export function stemWord(word) {
  if(!/^[a-z]{4,}$/.test(word))return word;
  return word.replace(/(?<=[a-z]{3})(?:ing|ed)$/,'').replace(/(?<=[a-z]{3})(?<!s)(?:es|s)$/,'').replace(/(?<=[a-z]{3})e$/,'');
}
// Query-side inflection variants let the unchanged v3 token index find configured/configure/configuring.
export function wordVariants(word) {
  if(!/^[a-z]{4,}$/.test(word))return [word];
  const stem=stemWord(word);
  return [...new Set([word,...['','e','s','es','ed','ing'].map(suffix=>stem+suffix).filter(variant=>stemWord(variant)===stem)])];
}
const hanStopWords=new Set(['我','你','吗','呢','了','的','是']);
const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
export function queryGroups(value) {
  // Segment only the particle: never remove 的 from a noun such as 目的地.
  const particles=[...segmenter.segment(normalizeSearch(value))].map(part=>part.segment==='的'?' ':part.segment).join('');
  const text=particles.replace(/请帮我|帮我|帮忙|查一下|找一下|我想知道|告诉我|查询|搜索|查看|有关|关于|哪些|哪个|如何|怎么|是否/gu,' ');
  const groups=[];
  for(const segment of text.split(/(\p{Script=Han}+)/u)) {
    if(/^\p{Script=Han}/u.test(segment)) {
      if(hanStopWords.has(segment))continue;
      const chars=Array.from(segment);groups.push(Object.assign(chars.length===1?chars:[...new Set(chars.slice(1).map((c,i)=>chars[i]+c))],{source:segment}));
    } else for(const token of searchTokens(segment))if(!stopWords.has(token))groups.push([token]);
  }
  return groups;
}
export const queryTokens=value=>[...new Set(queryGroups(value).flat())];
const escaped=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
function termPattern(term) {
  const first=Array.from(term)[0],last=Array.from(term).at(-1);
  // Han/Latin adjacency is a word boundary; punctuation inside an identifier is not.
  const left=first&&!/\p{Script=Han}/u.test(first)&&/[\p{L}\p{N}]/u.test(first)?'(?<![\\p{L}\\p{N}_./-](?<![\\p{Script=Han}]))':'';
  // Use ASCII/other non-Han letters for identifiers; a sentence-final full stop is allowed.
  const right=last&&!/\p{Script=Han}/u.test(last)&&/[\p{L}\p{N}]/u.test(last)?'(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])':'';
  return new RegExp(left+escaped(term)+right,'gu');
}
export function containsTerm(text,term) {
  text=normalizeSearch(text);term=normalizeSearch(term).trim();
  if(!term)return false;
  // Token membership closes prefix collisions, including Unicode Latin identifiers.
  if(!/\p{Script=Han}/u.test(term)&&!/\s/u.test(term)&&/[\p{L}\p{N}]/u.test(term))return new Set(searchTokens(text)).has(term);
  return termPattern(term).test(text);
}
// ICU splits some compounds (定|时, 数据|库); rejoin single characters so every unit is a real word.
function hanWords(source) {
  const words=[];let single='';
  for(const {segment} of segmenter.segment(source)) {
    if(Array.from(segment).length===1){single+=segment;continue;}
    if(Array.from(single).length===1&&words.length)words[words.length-1]+=single;else if(single)words.push(single);
    single='';words.push(segment);
  }
  if(Array.from(single).length===1&&words.length)words[words.length-1]+=single;else if(single)words.push(single);
  return words;
}
// Scoring groups are derived once per query string, not once per candidate row.
const compiledQueries=new Map();
function compiledQuery(query) {
  let compiled=compiledQueries.get(query);
  if(compiled)return compiled;
  compiled=queryGroups(query).map(group=>{
    // A multi-character Han run may be several words in a different order than the memory text.
    // Word coverage applies only when every segment is a real multi-character word.
    const words=group.source&&group.length>1?hanWords(group.source):[];
    return {tokens:group,words:words.length>1?words:null};
  });
  if(compiledQueries.size>=64)compiledQueries.delete(compiledQueries.keys().next().value);
  compiledQueries.set(query,compiled);
  return compiled;
}
function literalScore(query,text,entities=[]) {
  if(containsTerm(text,query))return 1;
  // Known names (project/task names and aliases, declared aliases, entity names) are never
  // relaxed away: a query naming an object only matches records about that object.
  if(entities.some(term=>containsTerm(query,term)&&!containsTerm(text,term)))return 0;
  const groups=compiledQuery(query);
  if(!groups.length)return 0;
  const tokens=searchTokens(text),present=new Set(tokens),stems=new Set(tokens.map(stemWord));
  const coverage=groups.map(({tokens:group,words})=>{
    const pairs=group.filter(token=>present.has(token)||stems.has(stemWord(token))).length/group.length;
    // Reordered Han words count only when every word is present; otherwise keep the strict pair rule.
    return words&&words.every(word=>text.includes(word))?1:pairs;
  });
  // A shared Han character or one unrelated keyword cannot be rescued by recency/confidence:
  // short queries need every concept; longer natural-language queries need about two thirds
  // of their ordinary words (names were checked above).
  const matched=coverage.filter(value=>value>=2/3).length,required=groups.length<3?groups.length:Math.ceil(groups.length*2/3);
  if(matched<required)return 0;
  return coverage.reduce((a,b)=>a+b,0)/coverage.length*0.8;
}
export function aliasAnchorsMatch(plan,text) {return (plan?.anchors||[]).every(group=>group.some(term=>containsTerm(text,term)));}
// Semantic candidates must preserve the same named subjects as lexical candidates. Accepted
// alias groups can satisfy a subject by any equivalent name; graph-backed names use the separately
// validated authority_ids proof instead of requiring the alias to be repeated in every body.
export function querySubjectsMatch(plan,text) {
  if(!aliasAnchorsMatch(plan,text))return false;
  const query=plan?.queries?.[0]||'';
  return (plan?.required||[]).every(term=>!containsTerm(query,term)
    || plan.authority_terms?.includes(term)
    || plan.anchors?.some(group=>group.includes(term))
    || containsTerm(text,term));
}
// The searchable text of a memory: body, topic and, when it has any, its keywords (concepts). A memory without keywords
// keeps exactly the text earlier index versions stored.
export const conceptsText=memory=>memory.concepts_text ?? (Array.isArray(memory.concepts)?memory.concepts.join(' '):'');
export const memorySearchText=memory=>{const concepts=conceptsText(memory);return `${memory.content||''}\n${memory.topic||''}${concepts?`\n${concepts}`:''}`;};
export function lexicalScore(query,memory,plan) {
  const text=normalizeSearch(memorySearchText(memory));
  if(!aliasAnchorsMatch(plan,text))return 0;
  return Math.max(0,...(plan?.queries||[query]).map((q,i)=>literalScore(normalizeSearch(q).trim(),text,plan?.required||[])*(i?0.96:1)));
}

// Only explicit name equivalences, never generated synonym guesses or recursive expansion.
export function declaredAliases(value) {
  const text=normalizeSearch(value),groups=[];
  const han='[\\p{Script=Han}]{2,16}',latin='[a-z][a-z0-9._-]{1,47}';
  for(const re of [new RegExp(`(${han})\\s*\\(\\s*(${latin})\\s*\\)`,'gu'),new RegExp(`(${latin})\\s*\\(\\s*(${han})\\s*\\)`,'gu'),
    new RegExp(`(${han}|${latin})\\s*(?:又称|也叫|别名为|简称为|别名|简称|\\baka\\b|\\balso known as\\b)\\s*[:：]?\\s*(${han}|${latin})`,'gu')]) {
    for(const match of text.matchAll(re))if(match[1]!==match[2]&&groups.length<16)groups.push([match[1],match[2]]);
  }
  return groups;
}
export function makeQueryPlan(query,groups=[],sourceTruncated=false) {
  query=normalizeSearch(query).trim();
  if(sourceTruncated)return {queries:[query],anchors:[],expanded:false,ambiguous:false,source_truncated:true};
  const unique=[...new Map(groups.map(group=>{const terms=[...new Set(group.map(normalizeSearch).map(s=>s.trim()).filter(s=>s.length>=2&&s.length<=120))].sort();return [JSON.stringify(terms),terms];})).values()].filter(g=>g.length>1);
  const matches=new Map();
  for(const group of unique)for(const term of group)if(containsTerm(query,term)) {const bucket=matches.get(term)||[];bucket.push(group);matches.set(term,bucket);}
  let queries=[query],ambiguous=false;const anchors=[];
  for(const [term,candidates] of [...matches].sort((a,b)=>b[0].length-a[0].length)) {
    if(candidates.length!==1){ambiguous=true;continue;}
    const group=candidates[0];if(anchors.some(a=>a.includes(term)))continue;
    anchors.push(group);
    const expanded=[];for(const q of queries)for(const alternative of group)expanded.push(q.replace(termPattern(term),alternative));
    queries=[...new Set([...queries,...expanded])].slice(0,9);
  }
  return {queries,anchors,expanded:queries.length>1,ambiguous,source_truncated:sourceTruncated};
}

export function semanticPolicy(retrieval={},profile={}) {
  const distance=profile.distance||'Cosine',unit=profile.normalization==='l2',configured=retrieval.semantic_min_score;
  if(distance==='Cosine'||distance==='Dot'&&unit)return {distance,threshold:configured??0.55,direction:'minimum',bounded:true};
  if(distance==='Euclid'&&(unit||retrieval.semantic_max_distance!==undefined))return {distance,threshold:retrieval.semantic_max_distance??Math.sqrt(2-2*(configured??0.55)),direction:'maximum',bounded:false};
  if(distance==='Dot'&&configured!==undefined)return {distance,threshold:configured,direction:'minimum',bounded:false};
  return null; // There is no universal relevance cutoff for unnormalized dot/distance scores.
}
export function acceptsSemanticScore(score,policy) {
  if(!policy||typeof score!=='number'||!Number.isFinite(score))return false;
  if(policy.bounded&&(score< -1.000001||score>1.000001))return false;
  if(policy.direction==='maximum')return score>=0&&score<=policy.threshold;
  return score>=policy.threshold;
}

// Similarity hints have cosine-calibrated thresholds. Only return a comparable score when
// the configured metric has a known conversion; unnormalized Dot/Euclid need their own calibration.
export function comparableSemanticScore(score,{semantic_distance:distance,semantic_normalization:normalization}={}) {
  if(typeof score!=='number'||!Number.isFinite(score))return null;
  if(distance==='Cosine'||distance==='Dot'&&normalization==='l2')return score>=-1.000001&&score<=1.000001?Math.max(-1,Math.min(1,score)):null;
  if(distance==='Euclid'&&normalization==='l2'&&score>=0&&score<=2.000001)return Math.max(-1,Math.min(1,1-score*score/2));
  return null;
}

export function aliasSubjectMatches(query,name,memory){
  const rest=normalizeSearch(query).replace(termPattern(normalizeSearch(name)),' ').trim();
  return !queryGroups(rest).length||lexicalScore(rest,memory)>0;
}
