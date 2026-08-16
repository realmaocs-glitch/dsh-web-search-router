// ============================================================
// dsh-web-search-tavily —— DSH web seam 的 Tavily 搜索 provider
// 策略：
//   1. 内存缓存：相同/相近查询在 TTL 内直接复用，不重复调 API
//   2. 批量合并：短窗口内到达的多个搜索请求攒成一次调用，
//      合并为一个复合查询 → 单次请求 → 结果按相关度分流
//   3. 降级链：Tavily → Exa → 百炼（任一失败自动降级下一级）
// 目的：最大限度减少搜索 API 调用次数（Tavily/Exa 月度各约 1000 次）。
// ============================================================
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const PROVIDER_ID = "tavily-search";
const DEFAULT_TAVILY_URL = "https://api.tavily.com/search";
const DEFAULT_API_KEY_ENV = "TAVILY_API_KEY";
const DEFAULT_EXA_URL = "https://api.exa.ai/search";
const DEFAULT_EXA_KEY_ENV = "EXA_API_KEY";
const DEFAULT_BAILIAN_BASE = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const DEFAULT_BAILIAN_MODEL = "qwen3.6-flash";
const DEFAULT_BAILIAN_KEY_ENV = "QWEN_TOKEN_PLAN_CN_API_KEY";
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000; // 缓存有效期：30 分钟
const DEFAULT_CACHE_MAX = 50;                // 缓存条目上限，超出淘汰最旧
const DEFAULT_BATCH_WINDOW_MS = 250;         // 合并窗口：攒查询的等待时间
const DEFAULT_BATCH_MAX = 6;                 // 单批最多合并条数，超出部分延后到下批
const DEFAULT_DAILY_LIMIT = 200;             // 每日真实 API 调用上限（全局，含所有会话/子代理）
const DEFAULT_WEEKLY_LIMIT = 800;            // 每周真实 API 调用上限（全局）
const USAGE_FILE = "web-search-router-usage.json"; // 用量计数文件（存于 ~/.dsh/）

export const name = "web-search-tavily";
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

// ---------- 百炼降级所需的来源解析（与 dsh-web-search-bailian 一致）----------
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

// ---------- 查询归一化：提高缓存命中率 ----------
function cacheKey(query) {
  return String(query)
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

// ---------- 批量合并：复合查询 + 结果分流 ----------
const STOP_WORDS = new Set([
  "的", "了", "是", "在", "和", "与", "及", "或", "为", "这", "那", "有", "个", "吗", "呢", "吧", "啊",
  "the", "and", "or", "for", "with", "what", "how", "why", "when", "where", "is", "are", "was", "to", "of", "in", "on", "a", "an"
]);

/** 把查询切分为有意义的 token（中文按字聚合、英文按词）。 */
function queryTokens(query) {
  const tokens = new Set();
  const lower = String(query).toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9]{2,}|[\u4e00-\u9fff]/gu)) {
    const t = m[0];
    if (!STOP_WORDS.has(t)) tokens.add(t);
  }
  return tokens;
}

/** 计算一个来源与一个查询的相关度（token 命中数）。
 *  只对 title + url 打分：正文 snippet 泛词多（"模型/发布/价格"），
 *  会严重误判；标题和域名才是主题判别信号。 */
function scoreSource(source, tokens) {
  const hay = `${source.title ?? ""} ${source.url ?? ""}`.toLowerCase();
  let score = 0;
  for (const t of tokens) if (hay.includes(t)) score += 1;
  return score;
}

