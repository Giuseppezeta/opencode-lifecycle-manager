# lifecycle-manager — Guida al Tuning

## Come usare questa guida

Esegui l'eval suite, interpreta il report, applica le modifiche a
`.opencode/lifecycle.config.json`, riesegui per confermare.

```bash
# Run base
npx tsx .opencode/plugins/lifecycle-manager/tests/eval.ts

# Testa una config alternativa (non modifica il file)
npx tsx .opencode/plugins/lifecycle-manager/tests/eval.ts \
  --noiseThreshold=0.65 --noiseHistorySize=3

# Confronta due config
npx tsx tests/eval.ts > prima.txt
npx tsx tests/eval.ts --depthThreshold=5 > dopo.txt
diff prima.txt dopo.txt
```

---

## Modello mentale: i tre percorsi decisionali

```
nuova sessione
     │
     ▼
 [RESTORE_FULL]   ← age < cacheTtlMinutes, noise ok, turns ok, token ok
     │
     ▼ (se age >= TTL)
 [RESTORE_WITH_MISS]  ← turns >= depthThreshold, noise ok, token ok
     │
     ▼ (altrimenti)
 [SPAWN_FRESH]    ← noise alto, token overflow, turns pochi, nessun contesto
```

Ogni variabile sposta il confine tra questi percorsi. Cambiare una variabile
non è mai isolato: `depthThreshold` sposta il confine FULL→MISS, ma anche
MISS→FRESH. Leggi sempre l'effetto combinato nel report E5.

---

## Variabili e Decision Tree

---

### `cacheTtlMinutes` (default: 5)

**Cosa fa:** definisce la finestra temporale entro cui il contesto è considerato
"caldo". Se l'agente si riavvia entro questa finestra, ottiene RESTORE_FULL
(cache hit garantito).

**Metrica da controllare:** `E1 → % RESTORE_FULL`

**Quando aumentare:**
- E1 RESTORE_FULL < 15% e i tuoi agenti si riavviano frequentemente
- Gli agenti perdono contesto recente spesso (vedi log `FRESH main-za (explicit)`)
- Tipico: workflow con pause di 10–15 minuti tra i turni

```
RESTORE_FULL < 15%  →  raddoppia: cacheTtlMinutes * 2
RESTORE_FULL 15–40%  →  aumenta del 50%: cacheTtlMinutes * 1.5
RESTORE_FULL > 40%  →  OK, non cambiare
```

**Quando diminuire:**
- Le sessioni "calde" portano contesto non più rilevante (l'agente ha cambiato task)
- Preferisci sessioni fresche a sessioni ripristinate automaticamente

**Effetto collaterale:** aumentare TTL fa crescere la zona FULL in E5 (prima riga).

---

### `depthThreshold` (default: 8)

**Cosa fa:** numero minimo di turni perché un agente con contesto scaduto venga
ripristinato lo stesso (RESTORE_WITH_MISS). Sotto questa soglia → SPAWN_FRESH.

**Metrica da controllare:** `E1 → % RESTORE_WITH_MISS`

**Logica:**
- Turni = volte che l'agente ha risposto in sessioni precedenti
- Un agente con 8+ turni conosce già la codebase → vale la pena ripristinare
  anche se il prompt cache è scaduto
- Un agente con 2 turni → non ha valore sufficiente, meglio fresh

**Quando abbassare:**
```
RESTORE_WITH_MISS < 10%  →  abbassa: depthThreshold - 3
```
Significa che pochi agenti raggiungono la profondità richiesta, quindi molte
sessioni potenzialmente utili finiscono in SPAWN_FRESH inutilmente.

**Quando alzare:**
```
RESTORE_WITH_MISS > 45%  →  alza: depthThreshold + 4
```
Troppi agenti poco profondi vengono ripristinati → possibile overhead di
contesto stantio.

**Effetto E5:** sposta il confine orizzontale "MISS vs FRESH" nella colonna
`turns`.

---

### `noiseThreshold` (default: 0.75)

**Cosa fa:** se il `noiseScore` dell'agente (media pesata delle sessioni
precedenti) supera questa soglia, la sessione viene messa in quarantena e
si riparte da zero.

**Metrica da controllare:** `E2 → % agenti bloccati a threshold corrente`

**Range normale: 10–25%** su distribuzione uniforme.

**Quando abbassare:**
```
E2 < 5%  →  abbassa: noiseThreshold - 0.10
```
La soglia è troppo alta: agenti genuinamente degradati (noise 0.70–0.75) non
vengono mai messi in quarantena. Sintomo: agenti lenti, molti errori tool_use,
contesto rumoroso che non viene mai pulito.

**Quando alzare:**
```
E2 > 30%  →  alza: noiseThreshold + 0.10
```
La soglia è troppo bassa: agenti normalmente funzionanti vengono
periodicamente messi in quarantena. Sintomo: context loss inaspettato su
agenti che funzionano bene.

**Fascia borderline (E2):** conta gli agenti nella fascia `[threshold-0.05, threshold]`.
Se è alta (> 10%), quella fascia è "disputata" — piccole variazioni nei dati
causano comportamenti discontinui. Considera di alzare la soglia per uscire
dalla fascia.

---

### `noiseHistorySize` (default: 5)

**Cosa fa:** quante sessioni precedenti entrano nel calcolo dello `noiseScore`
(media esponenzialmente pesata, peso 0.6 per sessioni più vecchie).

**Metrica da controllare:** `E3 → sessioni necessarie per quarantena`

**Range normale: 2–4 sessioni.**

