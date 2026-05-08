/**
 * lifecycle-manager — opencode plugin
 *
 * Cache-Aware Agent Lifecycle Manager.
 *
 * Tre decisioni:
 *
 *   RESTORE_FULL      age < cacheTtlMinutes + contesto salvato + noise ok
 *                     → inietta messaggi, cache hit garantito
 *
 *   RESTORE_WITH_MISS age >= cacheTtlMinutes + turns >= depthThreshold + noise ok
 *                     → cache miss accettato: l'agente conosce già il codebase
 *
 *   SPAWN_FRESH       nessun contesto, noise >= noiseThreshold, token overflow,
 *                     o turns < depthThreshold (per RESTORE_WITH_MISS)
 *
 * Agent key — cascade a tre livelli:
 *   1. Marker esplicito [lifecycle-id: nome] nel system prompt (100% stabile)
 *   2. Metadata agente da params (params.agent.id / params.agentId)
 *   3. Hash SHA-1 del system prompt dopo stripping delle sezioni dinamiche
 *      iniettate da OpenCode (data, branch, commit, OS, percorsi assoluti)
 *
 * noise_ratio — approccio combinato:
 *   structural:  errorRatio * 0.6 + retryRatio * 0.4
 *   self_report: marker [noise_ratio: 0.X] negli ultimi N messaggi assistant
 *   combined:    max(selfReport * 0.7 + structural * 0.3, structural)
 *   noiseScore:  media ponderata esponenziale di noiseHistory (ultime N sessioni)
 *
 * Scritture atomiche: tmpfile + rename (previene JSON corrotto su crash).
 * Soft-delete: quarantine (rename .bak) invece di unlink, sweep settimanale.
 * Telemetria: append-only JSONL in lifecycle-context/metrics.jsonl.
 */

import type { Plugin, PluginInput } from "@opencode-ai/plugin"
import {
  mkdir, readFile, unlink, writeFile, rename, appendFile, readdir, stat,
} from "node:fs/promises"
import { createHash } from "node:crypto"
import * as path from "node:path"

// ---------------------------------------------------------------------------
// Configurazione
// ---------------------------------------------------------------------------

interface LifecycleConfig {
  cacheTtlMinutes: number
  depthThreshold: number
  noiseThreshold: number
  maxMessages: number
  selfReportScanWindow: number
  maxContextTokens: number
  tokenBudgetRatio: number
  /** Turni minimi per qualsiasi tipo di restore (default: 1). */
  minTurnsForRestore: number
  /** Numero di sessioni precedenti da includere nello storico noise (default: 5). */
  noiseHistorySize: number
  /** Giorni di retention per i file .bak in quarantena (default: 7). */
  quarantineRetentionDays: number
  /** Dimensione massima del file metrics.jsonl in byte prima della rotation (default: 5MB). */
  metricsMaxBytes: number
}

const CONFIG_DEFAULTS: LifecycleConfig = {
  cacheTtlMinutes: 5,
  depthThreshold: 8,
  noiseThreshold: 0.75,
  maxMessages: 60,
  selfReportScanWindow: 3,
  maxContextTokens: 100000,
  tokenBudgetRatio: 0.70,
  minTurnsForRestore: 1,
  noiseHistorySize: 5,
  quarantineRetentionDays: 7,
  metricsMaxBytes: 5 * 1024 * 1024,
}

const CONFIG_COMMENT = `// lifecycle-manager config — modifica i valori e riavvia opencode\n// Documentazione: README.md nella stessa cartella di questo file\n`

async function writeConfig(configPath: string): Promise<void> {
  try {
    await mkdir(path.dirname(configPath), { recursive: true })
    const content = CONFIG_COMMENT + JSON.stringify(CONFIG_DEFAULTS, null, 2) + "\n"
    await writeFile(configPath, content, "utf8")
  } catch { /* non critico */ }
}

