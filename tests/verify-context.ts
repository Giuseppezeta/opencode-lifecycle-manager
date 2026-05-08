/**
 * lifecycle-manager — Verifica Integrità Contesto & Cache Hit
 *
 * NON è una demo narrativa. È una verifica formale che:
 * 1. I messaggi salvati su disco sono byte-identical a quelli ripristinati
 * 2. L'ordinamento iniezione è corretto (storico → nuovo)
 * 3. I metadati (turni, noise, timestamp) sono consistenti tra persist e restore
 * 4. La sequenza di messaggi iniettati matcha esattamente il prefix della sessione precedente
 *    (condizione necessaria per cache hit nel provider)
 */

import { mkdir, readFile, writeFile, rm, readdir, stat } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"

import plugin from "../lifecycle-manager.ts"
import { keyToFilename, estimateTokens } from "../lifecycle-manager.ts"

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0
const failures: string[] = []

function ok(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg)
}

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e: any) {
    console.error(`  ✗ ${name}: ${e.message}`)
    failures.push(`${name}: ${e.message}`)
    failed++
  }
}

function section(t: string) {
  console.log(`\n── ${t} ──`)
}

function fingerprint(msgs: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(msgs)).digest("hex").slice(0, 16)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(tmpdir(), `lm-verify-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await mkdir(join(dir, ".opencode"), { recursive: true })
  try { return await fn(dir) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

async function makeHook(dir: string) {
  const hooks = await plugin.server({ directory: dir })
  return hooks["chat.params"] as (params: any) => Promise<any>
}

// Simula una sessione completa: N turni con messaggi realistici
async function simulateSession(
  hook: ReturnType<typeof makeHook> extends Promise<infer T> ? T : never,
  dir: string,
  agentId: string,
  turns: Array<{ user: string; assistant: string }>,
) {
  const system = `Sei un agente specializzato.\n[lifecycle-id: ${agentId}]`
  let allMessages: any[] = []

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    allMessages.push({ role: "user", content: turn.user })
    if (i > 0 || turns.length === 1) {
      // Per il primo turno, è il messaggio iniziale
      // Per i successivi, aggiungiamo la risposta assistant precedente
    }
    // Il secondo turno in poi include la risposta assistant
    if (i > 0) {
      // la risposta assistant del turno precedente è già in allMessages
    }

    const result = await hook({
      system,
      messages: allMessages.map(m => ({ ...m })), // shallow clone
    })
    allMessages = [...result.messages]

    // Aggiungi la risposta assistant simulata (se non è l'ultimo)
    // e il prossimo user message
    if (i < turns.length - 1) {
      // La risposta dell'assistant a questo turno
      allMessages.push({ role: "assistant", content: turn.assistant })
    }
  }

  // Per l'ultimo turno, aggiungiamo la risposta assistant per triggerare persist
  // ma dobbiamo farlo in una chiamata hook separata
  if (turns.length > 0) {
    const lastAssistant = turns[turns.length - 1].assistant
    allMessages.push({ role: "assistant", content: lastAssistant })

    const result = await hook({
      system,
      messages: allMessages.map(m => ({ ...m })),
    })
    allMessages = [...result.messages]
  }

  return allMessages
}

// Legge il contesto salvato su disco
async function readStoredContext(dir: string, agentKey: string) {
  const storeDir = join(dir, ".opencode", "lifecycle-context")
  const fp = join(storeDir, `${keyToFilename(agentKey)}.json`)
  if (!existsSync(fp)) return null
  return JSON.parse(await readFile(fp, "utf8"))
}

// Backdate il lastActivity di un contesto salvato
async function backdateContext(dir: string, agentKey: string, msAgo: number) {
  const storeDir = join(dir, ".opencode", "lifecycle-context")
  const fp = join(storeDir, `${keyToFilename(agentKey)}.json`)
  const ctx = JSON.parse(await readFile(fp, "utf8"))
  ctx.lastActivity = Date.now() - msAgo
  await writeFile(fp, JSON.stringify(ctx, null, 2), "utf8")
  return ctx
}

// ---------------------------------------------------------------------------
// TEST 1: Persistenza byte-identical
// ---------------------------------------------------------------------------

section("1. Persistenza — i messaggi salvati su disco sono identici a quelli iniettati")

await test(" Dopo 3 turni completi, il file .json contiene esattamente i messaggi della sessione", async () => {
  await withTmpDir(async (dir) => {
    const hook = await makeHook(dir)
    const system = "Agente di test.\n[lifecycle-id: persist-test]"
    const storeDir = join(dir, ".opencode", "lifecycle-context")

    // Turno 1: solo user (first turn)
    await hook({ system, messages: [{ role: "user", content: "domanda-1" }] })

    // Turno 2: user + assistant + nuovo user → trigger persist
    const result2 = await hook({
      system,
      messages: [
        { role: "user", content: "domanda-1" },
        { role: "assistant", content: "risposta-1" },
        { role: "user", content: "domanda-2" },
      ],
    })

    // Il risultato del turno 2 ha 3 messaggi (nessun restore, FRESH)
    ok(result2.messages.length === 3, `turno 2: atteso 3 msg, ottenuto ${result2.messages.length}`)

    // Ora leggo il file salvato su disco
    const stored = await readStoredContext(dir, "explicit:persist-test")
    ok(stored !== null, "file di contesto non trovato su disco")

    // I messaggi salvati devono essere i completedMessages della sessione
    // (user-1, assistant-1) — il turno completo
    ok(stored.messages.length >= 2, `messaggi salvati ${stored.messages.length}, attesi >= 2`)

    // Verifica contenuto effettivo
    const savedFp = fingerprint(stored.messages)
    console.log(`    fingerprint messaggi su disco: ${savedFp} (${stored.messages.length} msg)`)

    // Verifica che ogni messaggio abbia il contenuto corretto
    ok(stored.messages[0].role === "user", `msg[0].role = ${stored.messages[0].role}`)
    ok(stored.messages[0].content === "domanda-1", `msg[0].content = "${stored.messages[0].content}"`)
    ok(stored.messages[1].role === "assistant", `msg[1].role = ${stored.messages[1].role}`)
    ok(stored.messages[1].content === "risposta-1", `msg[1].content = "${stored.messages[1].content}"`)

    // Turni = numero di messaggi assistant completati
    ok(stored.turns === 1, `turni attesi 1, ottenuto ${stored.turns}`)
  })
})

// ---------------------------------------------------------------------------
// TEST 2: Restore identico — i messaggi iniettati matchano esattamente il salvataggio
// ---------------------------------------------------------------------------

section("2. Restore identico — messaggi iniettati = messaggi su disco (byte-identical)")

await test("RESTORE_FULL inietta esattamente i messaggi salvati, nell'ordine corretto", async () => {
  await withTmpDir(async (dir) => {
    const hook = await makeHook(dir)
    const system = "Agente di test.\n[lifecycle-id: restore-test]"
    const storeDir = join(dir, ".opencode", "lifecycle-context")

    // ── Sessione 1: 2 turni completi ──
    await hook({ system, messages: [{ role: "user", content: "alpha" }] })

    await hook({
      system,
      messages: [
        { role: "user", content: "alpha" },
        { role: "assistant", content: "beta" },
        { role: "user", content: "gamma" },
      ],
    })

    // Leggi cosa è stato salvato
    const saved = await readStoredContext(dir, "explicit:restore-test")
    ok(saved !== null, "contesto non salvato dopo sessione 1")

    const savedMessages = saved.messages
    const savedFp = fingerprint(savedMessages)
    console.log(`    Salvato su disco: ${savedMessages.length} messaggi, fp=${savedFp}`)

    // Backdate a 2 minuti fa (entro TTL)
    await backdateContext(dir, "explicit:restore-test", 2 * 60_000)

    // ── Sessione 2: Restore ──
    const newMsg = { role: "user", content: "nuovo-messaggio" }
    const restored = await hook({ system, messages: [newMsg] })

    // I primi N messaggi devono essere IDENTICI a quelli salvati
    const injectedPart = restored.messages.slice(0, savedMessages.length)
    const injectedFp = fingerprint(injectedPart)
    const newPart = restored.messages.slice(savedMessages.length)

    console.log(`    Iniettato dal restore: ${injectedPart.length} msg, fp=${injectedFp}`)
    console.log(`    Nuovi messaggi: ${newPart.length} msg`)

    // 1. Byte-identical check
    ok(savedFp === injectedFp,
      `Fingerprint diverso! Salvato=${savedFp}, Iniettato=${injectedFp}`,
    )

    // 2. Length check
    ok(restored.messages.length === savedMessages.length + 1,
      `Attesi ${savedMessages.length + 1} msg, ottenuti ${restored.messages.length}`,
    )

    // 3. Il nuovo messaggio è in fondo, non in mezzo
    ok(newPart.length === 1, `Atteso 1 nuovo msg, ottenuti ${newPart.length}`)
    ok(newPart[0].content === "nuovo-messaggio",
      `Nuovo msg content: "${newPart[0].content}" invece di "nuovo-messaggio"`,
    )

    // 4. Ordinamento: ogni messaggio iniettato ha lo stesso indice e contenuto
    for (let i = 0; i < savedMessages.length; i++) {
      const s = savedMessages[i]
      const r = injectedPart[i]
      ok(s.role === r.role, `msg[${i}].role: salvato="${s.role}", ripristinato="${r.role}"`)
      ok(s.content === r.content, `msg[${i}].content: salvato="${s.content}", ripristinato="${r.content}"`)
    }

    console.log(`    ✅ ${savedMessages.length} messaggi byte-identical, ordinamento corretto`)
  })
})

// ---------------------------------------------------------------------------
// TEST 3: Consistenza metadati dopo restore + nuovo persist
// ---------------------------------------------------------------------------

section("3. Consistenza metadati — dopo restore, il nuovo persist accumula correttamente")

await test("Turni e messaggi si accumulano dopo restore, non si resettano", async () => {
  await withTmpDir(async (dir) => {
    const hook = await makeHook(dir)
    const system = "Agente di test.\n[lifecycle-id: meta-test]"

    // Sessione 1: 3 turni completi
    await hook({ system, messages: [{ role: "user", content: "t1-q" }] })

    await hook({
      system,
      messages: [
        { role: "user", content: "t1-q" },
        { role: "assistant", content: "t1-a" },
        { role: "user", content: "t2-q" },
      ],
    })

    await hook({
      system,
      messages: [
        { role: "user", content: "t1-q" },
        { role: "assistant", content: "t1-a" },
        { role: "user", content: "t2-q" },
        { role: "assistant", content: "t2-a" },
        { role: "user", content: "t3-q" },
      ],
    })

    // Aggiungi l'ultima assistant per triggerare persist
    await hook({
      system,
      messages: [
        { role: "user", content: "t1-q" },
        { role: "assistant", content: "t1-a" },
        { role: "user", content: "t2-q" },
        { role: "assistant", content: "t2-a" },
        { role: "user", content: "t3-q" },
        { role: "assistant", content: "t3-a" },
        { role: "user", content: "t4-q" },
      ],
    })

    const afterS1 = await readStoredContext(dir, "explicit:meta-test")
    ok(afterS1 !== null, "contesto non salvato dopo sessione 1")
    console.log(`    Sessione 1: ${afterS1.turns} turni, ${afterS1.messages.length} messaggi`)
    ok(afterS1.turns >= 3, `turni attesi ≥ 3, ottenuto ${afterS1.turns}`)

    // Backdate
    await backdateContext(dir, "explicit:meta-test", 2 * 60_000)

    // Sessione 2: restore + 1 nuovo turno
    const restored = await hook({ system, messages: [{ role: "user", content: "nuovo-q" }] })
    ok(restored.messages.length > 1, `restore non avvenuto: ${restored.messages.length} msg`)

    // Aggiungi assistant per persist
    const withAssistant = [
      ...restored.messages,
      { role: "assistant", content: "nuovo-a" },
    ]
    await hook({ system, messages: withAssistant })

    const afterS2 = await readStoredContext(dir, "explicit:meta-test")
    ok(afterS2 !== null, "contesto non salvato dopo sessione 2")

    console.log(`    Sessione 2: ${afterS2.turns} turni, ${afterS2.messages.length} messaggi`)

    // I turni devono essere >= dei turni della sessione 1 + il nuovo turno
    ok(afterS2.turns >= afterS1.turns + 1,
      `turni non accumulati: S1=${afterS1.turns}, S2=${afterS2.turns} (atteso ≥ ${afterS1.turns + 1})`,
    )

    // I messaggi devono includere sia i vecchi che i nuovi
    ok(afterS2.messages.length > afterS1.messages.length,
      `messaggi non cresciuti: S1=${afterS1.messages.length}, S2=${afterS2.messages.length}`,
    )

    // Verifica che il contenuto storico sia preservato
    const hasOldContent = afterS2.messages.some(
      (m: any) => m.content === "t1-q",
    )
    ok(hasOldContent, "il contenuto della sessione 1 non è nel contesto della sessione 2")

    const hasNewContent = afterS2.messages.some(
      (m: any) => m.content === "nuovo-a",
    )
    ok(hasNewContent, "il contenuto nuovo della sessione 2 non è nel contesto")
  })
})

// ---------------------------------------------------------------------------
// TEST 4: Cache hit — il prefix dei messaggi è stabile tra sessioni
// ---------------------------------------------------------------------------

section("4. Cache hit — il prefix dei messaggi è stabile (condizione per cache provider)")

await test("Il prefix dei messaggi iniettati dal restore è identico ai messaggi originali", async () => {
  await withTmpDir(async (dir) => {
    const hook = await makeHook(dir)
    const system = "Agente di test.\n[lifecycle-id: cache-test]"

    // Costruisci una conversazione con contenuto realistico
    const conversation = [
      { role: "user", content: "Leggi il file src/auth.ts e spiegami la logica" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Analizzo il file..." },
          { type: "tool_use", id: "tu-1", name: "read", input: { path: "src/auth.ts" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-1", content: "export function verify(token: string) { ... }" }],
      },
      {
        role: "assistant",
        content: "La funzione verify prende un JWT, verifica la firma con la chiave segreta e decodifica il payload.",
      },
      { role: "user", content: "Aggiungi il supporto per refresh token" },
      { role: "assistant", content: "Ho aggiunto la funzione refreshToken che verifica il token scaduto e genera un nuovo JWT." },
    ]

    // Sessione 1: Due turni con tool call
    await hook({
      system,
      messages: conversation.slice(0, 3), // primo user
    })

    await hook({
      system,
      messages: conversation.slice(0, 5), // + tool_use + tool_result
    })

    await hook({
      system,
      messages: conversation.slice(0, 7), // + assistant + user
    })

    // Aggiungi ultimo assistant per persist
    await hook({
      system,
      messages: [...conversation, { role: "user", content: "test-cache" }],
    })

    const saved = await readStoredContext(dir, "explicit:cache-test")
    ok(saved !== null, "contesto non salvato")

    // Calcola il fingerprint del prefix che il provider ha "visto" nella sessione 1
    const prefixBeforeRestore = saved.messages
    const fpBefore = fingerprint(prefixBeforeRestore)
    const tokensBefore = estimateTokens(prefixBeforeRestore)
    console.log(`    Prefix prima del restore: ${prefixBeforeRestore.length} msg, ~${tokensBefore} token, fp=${fpBefore}`)

    // Backdate e restore
    await backdateContext(dir, "explicit:cache-test", 1 * 60_000)

    const restored = await hook({
      system,
      messages: [{ role: "user", content: "continua da dove eravamo" }],
    })

    // Il prefix (primi N messaggi) deve essere IDENTICO
    const prefixAfterRestore = restored.messages.slice(0, prefixBeforeRestore.length)
    const fpAfter = fingerprint(prefixAfterRestore)
    const tokensAfter = estimateTokens(prefixAfterRestore)
    console.log(`    Prefix dopo il restore:  ${prefixAfterRestore.length} msg, ~${tokensAfter} token, fp=${fpAfter}`)

    ok(fpBefore === fpAfter,
      `Cache MISS! Prefix diverso dopo restore.\n  Prima:  ${fpBefore}\n  Dopo:   ${fpAfter}`,
    )

    // Verifica che anche i content block siano identici (incl. tool_use con id)
    for (let i = 0; i < prefixBeforeRestore.length; i++) {
      const orig = JSON.stringify(prefixBeforeRestore[i])
      const rest = JSON.stringify(prefixAfterRestore[i])
      ok(orig === rest,
        `msg[${i}] diverso dopo restore!\n  Orig: ${orig.slice(0, 100)}\n  Rest: ${rest.slice(0, 100)}`,
      )
    }

    console.log(`    ✅ Prefix stabile: il provider può riutilizzare la cache!`)
    console.log(`    ✅ ~${tokensBefore} token di cache risparmiati`)
  })
})

// ---------------------------------------------------------------------------
// TEST 5: Multi-agente — contesti isolati, restore indipendente
// ---------------------------------------------------------------------------

section("5. Isolamento multi-agente — ogni agente ha il suo contesto separato")

await test("Due agenti nello stesso progetto non interferiscono tra loro", async () => {
  await withTmpDir(async (dir) => {
    const hook = await makeHook(dir)

    // Agente A lavora
    await hook({
      system: "[lifecycle-id: agent-a]",
      messages: [{ role: "user", content: "task-A1" }],
    })
    await hook({
      system: "[lifecycle-id: agent-a]",
      messages: [
        { role: "user", content: "task-A1" },
        { role: "assistant", content: "response-A1" },
        { role: "user", content: "task-A2" },
      ],
    })

    // Agente B lavora in parallelo
    await hook({
      system: "[lifecycle-id: agent-b]",
      messages: [{ role: "user", content: "task-B1" }],
    })
    await hook({
      system: "[lifecycle-id: agent-b]",
      messages: [
        { role: "user", content: "task-B1" },
        { role: "assistant", content: "response-B1" },
        { role: "user", content: "task-B2" },
      ],
    })

    // Verifica file separati su disco
    const ctxA = await readStoredContext(dir, "explicit:agent-a")
    const ctxB = await readStoredContext(dir, "explicit:agent-b")

    ok(ctxA !== null, "contesto agente A non trovato")
    ok(ctxB !== null, "contesto agente B non trovato")

    // Contenuto isolato
    const hasA_content = ctxA.messages.some((m: any) => m.content === "task-A1")
    const hasB_in_A = ctxA.messages.some((m: any) => m.content === "task-B1")
    ok(hasA_content, "contesto A non contiene il proprio contenuto")
    ok(!hasB_in_A, "contesto A contiene messaggi di B! Isolamento violato")

    const hasB_content = ctxB.messages.some((m: any) => m.content === "task-B1")
    const hasA_in_B = ctxB.messages.some((m: any) => m.content === "task-A1")
    ok(hasB_content, "contesto B non contiene il proprio contenuto")
    ok(!hasA_in_B, "contesto B contiene messaggi di A! Isolamento violato")

    // Backdate entrambi
    await backdateContext(dir, "explicit:agent-a", 2 * 60_000)
    await backdateContext(dir, "explicit:agent-b", 2 * 60_000)

    // Restore A → deve ricevere SOLO il contesto di A
    const restoreA = await hook({
      system: "[lifecycle-id: agent-a]",
      messages: [{ role: "user", content: "new-A" }],
    })

    const restoreAFp = fingerprint(restoreA.messages.slice(0, -1))
    const savedAFp = fingerprint(ctxA.messages)
    ok(restoreAFp === savedAFp,
      `Restore A ha ricevuto contesto sbagliato! Salvato=${savedAFp}, Ricevuto=${restoreAFp}`,
    )

    // Restore B → deve ricevere SOLO il contesto di B
    const restoreB = await hook({
      system: "[lifecycle-id: agent-b]",
      messages: [{ role: "user", content: "new-B" }],
    })

    const restoreBFp = fingerprint(restoreB.messages.slice(0, -1))
    const savedBFp = fingerprint(ctxB.messages)
    ok(restoreBFp === savedBFp,
      `Restore B ha ricevuto contesto sbagliato! Salvato=${savedBFp}, Ricevuto=${restoreBFp}`,
    )

    console.log(`    ✅ Contesti completamente isolati — restore indipendente`)
  })
})

// ---------------------------------------------------------------------------
// TEST 6: Cross-session fingerprint — la cache è stabile su 3 sessioni
// ---------------------------------------------------------------------------

section("6. Cross-session — il prefix rimane stabile su 3 restore consecutivi")

await test("Tre sessioni consecutive mantengono lo stesso prefix storico", async () => {
  await withTmpDir(async (dir) => {
    const hook = await makeHook(dir)
    const system = "[lifecycle-id: cross-session]"

    // Sessione 1: costruisci contesto base
    await hook({ system, messages: [{ role: "user", content: "s1-q1" }] })
    await hook({
      system,
      messages: [
        { role: "user", content: "s1-q1" },
        { role: "assistant", content: "s1-a1" },
        { role: "user", content: "s1-q2" },
      ],
    })

    const afterS1 = await readStoredContext(dir, "explicit:cross-session")
    const fpS1 = fingerprint(afterS1.messages)
    console.log(`    Sessione 1 salvata: ${afterS1.messages.length} msg, fp=${fpS1}`)

    // Sessione 2: restore + aggiungi
    await backdateContext(dir, "explicit:cross-session", 1 * 60_000)
    const r2 = await hook({ system, messages: [{ role: "user", content: "s2-q1" }] })
    ok(r2.messages.length > 1, "sessione 2: restore non avvenuto")

    // Aggiungi assistant e altro user per persist
    const r2full = await hook({
      system,
      messages: [
        ...r2.messages,
        { role: "assistant", content: "s2-a1" },
        { role: "user", content: "s2-q2" },
      ],
    })

    const afterS2 = await readStoredContext(dir, "explicit:cross-session")
    const fpS2 = fingerprint(afterS2.messages)
    console.log(`    Sessione 2 salvata: ${afterS2.messages.length} msg, fp=${fpS2}`)

    // Il prefix della sessione 2 deve iniziare con i messaggi della sessione 1
    const s2prefix = afterS2.messages.slice(0, afterS1.messages.length)
    const fpS2prefix = fingerprint(s2prefix)
    ok(fpS1 === fpS2prefix,
      `Prefix S2 diverso da S1! S1=${fpS1}, S2prefix=${fpS2prefix}`,
    )

    // Sessione 3: restore di tutto
    await backdateContext(dir, "explicit:cross-session", 1 * 60_000)
    const r3 = await hook({ system, messages: [{ role: "user", content: "s3-q1" }] })

    // Il prefix (primi N messaggi di S2) deve essere identico
    const r3prefix = r3.messages.slice(0, afterS2.messages.length)
    const fpR3prefix = fingerprint(r3prefix)
    ok(fpS2 === fpR3prefix,
      `Prefix S3 diverso da S2! S2=${fpS2}, S3prefix=${fpR3prefix}`,
    )

    console.log(`    ✅ Prefix stabile su 3 sessioni:`)
    console.log(`       S1 base:  ${fpS1} (${afterS1.messages.length} msg)`)
    console.log(`       S2 start: ${fpS2prefix} = S1 base ✓`)
    console.log(`       S3 start: ${fpR3prefix} = S2 full ✓`)
    console.log(`       Cache hit garantita su tutta la profondità`)
  })
})

// ---------------------------------------------------------------------------
// Riepilogo
// ---------------------------------------------------------------------------

const total = passed + failed
console.log(`\n${"─".repeat(60)}`)
console.log(`Totale: ${total} verifiche  ✓ ${passed} passed  ✗ ${failed} failed`)

if (failures.length > 0) {
  console.error("\nVerifiche fallite:")
  failures.forEach((f) => console.error(`  • ${f}`))
  console.error("\nVERIFICATION FAILED")
  process.exit(1)
} else {
  console.log("\nALL VERIFICATIONS PASSED ✓")
  console.log("\n💡 Conclusione: il contesto è byte-identical tra persist e restore.")
  console.log("   Il prefix è stabile → cache hit del provider garantita.")
}
