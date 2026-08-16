// ============================================================
// dsh-web-search-router - Multi-source web search provider for the DSH web seam
// Strategy:
//   1. In-memory cache: identical/near-identical queries reuse results within TTL
//   2. Batch merge: search requests arriving within a short window coalesce into one call,
//      merged into a compound query, then distributed by relevance
//   3. Fallback chain: Tavily -> Exa -> Bailian (auto-degrade on failure)
// Goal: minimize search API usage (Tavily/Exa ~1000 free calls/month each).
// ============================================================
const PROVIDER_ID = "router-search";
const DEFAULT_TAVILY_URL = "https://api.tavily.com/search";
const DEFAULT_API_KEY_ENV = "TAVILY_API_KEY";
const DEFAULT_EXA_URL = "https://api.exa.ai/search";
const DEFAULT_EXA_KEY_ENV = "EXA_API_KEY";
const DEFAULT_BAILIAN_BASE = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const DEFAULT_BAILIAN_MODEL = "qwen3.6-flash";
const DEFAULT_BAILIAN_KEY_ENV = "QWEN_TOKEN_PLAN_CN_API_KEY";
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000; // cache TTL: 30 minutes
const DEFAULT_CACHE_MAX = 50;                // cache max entries, evict oldest
const DEFAULT_BATCH_WINDOW_MS = 250;         // batch window: coalescing wait time
const DEFAULT_BATCH_MAX = 6;                 // max items per batch; overflow deferred to next window

export const name = "web-search-router";
export const inject = ["web"];
export const providerId = PROVIDER_ID;

function err(message, code, cause) {
  const e = new Error(message);
  e.code = code;
  if (cause !== void 0) e.cause = cause;
  return e;
}

function isAbortError(error) {
  return error instanceof DOMException && error.name === "AbortError";
}

// ---------- Source parsing required for the Bailian fallback (consistent with dsh-web-search-bailian) ----------
const URL_RE = /https?:\/\/[^\s"'<>（）()【】，。；;、]+/g;

function cleanUrl(u) {
  return u.replace(/[.,;:)\]}>]+$/u, "");
}

function titleNear(text, urlIdx, urlText) {
  void urlText;
  const start = Math.max(0, urlIdx - 120);
  const window = text.slice(start, urlIdx);
  const m = window.match(/(?:【(\d+)】|\[\d+\]|\b(?:标题|来源|链接名)\s*[:：]?)\s*([^【\[\]\n\r，。,;；]{2,80})/u);
  if (m && m[2] && m[2].trim().length >= 2) return m[2].trim();
  const fallback = window.replace(/^[\s【\[\]()（）：:，。；;、>|-]+/u, "").slice(-40).trim();
  return fallback.length >= 2 ? fallback : void 0;
}

function parseSourcesFromText(text) {
  const sources = [];
  const seen = new Set();
  const matches = [...text.matchAll(URL_RE)];
  for (const m of matches) {
    const url = cleanUrl(m[0]);
    let norm;
    try { norm = new URL(url).href.replace(/^https?:\/\//u, "").replace(/\/+$/u, ""); } catch { norm = url; }
    if (seen.has(norm) || norm.length < 6) continue;
    seen.add(norm);
    const title = titleNear(text, m.index, m[0]);
    const snippetStart = Math.max(0, m.index - 160);
    const snippet = text.slice(snippetStart, m.index).replace(/^[\s【\][0-9]*(?:标题|来源|链接)\s*[:：]*/u, "").trim().slice(-120);
    sources.push({
      url,
      ...title !== void 0 ? { title } : {},
      ...snippet.length >= 2 ? { snippet } : {}
    });
  }
  return sources;
}

// ---------- Query normalization: improve cache hit rate ----------
function cacheKey(query) {
  return String(query)
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

// ---------- Batch merging: compound query + result distribution ----------
const STOP_WORDS = new Set([
  "的", "了", "是", "在", "和", "与", "及", "或", "为", "这", "那", "有", "个", "吗", "呢", "吧", "啊",
  "the", "and", "or", "for", "with", "what", "how", "why", "when", "where", "is", "are", "was", "to", "of", "in", "on", "a", "an"
]);

/** Split a query into meaningful tokens (Chinese aggregated by character, English by word). */
function queryTokens(query) {
  const tokens = new Set();
  const lower = String(query).toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9]{2,}|[\u4e00-\u9fff]/gu)) {
    const t = m[0];
    if (!STOP_WORDS.has(t)) tokens.add(t);
  }
  return tokens;
}