async function loadConfig(directory: string): Promise<LifecycleConfig> {
  const configPath = path.join(directory, ".opencode", "lifecycle.config.json")
  try {
    const raw = await readFile(configPath, "utf8")
    const stripped = raw.replace(/^\s*\/\/.*$/gm, "").trim()
    const parsed = JSON.parse(stripped) as Partial<LifecycleConfig>
    const cfg: LifecycleConfig = { ...CONFIG_DEFAULTS, ...parsed }
    cfg.cacheTtlMinutes = Math.max(1, cfg.cacheTtlMinutes)
    cfg.depthThreshold = Math.max(1, cfg.depthThreshold)
    cfg.noiseThreshold = Math.min(1, Math.max(0, cfg.noiseThreshold))
    cfg.maxMessages = Math.max(10, cfg.maxMessages)
    cfg.selfReportScanWindow = Math.max(1, cfg.selfReportScanWindow)
    cfg.maxContextTokens = Math.max(0, cfg.maxContextTokens)
    cfg.tokenBudgetRatio = Math.min(1, Math.max(0, cfg.tokenBudgetRatio))
    cfg.minTurnsForRestore = Math.max(1, cfg.minTurnsForRestore)
    cfg.noiseHistorySize = Math.max(1, Math.min(20, cfg.noiseHistorySize))
    cfg.quarantineRetentionDays = Math.max(1, cfg.quarantineRetentionDays)
    cfg.metricsMaxBytes = Math.max(1024, cfg.metricsMaxBytes)
    return cfg
  } catch {
    await writeConfig(configPath)
    return { ...CONFIG_DEFAULTS }
  }
}

// ---------------------------------------------------------------------------
// Tipi
// ---------------------------------------------------------------------------

interface StoredContext {
  agentKey: string
  agentLabel: string
  lastActivity: number
  messages: unknown[]
  turns: number
  noiseRatio: number
  noiseHistory: number[]
  noiseScore: number
}

type Msg = { role: string; content: unknown }
type ContentBlock = {
  type: string
  id?: string
  tool_use_id?: string
  is_error?: boolean
  name?: string
  input?: unknown
  text?: string
}

type Decision = "RESTORE_FULL" | "RESTORE_WITH_MISS" | "SPAWN_FRESH"
type ResolveSource = "explicit" | "agent-meta" | "stripped-hash"

// ---------------------------------------------------------------------------
// Agent ID — cascade a tre livelli
// ---------------------------------------------------------------------------

const EXPLICIT_ID_RE = /\[lifecycle-id:\s*([a-z0-9][a-z0-9_-]{0,63})\]/i

// Pattern per righe dinamiche iniettate da OpenCode nel system prompt.
// Scopo: ottenere un hash stabile che non cambi a ogni sessione.
const DYNAMIC_LINE_PATTERNS: RegExp[] = [
  /Today's date is/i,
  /Current branch:/i,
  /Main branch/i,
  /Git user:/i,
  /OS Version:/i,
  /Platform:/i,
  /Is a git repository:/i,
  /Shell:/i,
  /You are powered by the model/i,
  /The exact model ID is/i,
  /knowledge cutoff is/i,
  /Assistant knowledge cutoff/i,
  /Claude Code is available/i,
  /Fast mode for Claude/i,
  /^[?MAD ]{2}\s+\S+$/,       // git status lines (M file.ts, ?? file.ts, etc.)
  /^\s*[a-f0-9]{7,40}\s+/,    // commit SHA lines
]

const DYNAMIC_BLOCK_STARTS: RegExp[] = [
  /^Status:\s*$/im,
  /^Recent commits:\s*$/im,
  /^gitStatus:/im,
  /^# Environment\s*$/im,
  /^# Session-specific/im,
]

