# lifecycle-manager — Test Suite

## Come eseguire i test

Passa questo task a un agente in OpenCode:

```
Esegui la test suite del plugin lifecycle-manager:

  cd .opencode/plugins/lifecycle-manager
  npx tsx --test lifecycle-manager.test.ts

Riporta l'output completo (ultima sezione con ✔/✗ e totali).
Se ci sono test falliti, analizza ogni ✗ e descrivi la causa
(bug nel plugin, setup mancante, o dipendenza assente).
Se npx tsx non è disponibile: npm install -g tsx
```

---

## Struttura dei test

Il file `lifecycle-manager.test.ts` contiene **67 test automatizzati** organizzati in
14 categorie (framework `node:test`). Ogni test:

1. Riproduce uno scenario di utilizzo reale (es. "agente che riprende dopo
   1 ora di inattività")
2. Crea lo stato iniziale necessario (file di contesto, config)
3. Invoca il plugin hook `chat.params` con parametri controllati
4. Verifica il risultato (messaggi iniettati, file creati, valori calcolati)
5. Stampa `✔ nome` o `✗ nome: motivo`

---

## Scenari coperti

| # | Scenario | Cosa verifica |
|---|---|---|
| 1 | Prima sessione (SPAWN_FRESH) | Store vuoto → params invariati; dopo turno completo, file contesto creato |
| 2 | Sessione successiva entro TTL (RESTORE_FULL) | Storico iniettato come prefisso; TTL scaduto + turns bassi → SPAWN_FRESH |
| 3 | Cache miss accettato (RESTORE_WITH_MISS) | turns ≥ depthThreshold → storico iniettato anche oltre TTL |
| 4 | Contesto rumoroso (quarantena) | noiseScore ≥ soglia → file .json → .bak, sessione riparte pulita |
| 5 | Smoothing noiseScore | 4 sessioni pulite + 1 rumorosa → noiseScore < soglia, nessuna quarantena |
| 6 | Agent key resolution | Marker stabile col cambio data; project hash isola progetti; cascade explicit > agent-meta > hash |
| 7 | Noise strutturale | Zero senza tool call; 3/5 errori = 0.36; retry dopo fallimento = 0.5; normalizzazione path/chiavi |
| 8 | completedMessages | Taglio safe-point: tool_use pendente escluso; tool_result parziale escluso |
| 9 | Token budget | Token overflow → SPAWN_FRESH; incoming incluso nel calcolo; maxContextTokens:0 disabilita |
| 10 | Configurazione | Config assente → file creato con default; commenti `//` parsati; TTL custom rispettato |
| 11 | Telemetria | Evento `decision` e `persist` scritti in metrics.jsonl con campi corretti |
| 12 | Edge cases | System prompt assente → passthrough; JSON corrotto → SPAWN_FRESH senza crash; boundary conditions |

---

## Output atteso (tutti i test passano)

```
✔ lifecycle-manager — Integration Tests (chat.params hook) (≈900ms)
ℹ tests 67
ℹ suites 14
ℹ pass 67
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

---

## Se un test fallisce

Chiedi all'agente:

```
Il test "<nome>" è fallito con: "<messaggio>".
Leggi .opencode/plugins/lifecycle-manager/lifecycle-manager.ts e
.opencode/plugins/lifecycle-manager/lifecycle-manager.test.ts e identifica la causa.
Non fixare ancora — riporta solo diagnosi e file:riga coinvolti.
```

---

## Test manuali aggiuntivi (richiedono sessione OpenCode live)

Questi comportamenti non sono testabili automaticamente perché richiedono
due sessioni OpenCode distinte o output su stderr live.

### M-01 · Log su stderr verificabile

**Scenario:** RESTORE_FULL su agente con marker esplicito.

**Task per l'agente:**
```
Avvia una sessione con sistema "[lifecycle-id: manuale]", fai 3 turni,
chiudi e riavvia entro 5 minuti. Verifica che stderr contenga:
[lifecycle] RESTORE_FULL manuale (explicit) — 3 turni, Xm fa, noise 0.00
```

### M-02 · Sweep quarantena (.bak removal)

**Scenario:** file .bak più vecchio di `quarantineRetentionDays`.

**Task per l'agente:**
```
Crea manualmente il file:
  .opencode/lifecycle-context/explicit:old-agent.bak-<timestamp_8_giorni_fa>.json
con contenuto JSON valido. Poi avvia una nuova sessione OpenCode con qualsiasi
agente. Verifica che dopo l'init del plugin il file .bak non esiste più.
```

Per creare il timestamp di 8 giorni fa:
```bash
node -e "console.log(Date.now() - 8 * 24 * 60 * 60 * 1000)"
```

### M-03 · Metrics rotation

**Scenario:** metrics.jsonl supera `metricsMaxBytes`.

**Nota:** il plugin clamppa `metricsMaxBytes` a un minimo di 1024 byte —
valori inferiori vengono ignorati. Questo test è già coperto in modo
automatizzato dallo scenario 11 di `tests/run.ts`.

**Task per l'agente (verifica manuale):**
```
1. Imposta metricsMaxBytes: 1024 in .opencode/lifecycle.config.json
2. Pre-riempi .opencode/lifecycle-context/metrics.jsonl con oltre 1024 byte:
     node -e "const l = JSON.stringify({event:'d',fill:'x'.repeat(100)}); console.log(Array(10).fill(l).join('\n'))" \
       >> .opencode/lifecycle-context/metrics.jsonl
3. Avvia una nuova sessione OpenCode con qualsiasi agente
4. Verifica che esista metrics.jsonl.1 (vecchi dati) e che
   metrics.jsonl contenga solo 1 riga (evento della sessione corrente)
```

---

## Eval qualitativa e tuning variabili

Per misurare la qualità decisionale e ricevere raccomandazioni di tuning:

```
Esegui l'eval suite:

  cd .opencode/plugins/lifecycle-manager
  npx tsx tests/eval.ts

Riporta la sezione RACCOMANDAZIONI. Se una variabile è marcata ⚠,
analizza la metrica corrispondente (E1–E4) e proponi un aggiustamento.
Leggi TUNING.md per il decision tree di ogni variabile.
```

Per testare l'impatto di una config alternativa senza modificare il file:

```bash
npx tsx tests/eval.ts --noiseThreshold=0.65 --noiseHistorySize=3
```