/** Score a source's relevance to a query (number of token hits).
 *  Only title + url are scored: body snippets are full of generic words
 *  ("model/release/price") and would seriously mislead; the title and
 *  domain are the real topical signals. */
function scoreSource(source, tokens) {
  const hay = `${source.title ?? ""} ${source.url ?? ""}`.toLowerCase();
  let score = 0;
  for (const t of tokens) if (hay.includes(t)) score += 1;
  return score;
}

/**
 * Distribute the sources returned by the merged query among the requests:
 * each source goes to the request with the highest relevance; make sure
 * every request gets at least a few sources.
 * Returns { results, needsRefetch }: needsRefetch lists the request indices
 * whose results are completely unrelated (relevance 0) to their own topic
 * and therefore need a separate refetch.
 */
function distributeSources(sources, batch) {
  const perQuery = batch.map(() => []);
  const tokensList = batch.map((b) => queryTokens(b.query));
  for (const source of sources) {
    let best = 0;
    let bestScore = 0;
    for (let i = 0; i < batch.length; i += 1) {
      const s = scoreSource(source, tokensList[i]);
      if (s > bestScore) { bestScore = s; best = i; }
    }
    perQuery[best].push(source);
  }
  // Fallback: requests with all-zero relevance get extra generic sources to avoid empty results
  const overflow = [];
  for (let i = 0; i < perQuery.length; i += 1) {
    if (perQuery[i].length === 0) {
      for (const source of sources) {
        if (!perQuery[i].includes(source) && !overflow.includes(source)) overflow.push(source);
        if (perQuery[i].length >= 3) break;
      }
      perQuery[i] = perQuery[i].concat(overflow.splice(0, Math.max(0, 3 - perQuery[i].length)));
    }
  }
  const results = perQuery.map((list) => ({ sources: list, truncated: false }));
  // Determine which requests received irrelevant content (need a refetch)
  const needsRefetch = [];
  for (let i = 0; i < batch.length; i += 1) {
    const relevant = results[i].sources.some((s) => scoreSource(s, tokensList[i]) > 0);
    if (!relevant) needsRefetch.push(i);
  }
  return { results, needsRefetch };
}

// ---------- Composite provider ----------
class TavilyFirstSearchProvider {
  id = PROVIDER_ID;

  constructor(resolveOptions, record) {
    this.resolveOptions = resolveOptions;
    this.record = record;
    this.cache = new Map(); // key: normalized query -> { result, ts, from }
    this.batch = [];        // pending merge queue: { query, maxResults, resolve, reject, tokens }
    this.batchTimer = void 0;
    this.turn = 0;          // weighted round-robin counter: Exa:Tavily = 2:1
  }

  /** Pick the primary search source by weighted round-robin: cycle [exa, exa, tavily] -> Exa:Tavily = 2:1. */
  nextPrimary() {
    const sequence = ["exa", "exa", "tavily"];
    const primary = sequence[this.turn % sequence.length];
    this.turn += 1;
    return primary;
  }

  /** Return the other search source (for fallback). */
  otherPrimary(primary) {
    return primary === "tavily" ? "exa" : "tavily";
  }

  /** Run a single-source search by name (tavily/exa). */
  async searchBySource(o, name, query, maxResults, signal, key) {
    if (name === "exa") return this.searchExa(o, query, maxResults, signal, key);
    return this.searchTavily(o, query, maxResults, signal, key);
  }

  /** Resolve the API key by source name (tavily/exa). */
  async keyBySource(o, name, signal) {
    if (name === "exa") return this.exaKey(o, signal);
    return this.tavilyKey(o, signal);
  }

  available() {
    const o = this.resolveOptions();
    return ((o.tavilyKey?.length ?? 0) > 0 || (o.apiKey?.[0]?.length ?? 0) > 0 || o.resolveApiKey !== void 0) &&
      typeof URL !== "undefined" && URL.canParse(o.tavilyUrl);
  }

  // ---------- Cache read/write ----------
  cacheGet(o, query) {
    if (!o.cacheTtlMs || o.cacheTtlMs <= 0) return void 0;
    const key = cacheKey(query);
    const hit = this.cache.get(key);
    if (hit === void 0) return void 0;
    if (Date.now() - hit.ts > o.cacheTtlMs) {
      this.cache.delete(key);
      return void 0;
    }
    return { key, entry: hit };
  }

