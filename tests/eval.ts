/**
 * lifecycle-manager — Eval Suite (E1–E5)
 *
 * Analizza lo store dei contesti e le metriche per produrre un report
 * di tuning. Supporta override da CLI per testare configurazioni alternative.
 *
 * Uso:
 *   node --experimental-strip-types .opencode/plugins/lifecycle-manager/tests/eval.ts
 *   node --experimental-strip-types .opencode/plugins/lifecycle-manager/tests/eval.ts --cacheTtlMinutes=10
 *   node --experimental-strip-types .opencode/plugins/lifecycle-manager/tests/eval.ts --synthetic
 *
 * Se lo store è vuoto, genera automaticamente dati sintetici realistici.
 */

import { readFile, writeFile, mkdir, readdir, stat, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"

import {
  decide,
  estimateTokens,
  computeNoiseScore,
  keyToFilename,
  CONFIG_DEFAULTS,
} from "../lifecycle-manager.ts"
import type { LifecycleConfig, StoredContext } from "../lifecycle-manager.ts"

// ---------------------------------------------------------------------------
// CLI arg parser
// ---------------------------------------------------------------------------

function parseArgs(): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      if (eq > 0) {
        out[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        out[arg.slice(2)] = true
      }
    }
  }
  return out
}

const args = parseArgs()

function numArg(name: string, fallback: number): number {
  const v = args[name]
  if (v === undefined || v === true) return fallback
  const n = Number(v)
  return isNaN(n) ? fallback : n
}

// ---------------------------------------------------------------------------
// Config con override da CLI
// ---------------------------------------------------------------------------

const cfg: LifecycleConfig = {
  ...CONFIG_DEFAULTS,
  cacheTtlMinutes: numArg("cacheTtlMinutes", CONFIG_DEFAULTS.cacheTtlMinutes),
  depthThreshold: numArg("depthThreshold", CONFIG_DEFAULTS.depthThreshold),
  noiseThreshold: numArg("noiseThreshold", CONFIG_DEFAULTS.noiseThreshold),
  maxMessages: numArg("maxMessages", CONFIG_DEFAULTS.maxMessages),
  selfReportScanWindow: numArg("selfReportScanWindow", CONFIG_DEFAULTS.selfReportScanWindow),
  maxContextTokens: numArg("maxContextTokens", CONFIG_DEFAULTS.maxContextTokens),
  tokenBudgetRatio: numArg("tokenBudgetRatio", CONFIG_DEFAULTS.tokenBudgetRatio),
  minTurnsForRestore: numArg("minTurnsForRestore", CONFIG_DEFAULTS.minTurnsForRestore),
  noiseHistorySize: numArg("noiseHistorySize", CONFIG_DEFAULTS.noiseHistorySize),
  quarantineRetentionDays: numArg("quarantineRetentionDays", CONFIG_DEFAULTS.quarantineRetentionDays),
  metricsMaxBytes: numArg("metricsMaxBytes", CONFIG_DEFAULTS.metricsMaxBytes),
}

// ---------------------------------------------------------------------------
// Formattazione
// ---------------------------------------------------------------------------

const W = 72
const sep = () => console.log("─".repeat(W))
const thickSep = () => console.log("═".repeat(W))

function pct(n: number, total: number): string {
  if (total === 0) return "  0%"
  return `${(n / total * 100).toFixed(1).padStart(5)}%`
}

function bar(n: number, total: number, width = 30): string {
  if (total === 0) return " ".repeat(width)
  const filled = Math.round(n / total * width)
  return "█".repeat(filled) + "░".repeat(width - filled)
}

function formatAge(ms: number): string {
  const min = Math.round(ms / 60_000)
  if (min < 60) return `${min}m`
  return `${Math.round(min / 60)}h${min % 60 > 0 ? `${min % 60}m` : ""}`
}

// ---------------------------------------------------------------------------
// Dati sintetici (se store vuoto)
// ---------------------------------------------------------------------------