function stripDynamicSections(s: string): string {
  let lines = s.split("\n")
  const out: string[] = []
  let skipping = false

  for (const line of lines) {
    if (!skipping && DYNAMIC_BLOCK_STARTS.some((p) => p.test(line))) {
      skipping = true
      continue
    }
    if (skipping) {
      // Blocchi dinamici terminano a riga vuota o a nuova sezione markdown
      if (line.trim() === "" || /^#{1,3}\s/.test(line)) skipping = false
      if (skipping) continue
    }
    if (DYNAMIC_LINE_PATTERNS.some((p) => p.test(line))) continue
    // Percorsi assoluti Windows/Linux
    if (/[A-Z]:\\Users\\[^"'\s]+/i.test(line) || /\/home\/[^"'\s]+/.test(line)) continue
    out.push(line)
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

function resolveAgentId(
  system: string,
  directory: string,
  params: any,
): { key: string; label: string; source: ResolveSource } {
  // Livello 1: marker esplicito [lifecycle-id: nome]
  const marker = system.match(EXPLICIT_ID_RE)
  if (marker) {
    const name = marker[1].toLowerCase()
    return { key: `explicit:${name}`, label: name, source: "explicit" }
  }

  // Livello 2: metadata agente da params
  const meta =
    params?.agent?.id ?? params?.agent?.name ??
    params?.agentId ?? params?.agentName
  if (typeof meta === "string" && meta.length > 0) {
    const projHash = createHash("sha1").update(directory).digest("hex").slice(0, 6)
    const safe = meta.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").slice(0, 24)
    return { key: `agent:${projHash}:${safe}`, label: safe, source: "agent-meta" }
  }

  // Livello 3: hash del system prompt senza contenuto dinamico
  const stable = stripDynamicSections(system)
  const hash = createHash("sha1").update(stable).digest("hex").slice(0, 12)
  const label = stable
    .slice(0, 32)
    .replace(/[^a-z0-9]/gi, "-")
    .toLowerCase()
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 20) || "agent"
  return { key: `hash:${label}-${hash}`, label, source: "stripped-hash" }
}

// ---------------------------------------------------------------------------
// Firma tool call — normalizzata per ridurre falsi negativi nel retry detection
// ---------------------------------------------------------------------------

function canonicalizeInput(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map(canonicalizeInput)
  const obj = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(obj).sort()) out[k] = canonicalizeInput(obj[k])
  return out
}

const PATH_LIKE_KEYS = new Set([
  "path", "file", "filePath", "file_path", "filename",
  "directory", "dir", "cwd", "target", "source", "src", "dst",
])

function normalizeForSignature(v: unknown): unknown {
  if (typeof v === "string") return v.trim()
  if (v === null || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map(normalizeForSignature)
  const obj = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(obj)) {
    const x = obj[k]
    if (typeof x === "string" && PATH_LIKE_KEYS.has(k)) {
      out[k] = x.replace(/\\/g, "/").replace(/\/+/g, "/").trim().toLowerCase()
    } else {
      out[k] = normalizeForSignature(x)
    }
  }
  return out
}

function toolSignature(name: string | undefined, input: unknown): string {
  return `${name ?? "?"}:${JSON.stringify(canonicalizeInput(normalizeForSignature(input)))}`
}

// ---------------------------------------------------------------------------
// Noise
// ---------------------------------------------------------------------------

function computeStructuralNoise(messages: unknown[]): number {
  const msgs = messages as Msg[]
  const allToolUseIds = new Set<string>()
  const failedResultIds = new Set<string>()

  for (const msg of msgs) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content as ContentBlock[]) {
        if (b.type === "tool_use" && b.id) allToolUseIds.add(b.id)
      }
    }
    if (msg.role === "user" && Array.isArray(msg.content)) {
      for (const b of msg.content as ContentBlock[]) {
        if (b.type === "tool_result" && b.is_error && b.tool_use_id) {
          failedResultIds.add(b.tool_use_id)
        }
      }
    }
  }

  const failedIds = new Set([...failedResultIds].filter((id) => allToolUseIds.has(id)))

  let totalToolCalls = 0
  let retries = 0
  const sigHistory = new Map<string, string[]>()

  for (const msg of msgs) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content as ContentBlock[]) {
        if (b.type === "tool_use" && b.id) {
          totalToolCalls++
          const sig = toolSignature(b.name, b.input)
          const prev = sigHistory.get(sig)
          if (prev) {
            if (prev.some((id) => failedIds.has(id))) retries++
            prev.push(b.id)
          } else {
            sigHistory.set(sig, [b.id])
          }
        }
      }
    }
  }

  if (totalToolCalls === 0) return 0
  const errorRatio = failedIds.size / totalToolCalls
  const retryRatio = retries / totalToolCalls
  return Math.min(1.0, errorRatio * 0.6 + retryRatio * 0.4)
}

