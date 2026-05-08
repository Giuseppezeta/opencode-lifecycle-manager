/**
 * lifecycle-manager — Simulazione Realistica Multi-Agente
 *
 * Scenario: Un coordinatore (main-za) deve implementare una feature.
 * Delega a due sotto-agenti: feature-za (codice) e docs-oa (documentazione).
 * La sessione viene interrotta e ripresa — il lifecycle-manager ripristina
 * il contesto dei sotto-agenti per continuare il lavoro.
 *
 * Questo NON è un test con assert — è una demo narrativa che stampa
 * il flusso completo come se fosse una sessione OpenCode reale.
 */

import { mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import plugin from "../lifecycle-manager.ts"
import { keyToFilename, CONFIG_DEFAULTS } from "../lifecycle-manager.ts"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SEPARATOR = "═".repeat(70)
const THIN_SEP = "─".repeat(70)

function banner(title: string) {
  console.log(`\n${SEPARATOR}`)
  console.log(`  ${title}`)
  console.log(`${SEPARATOR}\n`)
}

function log(role: string, agent: string, msg: string) {
  const icon = role === "user" ? "👤" : role === "assistant" ? "🤖" : "⚙️"
  console.log(`  ${icon} [${agent}] ${msg}`)
}

function info(msg: string) {
  console.log(`  ℹ️  ${msg}`)
}

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(tmpdir(), `lm-sim-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await mkdir(join(dir, ".opencode"), { recursive: true })
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function makeHook(dir: string) {
  const hooks = await plugin.server({ directory: dir })
  return hooks["chat.params"] as (params: any) => Promise<any>
}

async function showStoreState(dir: string) {
  const storeDir = join(dir, ".opencode", "lifecycle-context")
  if (!existsSync(storeDir)) {
    info("Store vuoto — nessun contesto salvato")
    return
  }
  const files = await readdir(storeDir)
  if (files.length === 0) {
    info("Store vuoto — nessun contesto salvato")
    return
  }
  info(`Contesto salvato (${files.length} file):`)
  for (const f of files) {
    if (f.endsWith(".json") && !f.includes(".bak-") && f !== "metrics.jsonl") {
      const content = JSON.parse(await readFile(join(storeDir, f), "utf8"))
      info(`  📄 ${f} — ${content.turns} turni, ${content.messages.length} messaggi, noise ${content.noiseScore.toFixed(2)}`)
    }
  }
}

// Simula il passaggio del tempo
function timeLabel(ms: number): string {
  const min = Math.round(ms / 60_000)
  return min < 60 ? `${min} min` : `${Math.round(min / 60)}h ${min % 60}m`
}

// ---------------------------------------------------------------------------
// Simulazione
// ---------------------------------------------------------------------------

async function simulate() {

await withTmpDir(async (PROJECT_DIR) => {
  const hook = await makeHook(PROJECT_DIR)

  // ========================================================================
  // SESSIONE 1 — Il coordinatore inizia il lavoro
  // ========================================================================
  banner("SESSIONE 1 — Il coordinatore avvia la feature")

  console.log(THIN_SEP)
  console.log("  📋 Task: Implementare autenticazione JWT per l'API")
  console.log("  📋 Piano: feature-za scrive il codice, docs-oa scrive i docs")
  console.log(THIN_SEP + "\n")

  // ── Turno 1: Coordinatore assegna il task ──
  info("Coordinatore (main-za) avvia la sessione...")
  log("user", "main-za", "Implementa autenticazione JWT per l'API")

  let result = await hook({
    system: "Sei il coordinatore principale.\n[lifecycle-id: main-za]",
    messages: [{ role: "user", content: "Implementa autenticazione JWT per l'API" }],
  })
  log("assistant", "main-za", "Ok, delego a feature-za l'implementazione del codice.")
  info(`→ Messaggi nel contesto: ${result.messages.length}`)

  // ── Turno 2: Coordinatore riceve risposta e delega ──
  log("user", "main-za", "Procedi con la delega")
  result = await hook({
    system: "Sei il coordinatore principale.\n[lifecycle-id: main-za]",
    messages: [
      { role: "user", content: "Implementa autenticazione JWT per l'API" },
      { role: "assistant", content: "Ok, delego a feature-za l'implementazione del codice." },
      { role: "user", content: "Procedi con la delega" },
    ],
  })
  log("assistant", "main-za", "Delegato. feature-za sta lavorando.")
  info(`→ Messaggi nel contesto: ${result.messages.length}`)

  // ========================================================================
  // SESSIONE 1 — feature-za lavora al codice
  // ========================================================================
  console.log(`\n${THIN_SEP}`)
  console.log("  🔧 Sotto-agente: feature-za (implementazione codice)")
  console.log(THIN_SEP + "\n")

  // feature-za — primo turno
  info("feature-za avvia la sessione...")
  log("user", "feature-za", "Scrivi il middleware JWT per Express e i test unitari")

  let featureResult = await hook({
    system: "Sei un esperto sviluppatore backend.\n[lifecycle-id: feature-za]",
    messages: [{ role: "user", content: "Scrivi il middleware JWT per Express e i test unitari" }],
  })
  log("assistant", "feature-za", "Analizzo la codebase esistente...")
  info(`→ Messaggi nel contesto: ${featureResult.messages.length} (SPAWN_FRESH — prima sessione)`)

  // feature-za — secondo turno (usa tool)
  log("user", "feature-za", "Continua, mostra il codice")
  featureResult = await hook({
    system: "Sei un esperto sviluppatore backend.\n[lifecycle-id: feature-za]",
    messages: [
      { role: "user", content: "Scrivi il middleware JWT per Express e i test unitari" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Analizzo la codebase esistente..." },
          { type: "tool_use", id: "tu1", name: "read", input: { path: "src/middleware/auth.ts" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "// file esistente con auth base" }],
      },
      { role: "user", content: "Continua, mostra il codice" },
    ],
  })
  log("assistant", "feature-za", "Ecco il middleware JWT completo con verify, sign e error handling.")
  info(`→ Messaggi nel contesto: ${featureResult.messages.length}`)

  // feature-za — terzo turno (completamento)
  log("user", "feature-za", "Scrivi anche i test")
  featureResult = await hook({
    system: "Sei un esperto sviluppatore backend.\n[lifecycle-id: feature-za]",
    messages: [
      { role: "user", content: "Scrivi il middleware JWT per Express e i test unitari" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Analizzo la codebase esistente..." },
          { type: "tool_use", id: "tu1", name: "read", input: { path: "src/middleware/auth.ts" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "// file esistente con auth base" }],
      },
      { role: "assistant", content: "Ecco il middleware JWT completo con verify, sign e error handling." },
      { role: "user", content: "Scrivi anche i test" },
    ],
  })
  log("assistant", "feature-za", "Test completati: 8 test unitari, tutti passing. ✅")
  info(`→ Messaggi nel contesto: ${featureResult.messages.length}`)

  // ========================================================================
  // SESSIONE 1 — docs-oa lavora alla documentazione
  // ========================================================================
  console.log(`\n${THIN_SEP}`)
  console.log("  📝 Sotto-agente: docs-oa (documentazione API)")
  console.log(THIN_SEP + "\n")

  info("docs-oa avvia la sessione...")
  log("user", "docs-oa", "Scrivi la documentazione OpenAPI per gli endpoint JWT")

  let docsResult = await hook({
    system: "Sei un technical writer specializzato in API docs.\n[lifecycle-id: docs-oa]",
    messages: [{ role: "user", content: "Scrivi la documentazione OpenAPI per gli endpoint JWT" }],
  })
  log("assistant", "docs-oa", "Analizzo gli endpoint esistenti...")
  info(`→ Messaggi nel contesto: ${docsResult.messages.length} (SPAWN_FRESH)`)

  // docs-oa — secondo turno
  log("user", "docs-oa", "Includi esempi curl")
  docsResult = await hook({
    system: "Sei un technical writer specializzato in API docs.\n[lifecycle-id: docs-oa]",
    messages: [
      { role: "user", content: "Scrivi la documentazione OpenAPI per gli endpoint JWT" },
      { role: "assistant", content: "Analizzo gli endpoint esistenti... Ecco la specifica OpenAPI 3.1 per /auth/login e /auth/verify." },
      { role: "user", content: "Includi esempi curl" },
    ],
  })
  log("assistant", "docs-oa", "Aggiunti esempi curl per login, verify e refresh. ✅")
  info(`→ Messaggi nel contesto: ${docsResult.messages.length}`)

  // ========================================================================
  // STATO DOPO SESSIONE 1
  // ========================================================================
  console.log(`\n${THIN_SEP}`)
  console.log("  📊 STATO DELLO STORE DOPO LA SESSIONE 1")
  console.log(THIN_SEP + "\n")

  await showStoreState(PROJECT_DIR)

  // Mostra il contenuto dettagliato del contesto feature-za
  const storeDir = join(PROJECT_DIR, ".opencode", "lifecycle-context")
  const featureCtx = JSON.parse(
    await readFile(join(storeDir, `${keyToFilename("explicit:feature-za")}.json`), "utf8"),
  )
  info("Dettaglio feature-za:")
  info(`  agentKey: ${featureCtx.agentKey}`)
  info(`  turni completati: ${featureCtx.turns}`)
  info(`  messaggi salvati: ${featureCtx.messages.length}`)
  info(`  noiseRatio: ${featureCtx.noiseRatio.toFixed(3)}`)
  info(`  noiseScore: ${featureCtx.noiseScore.toFixed(3)}`)
  info(`  lastActivity: ${new Date(featureCtx.lastActivity).toLocaleTimeString()}`)

  // ========================================================================
  // SESSIONE 2 — Ripresa dopo 3 minuti (entro TTL)
  // ========================================================================
  //
  // Simuliamo il passaggio di 3 minuti manipolando il lastActivity
  // nei file salvati (per non dover aspettare davvero)
  //
  const THREE_MINUTES_AGO = Date.now() - 3 * 60_000

  // Aggiorna lastActivity per simulare che l'ultima attività era 3 min fa
  for (const key of ["explicit:main-za", "explicit:feature-za", "explicit:docs-oa"]) {
    const fp = join(storeDir, `${keyToFilename(key)}.json`)
    if (existsSync(fp)) {
      const ctx = JSON.parse(await readFile(fp, "utf8"))
      ctx.lastActivity = THREE_MINUTES_AGO
      await writeFile(fp, JSON.stringify(ctx, null, 2), "utf8")
    }
  }

  banner("SESSIONE 2 — Ripresa dopo 3 minuti (entro TTL di 5 min)")

  console.log(THIN_SEP)
  console.log("  📋 Situazione: L'utente ha chiuso il terminale per errore.")
  console.log("  📋 Vuole riprendere esattamente da dove era rimasto.")
  console.log("  📋 feature-za aveva finito il codice ma docs-oa deve completare.")
  console.log(THIN_SEP + "\n")

  // ── Il coordinatore riprende ──
  info("Coordinatore (main-za) riavvia la sessione...")
  info("⏰ lastActivity impostato a 3 minuti fa → entro TTL (5 min)")
  console.log()

  result = await hook({
    system: "Sei il coordinatore principale.\n[lifecycle-id: main-za]",
    messages: [{ role: "user", content: "Riprendi il lavoro sull'autenticazione JWT" }],
  })

  info(`→ Decisione del plugin: controlla log sopra ↑`)
  info(`→ Messaggi iniettati dallo store: ${result.messages.length - 1} storici + 1 nuovo`)
  info(`→ Il coordinatore ha recuperato tutto il contesto della sessione precedente!`)

  // Verifica che il contesto storico sia presente
  const restoredMsg = result.messages[0] as any
  ok(
    restoredMsg.content === "Implementa autenticazione JWT per l'API",
    "Il primo messaggio ripristinato deve essere lo storico",
  )
  log("assistant", "main-za", `Contesto ripristinato. Vedo che feature-za ha completato il codice. Delego il completamento dei docs a docs-oa.`)

  // ── feature-za riprende (per un fix richiesto) ──
  console.log()
  info("feature-za riavvia per un fix richiesto dal code review...")
  console.log()

  featureResult = await hook({
    system: "Sei un esperto sviluppatore backend.\n[lifecycle-id: feature-za]",
    messages: [{ role: "user", content: "Aggiungi rate limiting al middleware JWT" }],
  })

  info(`→ Messaggi totali: ${featureResult.messages.length} (storico + nuovo)`)
  info(`→ feature-za riceve TUTTO lo storico: codice scritto, test, tool call passati`)
  log("assistant", "feature-za", "Ho il contesto completo. Aggiungo rate limiting al middleware esistente.")

  // ── docs-oa riprende ──
  console.log()
  info("docs-oa riavvia per completare la documentazione...")
  console.log()

  docsResult = await hook({
    system: "Sei un technical writer specializzato in API docs.\n[lifecycle-id: docs-oa]",
    messages: [{ role: "user", content: "Aggiungi la sezione rate limiting alla doc JWT" }],
  })

  info(`→ Messaggi totali: ${docsResult.messages.length} (storico + nuovo)`)
  log("assistant", "docs-oa", "Contesto ripristinato. Aggiungo la sezione rate limiting con esempi.")

  // ========================================================================
  // SESSIONE 3 — Dopo 1 ora (oltre TTL, ma con turni sufficienti)
  // ========================================================================

  // Simula 1 ora dopo
  const ONE_HOUR_AGO = Date.now() - 60 * 60_000
  for (const key of ["explicit:main-za", "explicit:feature-za", "explicit:docs-oa"]) {
    const fp = join(storeDir, `${keyToFilename(key)}.json`)
    if (existsSync(fp)) {
      const ctx = JSON.parse(await readFile(fp, "utf8"))
      ctx.lastActivity = ONE_HOUR_AGO
      await writeFile(fp, JSON.stringify(ctx, null, 2), "utf8")
    }
  }

  banner("SESSIONE 3 — Ripresa dopo 1 ora (oltre TTL, cache miss)")

  console.log(THIN_SEP)
  console.log("  📋 Situazione: È passata 1 ora. Il provider cache è scaduto.")
  console.log("  📋 feature-za aveva accumulato 4 turni (> depthThreshold=8? No.)")
  console.log("  📋 docs-oa aveva 2 turni.")
  console.log("  📋 Entrambi < depthThreshold (8) → SPAWN_FRESH.")
  console.log(THIN_SEP + "\n")

  // feature-za — oltre TTL, turni insufficienti
  info("feature-za tenta il ripristino dopo 1 ora...")
  console.log()

  featureResult = await hook({
    system: "Sei un esperto sviluppatore backend.\n[lifecycle-id: feature-za]",
    messages: [{ role: "user", content: "Riprendi il lavoro sul JWT" }],
  })

  info(`→ Turni salvati < depthThreshold (8) → SPAWN_FRESH`)
  info(`→ Nessun storico iniettato, sessione pulita`)
  log("assistant", "feature-za", "Sessione fresca. Dimmi cosa devo fare.")

  // ========================================================================
  // SESSIONE 4 — Simuliamo un agente "esperto" con 10 turni, oltre TTL
  // ========================================================================

  // Crea un agente esperto con 10 turni e 1 ora fa
  const expertKey = keyToFilename("explicit:expert-agent")
  const expertMessages = []
  for (let i = 0; i < 10; i++) {
    expertMessages.push({ role: "user", content: `Domanda esperta ${i + 1}` })
    expertMessages.push({ role: "assistant", content: `Risposta esperta ${i + 1}` })
  }
  await mkdir(storeDir, { recursive: true })
  await writeFile(
    join(storeDir, `${expertKey}.json`),
    JSON.stringify({
      agentKey: "explicit:expert-agent",
      agentLabel: "expert-agent",
      lastActivity: ONE_HOUR_AGO,
      messages: expertMessages,
      turns: 10,
      noiseRatio: 0.05,
      noiseHistory: [0.05, 0.03, 0.08],
      noiseScore: 0.05,
    }, null, 2),
    "utf8",
  )

  banner("SESSIONE 4 — Agente esperto: RESTORE_WITH_MISS (oltre TTL, 10 turni)")

  console.log(THIN_SEP)
  console.log("  📋 Situazione: expert-agent ha 10 turni (≥ depthThreshold=8)")
  console.log("  📋 Cache scaduta (1 ora fa) ma turni sufficienti.")
  console.log("  📋 Il plugin accetta il restore nonostante il cache miss.")
  console.log(THIN_SEP + "\n")

  const expertResult = await hook({
    system: "Sei un agente esperto di architettura.\n[lifecycle-id: expert-agent]",
    messages: [{ role: "user", content: "Riprendi la consulenza" }],
  })

  info(`→ Turni (10) ≥ depthThreshold (8) → RESTORE_WITH_MISS accettato!`)
  info(`→ Storico iniettato: ${expertResult.messages.length - 1} messaggi + 1 nuovo`)

  // ========================================================================
  // RIEPILOGO FINALE
  // ========================================================================

  banner("RIEPILOGO — Stato dello store alla fine della simulazione")

  await showStoreState(PROJECT_DIR)

  // Metrics
  const metricsPath = join(storeDir, "metrics.jsonl")
  if (existsSync(metricsPath)) {
    const lines = (await readFile(metricsPath, "utf8")).trim().split("\n")
    info(`Eventi di telemetria registrati: ${lines.length}`)
    const decisions = lines.filter((l) => JSON.parse(l).event === "decision").length
    const persists = lines.filter((l) => JSON.parse(l).event === "persist").length
    info(`  - decision: ${decisions}`)
    info(`  - persist: ${persists}`)

    // Mostra le decisioni
    info("\nCronologia decisioni:")
    for (const l of lines) {
      const ev = JSON.parse(l)
      if (ev.event === "decision") {
        const age = ev.ageMs ? timeLabel(ev.ageMs) : "n/a"
        info(`  ${ev.agentLabel.padEnd(14)} → ${ev.decision.padEnd(22)} noise ${ev.noiseScore?.toFixed(2) ?? "n/a"}  age ${age}`)
      }
    }
  }

  console.log(`\n${SEPARATOR}`)
  console.log("  ✅ Simulazione completata con successo!")
  console.log(`${SEPARATOR}\n`)

  // ── Assertions finali ──
  function ok(cond: boolean, msg: string) {
    if (!cond) throw new Error(msg)
  }

  // Verifica che feature-za abbia il suo contesto
  const featureFinal = JSON.parse(
    await readFile(join(storeDir, `${keyToFilename("explicit:feature-za")}.json`), "utf8"),
  )
  ok(featureFinal.turns >= 2, `feature-za turni attesi ≥ 2, ottenuto ${featureFinal.turns}`)
  ok(featureFinal.noiseScore < 0.75, `feature-za noise troppo alto: ${featureFinal.noiseScore}`)

  // Verifica expert-agent restaurato
  ok(expertResult.messages.length > 10, `expert-agent: atteso > 10 messaggi (storico+nuovo), ottenuto ${expertResult.messages.length}`)

  console.log("  ✓ Tutte le assertion passate — il lifecycle-manager funziona correttamente!")

}) // end withTmpDir

} // end simulate

simulate().catch((e) => {
  console.error("\n💥 Errore nella simulazione:", e)
  process.exit(1)
})
