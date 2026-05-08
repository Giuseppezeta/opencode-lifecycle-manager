# lifecycle-manager

An [OpenCode](https://opencode.ai) plugin that makes AI agent sessions **cache-aware**.

Instead of starting every conversation from zero, `lifecycle-manager` persists each agent's message history and restores it at the right moment — maximising prompt-cache hits, preserving deep codebase knowledge, and discarding sessions that have become too noisy to be useful.

---

## The Problem

Modern LLM providers (Anthropic Claude, DeepSeek, etc.) implement **server-side prompt caching**: if the beginning of a conversation prefix is byte-for-byte identical to a recent call, the provider reuses its KV-cache instead of recomputing attention from scratch. This slashes both latency and cost — but only if the prefix actually matches.

The catch: most coding assistants start every session with a blank slate. The agent re-reads the same files, re-explores the same directory tree, and re-establishes the same mental model it built last time. This is:

- **Expensive** — full context recomputation on every restart.
- **Slow** — the first few turns are pure re-exploration.
- **Wasteful** — everything the agent learned about your codebase is thrown away.

On the other hand, restoring a stale or noisy session is also harmful: a confused context is worse than no context.

`lifecycle-manager` solves this by deciding, at the start of each session, whether restoring the saved context is worth it — and under what conditions.

---

## How It Works

At the **first turn of every session**, the plugin:

1. Resolves a deterministic **agent key** (see [Agent Key Resolution](#agent-key-resolution)).
2. Loads the saved context for that agent (if any).
3. Evaluates signals: **noise score**, **token budget**, **age**, **depth**.
4. Chooses one of three actions and (for restores) prepends the saved message history to the current conversation params.

On every **subsequent turn**, the plugin silently updates the saved context with the latest completed messages and the freshly-computed noise metrics.

### The Three Decisions

| Decision | Condition | What happens |
|---|---|---|
| **RESTORE_FULL** | `age < cacheTtlMinutes` AND `noiseScore < noiseThreshold` AND `estimatedTokens ≤ tokenBudget` | Saved history is injected verbatim. The conversation prefix is identical to the previous session — **guaranteed cache hit**. |
| **RESTORE_WITH_MISS** | `age ≥ cacheTtlMinutes` AND `turns ≥ depthThreshold` AND `noiseScore < noiseThreshold` AND `estimatedTokens ≤ tokenBudget` | Same injection, but the cache TTL has expired — **cache miss is accepted**. The tradeoff is worth it: an agent that has explored your codebase for 8+ turns already knows where everything is, what it tried, and what didn't work. Re-exploration is avoided entirely. There is **no upper time limit** — codebase knowledge stays valid as long as the project doesn't change radically. |
| **SPAWN_FRESH** | No saved context, OR `noiseScore ≥ noiseThreshold`, OR `estimatedTokens > tokenBudget`, OR `turns < depthThreshold` | Nothing is injected. The agent starts clean. If the cause was **noise**, the saved file is **quarantined** (renamed to `.bak`). If the cause was **token budget**, the file is kept (user may widen the budget). |

### Decision Flow

```
session starts
      │
      ▼
saved context exists?
  NO  ──────────────────────────────────────────► SPAWN_FRESH
  YES │
      ▼
turns < minTurnsForRestore?
  YES ──────────────────────────────────────────► SPAWN_FRESH
  NO  │
      ▼
noiseScore ≥ noiseThreshold?
  YES ──── quarantine saved file ──────────────► SPAWN_FRESH
  NO  │
      ▼
estimatedTokens > maxContextTokens × tokenBudgetRatio?
  YES ──── keep file, widen budget to fix ────► SPAWN_FRESH
  NO  │
      ▼
age < cacheTtlMinutes?
  YES ─────────────────────────────────────────► RESTORE_FULL
  NO  │
      ▼
turns ≥ depthThreshold?
  YES ─────────────────────────────────────────► RESTORE_WITH_MISS
  NO  ──────────────────────────────────────► SPAWN_FRESH
```

---

## Agent Key Resolution

The agent key must be **stable across sessions** so the plugin can find the correct saved context. OpenCode injects dynamic content into the system prompt on every session (current date, git branch, recent commits, absolute paths, model version) — so a naive hash of the full system prompt would change every day.

The plugin resolves the agent key via a **three-level cascade**:

### Level 1 — Explicit marker (recommended)

Add `[lifecycle-id: your-agent-name]` anywhere in your system prompt. This is the most robust option: 100% stable, user-controlled, zero fragility.

```
You are a TypeScript expert focused on this codebase.
[lifecycle-id: ts-expert]
```

The marker can appear anywhere in the prompt. The plugin extracts it and uses it as the key directly.

### Level 2 — Agent metadata

If `params.agent.id`, `params.agent.name`, `params.agentId`, or `params.agentName` are present in the params object, the plugin uses them (combined with a short project hash for namespacing).

This level activates automatically for multi-agent frameworks that pass agent identity in params.

### Level 3 — Stripped hash (automatic fallback)

If no marker or metadata is found, the plugin strips known dynamic sections from the system prompt before hashing:

- Current date line
- Git status lines (`Status:`, `Recent commits:`, `Current branch:`, `Git user:`)
- OS/platform/model version lines
- Absolute file paths (Windows and Linux)
- The `# Environment` and `# Session-specific` sections

The SHA-1 hash is computed on the cleaned, stable portion of the prompt. This fallback is resilient to most OpenCode updates but may drift if the static part of the prompt changes significantly.

**Recommendation:** always use the explicit marker for production agents.

---

## Noise Score

The `noiseScore` is a [0.0, 1.0] signal measuring the health of the agent's recent sessions. A high score indicates many tool errors, repeated failed retries, or self-reported confusion. Restoring such a context would inject dysfunction, not knowledge.

### Session Noise Ratio

Each session produces a `noiseRatio` computed from two independent signals:

**Structural signal** — analyzes the shape of the message history:

```
structural = min(1.0, errorRatio × 0.6 + retryRatio × 0.4)

where:
  errorRatio = confirmed tool errors / total tool calls
  retryRatio = retries-after-failure / total tool calls
```

Tool signatures are normalized before comparison (sorted keys, path case-folding) to reduce false negatives on legitimate repeated reads.

**Self-report signal** — the agent emits `[noise_ratio: 0.X]` in a response:

```
combined = selfReport × 0.7 + structural × 0.3
final    = max(combined, structural)   ← structural is the absolute floor
```

### Noise Score (Cross-Session)

The `noiseScore` is an **exponentially-weighted moving average** over the last `noiseHistorySize` sessions (weight decay factor: 0.6 per older session). This prevents a single bad session from permanently discarding a context with a long clean history:

```
noiseScore = Σ(noiseRatio[i] × 0.6^(N-1-i)) / Σ(0.6^(N-1-i))
```

### Session Isolation

Noise is computed **only on the messages of the current session**, not on the restored historical context. The plugin tracks a `restoredMessagesCount` offset and slices from that position before any noise calculation.

---

## Token Budget

The token budget check is **orthogonal to noise** — it measures memory pressure, not session quality.

```
estimatedTokens(storedMessages + incomingMessages) > maxContextTokens × tokenBudgetRatio
→ SPAWN_FRESH (file kept, budget can be widened)
```

Token estimation uses per-content-type ratios (text: 3.5 char/token, code: 2.8, JSON: 2.5) plus per-block structural overhead — more accurate than a flat divisor.

The budget is checked against stored + incoming messages combined, so the restored context cannot crowd out the current session's working memory. The recommended ratio of 0.70 (from the ACON paper, arXiv 2510.00615) preserves 30% of the context window for the current session.

---

## Installation

**Requirements:** OpenCode with plugin support. The plugin is a single TypeScript file with no external runtime dependencies beyond the OpenCode plugin SDK.

1. Copy the `lifecycle-manager/` folder into your project's `.opencode/plugins/` directory.

2. Register the plugin in `.opencode/opencode.json`:

```json
{
  "plugin": [
    "./plugins/lifecycle-manager/lifecycle-manager.ts"
  ]
}
```

3. Copy `lifecycle.config.json` from this folder to `.opencode/lifecycle.config.json` in your project root and edit it to your needs.

4. Restart OpenCode. If no config file is found, the plugin creates one automatically at `.opencode/lifecycle.config.json` with default values.

---

## Configuration

Edit `.opencode/lifecycle.config.json` to tune the plugin's behaviour. The file supports `//` line comments (stripped before parsing). Changes take effect on the next OpenCode restart.

```jsonc
// lifecycle-manager config
{
  "cacheTtlMinutes": 5,
  "depthThreshold": 8,
  "noiseThreshold": 0.75,
  "maxMessages": 60,
  "selfReportScanWindow": 3,
  "maxContextTokens": 100000,
  "tokenBudgetRatio": 0.70,
  "minTurnsForRestore": 1,
  "noiseHistorySize": 5,
  "quarantineRetentionDays": 7,
  "metricsMaxBytes": 5242880
}
```

### Parameters

| Parameter | Default | Description |
|---|---|---|
| `cacheTtlMinutes` | `5` | Provider cache TTL in minutes. Use `5` for Anthropic/DeepSeek standard, `60` for Claude extended cache. |
| `depthThreshold` | `8` | Minimum turns required for a cache-miss restore (RESTORE_WITH_MISS). |
| `noiseThreshold` | `0.75` | Sessions with `noiseScore ≥ noiseThreshold` are quarantined. Raised slightly from 0.70 to account for the smoothing effect of `noiseScore`. |
| `maxMessages` | `60` | Maximum messages stored per agent (sliding window). |
| `selfReportScanWindow` | `3` | How many trailing assistant messages to scan for `[noise_ratio: X]`. |
| `maxContextTokens` | `100000` | Model context window size in tokens. Claude Sonnet/Opus: `200000`, DeepSeek: `65536`, GPT-4o: `128000`. Set to `0` to disable. |
| `tokenBudgetRatio` | `0.70` | Fraction of the context window available for restored history. |
| `minTurnsForRestore` | `1` | Minimum turns for any restore. Raise to require more accumulated knowledge. |
| `noiseHistorySize` | `5` | Number of past sessions included in the noise score average. |
| `quarantineRetentionDays` | `7` | Days to keep quarantined `.bak` files before automatic sweep. |
| `metricsMaxBytes` | `5242880` | Max size of `metrics.jsonl` before rotation. Set to `0` to disable telemetry. |

### Tuning Guide

**For Claude with extended caching:** set `cacheTtlMinutes: 60`. RESTORE_FULL windows will be much wider.

**For long-running exploratory sessions:** lower `depthThreshold` to `5`. The default of 8 is calibrated for complex tasks.

**For high-stakes tasks where errors are costly:** lower `noiseThreshold` to `0.55` to quarantine sessions with any moderate noise.

**For models with large context windows:** set `maxContextTokens: 200000` for Claude Sonnet/Opus.

**If quarantine fires too often on clean sessions:** either the agent legitimately re-reads files (raise `noiseThreshold` slightly) or the stripped-hash key is drifting (add an explicit `[lifecycle-id: name]` marker).

---

## Agent Self-Reporting

To enable the self-report signal, instruct your agent to emit `[noise_ratio: 0.X]` in its system prompt or via a custom agent rule. Example instruction:

```
When you feel you are going in circles, have made multiple failed attempts at
the same task, or are losing clarity on the objective, include
[noise_ratio: 0.8] (or an appropriate value between 0 and 1) in your response.
This helps the session manager know whether to restore your context next time.
```

The marker is picked up automatically. No special formatting is required beyond the bracket syntax — it can appear anywhere in the response text.

---

## Storage

Context files are stored at:

```
<project-root>/.opencode/lifecycle-context/<agent-key>.json
```

Each file is a JSON document:

```json
{
  "agentKey": "explicit:ts-expert",
  "agentLabel": "ts-expert",
  "lastActivity": 1746612000000,
  "messages": [ ... ],
  "turns": 12,
  "noiseRatio": 0.08,
  "noiseHistory": [0.05, 0.08, 0.08],
  "noiseScore": 0.07
}
```

Quarantined files are renamed to `<agent-key>.bak-<timestamp>.json` and swept after `quarantineRetentionDays` days.

Add context files to `.gitignore` if you don't want them committed:

```gitignore
.opencode/lifecycle-context/
```

---

## Telemetry

The plugin writes an append-only `metrics.jsonl` to `.opencode/lifecycle-context/metrics.jsonl`. Each line is a JSON event:

```json
{"ts":1746612000000,"agentKey":"explicit:ts-expert","agentLabel":"ts-expert","event":"decision","decision":"RESTORE_FULL","turns":12,"ageMs":180000,"noiseScore":0.07,"resolveSource":"explicit"}
{"ts":1746612060000,"agentKey":"explicit:ts-expert","agentLabel":"ts-expert","event":"persist","turns":13,"noiseRatio":0.08,"noiseScore":0.07,"estTokens":4200}
```

The file is rotated (renamed to `.1`) when it exceeds `metricsMaxBytes`. Set `metricsMaxBytes: 0` to disable telemetry.

---

## Console Output

The plugin logs its decisions to stderr:

```
[lifecycle] RESTORE_FULL ts-expert (explicit) — 12 turns, 3m ago, noise 0.07
[lifecycle] RESTORE_WITH_MISS ts-expert (stripped-hash) — 8 turns, 2h30m ago, noise 0.12 (cache miss accepted)
[lifecycle] FRESH ts-expert (explicit)
[lifecycle] FRESH ts-expert (explicit) — noise 0.82 ≥ 0.75 (quarantine)
```

The key resolution source (`explicit`, `agent-meta`, `stripped-hash`) is shown to help diagnose key stability issues.

---

## What Was Not Implemented

**COMPRESS_AND_RESTORE** — summarise long contexts before storing them. Excluded because the compression step introduces an LLM call with its own latency and cost, and the summary is lossy (tool call details, exact file paths, error messages are the most valuable parts of a restored context). A sliding window over raw messages preserves fidelity at the cost of older turns being dropped — an acceptable tradeoff for most use cases.

**Task relevance via embedding** — score the semantic similarity of the new user request against the stored context before restoring. Excluded because per-agent specialisation (different system prompts → different keys) already provides the relevant separation.

---

## Known Limitations

**Undocumented API surface.** The plugin uses the `messages` field of the `chat.params` hook to inject and read the conversation history. This field is not part of the typed OpenCode Plugin SDK. The plugin works with current OpenCode builds but may break silently if the internal message-passing contract changes.

**Stripped-hash fallback fragility.** If the static portion of your system prompt changes significantly (large rewrite, new section headers), the hash changes and existing saved contexts become orphaned. Add an explicit `[lifecycle-id: name]` marker to eliminate this risk.

**`turns` is cumulative, `noiseRatio` is per-session.** The depth check counts all assistant turns including restored historical context. The noise score averages across recent sessions. This is intentional: depth is a property of accumulated knowledge (additive), while noise is a property of recent working sessions.

---

## License

MIT