function extractAssistantText(msg: Msg): string {
  if (typeof msg.content === "string") return msg.content
  if (Array.isArray(msg.content)) {
    return (msg.content as ContentBlock[])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("")
  }
  return ""
}

function parseAgentSelfReport(messages: unknown[], scanWindow: number): number | null {
  const msgs = messages as Msg[]
  let scanned = 0
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i]
    if (msg.role !== "assistant") continue
    scanned++
    if (scanned > scanWindow) break
    const text = extractAssistantText(msg)
    const match = text.match(/\[noise_ratio:\s*([\d.]+)\]/)
    if (match) {
      const val = parseFloat(match[1])
      if (!isNaN(val) && val >= 0 && val <= 1) return val
    }
  }
  return null
}

function computeNoiseRatio(messages: unknown[], scanWindow: number): number {
  const structural = computeStructuralNoise(messages)
  const selfReport = parseAgentSelfReport(messages, scanWindow)
  if (selfReport === null) return structural
  const combined = selfReport * 0.7 + structural * 0.3
  return Math.max(combined, structural)
}

/** Media ponderata esponenzialmente (peso 0.6 per le sessioni più vecchie). */
function computeNoiseScore(history: number[]): number {
  if (history.length === 0) return 0
  let sum = 0
  let w = 0
  for (let i = 0; i < history.length; i++) {
    const wi = Math.pow(0.6, history.length - 1 - i)
    sum += history[i] * wi
    w += wi
  }
  return sum / w
}

// ---------------------------------------------------------------------------
// Stima token — per-tipo invece di divisore fisso
// ---------------------------------------------------------------------------

function estimateTokensInString(s: string, kind: "text" | "code" | "json"): number {
  if (!s) return 0
  const ratio = kind === "text" ? 3.5 : kind === "code" ? 2.8 : 2.5
  return Math.ceil(s.length / ratio)
}

function estimateTokensInBlock(b: ContentBlock): number {
  let t = 0
  if (b.type === "text" && typeof b.text === "string") {
    t += estimateTokensInString(b.text, "text") + 4
  } else if (b.type === "tool_use") {
    t += 8
    if (b.name) t += estimateTokensInString(b.name, "text")
    if (b.input !== undefined) {
      t += estimateTokensInString(JSON.stringify(b.input), "json")
    }
  } else if (b.type === "tool_result") {
    t += 6
    const content = (b as any).content
    if (typeof content === "string") {
      t += estimateTokensInString(content, "code")
    } else if (Array.isArray(content)) {
      for (const x of content) {
        if (x?.type === "text" && typeof x.text === "string") {
          t += estimateTokensInString(x.text, "code")
        }
      }
    }
  }
  return t
}

function estimateTokens(messages: unknown[]): number {
  const msgs = messages as Msg[]
  let total = 0
  for (const m of msgs) {
    total += 4 // overhead per messaggio
    if (typeof m.content === "string") {
      total += estimateTokensInString(m.content, "text")
    } else if (Array.isArray(m.content)) {
      for (const b of m.content as ContentBlock[]) {
        total += estimateTokensInBlock(b)
      }
    }
  }
  return total
}