  cacheSet(o, query, result, from) {
    if (!o.cacheTtlMs || o.cacheTtlMs <= 0) return;
    const key = cacheKey(query);
    this.cache.set(key, { result, ts: Date.now(), from });
    while (this.cache.size > o.cacheMax) {
      const oldest = this.cache.keys().next().value;
      if (oldest === void 0) break;
      this.cache.delete(oldest);
    }
  }

  async search(request, signal) {
    const o = this.resolveOptions();
    const query = String(request.query ?? "").trim();
    if (query.length === 0) throw err("query must be a non-empty string", "WEB_PROVIDER_ERROR");

    // ---- 0) Return directly on cache hit ----
    const cached = this.cacheGet(o, query);
    if (cached !== void 0) {
      this.record?.({ provider: cached.entry.from, cached: true, query });
      return cached.entry.result;
    }

    // ---- 1) Join the merge queue: collect queries, run them together when the window ends ----
    return new Promise((resolve, reject) => {
      const item = {
        query,
        maxResults: request.maxResults ?? 8,
        tokens: queryTokens(query),
        resolve,
        reject,
        signal
      };
      this.batch.push(item);
      if (this.batchTimer === void 0) {
        this.batchTimer = setTimeout(() => { this.batchTimer = void 0; void this.flush(o); }, o.batchWindowMs);
      }
    });
  }

  /** Window end: merge queue -> single Tavily call -> Bailian fallback on failure -> distribute results. */
  async flush(o) {
    if (this.batch.length === 0) return;
    const batch = this.batch.splice(0, this.batch.length);
    // Split into batches: the part beyond batchMax is deferred to the next window (immediately requeued)
    const head = batch.slice(0, o.batchMax);
    const rest = batch.slice(o.batchMax);
    if (rest.length > 0) {
      this.batch.push(...rest);
      this.batchTimer = setTimeout(() => { this.batchTimer = void 0; void this.flush(o); }, o.batchWindowMs);
    }
    void this.executeBatch(o, head);
  }

  async executeBatch(o, batch) {
    // Single query: take the normal path (Tavily -> Bailian), no merge overhead
    if (batch.length === 1) {
      const item = batch[0];
      try {
        const result = await this.searchOne(o, item.query, item.maxResults, item.signal);
        this.cacheSet(o, item.query, result, result._from ?? "tavily");
        item.resolve({ ...result, _from: void 0 });
      } catch (error) {
        if (error?.code === "WEB_ABORTED" || isAbortError(error)) item.reject(err("Search aborted", "WEB_ABORTED", error));
        else item.reject(error);
      }
      return;
    }

    // Multiple queries: merge into a compound query, pick the primary by rotation (Tavily/Exa)
    const mergedQuery = batch.map((b, i) => `${i + 1}. ${b.query}`).join(" | ");
    const mergedMaxResults = Math.min(20, Math.max(10, batch.length * 5));
    const primary = this.nextPrimary();
    const secondary = this.otherPrimary(primary);
    this.record?.({ provider: primary, merged: true, queries: batch.map((b) => b.query), mergedQuery });
    try {
      const pKey = await this.keyBySource(o, primary);
      const merged = await this.searchBySource(o, primary, mergedQuery, mergedMaxResults, void 0, pKey);
      const { results, needsRefetch } = distributeSources(merged.sources, batch);
      // Requests already satisfied return directly
      batch.forEach((item, i) => {
        if (needsRefetch.includes(i)) return;
        this.cacheSet(o, item.query, results[i], primary);
        item.resolve(results[i]);
      });
      // Leftover requests: merged results unrelated to their topic -> refetch individually
      // Refetch count never exceeds the calls saved by merging (batch.length - 1),
      // so this is never more expensive than searching everything separately
      const maxRefetch = Math.max(0, batch.length - 1);
      const toRefetch = needsRefetch.slice(0, maxRefetch);
      const giveUp = needsRefetch.slice(maxRefetch);
      for (const i of toRefetch) {
        const item = batch[i];
        try {
          this.record?.({ refetch: true, query: item.query });
          const r = await this.searchOne(o, item.query, item.maxResults, item.signal);
          this.cacheSet(o, item.query, r, r._from ?? primary);
          item.resolve({ ...r, _from: void 0 });
        } catch (error) {
          if (error?.code === "WEB_ABORTED" || isAbortError(error)) item.reject(err("Search aborted", "WEB_ABORTED", error));
          else item.reject(error);
        }
      }
      // Over the refetch budget: fall back to the merged result (at least non-empty)
      for (const i of giveUp) {
        const item = batch[i];
        this.cacheSet(o, item.query, results[i], primary);
        item.resolve(results[i]);
      }
    } catch (primaryError) {
      // ---- Primary source failed -> fall back to the other search source (one merged call) ----
      this.record?.({ fallback: secondary, from: primary, merged: true, [`${primary}Error`]: String(primaryError) });
      try {
        const secKey = await this.keyBySource(o, secondary);
        const merged = await this.searchBySource(o, secondary, mergedQuery, mergedMaxResults, void 0, secKey);
        const { results, needsRefetch } = distributeSources(merged.sources, batch);
        batch.forEach((item, i) => {
          if (needsRefetch.includes(i)) {
            this.record?.({ refetch: true, query: item.query, from: secondary });
          }
          this.cacheSet(o, item.query, results[i], secondary);
          item.resolve(results[i]);
        });
      } catch (secondaryError) {
        // ---- Both search sources failed -> fall back to Bailian (also one merged call) ----
        this.record?.({ fallback: "bailian", from: secondary, merged: true, [`${secondary}Error`]: String(secondaryError) });
        try {
          const bailianKey = await this.bailianKey(o);
          const merged = await this.searchBailian(o, mergedQuery, mergedMaxResults, void 0, bailianKey);
          const { results, needsRefetch } = distributeSources(merged.sources, batch);
          batch.forEach((item, i) => {
            if (needsRefetch.includes(i)) {
              this.record?.({ refetch: true, query: item.query, from: "bailian" });
            }
            this.cacheSet(o, item.query, results[i], "bailian");
            item.resolve(results[i]);
          });
        } catch (bailianError) {
          const message = `Both ${primary} and ${secondary} searches failed and the Bailian fallback also failed: ${String(primaryError)} / ${String(secondaryError)} / ${String(bailianError)}`;
          batch.forEach((item) => item.reject(err(message, "WEB_PROVIDER_ERROR", { [primary]: primaryError, [secondary]: secondaryError, bailian: bailianError })));
        }
      }
    }
  }