interface AgentSnapshot {
  agentKey: string
  agentLabel: string
  lastActivity: number
  messages: unknown[]
  turns: number
  noiseRatio: number
  noiseHistory: number[]
  noiseScore: number
}

interface MetricLine {
  ts: number
  agentKey: string
  agentLabel: string
  event: "decision" | "persist"
  decision?: string
  turns?: number
  ageMs?: number
  noiseRatio?: number
  noiseScore?: number
  estTokens?: number
  resolveSource?: string
}

function generateSyntheticData(): { agents: AgentSnapshot[]; metrics: MetricLine[] } {
  const agents: AgentSnapshot[] = []
  const metrics: MetricLine[] = []
  const now = Date.now()

  const profiles = [
    { label: "main-za", turns: 5, noise: [0.02, 0.05, 0.03, 0.08, 0.04], age: 2 * 60_000, msgsPerTurn: 2 },
    { label: "feature-za", turns: 12, noise: [0.01, 0.03, 0.02, 0.05, 0.04], age: 4 * 60_000, msgsPerTurn: 3 },
    { label: "docs-oa", turns: 3, noise: [0.05, 0.02, 0.01], age: 8 * 60_000, msgsPerTurn: 2 },
    { label: "explore-dv", turns: 8, noise: [0.10, 0.12, 0.08, 0.15, 0.09], age: 45 * 60_000, msgsPerTurn: 2 },
    { label: "refactoring-oa", turns: 15, noise: [0.03, 0.02, 0.04, 0.03, 0.02], age: 3 * 60_000, msgsPerTurn: 4 },
    { label: "git-za", turns: 2, noise: [0.01], age: 30 * 60_000, msgsPerTurn: 2 },
    { label: "buggy-agent", turns: 6, noise: [0.40, 0.55, 0.62, 0.71, 0.78], age: 1 * 60_000, msgsPerTurn: 3 },
    { label: "noisy-agent", turns: 4, noise: [0.80, 0.85, 0.90, 0.88], age: 5 * 60_000, msgsPerTurn: 2 },
    { label: "db-dv", turns: 9, noise: [0.04, 0.06, 0.03, 0.05, 0.07], age: 15 * 60_000, msgsPerTurn: 3 },
    { label: "mobile-za", turns: 1, noise: [0.02], age: 120 * 60_000, msgsPerTurn: 2 },
    { label: "general-oa", turns: 20, noise: [0.05, 0.03, 0.04, 0.06, 0.03], age: 7 * 60_000, msgsPerTurn: 3 },
    { label: "dx-dv", turns: 7, noise: [0.15, 0.18, 0.12, 0.20, 0.14], age: 25 * 60_000, msgsPerTurn: 2 },
  ]

  for (const p of profiles) {
    const messages: unknown[] = []
    for (let t = 0; t < p.turns * p.msgsPerTurn; t++) {
      const role = t % 2 === 0 ? "user" : "assistant"
      const len = 50 + Math.floor(Math.random() * 200)
      messages.push({ role, content: `${role}-t${Math.floor(t / 2)}-${"x".repeat(len)}` })
    }

    const noiseHistory = p.noise.slice(-5)
    const noiseScore = computeNoiseScore(noiseHistory)
    const noiseRatio = noiseHistory[noiseHistory.length - 1] ?? 0

    agents.push({
      agentKey: `explicit:${p.label}`,
      agentLabel: p.label,
      lastActivity: now - p.age,
      messages,
      turns: p.turns,
      noiseRatio,
      noiseHistory,
      noiseScore,
    })

    // Genera metriche storiche per ogni sessione di questo agente
    for (let s = 0; s < noiseHistory.length; s++) {
      metrics.push({
        ts: now - p.age - (noiseHistory.length - s) * 10 * 60_000,
        agentKey: `explicit:${p.label}`,
        agentLabel: p.label,
        event: "decision",
        decision: s === 0 ? "SPAWN_FRESH" : noiseHistory[s] > 0.5 ? "SPAWN_FRESH" : "RESTORE_FULL",
        turns: Math.max(1, p.turns - (noiseHistory.length - s) * 2),
        ageMs: s === 0 ? 0 : (s * 10 + Math.floor(Math.random() * 10)) * 60_000,
        noiseRatio: noiseHistory[s],
        noiseScore: computeNoiseScore(noiseHistory.slice(0, s + 1)),
        resolveSource: "explicit",
      })
      if (s > 0) {
        metrics.push({
          ts: now - p.age - (noiseHistory.length - s) * 10 * 60_000 + 5000,
          agentKey: `explicit:${p.label}`,
          agentLabel: p.label,
          event: "persist",
          turns: Math.max(1, p.turns - (noiseHistory.length - s) * 2),
          noiseRatio: noiseHistory[s],
          noiseScore: computeNoiseScore(noiseHistory.slice(0, s + 1)),
          estTokens: estimateTokens(messages.slice(0, s * 4)),
        })
      }
    }
  }

  return { agents, metrics }
}