// ---------------------------------------------------------------------------
// completedMessages — gestisce tool_use pendenti
// ---------------------------------------------------------------------------

function pendingToolUseIds(msg: Msg): string[] {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return []
  return (msg.content as ContentBlock[])
    .filter((b) => b.type === "tool_use" && typeof b.id === "string")
    .map((b) => b.id as string)
}

function resolvedToolResultIds(msg: Msg): Set<string> {
  const out = new Set<string>()
  if (msg.role !== "user" || !Array.isArray(msg.content)) return out
  for (const b of msg.content as ContentBlock[]) {
    if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
      out.add(b.tool_use_id)
    }
  }
  return out
}

/**
 * Ritorna i messaggi completati sicuri per il restore.
 * "Sicuro" = l'ultimo assistant message non ha tool_use pendenti senza
 * il corrispondente tool_result nel messaggio user successivo.
 * Violazione → errore API 400 ("Every tool_use must have a tool_result").
 */
function completedMessages(messages: unknown[]): unknown[] {
  const msgs = messages as Msg[]
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role !== "assistant") continue
    const toolUseIds = pendingToolUseIds(msgs[i])
    if (toolUseIds.length === 0) return msgs.slice(0, i + 1)
    const next = msgs[i + 1]
    if (next && next.role === "user") {
      const resultIds = resolvedToolResultIds(next)
      if (toolUseIds.every((id) => resultIds.has(id))) {
        return msgs.slice(0, i + 2) // include il user msg con i tool_result
      }
    }
    // tool_use pendente senza tool_result → non sicuro, sali di un livello
  }
  return []
}

// ---------------------------------------------------------------------------
// Decisione
// ---------------------------------------------------------------------------

function decide(
  stored: StoredContext | null,
  now: number,
  cfg: LifecycleConfig,
  incoming: unknown[],
): Decision {
  if (!stored || stored.messages.length === 0) return "SPAWN_FRESH"
  if (stored.turns < cfg.minTurnsForRestore) return "SPAWN_FRESH"

  const noise = stored.noiseScore ?? stored.noiseRatio ?? 0
  if (noise >= cfg.noiseThreshold) return "SPAWN_FRESH"

  if (cfg.maxContextTokens > 0) {
    const est = estimateTokens(stored.messages) + estimateTokens(incoming)
    const budget = Math.floor(cfg.maxContextTokens * cfg.tokenBudgetRatio)
    if (est > budget) return "SPAWN_FRESH"
  }

  const age = now - stored.lastActivity
  const ttlMs = cfg.cacheTtlMinutes * 60 * 1000
  if (age < ttlMs) return "RESTORE_FULL"
  if (stored.turns >= cfg.depthThreshold) return "RESTORE_WITH_MISS"
  return "SPAWN_FRESH"
}

// ---------------------------------------------------------------------------
// Storage — scritture atomiche
// ---------------------------------------------------------------------------

/** `:` è illegale nei nomi file su Windows — sostituito con `--` nel filename. */
function keyToFilename(key: string): string {
  return key.replace(/:/g, "--")
}

async function load(storeDir: string, key: string): Promise<StoredContext | null> {
  const fp = path.join(storeDir, `${keyToFilename(key)}.json`)
  try {
    const raw = await readFile(fp, "utf8")
    const parsed = JSON.parse(raw) as StoredContext
    if (!parsed || !Array.isArray(parsed.messages) || typeof parsed.lastActivity !== "number") {
      console.warn(`[lifecycle] contesto per ${key} malformato, ignorato`)
      return null
    }
    return parsed
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === "ENOENT") return null
    console.warn(`[lifecycle] load fallito per ${key}: ${e.message}`)
    return null
  }
}