  /** Single-query path: pick the primary by rotation (Tavily/Exa) -> fall back to the other on failure -> then to Bailian. */
  async searchOne(o, query, maxResults, signal) {
    const primary = this.nextPrimary();
    const secondary = this.otherPrimary(primary);
    try {
      const key = await this.keyBySource(o, primary, signal);
      if (signal?.aborted) throw err("Search aborted", "WEB_ABORTED");
      const result = await this.searchBySource(o, primary, query, maxResults, signal, key);
      result._from = primary;
      return result;
    } catch (primaryError) {
      if (signal?.aborted === true || isAbortError(primaryError) || primaryError?.code === "WEB_ABORTED") {
        throw err("Search aborted", "WEB_ABORTED", primaryError);
      }
      // ---- Primary source failed -> fall back to the other search source ----
      try {
        this.record?.({ fallback: secondary, from: primary, [`${primary}Error`]: String(primaryError) });
        const secKey = await this.keyBySource(o, secondary, signal);
        if (signal?.aborted) throw err("Search aborted", "WEB_ABORTED");
        const result = await this.searchBySource(o, secondary, query, maxResults, signal, secKey);
        result._from = secondary;
        return result;
      } catch (secondaryError) {
        if (signal?.aborted === true || isAbortError(secondaryError) || secondaryError?.code === "WEB_ABORTED") {
          throw err("Search aborted", "WEB_ABORTED", secondaryError);
        }
        // ---- Both search sources failed -> fall back to Bailian ----
        this.record?.({ fallback: "bailian", from: secondary, [`${secondary}Error`]: String(secondaryError) });
        const bailianKey = await this.bailianKey(o, signal);
        if (signal?.aborted) throw err("Search aborted", "WEB_ABORTED");
        const result = await this.searchBailian(o, query, maxResults, signal, bailianKey);
        result._from = "bailian";
        return result;
      }
    }
  }