// ---------------------------------------------------------------------------
// Main eval
// ---------------------------------------------------------------------------

async function runEval() {

  // ── Header ──
  thickSep()
  console.log("  lifecycle-manager — Eval Report")
  console.log(`  ${new Date().toISOString()}`)
  thickSep()

  // ── Config attiva ──
  console.log("\n  Config attiva:")
  const cfgKeys: (keyof LifecycleConfig)[] = [
    "cacheTtlMinutes", "depthThreshold", "noiseThreshold",
    "maxMessages", "maxContextTokens", "tokenBudgetRatio",
    "minTurnsForRestore", "noiseHistorySize",
  ]
  for (const k of cfgKeys) {
    const isDefault = cfg[k] === CONFIG_DEFAULTS[k]
    const marker = isDefault ? "" : " ← OVERRIDE"
    console.log(`    ${k.padEnd(24)} ${String(cfg[k]).padEnd(8)}${marker}`)
  }

  // ── Carica dati ──
  let agents: AgentSnapshot[]
  let metrics: MetricLine[]
  let isSynthetic = false

  const storeDir = resolve(".opencode", "lifecycle-context")

  if (args.synthetic || !existsSync(storeDir)) {
    if (!args.synthetic && !existsSync(storeDir)) {
      console.log(`\n  ⚠️  Store non trovato (${storeDir})`)
      console.log("     Generazione dati sintetici realistici (12 agenti, 60+ eventi)")
      console.log("     Usa --synthetic per forzare, o lavora in un progetto con store reale.")
    }
    const synth = generateSyntheticData()
    agents = synth.agents
    metrics = synth.metrics
    isSynthetic = true
  } else {
    // Carica dallo store reale
    agents = []
    metrics = []

    const files = await readdir(storeDir)
    for (const f of files) {
      if (!f.endsWith(".json") || f.includes(".bak-") || f === "metrics.jsonl") continue
      try {
        const ctx = JSON.parse(await readFile(join(storeDir, f), "utf8"))
        if (ctx.agentKey && Array.isArray(ctx.messages)) {
          agents.push(ctx)
        }
      } catch { /* skip malformed */ }
    }

    const metricsPath = join(storeDir, "metrics.jsonl")
    if (existsSync(metricsPath)) {
      const lines = (await readFile(metricsPath, "utf8")).trim().split("\n")
      for (const line of lines) {
        try { metrics.push(JSON.parse(line)) } catch { /* skip */ }
      }
    }
  }

  const now = Date.now()
  const totalAgents = agents.length
  const decisionMetrics = metrics.filter((m) => m.event === "decision")
  const persistMetrics = metrics.filter((m) => m.event === "persist")

  console.log(`\n  Dataset: ${isSynthetic ? "SYNTHETIC" : "REALE"} — ${totalAgents} agenti, ${metrics.length} eventi (${decisionMetrics.length} decisioni, ${persistMetrics.length} persist)`)

  // =====================================================================
  // E1 — Decision distribution
  // =====================================================================
  sep()
  console.log("\n  E1 — Decision Distribution\n")

  // Ricalcola decisioni con la config corrente
  const decisions = { RESTORE_FULL: 0, RESTORE_WITH_MISS: 0, SPAWN_FRESH: 0 }
  const freshReasons = { noise: 0, age_turns: 0, token: 0, no_context: 0, min_turns: 0 }

  for (const agent of agents) {
    const stored: StoredContext = {
      agentKey: agent.agentKey,
      agentLabel: agent.agentLabel,
      lastActivity: agent.lastActivity,
      messages: agent.messages,
      turns: agent.turns,
      noiseRatio: agent.noiseRatio,
      noiseHistory: agent.noiseHistory,
      noiseScore: agent.noiseScore,
    }

    const d = decide(stored, now, cfg, [{ role: "user", content: "x" }])
    decisions[d]++

    if (d === "SPAWN_FRESH") {
      const noise = stored.noiseScore ?? stored.noiseRatio ?? 0
      if (noise >= cfg.noiseThreshold) freshReasons.noise++
      else if (stored.turns < cfg.minTurnsForRestore) freshReasons.min_turns++
      else if (cfg.maxContextTokens > 0) {
        const est = estimateTokens(stored.messages) + estimateTokens([{ role: "user", content: "x" }])
        const budget = Math.floor(cfg.maxContextTokens * cfg.tokenBudgetRatio)
        if (est > budget) freshReasons.token++
        else freshReasons.age_turns++
      } else {
        freshReasons.age_turns++
      }
    }
  }

  console.log(`    RESTORE_FULL        ${pct(decisions.RESTORE_FULL, totalAgents)}  ${bar(decisions.RESTORE_FULL, totalAgents)}  ${decisions.RESTORE_FULL}/${totalAgents}`)
  console.log(`    RESTORE_WITH_MISS   ${pct(decisions.RESTORE_WITH_MISS, totalAgents)}  ${bar(decisions.RESTORE_WITH_MISS, totalAgents)}  ${decisions.RESTORE_WITH_MISS}/${totalAgents}`)
  console.log(`    SPAWN_FRESH         ${pct(decisions.SPAWN_FRESH, totalAgents)}  ${bar(decisions.SPAWN_FRESH, totalAgents)}  ${decisions.SPAWN_FRESH}/${totalAgents}`)

  if (decisions.SPAWN_FRESH > 0) {
    console.log(`\n    SPAWN_FRESH breakdown:`)
    console.log(`      noise           ${String(freshReasons.noise).padStart(3)}  (noiseScore ≥ ${cfg.noiseThreshold})`)
    console.log(`      age/turns       ${String(freshReasons.age_turns).padStart(3)}  (TTL scaduto + turns < depth)`)
    console.log(`      token overflow  ${String(freshReasons.token).padStart(3)}  (est > budget)`)
    console.log(`      min turns       ${String(freshReasons.min_turns).padStart(3)}  (turns < minTurnsForRestore)`)
  }

  // Consiglio E1
  const restoreRate = (decisions.RESTORE_FULL + decisions.RESTORE_WITH_MISS) / totalAgents * 100
  console.log(`\n    Restore rate: ${restoreRate.toFixed(1)}%`)
  if (restoreRate < 15) {
    console.log(`    ⚠️  Restore rate molto basso (< 15%). Considera: cacheTtlMinutes × 2`)
  } else if (restoreRate > 80) {
    console.log(`    ⚠️  Restore rate molto alto (> 80%). Le sessioni FRESH sono rare — verifica che non siano stantie.`)
  } else {
    console.log(`    ✓ Restore rate nella fascia accettabile (15–80%).`)
  }

  // =====================================================================
  // E2 — Noise distribution
  // =====================================================================
  sep()
  console.log("\n  E2 — Noise Score Distribution\n")

  // Bucket di noise
  const buckets = [
    { label: "0.00–0.10", min: 0, max: 0.10 },
    { label: "0.10–0.20", min: 0.10, max: 0.20 },
    { label: "0.20–0.30", min: 0.20, max: 0.30 },
    { label: "0.30–0.40", min: 0.30, max: 0.40 },
    { label: "0.40–0.50", min: 0.40, max: 0.50 },
    { label: "0.50–0.60", min: 0.50, max: 0.60 },
    { label: "0.60–0.70", min: 0.60, max: 0.70 },
    { label: "0.70–0.75", min: 0.70, max: 0.75 },
    { label: "0.75–0.80", min: 0.75, max: 0.80 },
    { label: "0.80–0.90", min: 0.80, max: 0.90 },
    { label: "0.90–1.00", min: 0.90, max: 1.00 },
  ]

  let quarantined = 0
  let borderline = 0

  for (const b of buckets) {
    const count = agents.filter((a) => {
      const ns = a.noiseScore ?? 0
      return ns >= b.min && ns < b.max
    }).length
    const marker = b.min >= cfg.noiseThreshold ? " ✗ QUARANTENA" : ""
    const borderMarker = b.min >= cfg.noiseThreshold - 0.05 && b.max <= cfg.noiseThreshold ? " ← borderline" : ""
    if (count > 0 || marker || borderMarker) {
      console.log(`    ${b.label}  ${bar(count, totalAgents, 20)} ${String(count).padStart(3)}${marker}${borderMarker}`)
    }
    if (b.min >= cfg.noiseThreshold) quarantined += count
    if (b.min >= cfg.noiseThreshold - 0.05 && b.max <= cfg.noiseThreshold) borderline += count
  }

  console.log(`\n    Soglia: ${cfg.noiseThreshold} | Quarantinati: ${quarantined}/${totalAgents} (${pct(quarantined, totalAgents).trim()}) | Borderline: ${borderline}`)

  if (quarantined > 0) {
    const qAgents = agents.filter((a) => (a.noiseScore ?? 0) >= cfg.noiseThreshold)
    console.log(`\n    Agenti in quarantena:`)
    for (const a of qAgents) {
      console.log(`      ${a.agentLabel.padEnd(20)} noise=${(a.noiseScore ?? 0).toFixed(3)}  turns=${a.turns}  history=[${a.noiseHistory.map(n => n.toFixed(2)).join(", ")}]`)
    }
  }

  // Consiglio E2
  const qPct = quarantined / totalAgents * 100
  if (qPct > 30) {
    console.log(`\n    ⚠️  Troppi quarantinati (> 30%). Alza noiseThreshold + 0.10`)
  } else if (qPct < 5 && totalAgents > 5) {
    console.log(`\n    ⚠️  Quasi nessun quarantinato (< 5%). La soglia potrebbe essere troppo alta.`)
  } else {
    console.log(`\n    ✓ Fascia quarantena nella norma (10–25%).`)
  }

  // =====================================================================
  // E3 — Sessioni per quarantena (reattività)
  // =====================================================================
  sep()
  console.log("\n  E3 — Sessioni per Quarantena (Reattività)\n")

  // Simula: quanti turni rumorosi consecutivi servono per crossare la soglia?
  const noiseLevels = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0]
  console.log("    Quante sessioni rumorose consecutive per triggerare quarantena:")
  console.log(`    (partendo da history pulita, noiseHistorySize=${cfg.noiseHistorySize})\n`)

  for (const level of noiseLevels) {
    const history: number[] = [0] // parte pulita
    let sessions = 0
    while (true) {
      history.push(level)
      if (history.length > cfg.noiseHistorySize) history.shift()
      sessions++
      const score = computeNoiseScore(history)
      if (score >= cfg.noiseThreshold || sessions > 20) break
    }
    const scoreBefore = computeNoiseScore([...history.slice(0, -1), level])
    console.log(`    noise ${level.toFixed(1)}  →  ${sessions} sessioni  (score finale: ${scoreBefore.toFixed(3)})`)
  }

  // Consiglio E3
  const sessionsFor08 = (() => {
    const h = [0]
    let s = 0
    while (true) {
      h.push(0.8)
      if (h.length > cfg.noiseHistorySize) h.shift()
      s++
      if (computeNoiseScore(h) >= cfg.noiseThreshold || s > 20) return s
    }
  })()

  if (sessionsFor08 <= 1) {
    console.log(`\n    ⚠️  TROPPO REATTIVO: 1 sola sessione rumorosa triggera quarantena. Aumenta noiseHistorySize a 3+.`)
  } else if (sessionsFor08 <= 4) {
    console.log(`\n    ✓ EQUILIBRATO: ${sessionsFor08} sessioni per quarantena.`)
  } else {
    console.log(`\n    ⚠️  LENTO: ${sessionsFor08} sessioni per quarantena. Un agente degradato persiste troppo. Diminuisci noiseHistorySize.`)
  }

  // =====================================================================
  // E4 — Token budget analysis
  // =====================================================================
  sep()
  console.log("\n  E4 — Token Budget Analysis\n")

  if (cfg.maxContextTokens > 0) {
    const budget = Math.floor(cfg.maxContextTokens * cfg.tokenBudgetRatio)
    console.log(`    maxContextTokens: ${cfg.maxContextTokens.toLocaleString()} | tokenBudgetRatio: ${cfg.tokenBudgetRatio}`)
    console.log(`    Budget effettivo: ${budget.toLocaleString()} token\n`)

    console.log(`    ${"Agente".padEnd(22)} ${"Est. Token".padStart(10)} ${"% Budget".padStart(9)} ${"Bar".padEnd(25)} Decisione`)

    let totalEst = 0
    let overBudget = 0

    const agentEsts = agents.map((a) => {
      const est = estimateTokens(a.messages)
      const pctBudget = est / budget * 100
      const d = decide(
        {
          agentKey: a.agentKey, agentLabel: a.agentLabel,
          lastActivity: now - 3 * 60_000, // within TTL
          messages: a.messages, turns: a.turns,
          noiseRatio: a.noiseRatio, noiseHistory: a.noiseHistory, noiseScore: a.noiseScore,
        },
        now, cfg, [{ role: "user", content: "x" }],
      )
      totalEst += est
      if (est > budget) overBudget++
      return { label: a.agentLabel, est, pctBudget, decision: d }
    }).sort((a, b) => b.est - a.est)

    for (const a of agentEsts) {
      const barStr = bar(Math.min(a.est, budget), budget, 20)
      const marker = a.decision === "SPAWN_FRESH" ? " ✗ FRESH" : ""
      console.log(`    ${a.label.padEnd(22)} ${String(a.est.toLocaleString()).padStart(10)} ${String(a.pctBudget.toFixed(1) + "%").padStart(9)} ${barStr}${marker}`)
    }

    console.log(`\n    Media stimata: ${Math.round(totalEst / totalAgents).toLocaleString()} token | Overflow: ${overBudget}/${totalAgents} agenti`)
    console.log(`    Nota: l'estimatore ha un bias sistematico ~+20% → budget reale ≈ ${Math.round(budget / 1.20).toLocaleString()} token`)

    if (overBudget > totalAgents * 0.5) {
      console.log(`\n    ⚠️  Più del 50% degli agenti supera il budget. Abbassa maxContextTokens o tokenBudgetRatio.`)
    }
  } else {
    console.log("    maxContextTokens = 0 → check disabilitato. Nessun dato da analizzare.")
  }

  // =====================================================================
  // E5 — Decision matrix (age × turns)
  // =====================================================================
  sep()
  console.log("\n  E5 — Decision Matrix: age × turns\n")

  const ageBuckets = [
    { label: "< TTL", minMs: 0, maxMs: cfg.cacheTtlMinutes * 60_000 },
    { label: "1-2×TTL", minMs: cfg.cacheTtlMinutes * 60_000, maxMs: cfg.cacheTtlMinutes * 2 * 60_000 },
    { label: "2-5×TTL", minMs: cfg.cacheTtlMinutes * 2 * 60_000, maxMs: cfg.cacheTtlMinutes * 5 * 60_000 },
    { label: "> 5×TTL", minMs: cfg.cacheTtlMinutes * 5 * 60_000, maxMs: Infinity },
  ]

  const turnBuckets = [1, 3, 5, 8, 10, 15, 20]

  // Header
  let header = "    " + "age \\ turns".padEnd(12)
  for (const t of turnBuckets) {
    header += ` ${String(t).padStart(5)}`
  }
  console.log(header)
  console.log("    " + "─".repeat(12 + turnBuckets.length * 6))

  for (const age of ageBuckets) {
    let row = `    ${age.label.padEnd(12)}`
    for (const turns of turnBuckets) {
      // Crea un contesto fittizio con noise=0
      const fakeMsgs = Array.from({ length: turns * 2 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: "x".repeat(50),
      }))

      // Calcola l'età come punto medio del bucket
      const midAge = age.maxMs === Infinity ? age.minMs * 2 : (age.minMs + age.maxMs) / 2

      const d = decide(
        {
          agentKey: "explicit:test", agentLabel: "test",
          lastActivity: now - midAge,
          messages: fakeMsgs, turns,
          noiseRatio: 0, noiseHistory: [0], noiseScore: 0,
        },
        now, cfg, [{ role: "user", content: "x" }],
      )

      const sym = d === "RESTORE_FULL" ? " FULL" : d === "RESTORE_WITH_MISS" ? " MISS" : "  FRS"
      row += ` ${sym}`
    }
    console.log(row)
  }

  console.log(`\n    FULL = RESTORE_FULL (cache hit) | MISS = RESTORE_WITH_MISS (cache miss, turno profondo) | FRS = SPAWN_FRESH`)

  // Conta quanti agenti cadono in ogni cella
  console.log(`\n    Distribuzione agenti reali:`)
  let matrixCounts: Record<string, number> = {}
  for (const a of agents) {
    const age = now - a.lastActivity
    let ageLabel: string
    if (age < cfg.cacheTtlMinutes * 60_000) ageLabel = "< TTL"
    else if (age < cfg.cacheTtlMinutes * 2 * 60_000) ageLabel = "1-2×TTL"
    else if (age < cfg.cacheTtlMinutes * 5 * 60_000) ageLabel = "2-5×TTL"
    else ageLabel = "> 5×TTL"
    const key = `${ageLabel}/${a.turns}t`
    matrixCounts[key] = (matrixCounts[key] || 0) + 1
  }
  const sortedKeys = Object.entries(matrixCounts).sort((a, b) => b[1] - a[1])
  for (const [k, v] of sortedKeys.slice(0, 8)) {
    console.log(`      ${k.padEnd(16)} ${v} ${v === 1 ? "agente" : "agenti"}`)
  }

  // =====================================================================
  // Agent detail table
  // =====================================================================
  sep()
  console.log("\n  Agent Detail Table\n")

  console.log(`  ${"Agente".padEnd(20)} ${"Turni".padStart(5)} ${"Msgs".padStart(5)} ${"Noise".padStart(6)} ${"Age".padStart(6)} ${"Tokens".padStart(8)} ${"Decisione".padEnd(20)}`)

  const sorted = [...agents].sort((a, b) => {
    const da = decide({
      agentKey: a.agentKey, agentLabel: a.agentLabel,
      lastActivity: a.lastActivity, messages: a.messages, turns: a.turns,
      noiseRatio: a.noiseRatio, noiseHistory: a.noiseHistory, noiseScore: a.noiseScore,
    }, now, cfg, [{ role: "user", content: "x" }])
    const db = decide({
      agentKey: b.agentKey, agentLabel: b.agentLabel,
      lastActivity: b.lastActivity, messages: b.messages, turns: b.turns,
      noiseRatio: b.noiseRatio, noiseHistory: b.noiseHistory, noiseScore: b.noiseScore,
    }, now, cfg, [{ role: "user", content: "x" }])
    const order = { RESTORE_FULL: 0, RESTORE_WITH_MISS: 1, SPAWN_FRESH: 2 }
    return order[da] - order[db]
  })

  for (const a of sorted) {
    const stored: StoredContext = {
      agentKey: a.agentKey, agentLabel: a.agentLabel,
      lastActivity: a.lastActivity, messages: a.messages, turns: a.turns,
      noiseRatio: a.noiseRatio, noiseHistory: a.noiseHistory, noiseScore: a.noiseScore,
    }
    const d = decide(stored, now, cfg, [{ role: "user", content: "x" }])
    const est = estimateTokens(a.messages)
    const age = formatAge(now - a.lastActivity)
    const noise = (a.noiseScore ?? 0).toFixed(3)

    console.log(`  ${a.agentLabel.padEnd(20)} ${String(a.turns).padStart(5)} ${String(a.messages.length).padStart(5)} ${noise.padStart(6)} ${age.padStart(6)} ${String(est.toLocaleString()).padStart(8)} ${d}`)
  }

  // =====================================================================
  // Metrics history (se disponibili)
  // =====================================================================
  if (decisionMetrics.length > 0) {
    sep()
    console.log("\n  Metriche Storiche (ultime 20 decisioni)\n")

    const recent = decisionMetrics.slice(-20)
    console.log(`  ${"Timestamp".padEnd(12)} ${"Agente".padEnd(18)} ${"Decisione".padEnd(20)} ${"Turns".padStart(5)} ${"Age".padStart(6)} ${"Noise".padStart(6)}`)
    for (const m of recent) {
      const ts = new Date(m.ts).toLocaleTimeString()
      const age = m.ageMs ? formatAge(m.ageMs) : "-"
      const noise = m.noiseScore?.toFixed(3) ?? "-"
      console.log(`  ${ts.padEnd(12)} ${(m.agentLabel ?? "").padEnd(18)} ${(m.decision ?? "").padEnd(20)} ${String(m.turns ?? "-").padStart(5)} ${age.padStart(6)} ${noise.padStart(6)}`)
    }
  }

  // =====================================================================
  // Consigli finali
  // =====================================================================
  thickSep()
  console.log("\n  📋 Raccomandazioni\n")

  const recs: string[] = []

  if (restoreRate < 15) recs.push(`cacheTtlMinutes: ${cfg.cacheTtlMinutes} → ${cfg.cacheTtlMinutes * 2} (restore rate ${restoreRate.toFixed(0)}% troppo basso)`)
  if (qPct > 30) recs.push(`noiseThreshold: ${cfg.noiseThreshold} → ${cfg.noiseThreshold + 0.10} (troppi quarantinati ${qPct.toFixed(0)}%)`)
  if (qPct < 5 && totalAgents > 5) recs.push(`noiseThreshold: ${cfg.noiseThreshold} → ${cfg.noiseThreshold - 0.10} (nessun quarantinato, soglia troppo alta)`)
  if (sessionsFor08 <= 1) recs.push(`noiseHistorySize: ${cfg.noiseHistorySize} → ${cfg.noiseHistorySize + 2} (troppo reattivo, 1 sessione = quarantena)`)
  if (sessionsFor08 > 5) recs.push(`noiseHistorySize: ${cfg.noiseHistorySize} → ${Math.max(2, cfg.noiseHistorySize - 2)} (troppo lento, ${sessionsFor08} sessioni per quarantena)`)

  if (recs.length === 0) {
    console.log("    ✓ Config corrente bilanciata. Nessuna modifica necessaria.")
  } else {
    for (const r of recs) {
      console.log(`    → ${r}`)
    }
  }

  if (isSynthetic) {
    console.log(`\n    ⚠️  Dati SYNTHETIC — le raccomandazioni sono indicative.`)
    console.log(`    Esegui l'eval in un progetto reale per risultati significativi.`)
  }

  console.log()
  thickSep()
  console.log(`  Eval completata: ${totalAgents} agenti, ${decisionMetrics.length} decisioni, ${persistMetrics.length} persist`)
  thickSep()
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

runEval().catch((e) => {
  console.error("\n💥 Errore eval:", e)
  process.exit(1)
})