async function persist(storeDir: string, ctx: StoredContext): Promise<void> {
  const finalPath = path.join(storeDir, `${keyToFilename(ctx.agentKey)}.json`)
  const tmpPath = `${finalPath}.tmp-${process.pid}-${Date.now()}`
  try {
    await mkdir(storeDir, { recursive: true })
    await writeFile(tmpPath, JSON.stringify(ctx, null, 2), "utf8")
    await rename(tmpPath, finalPath)
  } catch (err) {
    console.error(`[lifecycle] persist fallito per ${ctx.agentKey}:`, err)
    try { await unlink(tmpPath) } catch { /* ignore */ }
  }
}

/** Soft-delete: sposta in quarantena invece di eliminare. */
async function quarantineContext(storeDir: string, key: string, reason: string): Promise<void> {
  const fp = path.join(storeDir, `${keyToFilename(key)}.json`)
  const bak = path.join(storeDir, `${keyToFilename(key)}.bak-${Date.now()}.json`)
  try {
    await rename(fp, bak)
    console.warn(`[lifecycle] quarantena ${key} → ${path.basename(bak)} (${reason})`)
  } catch (err) {
    const e = err as NodeJS.ErrnoException
    if (e.code === "ENOENT") return
    console.warn(`[lifecycle] quarantena fallita per ${key}: ${e.message}`)
    try { await unlink(fp) } catch { /* ultimo tentativo */ }
  }
}

