# dsh-web-search-router

Multi-source web search provider for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) web seam (`ctx.web`). Routes `web_search` across **Tavily ↔ Exa** with a configurable weight ratio, automatically falls back to **Bailian (Aliyun Qwen)** when both fail, caches results to save quota, and merges concurrent queries into single API calls.

> Built for users who want reliable web search without burning through premium API credits. Tavily and Exa each offer ~1000 free searches/month — this plugin makes the most of both.

## Features

| Feature | Detail |
|---|---|
| **Weighted round-robin** | Tavily ↔ Exa alternate by configurable weight (default **2:1** Exa:Tavily) |
| **Cross-vendor fallback** | Primary source fails → other source → Bailian (Qwen `enable_search`) |
| **Result cache** | 30-min TTL, normalized query keys, LRU eviction (max 50) |
| **Batch merging** | 250ms coalescing window, compound query, relevance-based distribution, bounded refetch |
| **Usage tracing** | Every search writes a `web/deepseek-search-llm-request` session event (provider, endpoint, body) |

## Requirements

- DeepSeek Harness (tested on 0.1.0-rc.6) — [installation guide](https://www.npmjs.com/package/@deepseek-ai/dsh)
- Node.js ≥ 22
- At least one API key (Tavily or Exa); Bailian key optional (fallback only)

## Installation

```bash
# from GitHub
dsh plugin --profile web add github:<your-username>/dsh-web-search-router

# or copy the folder into your profile's node_modules
#   C:\Users\<you>\.dsh\profiles\web\node_modules\dsh-web-search-router\
```

Then append to `C:\Users\<you>\.dsh\profiles\web\cordis.patch.yml`:

```yaml
- insert:
    - id: web-search-router
      name: 'dsh-web-search-router'
      config:
        tavilyUrl: https://api.tavily.com/search
        apiKeyEnv: TAVILY_API_KEY
        exaUrl: https://api.exa.ai/search
        exaKeyEnv: EXA_API_KEY
        bailianBase: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1
        bailianModel: qwen3.6-flash
        bailianKeyEnv: QWEN_TOKEN_PLAN_CN_API_KEY
        maxTokens: 1024

# disable DeepSeek official search (zero official API usage)
- id: web-search-deepseek
  disabled: true

# point the web seam at this router
- id: web
  config:
    searchProvider: router-search
```

Add API keys to `C:\Users\<you>\.dsh\.credentials.yaml`:

```yaml
TAVILY_API_KEY: tvly-xxx        # https://app.tavily.com (free 1000/month)
EXA_API_KEY: your-exa-key       # https://exa.ai (free credits)
QWEN_TOKEN_PLAN_CN_API_KEY: sk-xxx  # optional, Bailian fallback only
```

Restart `dsh web`. Search "DeepSeek latest pricing" to verify.

## Configuration

| Option | Default | Description |
|---|---|---|
| `tavilyUrl` | `https://api.tavily.com/search` | Tavily search endpoint |
| `apiKeyEnv` | `TAVILY_API_KEY` | Tavily credential environment name |
| `exaUrl` | `https://api.exa.ai/search` | Exa search endpoint |
| `exaKeyEnv` | `EXA_API_KEY` | Exa credential environment name |
| `bailianBase` | `.../compatible-mode/v1` | Bailian OpenAI-compatible base URL |
| `bailianModel` | `qwen3.6-flash` | Bailian search model (must be Qwen family) |
| `bailianKeyEnv` | `QWEN_TOKEN_PLAN_CN_API_KEY` | Bailian credential environment name |
| `maxTokens` | `1024` | Bailian output cap |
| `cacheTtlMs` | `1800000` | Cache TTL (ms), 0 disables |
| `cacheMax` | `50` | Cache max entries |
| `batchWindowMs` | `250` | Coalescing window (ms) |
| `batchMax` | `6` | Max queries per merged batch |

### Weight ratio

The round-robin sequence is hardcoded as `[exa, exa, tavily]` (2:1). To change, edit the `nextPrimary()` sequence in `lib/index.js` — e.g. `["tavily", "exa"]` for 1:1, `["tavily", "tavily", "exa"]` for Tavily-heavy.

## How it works

```
web_search request
   ↓  weighted round-robin (exa:exa:tavily)
Tavily / Exa
   ├─ cache hit (same query < 30min) → 0 API calls
   ├─ concurrent queries → merged into one call, distributed by relevance
   └─ primary fails → other source → Bailian fallback
```

## Caveats

- **Bailian model must be Qwen-family** (`qwen3.6-flash` verified); DeepSeek models via `enable_search` throw `quota exceeded`.
- Plugin code changes require a DSH restart; config changes hot-reload.
- Exa/Tavily free tiers: ~1000 calls/month each. The cache + batch merge keep real API calls well below the cap.

## License

MIT