/**
 * 把合并查询返回的来源分发给各个请求：
 * 每个来源归入相关度最高的请求；保证每个请求至少拿到若干来源。
 * 返回 { results, needsRefetch }：needsRefetch 为结果与自身主题
 * 完全无关（相关度 0）的请求下标，需要单独补搜。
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
  // 兜底：相关度全 0 的请求，补充分配通用来源，避免空结果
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
  // 判断哪些请求拿到的是无关内容（需要补搜）
  const needsRefetch = [];
  for (let i = 0; i < batch.length; i += 1) {
    const relevant = results[i].sources.some((s) => scoreSource(s, tokensList[i]) > 0);
    if (!relevant) needsRefetch.push(i);
  }
  return { results, needsRefetch };
}

// ---------- 复合 provider ----------
class TavilyFirstSearchProvider {
  id = PROVIDER_ID;

  constructor(resolveOptions, record) {
    this.resolveOptions = resolveOptions;
    this.record = record;
    this.cache = new Map(); // key: 归一化查询 → { result, ts, from }
    this.batch = [];        // 待合并队列: { query, maxResults, resolve, reject, tokens }
    this.batchTimer = void 0;
    this.turn = 0;          // 权重轮询计数器：Exa:Tavily = 2:1
    this.usage = void 0;    // 用量计数缓存（惰性加载）
  }

  // ---------- 用量护栏（全局：跨所有会话/子代理，持久化到 ~/.dsh/）----------
  usagePath() {
    const home = process.env.DSH_HOME || process.env.USERPROFILE || ".";
    return `${home.replace(/[\\/]+$/u, "")}\\.dsh\\${USAGE_FILE}`;
  }

  readUsage() {
    try {
      const fs = require("node:fs");
      if (fs.existsSync(this.usagePath())) {
        return JSON.parse(fs.readFileSync(this.usagePath(), "utf8"));
      }
    } catch { /* 读取失败则重置 */ }
    return { day: "", dayCount: 0, week: "", weekCount: 0 };
  }

  writeUsage(u) {
    try {
      const fs = require("node:fs");
      const dir = this.usagePath().replace(/[\\/][^\\/]+$/u, "");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.usagePath(), JSON.stringify(u), "utf8");
    } catch { /* 写入失败不阻塞搜索 */ }
  }

  /**
   * 用量护栏：检查并记录一次真实 API 调用。
   * 计数按自然日 + 自然周（周一为周起始）滚动；超过 dailyLimit/weeklyLimit 抛错。
   * @returns {void} 通过；超限抛 WEB_PROVIDER_QUOTA_EXHAUSTED
   */
  checkUsage(o) {
    const dailyLimit = o.dailyLimit ?? DEFAULT_DAILY_LIMIT;
    const weeklyLimit = o.weeklyLimit ?? DEFAULT_WEEKLY_LIMIT;
    if (dailyLimit <= 0 && weeklyLimit <= 0) return; // 0 = 不限
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const monday = new Date(now);
    const dow = (monday.getDay() + 6) % 7; // Mon=0
    monday.setDate(monday.getDate() - dow);
    const week = monday.toISOString().slice(0, 10);
    const u = this.usage ?? this.readUsage();
    if (u.day !== day) { u.day = day; u.dayCount = 0; }
    if (u.week !== week) { u.week = week; u.weekCount = 0; }
    if (dailyLimit > 0 && u.dayCount >= dailyLimit) {
      throw err(`今日联网搜索已达上限（${u.dayCount}/${dailyLimit} 次），将于明天 0 点重置。请稍后再试或提高 web-search-router 的 dailyLimit 配置。`, "WEB_PROVIDER_QUOTA_EXHAUSTED");
    }
    if (weeklyLimit > 0 && u.weekCount >= weeklyLimit) {
      throw err(`本周联网搜索已达上限（${u.weekCount}/${weeklyLimit} 次），将于下周一重置。请稍后再试或提高 weeklyLimit 配置。`, "WEB_PROVIDER_QUOTA_EXHAUSTED");
    }
    u.dayCount += 1;
    u.weekCount += 1;
    this.usage = u;
    this.writeUsage(u);
  }

  /** 权重轮询选择主搜索源：序列 [exa, exa, tavily] 循环 → Exa:Tavily = 2:1。 */
  nextPrimary() {
    const sequence = ["exa", "exa", "tavily"];
    const primary = sequence[this.turn % sequence.length];
    this.turn += 1;
    return primary;
  }

  /** 返回另一个搜索源（降级用）。 */
  otherPrimary(primary) {
    return primary === "tavily" ? "exa" : "tavily";
  }

  /** 按名称执行单源搜索（tavily/exa）。 */
  async searchBySource(o, name, query, maxResults, signal, key) {
    if (name === "exa") return this.searchExa(o, query, maxResults, signal, key);
    return this.searchTavily(o, query, maxResults, signal, key);
  }

  /** 按名称解析 key（tavily/exa）。 */
  async keyBySource(o, name, signal) {
    if (name === "exa") return this.exaKey(o, signal);
    return this.tavilyKey(o, signal);
  }

  available() {
    const o = this.resolveOptions();
    return ((o.tavilyKey?.length ?? 0) > 0 || (o.apiKey?.[0]?.length ?? 0) > 0 || o.resolveApiKey !== void 0) &&
      typeof URL !== "undefined" && URL.canParse(o.tavilyUrl);
  }

  // ---------- 缓存读写 ----------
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

    // ---- 0) 缓存命中直接返回 ----
    const cached = this.cacheGet(o, query);
    if (cached !== void 0) {
      this.record?.({ provider: cached.entry.from, cached: true, query });
      return cached.entry.result;
    }

    // ---- 1) 入合并队列：攒一批查询，窗口结束统一执行 ----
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

  /** 窗口结束：合并队列 → 单次 Tavily → 失败降级百炼 → 分流返回。 */
  async flush(o) {
    if (this.batch.length === 0) return;
    const batch = this.batch.splice(0, this.batch.length);
    // 分批：超过 batchMax 的部分延后到下一轮窗口（立刻重新排队）
    const head = batch.slice(0, o.batchMax);
    const rest = batch.slice(o.batchMax);
    if (rest.length > 0) {
      this.batch.push(...rest);
      this.batchTimer = setTimeout(() => { this.batchTimer = void 0; void this.flush(o); }, o.batchWindowMs);
    }
    void this.executeBatch(o, head);
  }

  async executeBatch(o, batch) {
    // 单一查询：走常规路径（Tavily → 百炼），无合并开销
    if (batch.length === 1) {
      const item = batch[0];
      try {
        const result = await this.searchOne(o, item.query, item.maxResults, item.signal);
        this.cacheSet(o, item.query, result, result._from ?? "tavily");
        item.resolve({ ...result, _from: void 0 });
      } catch (error) {
        if (error?.code === "WEB_ABORTED" || isAbortError(error)) item.reject(err("搜索已取消", "WEB_ABORTED", error));
        else item.reject(error);
      }
      return;
    }

    // 多查询：合并成复合查询，轮流选主源（Tavily/Exa）
    const mergedQuery = batch.map((b, i) => `${i + 1}. ${b.query}`).join(" | ");
    const mergedMaxResults = Math.min(20, Math.max(10, batch.length * 5));
    const primary = this.nextPrimary();
    const secondary = this.otherPrimary(primary);
    this.record?.({ provider: primary, merged: true, queries: batch.map((b) => b.query), mergedQuery });
    try {
      this.checkUsage(o); // 合并批算一次真实调用（整批共享一次 API 调用）
      const pKey = await this.keyBySource(o, primary);
      const merged = await this.searchBySource(o, primary, mergedQuery, mergedMaxResults, void 0, pKey);
      const { results, needsRefetch } = distributeSources(merged.sources, batch);
      // 已满足的请求直接返回
      batch.forEach((item, i) => {
        if (needsRefetch.includes(i)) return;
        this.cacheSet(o, item.query, results[i], primary);
        item.resolve(results[i]);
      });
      // 落单请求：合并结果与自身主题无关 → 单独补搜
      // 补搜数不超过合并省下的次数（batch.length - 1），保证绝不比全分开更费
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
          if (error?.code === "WEB_ABORTED" || isAbortError(error)) item.reject(err("搜索已取消", "WEB_ABORTED", error));
          else item.reject(error);
        }
      }
      // 超出补搜预算的：退回合并兜底结果（至少非空）
      for (const i of giveUp) {
        const item = batch[i];
        this.cacheSet(o, item.query, results[i], primary);
        item.resolve(results[i]);
      }
    } catch (primaryError) {
      // ---- 主源失败 → 降级另一个搜索源（合并一次）----
      this.record?.({ fallback: secondary, from: primary, merged: true, [`${primary}Error`]: String(primaryError) });
      try {
        this.checkUsage(o); // 降级合并也是一次真实调用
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
        // ---- 两个搜索源都失败 → 降级百炼（同样合并一次）----
        this.record?.({ fallback: "bailian", from: secondary, merged: true, [`${secondary}Error`]: String(secondaryError) });
        try {
          this.checkUsage(o); // 百炼兜底也算一次真实调用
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
          const message = `${primary} 与 ${secondary} 搜索均失败且百炼降级也失败: ${String(primaryError)} / ${String(secondaryError)} / ${String(bailianError)}`;
          batch.forEach((item) => item.reject(err(message, "WEB_PROVIDER_ERROR", { [primary]: primaryError, [secondary]: secondaryError, bailian: bailianError })));
        }
      }
    }
  }

  /** 单查询路径：轮流选主源（Tavily/Exa）→ 失败降级另一个 → 再失败降级百炼。 */
  async searchOne(o, query, maxResults, signal) {
    // 用量护栏：每次真实 API 调用前检查并计数（全局，跨会话/子代理）
    this.checkUsage(o);
    const primary = this.nextPrimary();
    const secondary = this.otherPrimary(primary);
    try {
      const key = await this.keyBySource(o, primary, signal);
      if (signal?.aborted) throw err("搜索已取消", "WEB_ABORTED");
      const result = await this.searchBySource(o, primary, query, maxResults, signal, key);
      result._from = primary;
      return result;
    } catch (primaryError) {
      if (signal?.aborted === true || isAbortError(primaryError) || primaryError?.code === "WEB_ABORTED") {
        throw err("搜索已取消", "WEB_ABORTED", primaryError);
      }
      // ---- 主源失败 → 降级另一个搜索源 ----
      try {
        this.record?.({ fallback: secondary, from: primary, [`${primary}Error`]: String(primaryError) });
        this.checkUsage(o); // 降级到第二个源也是一次真实调用
        const secKey = await this.keyBySource(o, secondary, signal);
        if (signal?.aborted) throw err("搜索已取消", "WEB_ABORTED");
        const result = await this.searchBySource(o, secondary, query, maxResults, signal, secKey);
        result._from = secondary;
        return result;
      } catch (secondaryError) {
        if (signal?.aborted === true || isAbortError(secondaryError) || secondaryError?.code === "WEB_ABORTED") {
          throw err("搜索已取消", "WEB_ABORTED", secondaryError);
        }
        // ---- 两个搜索源都失败 → 降级百炼 ----
        this.record?.({ fallback: "bailian", from: secondary, [`${secondary}Error`]: String(secondaryError) });
        this.checkUsage(o); // 百炼兜底也是一次真实调用
        const bailianKey = await this.bailianKey(o, signal);
        if (signal?.aborted) throw err("搜索已取消", "WEB_ABORTED");
        const result = await this.searchBailian(o, query, maxResults, signal, bailianKey);
        result._from = "bailian";
        return result;
      }
    }
  }

  // ---- Exa 实现（语义/神经搜索）----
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
      if (signal?.aborted === true || isAbortError(error)) throw err("搜索已取消", "WEB_ABORTED", error);
      throw err(`Exa 请求失败: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    if (!response.ok) {
      let message = `Exa API 错误 (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? message;
      } catch { /* 保留默认 */ }
      throw err(message, "WEB_PROVIDER_ERROR");
    }
    let json;
    try {
      json = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("搜索已取消", "WEB_ABORTED", error);
      throw err(`Exa 返回无法解析的响应: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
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
      throw err("Exa 未返回搜索结果", "WEB_PROVIDER_ERROR");
    }
    return { sources, truncated: false };
  }

  // ---- Tavily 实现 ----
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
      if (signal?.aborted === true || isAbortError(error)) throw err("搜索已取消", "WEB_ABORTED", error);
      throw err(`Tavily 请求失败: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    if (!response.ok) {
      let message = `Tavily API 错误 (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? message;
      } catch { /* 保留默认 */ }
      throw err(message, "WEB_PROVIDER_ERROR");
    }
    let json;
    try {
      json = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("搜索已取消", "WEB_ABORTED", error);
      throw err(`Tavily 返回无法解析的响应: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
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
      throw err("Tavily 未返回搜索结果", "WEB_PROVIDER_ERROR");
    }
    return {
      sources,
      truncated: false,
      ...json.answer != null && String(json.answer).length > 0 ? { content: String(json.answer) } : {}
    };
  }

  // ---- 百炼降级实现（chat 模式 + enable_search）----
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
      if (signal?.aborted === true || isAbortError(error)) throw err("搜索已取消", "WEB_ABORTED", error);
      throw err(`百炼搜索请求失败: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    if (!response.ok) {
      let message = `百炼 API 错误 (HTTP ${response.status})`;
      try {
        const parsed = await response.json();
        message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message ?? message;
      } catch { /* 保留默认 */ }
      throw err(message, "WEB_PROVIDER_ERROR");
    }
    let json;
    try {
      json = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw err("搜索已取消", "WEB_ABORTED", error);
      throw err(`百炼返回无法解析的响应: ${String(error)}`, "WEB_PROVIDER_ERROR", error);
    }
    const text = json?.choices?.[0]?.message?.content ?? "";
    if (typeof text !== "string" || text.length === 0) {
      throw err("百炼未返回可用的搜索结果文本（可能未触发联网搜索）", "WEB_PROVIDER_ERROR");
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
      throw err(`百炼未返回可解析的引用链接（片段: ${text.slice(0, 240).replace(/\s+/gu, " ")}）`, "WEB_PROVIDER_ERROR");
    }
    return { sources, truncated: false };
  }

  async tavilyKey(o, signal) {
    if (signal?.aborted) throw err("搜索已取消", "WEB_ABORTED");
    if (typeof o.resolveApiKey === "function") {
      const v = await o.resolveApiKey("tavily");
      if (v?.length > 0) return v;
    }
    throw err(`Tavily 搜索缺少 API key "${o.apiKeyEnv}"：请通过环境变量/凭证服务/配置 apiKey 提供`, "WEB_PROVIDER_CREDENTIAL_MISSING");
  }

  async exaKey(o, signal) {
    if (signal?.aborted) throw err("搜索已取消", "WEB_ABORTED");
    if (typeof o.resolveApiKey === "function") {
      const v = await o.resolveApiKey("exa");
      if (v?.length > 0) return v;
    }
    throw err(`Exa 搜索缺少 API key "${o.exaKeyEnv}"：请通过环境变量/凭证服务/配置 apiKey 提供`, "WEB_PROVIDER_CREDENTIAL_MISSING");
  }

  async bailianKey(o, signal) {
    if (signal?.aborted) throw err("搜索已取消", "WEB_ABORTED");
    if (typeof o.resolveApiKey === "function") {
      const v = await o.resolveApiKey("bailian");
      if (v?.length > 0) return v;
    }
    throw err(`百炼搜索缺少 API key "${o.bailianKeyEnv}"：请通过环境变量/凭证服务/配置 apiKey 提供`, "WEB_PROVIDER_CREDENTIAL_MISSING");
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
    dailyLimit: config.dailyLimit ?? DEFAULT_DAILY_LIMIT,
    weeklyLimit: config.weeklyLimit ?? DEFAULT_WEEKLY_LIMIT,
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
        } catch { /* 忽略，继续降级 */ }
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