/** Rimuove file .bak più vecchi di retentionDays giorni. */
async function sweepOldQuarantines(storeDir: string, retentionDays: number): Promise<void> {
  try {
    const entries = await readdir(storeDir)
    const now = Date.now()
    const maxAge = retentionDays * 24 * 60 * 60 * 1000
    for (const f of entries) {
      if (!f.includes(".bak-")) continue
      const full = path.join(storeDir, f)
      try {
        const st = await stat(full)
        if (now - st.mtimeMs > maxAge) await unlink(full).catch(() => undefined)
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Telemetria — append-only JSONL
// ---------------------------------------------------------------------------

interface MetricEvent {
  ts: number
  agentKey: string
  agentLabel: string
  event: "decision" | "persist"
  decision?: Decision
  turns?: number
  ageMs?: number
  noiseRatio?: number
  noiseScore?: number
  estTokens?: number
  budget?: number
  resolveSource?: ResolveSource
}

async function recordMetric(storeDir: string, ev: MetricEvent, maxBytes: number): Promise<void> {
  try {
    await mkdir(storeDir, { recursive: true })
    const fp = path.join(storeDir, "metrics.jsonl")
    try {
      const st = await stat(fp)
      if (st.size > maxBytes) await rename(fp, `${fp}.1`).catch(() => undefined)
    } catch { /* ENOENT ok */ }
    await appendFile(fp, JSON.stringify(ev) + "\n", "utf8")
  } catch { /* best-effort, non critico */ }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function formatAge(ms: number): string {
  const min = Math.round(ms / 60_000)
  if (min < 60) return `${min}m`
  return `${Math.round(min / 60)}h${min % 60 > 0 ? `${min % 60}m` : ""}`
}

// ---------------------------------------------------------------------------
// Plugin entry point
// ---------------------------------------------------------------------------

const server: Plugin = async (input: PluginInput) => {
  const cfg = await loadConfig(input.directory)
  const storeDir = path.join(input.directory, ".opencode", "lifecycle-context")

  // Sweep iniziale non bloccante
  void sweepOldQuarantines(storeDir, cfg.quarantineRetentionDays)

  let agentKey: string | null = null
  let agentLabel: string | null = null
  let restoredMessagesCount = 0
  let lastNoiseHistory: number[] = []

  return {
    "chat.params": async (params: any) => {
      const system: string = typeof params.system === "string" ? params.system : ""
      if (!system) return params

      const messages: unknown[] = Array.isArray(params.messages) ? params.messages : []
      const isFirstTurn = !(messages as Msg[]).some((m) => m.role === "assistant")

      if (isFirstTurn) {
        const resolved = resolveAgentId(system, input.directory, params)
        agentKey = resolved.key
        agentLabel = resolved.label
        restoredMessagesCount = 0
        lastNoiseHistory = []

        const stored = await load(storeDir, agentKey)
        const now = Date.now()
        const d = decide(stored, now, cfg, messages)
        const noise = stored ? (stored.noiseScore ?? stored.noiseRatio ?? 0) : 0
        const ageMs = stored ? now - stored.lastActivity : 0

        await recordMetric(storeDir, {
          ts: now, agentKey, agentLabel: resolved.label,
          event: "decision", decision: d,
          turns: stored?.turns, ageMs,
          noiseRatio: stored?.noiseRatio, noiseScore: noise,
          resolveSource: resolved.source,
        }, cfg.metricsMaxBytes)

        if (d === "RESTORE_FULL" || d === "RESTORE_WITH_MISS") {
          restoredMessagesCount = stored!.messages.length
          lastNoiseHistory = stored!.noiseHistory ?? (stored!.noiseRatio !== undefined ? [stored!.noiseRatio] : [])
          const suffix = d === "RESTORE_WITH_MISS" ? " (cache miss accettato)" : ""
          console.log(
            `[lifecycle] ${d} ${agentLabel} (${resolved.source}) — ${stored!.turns} turni, ${formatAge(ageMs)} fa, noise ${noise.toFixed(2)}${suffix}`,
          )
          return { ...params, messages: [...stored!.messages, ...messages] }
        }

        // SPAWN_FRESH: quarantena se causa è il noise
        if (stored && noise >= cfg.noiseThreshold) {
          console.log(
            `[lifecycle] FRESH ${agentLabel} (${resolved.source}) — noise ${noise.toFixed(2)} ≥ ${cfg.noiseThreshold} (quarantena)`,
          )
          await quarantineContext(storeDir, agentKey, `noise ${noise.toFixed(2)} >= ${cfg.noiseThreshold}`)
        } else {
          console.log(`[lifecycle] FRESH ${agentLabel} (${resolved.source})`)
        }
        return params
      }

      // Turni successivi: aggiorna contesto salvato.
      if (!agentKey) {
        const resolved = resolveAgentId(system, input.directory, params)
        agentKey = resolved.key
        agentLabel = resolved.label
      }

      const completed = completedMessages(messages)
      const turns = (completed as Msg[]).filter((m) => m.role === "assistant").length

      if (turns > 0 && agentKey) {
        const currentSession = completed.slice(restoredMessagesCount)
        const noiseRatio = computeNoiseRatio(currentSession, cfg.selfReportScanWindow)
        const noiseHistory = [...lastNoiseHistory, noiseRatio].slice(-cfg.noiseHistorySize)
        const noiseScore = computeNoiseScore(noiseHistory)
        lastNoiseHistory = noiseHistory

        const ctx: StoredContext = {
          agentKey,
          agentLabel: agentLabel!,
          lastActivity: Date.now(),
          messages: completed.slice(-cfg.maxMessages),
          turns,
          noiseRatio,
          noiseHistory,
          noiseScore,
        }
        await persist(storeDir, ctx)
        await recordMetric(storeDir, {
          ts: ctx.lastActivity, agentKey, agentLabel: agentLabel!,
          event: "persist", turns, noiseRatio, noiseScore,
          estTokens: estimateTokens(ctx.messages),
        }, cfg.metricsMaxBytes)
      }

      return params
    },
  }
}

// ---------------------------------------------------------------------------
// Test exports — usati solo da tests/run.ts
// ---------------------------------------------------------------------------
export {
  decide,
  completedMessages,
  computeNoiseRatio,
  computeNoiseScore,
  computeStructuralNoise,
  resolveAgentId,
  estimateTokens,
  stripDynamicSections,
  toolSignature,
  keyToFilename,
  CONFIG_DEFAULTS,
}
export type { LifecycleConfig, StoredContext, Decision, ResolveSource }

export default {
  id: "lifecycle-manager",
  server,
}