  // ---- Exa implementation (semantic/neural search) ----
  async searchExa(o, query, maxResults, signal, key) {
    const body = {
      query,
      numResults: maxResults ?? 8,
      text: { maxCharacters: 500 }
    };
    this.record?.({ provider: "exa", endpoint: o.exaUrl, body });
    let response;
    try {
      response = await fetch(o.exaUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "deepseek-harness-exa-search/0.1.0"
        },
        body: JSON.stringify(body),
        ...signal !== void 0 ? { signal } : {}
      });
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("Search aborted", "WEB_ABORTED", error);
      throw err(`Exa request failed: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    if (!response.ok) {
      let message = `Exa API error (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? message;
      } catch { /* keep the default */ }
      throw err(message, "WEB_PROVIDER_ERROR");
    }
    let json;
    try {
      json = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("Search aborted", "WEB_ABORTED", error);
      throw err(`Exa returned an unparseable response: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    const sources = Array.isArray(json.results) ? json.results
      .filter((r) => r && typeof r.url === "string" && r.url.startsWith("http"))
      .map((r) => ({
        url: r.url,
        ...r.title != null && String(r.title).length > 0 ? { title: String(r.title) } : {},
        ...r.text != null && String(r.text).length > 0 ? { snippet: String(r.text).slice(0, 500) } : {},
        ...r.publishedDate != null && String(r.publishedDate).length > 0 ? { publishedAt: String(r.publishedDate).slice(0, 10) } : {}
      })) : [];
    if (sources.length === 0) {
      throw err("Exa returned no search results", "WEB_PROVIDER_ERROR");
    }
    return { sources, truncated: false };
  }

  // ---- Tavily implementation ----
  async searchTavily(o, query, maxResults, signal, key) {
    const body = {
      query,
      max_results: maxResults,
      include_answer: true,
      search_depth: "basic"
    };
    this.record?.({ provider: "tavily", endpoint: o.tavilyUrl, body });
    let response;
    try {
      response = await fetch(o.tavilyUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "deepseek-harness-tavily-search/0.1.0"
        },
        body: JSON.stringify(body),
        ...signal !== void 0 ? { signal } : {}
      });
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("Search aborted", "WEB_ABORTED", error);
      throw err(`Tavily request failed: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    if (!response.ok) {
      let message = `Tavily API error (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? message;
      } catch { /* keep the default */ }
      throw err(message, "WEB_PROVIDER_ERROR");
    }
    let json;
    try {
      json = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("Search aborted", "WEB_ABORTED", error);
      throw err(`Tavily returned an unparseable response: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    const sources = Array.isArray(json.results) ? json.results
      .filter((r) => r && typeof r.url === "string" && r.url.startsWith("http"))
      .map((r) => ({
        url: r.url,
        ...r.title != null && String(r.title).length > 0 ? { title: String(r.title) } : {},
        ...r.content != null && String(r.content).length > 0 ? { snippet: String(r.content).slice(0, 500) } : {},
        ...r.published_date != null && String(r.published_date).length > 0 ? { publishedAt: String(r.published_date) } : {}
      })) : [];
    if (sources.length === 0) {
      throw err("Tavily returned no search results", "WEB_PROVIDER_ERROR");
    }
    return {
      sources,
      truncated: false,
      ...json.answer != null && String(json.answer).length > 0 ? { content: String(json.answer) } : {}
    };
  }

  // ---- Bailian fallback implementation (chat mode + enable_search) ----
  async searchBailian(o, query, maxResults, signal, key) {
    const endpoint = `${o.bailianBase}/chat/completions`;
    const body = {
      model: o.bailianModel,
      messages: [{ role: "user", content: `Perform a web search for the query: ${query}. After searching, list every cited source as a full https:// URL (one per line).` }],
      enable_search: true,
      max_tokens: o.maxTokens,
      temperature: 0.3
    };
    void maxResults;
    this.record?.({ provider: "bailian", endpoint, body });
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": "deepseek-harness-bailian-search/0.1.0"
        },
        body: JSON.stringify(body),
        ...signal !== void 0 ? { signal } : {}
      });
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("Search aborted", "WEB_ABORTED", error);
      throw err(`Bailian search request failed: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    if (!response.ok) {
      let message = `Bailian API error (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? message;
      } catch { /* keep the default */ }
      throw err(message, "WEB_PROVIDER_ERROR");
    }
    let json;
    try {
      json = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("Search aborted", "WEB_ABORTED", error);
      throw err(`Bailian returned an unparseable response: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    const text = json?.choices?.[0]?.message?.content ?? "";
    if (typeof text !== "string" || text.length === 0) {
      throw err("Bailian returned no usable search result text (web search may not have been triggered)", "WEB_PROVIDER_ERROR");
    }
    let sources = parseSourcesFromText(text).filter(
      (s) => s.url.length > 12 && !s.url.endsWith("`") && !s.url.includes("`")
    );
    const citations = json?.choices?.[0]?.message?.citations;
    if (Array.isArray(citations) && citations.length > 0) {
      const seen = new Set();
      sources = citations
        .filter((c) => c && typeof c.url === "string" && c.url.startsWith("http") && c.url.length > 12)
        .filter((c) => { const k = c.url; if (seen.has(k)) return false; seen.add(k); return true; })
        .map((c) => ({
          url: c.url,
          ...c.title != null && String(c.title).length > 0 ? { title: String(c.title) } : {},
          ...c.content != null && String(c.content).length > 0 ? { snippet: String(c.content).slice(0, 500) } : {}
        }));
    }
    if (sources.length === 0) {
      throw err(`Bailian returned no parseable citation links (snippet: ${text.slice(0, 240).replace(/\s+/gu, " ")})`, "WEB_PROVIDER_ERROR");
    }
    return { sources, truncated: false };
  }

  async tavilyKey(o, signal) {
    if (signal?.aborted) throw err("Search aborted", "WEB_ABORTED");
    if (typeof o.resolveApiKey === "function") {
      const v = await o.resolveApiKey("tavily");
      if (v?.length > 0) return v;
    }
    throw err(`Tavily search is missing an API key "${o.apiKeyEnv}": provide it via an environment variable, a credentials service, or the apiKey config`, "WEB_PROVIDER_CREDENTIAL_MISSING");
  }

  async exaKey(o, signal) {
    if (signal?.aborted) throw err("Search aborted", "WEB_ABORTED");
    if (typeof o.resolveApiKey === "function") {
      const v = await o.resolveApiKey("exa");
      if (v?.length > 0) return v;
    }
    throw err(`Exa search is missing an API key "${o.exaKeyEnv}": provide it via an environment variable, a credentials service, or the apiKey config`, "WEB_PROVIDER_CREDENTIAL_MISSING");
  }

  async bailianKey(o, signal) {
    if (signal?.aborted) throw err("Search aborted", "WEB_ABORTED");
    if (typeof o.resolveApiKey === "function") {
      const v = await o.resolveApiKey("bailian");
      if (v?.length > 0) return v;
    }
    throw err(`Bailian search is missing an API key "${o.bailianKeyEnv}": provide it via an environment variable, a credentials service, or the apiKey config`, "WEB_PROVIDER_CREDENTIAL_MISSING");
  }
}

function apply(ctx, config = {}) {
  const snapshot = () => ({
    tavilyUrl: config.tavilyUrl ?? DEFAULT_TAVILY_URL,
    apiKeyEnv: config.apiKeyEnv ?? DEFAULT_API_KEY_ENV,
    exaUrl: config.exaUrl ?? DEFAULT_EXA_URL,
    exaKeyEnv: config.exaKeyEnv ?? DEFAULT_EXA_KEY_ENV,
    bailianBase: config.bailianBase ?? DEFAULT_BAILIAN_BASE,
    bailianModel: config.bailianModel ?? DEFAULT_BAILIAN_MODEL,
    bailianKeyEnv: config.bailianKeyEnv ?? DEFAULT_BAILIAN_KEY_ENV,
    maxTokens: config.maxTokens ?? 1024,
    cacheTtlMs: config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
    cacheMax: config.cacheMax ?? DEFAULT_CACHE_MAX,
    batchWindowMs: config.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS,
    batchMax: config.batchMax ?? DEFAULT_BATCH_MAX,
    resolveApiKey: async (which) => {
      const envName = which === "bailian"
        ? (config.bailianKeyEnv ?? DEFAULT_BAILIAN_KEY_ENV)
        : which === "exa"
          ? (config.exaKeyEnv ?? DEFAULT_EXA_KEY_ENV)
          : (config.apiKeyEnv ?? DEFAULT_API_KEY_ENV);
      const creds = ctx.get("credentials");
      if (creds !== void 0 && typeof creds.resolve === "function") {
        try {
          const resolved = await creds.resolve(envName);
          if (resolved?.value?.length > 0) return resolved.value;
        } catch { /* ignore, continue degrading */ }
      }
      const env = process.env[envName];
      if (env?.length > 0) return env;
      return void 0;
    }
  });
  const provider = new TavilyFirstSearchProvider(snapshot, (req) => {
    ctx.get("agents")?.currentInitiator()?.session?.append?.("web/deepseek-search-llm-request", req);
  });
  const dispose = ctx.web.registerSearchProvider(provider);
  return dispose;
}

export { PROVIDER_ID, TavilyFirstSearchProvider, apply };