```
E3 sessioni = 1  →  TROPPO REATTIVO
  Un singolo turno rumoroso (errori tool_use temporanei, rete flaky) può
  triggherare quarantena. Aumenta a 3.

E3 sessioni 2–4  →  EQUILIBRATO, non cambiare

E3 sessioni > 4  →  LENTO
  Un agente genuinamente degradato persiste 4+ sessioni prima di essere
  isolato. Diminuisci di 2.
```

**Trade-off fondamentale:**
- `noiseHistorySize` piccolo (1–3): reattivo ma instabile (falsi positivi su picchi isolati)
- `noiseHistorySize` grande (7–10): stabile ma lento (agenti degradati persistono)

**Regola pratica:** se hai molti riavvii frequenti con errori sporadici (CI
flaky, rete instabile), preferisci valori alti (7). Se i tuoi agenti tendono
a degradarsi progressivamente, preferisci valori bassi (3).

---

### `tokenBudgetRatio` (default: 0.70)

**Cosa fa:** frazione di `maxContextTokens` usata come budget per decidere se
ripristinare il contesto. Se `estimateTokens(contesto + messaggi_correnti) > budget` → SPAWN_FRESH.

**Metrica da controllare:** `E4 → bias medio estimatore → budget effettivo`

**Il bias dell'estimatore è sistematicamente positivo** (~20%): stima più token
di quanti ne usi realmente. Questo significa che il budget "effettivo" è:

```
budget_effettivo = tokenBudgetRatio / (1 + bias)
= 0.70 / 1.20 ≈ 0.58 × maxContextTokens
```

**Quando alzare:**
```
E4 bias > 25% AND tokenBudgetRatio ≤ 0.75
→  alza: tokenBudgetRatio + 0.10 (c'è margine sicuro)
```
Il bias positivo ti protegge: puoi alzare il ratio senza rischiare overflow.

**Quando abbassare:**
```
E4 bias < 0%  →  ABBASSA SUBITO: tokenBudgetRatio - 0.15
```
L'estimatore sottostima → il contesto reale supera il contesto stimato →
rischio di errori API 400 (context too long).

**Nota:** se vedi molti SPAWN_FRESH con causa "token" in E1 su agenti con
contesti moderati, considera di abbassare `maxContextTokens` al valore reale
del tuo modello (es. Claude 3.5 Sonnet = 200k → imposta 200000).

---

### Variabili secondarie

| Variabile | Default | Quando cambiare |
|---|---|---|
| `maxMessages` | 60 | Abbassa a 30 se le sessioni hanno molti tool_use (JSON verboso) e il token budget viene spesso superato |
| `minTurnsForRestore` | 1 | Alza a 3 se vuoi che solo sessioni con almeno 3 turni vengano ripristinate (riduce RESTORE_FULL per sessioni molto brevi) |
| `selfReportScanWindow` | 3 | Alza se i tuoi agenti scrivono `[noise_ratio: X]` in posizioni non finali delle risposte |
| `quarantineRetentionDays` | 7 | Abbassa a 2 su sistemi con poco spazio disco; alza a 30 se vuoi conservare storico per audit |
| `metricsMaxBytes` | 5MB | Abbassa se `metrics.jsonl` cresce troppo; non scendere sotto 1024 (minimo clampato) |

---

## Workflow di tuning in 5 passi

```
1. Esegui eval con config corrente
   npx tsx tests/eval.ts > baseline.txt

2. Identifica la metrica peggiore
   E1 restore rate basso?  → lavora su cacheTtlMinutes o depthThreshold
   E2 fuori range?          → lavora su noiseThreshold
   E3 fuori range?          → lavora su noiseHistorySize
   E4 bias negativo?        → lavora su tokenBudgetRatio (urgente)

3. Testa la modifica senza toccare il file
   npx tsx tests/eval.ts --cacheTtlMinutes=10 > test.txt
   diff baseline.txt test.txt

4. Applica al file se il risultato è migliore
   # modifica .opencode/lifecycle.config.json

5. Riesegui per confermare
   npx tsx tests/eval.ts
```

---

## Anti-pattern da evitare

**Non alzare `noiseThreshold` per "silenziare" le quarantene.**
Se vedi quarantene frequenti, il problema è probabilmente nell'agente (tool errors
reali). Alzare la soglia nasconde il sintomo ma non risolve il problema.

**Non abbassare `depthThreshold` a 1.**
Un agente con 1 solo turno non ha contesto utile. Il restore aggiungerebbe
rumore, non valore.

**Non impostare `noiseHistorySize` a 1 in produzione.**
Un solo errore sporadico (network timeout, API 429) triggherebbe quarantena.
Minimo consigliato: 3.

**Non modificare più di una variabile per volta.**
Il sistema è non-lineare: `noiseThreshold` e `noiseHistorySize` interagiscono.
Modifica una, misura, poi modifica l'altra.

---

## Esempio: tuning da zero su nuovo progetto

```
Step 1: run baseline
  → E1: RESTORE_FULL 8%, RESTORE_WITH_MISS 12%, SPAWN_FRESH 80%
  → Il restore rate (20%) è molto basso

Step 2: check E1 breakdown SPAWN_FRESH
  → 45 per età/turns, 3 noise, 0 token
  → Il problema è che gli agenti non rientrano entro TTL (5min)

Step 3: test cacheTtlMinutes=15
  npx tsx tests/eval.ts --cacheTtlMinutes=15
  → E1: RESTORE_FULL 32% (+24pp) ← molto meglio

Step 4: check E3 (non peggiorata?)
  → noiseHistorySize=5: 3 sessioni — invariato ✓

Step 5: applica
  # lifecycle.config.json: cacheTtlMinutes: 15
```
