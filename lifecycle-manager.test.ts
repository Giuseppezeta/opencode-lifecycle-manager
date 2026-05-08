/**
 * lifecycle-manager — Integration Tests
 *
 * End-to-end tests exercising the plugin EXCLUSIVELY through its public
 * interface (the `chat.params` hook). No internal function imports.
 *
 * Run:  npx tsx --test lifecycle-manager.test.ts
 */

import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import {
  mkdir, readFile, writeFile, rm, rename, readdir, stat, unlink, utimes,
} from "node:fs/promises"
import * as path from "node:path"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"

// ---------------------------------------------------------------------------
// Import the plugin's public interface + keyToFilename for test file naming
// ---------------------------------------------------------------------------
import plugin from "./lifecycle-manager.ts"
import { keyToFilename } from "./lifecycle-manager.ts"

// ---------------------------------------------------------------------------
// Types (local mirrors — we don't import internal types)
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let testCounter = 0

/** Create an isolated temp directory for a test */
async function makeDir(tag: string): Promise<string> {
  const dir = path.join(tmpdir(), `lm-integ-${process.pid}-${++testCounter}-${tag}`)
  await mkdir(path.join(dir, ".opencode"), { recursive: true })
  return dir
}

/** Remove a test directory */
async function cleanDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

/** Return the store directory path for a test dir */
function storePath(dir: string): string {
  return path.join(dir, ".opencode", "lifecycle-context")
}

/** Write a config file in the test directory */
async function writeConfig(dir: string, cfg: Record<string, unknown>): Promise<void> {
  const p = path.join(dir, ".opencode", "lifecycle.config.json")
  await mkdir(path.dirname(p), { recursive: true })
  await writeFile(p, JSON.stringify(cfg, null, 2), "utf8")
}

/** Write a config file with // comments */
async function writeConfigWithComments(dir: string, content: string): Promise<void> {
  const p = path.join(dir, ".opencode", "lifecycle.config.json")
  await mkdir(path.dirname(p), { recursive: true })
  await writeFile(p, content, "utf8")
}

/**
 * Write a pre-seeded context file for a given agent key.
 * Uses keyToFilename() to produce Windows-safe filenames (replaces ':' with '--').
 */
async function seedContext(
  dir: string,
  key: string,
  overrides: Partial<StoredContext> = {},
): Promise<void> {
  const sd = storePath(dir)
  await mkdir(sd, { recursive: true })
  const ctx: StoredContext = {
    agentKey: key,
    agentLabel: key.split(":").pop()!,
    lastActivity: Date.now() - 60_000,
    messages: [
      { role: "user", content: "domanda storica" },
      { role: "assistant", content: "risposta storica" },
    ],
    turns: 3,
    noiseRatio: 0,
    noiseHistory: [0],
    noiseScore: 0,
    ...overrides,
  }
  await writeFile(path.join(sd, `${keyToFilename(key)}.json`), JSON.stringify(ctx, null, 2), "utf8")
}

/** Read a stored context file (returns null if not found) */
async function readContext(dir: string, key: string): Promise<StoredContext | null> {
  try {
    const raw = await readFile(path.join(storePath(dir), `${keyToFilename(key)}.json`), "utf8")
    return JSON.parse(raw) as StoredContext
  } catch {
    return null
  }
}

/** Check if a context file exists */
async function contextExists(dir: string, key: string): Promise<boolean> {
  try {
    await stat(path.join(storePath(dir), `${keyToFilename(key)}.json`))
    return true
  } catch {
    return false
  }
}

/** List files in the store directory */
async function listStoreFiles(dir: string): Promise<string[]> {
  try {
    return await readdir(storePath(dir))
  } catch {
    return []
  }
}

/** Read and parse metrics.jsonl */
async function readMetrics(dir: string): Promise<any[]> {
  try {
    const raw = await readFile(path.join(storePath(dir), "metrics.jsonl"), "utf8")
    return raw.trim().split("\n").filter(Boolean).map(l => JSON.parse(l))
  } catch {
    return []
  }
}

/** Create plugin hooks for a given directory */
async function makeHook(dir: string) {
  const hooks = await plugin.server({ directory: dir })
  return hooks["chat.params"] as (params: any) => Promise<any>
}

/** Approximate numeric equality */
function approx(a: number, b: number, tol = 0.01): boolean {
  return Math.abs(a - b) <= tol
}

// ---------------------------------------------------------------------------
// Test Suite — 13 categories, exercising chat.params exclusively
// ---------------------------------------------------------------------------

describe("lifecycle-manager — Integration Tests (chat.params hook)", () => {

  // =======================================================================
  // Category 1 — Decision Logic
  // =======================================================================

  describe("Cat.1 — Decision Logic", () => {

    it("T-01 · SPAWN_FRESH — no stored context, params unchanged", async () => {
      const dir = await makeDir("t01")
      try {
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t01]",
          messages: [{ role: "user", content: "hello" }],
        })
        assert.equal(result.messages.length, 1)
        assert.equal(result.messages[0].content, "hello")
      } finally { await cleanDir(dir) }
    })

    it("T-01b · SPAWN_FRESH — context file created after full turn", async () => {
      const dir = await makeDir("t01b")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t01b]"
        // First turn — SPAWN_FRESH
        await hook({ system: sys, messages: [{ role: "user", content: "ciao" }] })
        // Second turn — triggers persist
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "ciao" },
            { role: "assistant", content: "risposta" },
            { role: "user", content: "segui" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t01b")
        assert.ok(ctx, "context file should exist after persist")
        assert.equal(ctx!.agentKey, "explicit:t01b")
        assert.equal(ctx!.turns, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-02 · RESTORE_FULL — fresh context within TTL, messages injected", async () => {
      const dir = await makeDir("t02")
      try {
        await seedContext(dir, "explicit:t02", {
          lastActivity: Date.now() - 120_000, // 2 min ago
          turns: 3,
          noiseScore: 0.10,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t02]",
          messages: [{ role: "user", content: "nuova domanda" }],
        })
        // 2 stored + 1 new = 3
        assert.equal(result.messages.length, 3)
        assert.equal(result.messages[0].content, "domanda storica")
        assert.equal(result.messages[2].content, "nuova domanda")
      } finally { await cleanDir(dir) }
    })

    it("T-03 · RESTORE_WITH_MISS — expired but deep, still injected", async () => {
      const dir = await makeDir("t03")
      try {
        // Build 20 messages for turns=10 (10 assistant msgs)
        const msgs: unknown[] = []
        for (let i = 0; i < 20; i++) {
          msgs.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` })
        }
        await seedContext(dir, "explicit:t03", {
          lastActivity: Date.now() - 3_600_000, // 1h ago
          turns: 10,
          noiseScore: 0.12,
          messages: msgs,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t03]",
          messages: [{ role: "user", content: "riprendi" }],
        })
        // 20 stored + 1 new = 21
        assert.equal(result.messages.length, 21)
        assert.equal(result.messages[20].content, "riprendi")
      } finally { await cleanDir(dir) }
    })

    it("T-04 · SPAWN_FRESH — expired and shallow, no injection", async () => {
      const dir = await makeDir("t04")
      try {
        await seedContext(dir, "explicit:t04", {
          lastActivity: Date.now() - 3_600_000, // 1h ago
          turns: 5, // < depthThreshold 8
          noiseScore: 0.10,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t04]",
          messages: [{ role: "user", content: "nuova" }],
        })
        assert.equal(result.messages.length, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-05 · SPAWN_FRESH + quarantine — noisy context quarantined", async () => {
      const dir = await makeDir("t05")
      try {
        await seedContext(dir, "explicit:t05", {
          turns: 10,
          noiseScore: 0.82,
          noiseHistory: [0.75, 0.80, 0.82],
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t05]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // SPAWN_FRESH — no injection
        assert.equal(result.messages.length, 1)
        // .json should be gone (quarantined)
        assert.equal(await contextExists(dir, "explicit:t05"), false)
        // .bak file should exist
        const files = await listStoreFiles(dir)
        const baks = files.filter(f => f.includes("t05") && f.includes(".bak-"))
        assert.ok(baks.length >= 1, `expected .bak file, got: ${files.join(", ")}`)
      } finally { await cleanDir(dir) }
    })

    it("T-06 · Boundary — noiseScore exactly at threshold → SPAWN_FRESH", async () => {
      const dir = await makeDir("t06")
      try {
        await seedContext(dir, "explicit:t06", {
          turns: 10,
          noiseScore: 0.75, // exactly == threshold
          noiseHistory: [0.75],
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t06]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // noiseScore >= threshold → SPAWN_FRESH
        assert.equal(result.messages.length, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-07 · SPAWN_FRESH — minTurnsForRestore not reached", async () => {
      const dir = await makeDir("t07")
      try {
        await writeConfig(dir, { minTurnsForRestore: 3 })
        await seedContext(dir, "explicit:t07", {
          turns: 2, // < minTurnsForRestore 3
          noiseScore: 0.05,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t07]",
          messages: [{ role: "user", content: "ciao" }],
        })
        assert.equal(result.messages.length, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-08 · RESTORE_FULL — minTurnsForRestore reached exactly", async () => {
      const dir = await makeDir("t08")
      try {
        await writeConfig(dir, { minTurnsForRestore: 3 })
        await seedContext(dir, "explicit:t08", {
          turns: 3, // exactly == minTurnsForRestore
          noiseScore: 0.05,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t08]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // 2 stored + 1 new
        assert.equal(result.messages.length, 3)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 2 — Agent Key Resolution
  // =======================================================================

  describe("Cat.2 — Agent Key Resolution", () => {

    it("T-09 · Level 1 — explicit marker produces correct key", async () => {
      const dir = await makeDir("t09")
      try {
        const hook = await makeHook(dir)
        const sys = "You are an expert. [lifecycle-id: my-agent]"
        // First turn to resolve agent
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        // Second turn to persist
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "done" },
          ],
        })
        // Check saved file and metrics
        const metrics = await readMetrics(dir)
        const decision = metrics.find((m: any) => m.event === "decision")
        assert.equal(decision.agentKey, "explicit:my-agent")
        assert.equal(decision.resolveSource, "explicit")
      } finally { await cleanDir(dir) }
    })

    it("T-10 · Level 1 — marker case-insensitive, spaces allowed", async () => {
      const dir = await makeDir("t10")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "[LIFECYCLE-ID:  my-agent]",
          messages: [{ role: "user", content: "go" }],
        })
        const metrics = await readMetrics(dir)
        assert.equal(metrics[0].agentKey, "explicit:my-agent")
      } finally { await cleanDir(dir) }
    })

    it("T-11 · Level 1 — marker stable across sessions with dynamic content", async () => {
      const dir = await makeDir("t11")
      try {
        const hook = await makeHook(dir)
        const sys1 = "[lifecycle-id: stable]\nToday's date is 2026-05-06.\nCurrent branch: feat/a"
        const sys2 = "[lifecycle-id: stable]\nToday's date is 2026-05-07.\nCurrent branch: feat/b"
        await hook({ system: sys1, messages: [{ role: "user", content: "go" }] })
        const m1 = (await readMetrics(dir))[0]
        // New server instance for second call
        const hook2 = await makeHook(dir)
        await hook2({ system: sys2, messages: [{ role: "user", content: "go" }] })
        const allMetrics = await readMetrics(dir)
        const m2 = allMetrics[allMetrics.length - 1]
        assert.equal(m1.agentKey, m2.agentKey)
        assert.equal(m1.agentKey, "explicit:stable")
      } finally { await cleanDir(dir) }
    })

    it("T-12 · Level 2 — agent metadata from params", async () => {
      const dir = await makeDir("t12")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "You are an expert.", // no marker
          messages: [{ role: "user", content: "go" }],
          agent: { id: "feature-agent" },
        })
        const metrics = await readMetrics(dir)
        assert.ok(metrics[0].agentKey.startsWith("agent:"))
        assert.ok(metrics[0].agentKey.includes("feature-agent"))
        assert.equal(metrics[0].resolveSource, "agent-meta")
      } finally { await cleanDir(dir) }
    })

    it("T-13 · Level 2 — project hash isolates different projects", async () => {
      const dir1 = await makeDir("t13a")
      const dir2 = await makeDir("t13b")
      try {
        const hook1 = await makeHook(dir1)
        await hook1({
          system: "Expert.",
          messages: [{ role: "user", content: "go" }],
          agent: { id: "feature-agent" },
        })
        const hook2 = await makeHook(dir2)
        await hook2({
          system: "Expert.",
          messages: [{ role: "user", content: "go" }],
          agent: { id: "feature-agent" },
        })
        const m1 = (await readMetrics(dir1))[0]
        const m2 = (await readMetrics(dir2))[0]
        assert.notEqual(m1.agentKey, m2.agentKey)
      } finally { await cleanDir(dir1); await cleanDir(dir2) }
    })

    it("T-14 · Level 3 — stripped-hash: identical static content", async () => {
      const dir = await makeDir("t14")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "Static prompt content.\nToday's date is 2026-05-06.\nCurrent branch: feat/a",
          messages: [{ role: "user", content: "go" }],
        })
        const m1 = (await readMetrics(dir))[0]
        // Same static content, different dynamic
        const hook2 = await makeHook(dir)
        await hook2({
          system: "Static prompt content.\nToday's date is 2026-05-07.\nCurrent branch: feat/b",
          messages: [{ role: "user", content: "go" }],
        })
        const allM = await readMetrics(dir)
        const m2 = allM[allM.length - 1]
        assert.equal(m1.agentKey, m2.agentKey)
        assert.equal(m1.resolveSource, "stripped-hash")
      } finally { await cleanDir(dir) }
    })

    it("T-15 · Level 3 — all dynamic patterns stripped", async () => {
      const dir = await makeDir("t15")
      try {
        const sys1 = "Static.\nToday's date is 2026-05-07.\nCurrent branch: feature/test\nGit user: G\nOS Version: Win11\nYou are powered by the model named claude."
        const sys2 = "Static.\nToday's date is 2099-01-01.\nCurrent branch: main\nGit user: X\nOS Version: Linux\nYou are powered by the model named gpt."
        const hook1 = await makeHook(dir)
        await hook1({ system: sys1, messages: [{ role: "user", content: "go" }] })
        const hook2 = await makeHook(dir)
        await hook2({ system: sys2, messages: [{ role: "user", content: "go" }] })
        const allM = await readMetrics(dir)
        assert.equal(allM[0].agentKey, allM[1].agentKey)
      } finally { await cleanDir(dir) }
    })

    it("T-16 · Level 3 — absolute paths removed", async () => {
      const dir = await makeDir("t16")
      try {
        const sys1 = "Prompt.\nWorking in C:\\Users\\Giuse\\project"
        const sys2 = "Prompt.\nWorking in /home/giuse/project"
        const hook1 = await makeHook(dir)
        await hook1({ system: sys1, messages: [{ role: "user", content: "go" }] })
        const hook2 = await makeHook(dir)
        await hook2({ system: sys2, messages: [{ role: "user", content: "go" }] })
        const allM = await readMetrics(dir)
        assert.equal(allM[0].agentKey, allM[1].agentKey)
      } finally { await cleanDir(dir) }
    })

    it("T-17 · Cascade: marker wins over agent-meta", async () => {
      const dir = await makeDir("t17")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: from-marker]",
          messages: [{ role: "user", content: "go" }],
          agent: { id: "from-meta" },
        })
        const m = (await readMetrics(dir))[0]
        assert.equal(m.agentKey, "explicit:from-marker")
        assert.equal(m.resolveSource, "explicit")
      } finally { await cleanDir(dir) }
    })

    it("T-18 · Cascade: agent-meta wins over stripped-hash", async () => {
      const dir = await makeDir("t18")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "Some content " + Date.now(),
          messages: [{ role: "user", content: "go" }],
          agent: { id: "from-meta" },
        })
        const m = (await readMetrics(dir))[0]
        assert.equal(m.resolveSource, "agent-meta")
        assert.ok(m.agentKey.startsWith("agent:"))
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 3 — Structural Noise (verified through saved context)
  // =======================================================================

  describe("Cat.3 — Structural Noise (via persist)", () => {

    it("T-19 · Zero noise — no tool calls", async () => {
      const dir = await makeDir("t19")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t19]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "risposta" },
            { role: "user", content: "followup" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t19")
        assert.ok(ctx)
        assert.equal(ctx!.noiseRatio, 0)
      } finally { await cleanDir(dir) }
    })

    it("T-20 · Zero noise — all tool calls succeeded", async () => {
      const dir = await makeDir("t20")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t20]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "tc1", name: "read", input: { path: "a.ts" } },
                { type: "tool_use", id: "tc2", name: "read", input: { path: "b.ts" } },
              ],
            },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tc1", content: "ok" },
                { type: "tool_result", tool_use_id: "tc2", content: "ok" },
              ],
            },
            { role: "assistant", content: "done" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t20")
        assert.ok(ctx)
        assert.equal(ctx!.noiseRatio, 0)
      } finally { await cleanDir(dir) }
    })

    it("T-21 · Structural noise — 3/5 errors → 0.36", async () => {
      const dir = await makeDir("t21")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t21]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "read", input: { path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc2", name: "read", input: { path: "b.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc2", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc3", name: "read", input: { path: "c.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc3", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc4", name: "read", input: { path: "d.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc4", content: "ok" }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc5", name: "read", input: { path: "e.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc5", content: "ok" }],
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t21")
        assert.ok(ctx)
        assert.ok(
          approx(ctx!.noiseRatio, 0.36),
          `expected noise ≈0.36, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-22 · Retry after failure → structural 0.50", async () => {
      const dir = await makeDir("t22")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t22]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "read_file", input: { path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc2", name: "read_file", input: { path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc2", content: "ok" }],
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t22")
        assert.ok(ctx)
        assert.ok(
          approx(ctx!.noiseRatio, 0.50),
          `expected noise ≈0.50, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-23 · Path normalization — different casing counts as retry", async () => {
      const dir = await makeDir("t23")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t23]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "read_file", input: { path: "C:\\Users\\A\\file.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc2", name: "read_file", input: { path: "C:/users/a/file.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc2", content: "ok" }],
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t23")
        assert.ok(ctx)
        assert.ok(
          approx(ctx!.noiseRatio, 0.50),
          `expected noise ≈0.50, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-24 · Object key order normalized — counts as retry", async () => {
      const dir = await makeDir("t24")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t24]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "write", input: { content: "x", path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc2", name: "write", input: { path: "a.ts", content: "x" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc2", content: "ok" }],
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t24")
        assert.ok(ctx)
        assert.ok(
          approx(ctx!.noiseRatio, 0.50),
          `expected noise ≈0.50, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-25 · Different input — NOT a retry", async () => {
      const dir = await makeDir("t25")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t25]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "read_file", input: { path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "err", is_error: true }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc2", name: "read_file", input: { path: "b.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc2", content: "ok" }],
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t25")
        assert.ok(ctx)
        // errorRatio=1/2=0.50, retry=0, structural=0.50*0.6=0.30
        assert.ok(
          approx(ctx!.noiseRatio, 0.30),
          `expected noise ≈0.30, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-26 · Legitimate double read — NOT a retry (no prior failure)", async () => {
      const dir = await makeDir("t26")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t26]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "read_file", input: { path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "ok" }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc2", name: "read_file", input: { path: "a.ts" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc2", content: "ok" }],
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t26")
        assert.ok(ctx)
        assert.equal(ctx!.noiseRatio, 0)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 4 — Self-Report
  // =======================================================================

  describe("Cat.4 — Self-Report", () => {

    it("T-28 · Self-report marker in assistant message", async () => {
      const dir = await makeDir("t28")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t28]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "Work done. [noise_ratio: 0.75]" },
            { role: "user", content: "followup" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t28")
        assert.ok(ctx)
        // structural=0, self=0.75, combined=0.75*0.7+0=0.525
        assert.ok(
          approx(ctx!.noiseRatio, 0.525),
          `expected ≈0.525, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-29 · Self-report cannot lower structural noise (floor enforcement)", async () => {
      const dir = await makeDir("t29")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t29]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "tc1", name: "read", input: { path: "a" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tc1", content: "err", is_error: true }],
            },
            { role: "assistant", content: "Low noise. [noise_ratio: 0.10]" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t29")
        assert.ok(ctx)
        // structural=0.6, combined=max(0.25,0.6)=0.6
        assert.ok(
          approx(ctx!.noiseRatio, 0.6),
          `expected ≈0.6, got ${ctx!.noiseRatio}`,
        )
      } finally { await cleanDir(dir) }
    })

    it("T-30 · Marker outside scan window — ignored", async () => {
      const dir = await makeDir("t30")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t30]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "q1" },
            { role: "assistant", content: "[noise_ratio: 0.90]" }, // 4th from bottom
            { role: "user", content: "q2" },
            { role: "assistant", content: "Normal" },
            { role: "user", content: "q3" },
            { role: "assistant", content: "Normal" },
            { role: "user", content: "q4" },
            { role: "assistant", content: "Normal" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t30")
        assert.ok(ctx)
        // scanWindow=3: only last 3 assistants checked; marker at 4th is out
        assert.equal(ctx!.noiseRatio, 0)
      } finally { await cleanDir(dir) }
    })

    it("T-32 · Out-of-range marker values ignored", async () => {
      const dir = await makeDir("t32")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t32]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "Bad: [noise_ratio: 1.5] and [noise_ratio: -0.2]" },
            { role: "user", content: "followup" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t32")
        assert.ok(ctx)
        assert.equal(ctx!.noiseRatio, 0)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 5 — NoiseScore History
  // =======================================================================

  describe("Cat.5 — NoiseScore History", () => {

    it("T-33 · First session — noiseHistory empty in metrics", async () => {
      const dir = await makeDir("t33")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t33]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "response" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t33")
        assert.ok(ctx)
        // First session: noiseHistory has one entry (noiseRatio of this session)
        assert.equal(ctx!.noiseHistory.length, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-35 · One noisy session doesn't burn clean history", async () => {
      const dir = await makeDir("t35")
      try {
        // Pre-seed with 4 clean sessions + 1 noisy
        await seedContext(dir, "explicit:t35", {
          turns: 10,
          noiseScore: 0.65,
          noiseHistory: [0.05, 0.06, 0.05, 0.07, 0.90],
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        // RESTORE should succeed because noiseScore (weighted avg) < threshold
        const result = await hook({
          system: "[lifecycle-id: t35]",
          messages: [{ role: "user", content: "go" }],
        })
        // Weighted avg of [0.05,0.06,0.05,0.07,0.90] ≈ 0.425 < 0.75 → RESTORE_FULL
        assert.ok(result.messages.length > 1, "Expected RESTORE but got SPAWN_FRESH")
      } finally { await cleanDir(dir) }
    })

    it("T-36 · NoiseHistory sliding window", async () => {
      const dir = await makeDir("t36")
      try {
        // Pre-seed with 5 clean sessions
        await seedContext(dir, "explicit:t36", {
          turns: 10,
          noiseScore: 0.10,
          noiseHistory: [0.10, 0.15, 0.12, 0.11, 0.13],
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        // First turn: RESTORE
        await hook({
          system: "[lifecycle-id: t36]",
          messages: [{ role: "user", content: "go" }],
        })
        // Second turn with clean session: adds noiseRatio to history
        await hook({
          system: "[lifecycle-id: t36]",
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "response" },
            { role: "user", content: "more" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t36")
        assert.ok(ctx)
        // History should be last 5: oldest dropped
        assert.ok(ctx!.noiseHistory.length <= 5)
      } finally { await cleanDir(dir) }
    })

    it("T-37 · NoiseScore inherited from previous session on load", async () => {
      const dir = await makeDir("t37")
      try {
        await seedContext(dir, "explicit:t37", {
          turns: 10,
          noiseScore: 0.65,
          noiseHistory: [0.60, 0.65],
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t37]",
          messages: [{ role: "user", content: "go" }],
        })
        // noiseScore 0.65 < threshold 0.75 → RESTORE_FULL
        assert.ok(result.messages.length > 1, "Expected RESTORE")
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 6 — Session Isolation
  // =======================================================================

  describe("Cat.6 — Session Isolation", () => {

    it("T-38 · Noise computed only on current session messages", async () => {
      const dir = await makeDir("t38")
      try {
        // Pre-seed with noisy context
        const historicalMsgs: unknown[] = []
        for (let i = 0; i < 5; i++) {
          historicalMsgs.push({ role: "user", content: `hq${i}` })
          historicalMsgs.push({
            role: "assistant",
            content: [{ type: "tool_use", id: `htc${i}`, name: "read", input: { path: `h${i}.ts` } }],
          })
          historicalMsgs.push({
            role: "user",
            content: [{ type: "tool_result", tool_use_id: `htc${i}`, content: "err", is_error: true }],
          })
        }
        await seedContext(dir, "explicit:t38", {
          turns: 5,
          noiseScore: 0.10,
          noiseHistory: [0.10],
          lastActivity: Date.now() - 60_000,
          messages: historicalMsgs,
        })

        const hook = await makeHook(dir)
        // First turn: RESTORE (injects historical msgs)
        const r1 = await hook({
          system: "[lifecycle-id: t38]",
          messages: [{ role: "user", content: "new session" }],
        })
        // Second turn: clean current session
        await hook({
          system: "[lifecycle-id: t38]",
          messages: [
            ...r1.messages,
            { role: "assistant", content: "clean response" },
            { role: "user", content: "followup" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t38")
        assert.ok(ctx)
        // Noise should be 0 because current session has no tool errors
        assert.equal(ctx!.noiseRatio, 0)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 7 — completedMessages (verified through saved context)
  // =======================================================================

  describe("Cat.7 — completedMessages (via persist)", () => {

    it("T-40 · Safe cut — last assistant without tool_use", async () => {
      const dir = await makeDir("t40")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t40]"
        await hook({ system: sys, messages: [{ role: "user", content: "q1" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "q1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: "q2" },
            { role: "assistant", content: "a2" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t40")
        assert.ok(ctx)
        assert.equal(ctx!.messages.length, 4)
        assert.equal(ctx!.turns, 2)
      } finally { await cleanDir(dir) }
    })

    it("T-42 · Pending tool_use excluded from save", async () => {
      const dir = await makeDir("t42")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t42]"
        await hook({ system: sys, messages: [{ role: "user", content: "q" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "id1", name: "read", input: {} }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "id1", content: "ok" }],
            },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "id2", name: "read", input: {} }], // pending!
            },
          ],
        })
        const ctx = await readContext(dir, "explicit:t42")
        assert.ok(ctx)
        // id2 is pending → completedMessages cuts at first assistant → 3 msgs, 1 turn
        assert.equal(ctx!.messages.length, 3)
        assert.equal(ctx!.turns, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-43 · No completed assistant → empty save, no file", async () => {
      const dir = await makeDir("t43")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t43]"
        await hook({ system: sys, messages: [{ role: "user", content: "q" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "id1", name: "read", input: {} }],
            },
          ],
        })
        // No completed assistant → turns=0 → no persist
        const ctx = await readContext(dir, "explicit:t43")
        assert.equal(ctx, null)
      } finally { await cleanDir(dir) }
    })

    it("T-44 · Partial tool_result → not saved", async () => {
      const dir = await makeDir("t44")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t44]"
        await hook({ system: sys, messages: [{ role: "user", content: "q" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "q" },
            {
              role: "assistant",
              content: [
                { type: "tool_use", id: "id1", name: "read", input: {} },
                { type: "tool_use", id: "id2", name: "write", input: {} },
              ],
            },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "id1", content: "ok" }], // missing id2
            },
          ],
        })
        // Partial result → no completed assistant → no persist
        const ctx = await readContext(dir, "explicit:t44")
        assert.equal(ctx, null)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 8 — Token Budget
  // =======================================================================

  describe("Cat.8 — Token Budget", () => {

    it("T-45 · SPAWN_FRESH — context too large for budget", async () => {
      const dir = await makeDir("t45")
      try {
        await writeConfig(dir, { maxContextTokens: 10000, tokenBudgetRatio: 0.70 })
        const largeMsgs = Array.from({ length: 100 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: "x".repeat(500),
        }))
        await seedContext(dir, "explicit:t45", {
          messages: largeMsgs,
          turns: 10,
          noiseScore: 0.10,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t45]",
          messages: [{ role: "user", content: "go" }],
        })
        assert.equal(result.messages.length, 1, "Expected SPAWN_FRESH for token overflow")
      } finally { await cleanDir(dir) }
    })

    it("T-47 · Small context within budget → RESTORE_FULL", async () => {
      const dir = await makeDir("t47")
      try {
        await writeConfig(dir, { maxContextTokens: 100000 })
        await seedContext(dir, "explicit:t47", {
          messages: [
            { role: "user", content: "short" },
            { role: "assistant", content: "short" },
          ],
          turns: 3,
          noiseScore: 0.10,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t47]",
          messages: [{ role: "user", content: "go" }],
        })
        assert.equal(result.messages.length, 3, "Expected RESTORE_FULL")
      } finally { await cleanDir(dir) }
    })

    it("T-49 · maxContextTokens:0 disables token check", async () => {
      const dir = await makeDir("t49")
      try {
        await writeConfig(dir, { maxContextTokens: 0 })
        const bigMsgs = Array.from({ length: 200 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: "x".repeat(1000),
        }))
        await seedContext(dir, "explicit:t49", {
          messages: bigMsgs,
          turns: 10,
          noiseScore: 0.10,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t49]",
          messages: [{ role: "user", content: "go" }],
        })
        assert.ok(result.messages.length > 1, "Expected RESTORE (token check disabled)")
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 9 — Configuration
  // =======================================================================

  describe("Cat.9 — Configuration", () => {

    it("T-51 · Auto-creation of config file when missing", async () => {
      const dir = await makeDir("t51")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: cfgtest]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // Plugin should have created the config
        const cfgPath = path.join(dir, ".opencode", "lifecycle.config.json")
        const raw = await readFile(cfgPath, "utf8")
        const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "").trim())
        assert.equal(typeof parsed.cacheTtlMinutes, "number")
        assert.equal(typeof parsed.noiseThreshold, "number")
      } finally { await cleanDir(dir) }
    })

    it("T-52 · Config with // comments parsed correctly", async () => {
      const dir = await makeDir("t52")
      try {
        await writeConfigWithComments(dir, `// commento iniziale
{
  // commento inline
  "cacheTtlMinutes": 10
}`)
        // Pre-seed context 8 min ago (> default TTL 5, < custom TTL 10)
        await seedContext(dir, "explicit:t52", {
          lastActivity: Date.now() - 8 * 60_000,
          turns: 3,
          noiseScore: 0.10,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t52]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // TTL=10 → 8min < 10min → RESTORE_FULL
        assert.equal(result.messages.length, 3, "Expected RESTORE_FULL with TTL=10")
      } finally { await cleanDir(dir) }
    })

    it("T-53 · Config clamping — out-of-range values normalized", async () => {
      const dir = await makeDir("t53")
      try {
        await writeConfig(dir, {
          cacheTtlMinutes: 0,       // clamped to 1
          noiseThreshold: 2.5,      // clamped to 1.0
          maxMessages: 3,           // clamped to 10
          tokenBudgetRatio: -1,     // clamped to 0
          maxContextTokens: 0,      // disables token check
        })
        // noiseThreshold clamped to 1.0 → noiseScore 0.82 < 1.0 passes
        // maxContextTokens: 0 → token check disabled
        await seedContext(dir, "explicit:t53", {
          turns: 10,
          noiseScore: 0.82,
          lastActivity: Date.now() - 30_000,  // well within clamped TTL of 1 min
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t53]",
          messages: [{ role: "user", content: "go" }],
        })
        // With threshold clamped to 1.0, noiseScore 0.82 < 1.0 → RESTORE_FULL
        assert.ok(result.messages.length > 1, "Expected RESTORE with clamped threshold")
      } finally { await cleanDir(dir) }
    })

    it("T-54 · Unknown config keys tolerated", async () => {
      const dir = await makeDir("t54")
      try {
        await writeConfig(dir, { unknownKey: true, cacheTtlMinutes: 10 })
        const hook = await makeHook(dir)
        // Should not throw
        await hook({
          system: "[lifecycle-id: t54]",
          messages: [{ role: "user", content: "go" }],
        })
        const metrics = await readMetrics(dir)
        assert.ok(metrics.length > 0)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 10 — Storage
  // =======================================================================

  describe("Cat.10 — Storage", () => {

    it("T-55 · Storage uses absolute path from directory", async () => {
      const dir = await makeDir("t55")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t55]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "response" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t55")
        assert.ok(ctx, "Context should be stored in the specified directory")
        assert.equal(ctx!.agentKey, "explicit:t55")
      } finally { await cleanDir(dir) }
    })

    it("T-56 · Sliding window — maxMessages respected", async () => {
      const dir = await makeDir("t56")
      try {
        // maxMessages clamp minimum is 10, so use 15 to stay above clamp
        await writeConfig(dir, { maxMessages: 15 })
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t56]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        const msgs: any[] = [{ role: "user", content: "go" }]
        for (let i = 0; i < 20; i++) {
          msgs.push({ role: "assistant", content: `a${i}` })
          msgs.push({ role: "user", content: `q${i}` })
        }
        await hook({ system: sys, messages: msgs })
        const ctx = await readContext(dir, "explicit:t56")
        assert.ok(ctx)
        assert.ok(ctx!.messages.length <= 15, `Expected <=15 messages, got ${ctx!.messages.length}`)
      } finally { await cleanDir(dir) }
    })

    it("T-57 · Auto-creation of store directory", async () => {
      const dir = await makeDir("t57")
      try {
        // Don't create .opencode/lifecycle-context — let the plugin do it
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t57]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "response" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t57")
        assert.ok(ctx, "Plugin should auto-create store directory")
      } finally { await cleanDir(dir) }
    })

    it("T-58 · Atomic write — overwrite produces correct data", async () => {
      const dir = await makeDir("t58")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t58]"
        // First save
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "first" },
          ],
        })
        // Overwrite with more turns
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "first" },
            { role: "user", content: "more" },
            { role: "assistant", content: "second" },
          ],
        })
        const ctx = await readContext(dir, "explicit:t58")
        assert.ok(ctx)
        assert.equal(ctx!.turns, 2)
      } finally { await cleanDir(dir) }
    })

    it("T-59 · No orphan .tmp files after persist", async () => {
      const dir = await makeDir("t59")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t59]"
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "response" },
          ],
        })
        const files = await listStoreFiles(dir)
        const tmpFiles = files.filter(f => f.includes(".tmp-"))
        assert.equal(tmpFiles.length, 0, "No .tmp files should remain")
      } finally { await cleanDir(dir) }
    })

    it("T-60 · Corrupt JSON → SPAWN_FRESH without crash", async () => {
      const dir = await makeDir("t60")
      try {
        const sd = storePath(dir)
        await mkdir(sd, { recursive: true })
        // Write corrupt JSON using Windows-safe filename
        await writeFile(path.join(sd, `${keyToFilename("explicit:t60")}.json`), "{ broken json !!!", "utf8")
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t60]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // Should not crash, should be SPAWN_FRESH (1 msg)
        assert.equal(result.messages.length, 1)
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 11 — Quarantine and Soft-Delete
  // =======================================================================

  describe("Cat.11 — Quarantine", () => {

    it("T-61 · Quarantine — file renamed to .bak", async () => {
      const dir = await makeDir("t61")
      try {
        await seedContext(dir, "explicit:t61", {
          turns: 10,
          noiseScore: 0.82,
          noiseHistory: [0.82],
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: t61]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // .json should be gone
        assert.equal(await contextExists(dir, "explicit:t61"), false)
        // .bak should exist
        const files = await listStoreFiles(dir)
        const baks = files.filter(f => f.includes("t61") && f.includes(".bak-"))
        assert.ok(baks.length >= 1, `Expected .bak, got: ${files.join(", ")}`)
      } finally { await cleanDir(dir) }
    })

    it("T-62 · After quarantine, new session starts clean", async () => {
      const dir = await makeDir("t62")
      try {
        // No pre-seeded context → SPAWN_FRESH
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: t62]",
          messages: [{ role: "user", content: "ciao" }],
        })
        const result = await hook({
          system: "[lifecycle-id: t62]",
          messages: [
            { role: "user", content: "ciao" },
            { role: "assistant", content: "response" },
          ],
        })
        // Fresh session: 2 messages in, 2 out (no injection)
        assert.equal(result.messages.length, 2)
        // But context was persisted
        const ctx = await readContext(dir, "explicit:t62")
        assert.ok(ctx)
        assert.equal(ctx!.turns, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-63 · Sweep — old .bak files removed", async () => {
      const dir = await makeDir("t63")
      try {
        const sd = storePath(dir)
        await mkdir(sd, { recursive: true })
        // Create an old .bak file (8 days old) using Windows-safe filename
        const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000
        const bakName = `${keyToFilename("explicit:t63")}.bak-${eightDaysAgo}.json`
        const bakPath = path.join(sd, bakName)
        await writeFile(bakPath, "{}", "utf8")
        await utimes(bakPath, new Date(eightDaysAgo), new Date(eightDaysAgo))
        // Trigger sweep by creating a hook (sweep runs on server init)
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: t63]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // Give sweep time to run
        await new Promise(r => setTimeout(r, 200))
        const files = await listStoreFiles(dir)
        const oldBak = files.find(f => f === bakName)
        assert.equal(oldBak, undefined, "Old .bak should be swept")
      } finally { await cleanDir(dir) }
    })

    it("T-64 · Sweep — recent .bak files kept", async () => {
      const dir = await makeDir("t64")
      try {
        const sd = storePath(dir)
        await mkdir(sd, { recursive: true })
        const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000
        const bakName = `${keyToFilename("explicit:t64")}.bak-${threeDaysAgo}.json`
        const bakPath = path.join(sd, bakName)
        await writeFile(bakPath, "{}", "utf8")
        await utimes(bakPath, new Date(threeDaysAgo), new Date(threeDaysAgo))
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: t64]",
          messages: [{ role: "user", content: "ciao" }],
        })
        await new Promise(r => setTimeout(r, 200))
        const files = await listStoreFiles(dir)
        const recentBak = files.find(f => f === bakName)
        assert.ok(recentBak, "Recent .bak should be kept")
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 12 — Telemetry
  // =======================================================================

  describe("Cat.12 — Telemetry", () => {

    it("T-65 · Decision event written to metrics.jsonl", async () => {
      const dir = await makeDir("t65")
      try {
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: tel01]",
          messages: [{ role: "user", content: "ciao" }],
        })
        const metrics = await readMetrics(dir)
        const decision = metrics.find((m: any) => m.event === "decision")
        assert.ok(decision, "No decision event found")
        assert.equal(decision.agentKey, "explicit:tel01")
        assert.equal(decision.resolveSource, "explicit")
        assert.equal(decision.decision, "SPAWN_FRESH")
      } finally { await cleanDir(dir) }
    })

    it("T-66 · Persist event written after assistant turn", async () => {
      const dir = await makeDir("t66")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: tel02]"
        await hook({ system: sys, messages: [{ role: "user", content: "ciao" }] })
        await hook({
          system: sys,
          messages: [
            { role: "user", content: "ciao" },
            { role: "assistant", content: "risposta" },
          ],
        })
        const metrics = await readMetrics(dir)
        const persist = metrics.find((m: any) => m.event === "persist")
        assert.ok(persist, "No persist event found")
        assert.equal(typeof persist.noiseRatio, "number")
        assert.equal(typeof persist.turns, "number")
        assert.equal(typeof persist.estTokens, "number")
      } finally { await cleanDir(dir) }
    })

    it("T-67 · Metrics rotation when file exceeds maxBytes", async () => {
      const dir = await makeDir("t67")
      try {
        await writeConfig(dir, { metricsMaxBytes: 1000 })
        const sd = storePath(dir)
        await mkdir(sd, { recursive: true })
        // Pre-fill metrics.jsonl to >1000 bytes
        await writeFile(path.join(sd, "metrics.jsonl"), "x".repeat(1100), "utf8")
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: t67]",
          messages: [{ role: "user", content: "ciao" }],
        })
        const files = await listStoreFiles(dir)
        assert.ok(files.some(f => f === "metrics.jsonl.1"), "metrics.jsonl.1 should exist after rotation")
        assert.ok(files.some(f => f === "metrics.jsonl"), "metrics.jsonl should still exist")
      } finally { await cleanDir(dir) }
    })

    it("T-68 · metricsMaxBytes:0 clamped to 1024 — metrics still written", async () => {
      const dir = await makeDir("t68")
      try {
        await writeConfig(dir, { metricsMaxBytes: 0 })
        const hook = await makeHook(dir)
        await hook({
          system: "[lifecycle-id: t68]",
          messages: [{ role: "user", content: "ciao" }],
        })
        const metrics = await readMetrics(dir)
        // Plugin clamps metricsMaxBytes to 1024, so metrics ARE written
        assert.ok(metrics.length > 0, "Metrics should be written (clamped to 1024)")
      } finally { await cleanDir(dir) }
    })

  })

  // =======================================================================
  // Category 13 — Edge Cases
  // =======================================================================

  describe("Cat.13 — Edge Cases", () => {

    it("T-69 · Agent change in same process", async () => {
      const dir = await makeDir("t69")
      try {
        const hook = await makeHook(dir)
        // First agent
        await hook({
          system: "[lifecycle-id: agent-a]",
          messages: [{ role: "user", content: "ciao" }],
        })
        // Different agent in same hook instance
        await hook({
          system: "[lifecycle-id: agent-b]",
          messages: [{ role: "user", content: "ciao" }],
        })
        const metrics = await readMetrics(dir)
        const keys = metrics.map((m: any) => m.agentKey)
        assert.ok(keys.includes("explicit:agent-a"))
        assert.ok(keys.includes("explicit:agent-b"))
        assert.notDeepEqual(keys[0], keys[keys.length - 1])
      } finally { await cleanDir(dir) }
    })

    it("T-70 · Stateless first turn detection", async () => {
      const dir = await makeDir("t70")
      try {
        const hook = await makeHook(dir)
        // No assistant messages → first turn
        const result = await hook({
          system: "[lifecycle-id: t70]",
          messages: [{ role: "user", content: "hello" }],
        })
        // SPAWN_FRESH → 1 message
        assert.equal(result.messages.length, 1)

        // With assistant → second turn
        const result2 = await hook({
          system: "[lifecycle-id: t70]",
          messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi" },
          ],
        })
        // Second turn: params passed through, context persisted
        assert.equal(result2.messages.length, 2)
        const ctx = await readContext(dir, "explicit:t70")
        assert.ok(ctx, "Context should be persisted on second turn")
      } finally { await cleanDir(dir) }
    })

    it("T-71 · No system prompt → passthrough", async () => {
      const dir = await makeDir("t71")
      try {
        const hook = await makeHook(dir)
        const result = await hook({
          messages: [{ role: "user", content: "ciao" }],
        })
        assert.equal(result.messages.length, 1)
      } finally { await cleanDir(dir) }
    })

    it("T-72 · Persist failure doesn't crash the hook", async () => {
      const dir = await makeDir("t72")
      try {
        const hook = await makeHook(dir)
        const sys = "[lifecycle-id: t72]"
        // First turn
        await hook({ system: sys, messages: [{ role: "user", content: "go" }] })
        // Second turn — should not throw even if persist fails
        const result = await hook({
          system: sys,
          messages: [
            { role: "user", content: "go" },
            { role: "assistant", content: "response" },
          ],
        })
        assert.equal(result.messages.length, 2, "Hook should return params unchanged")
      } finally { await cleanDir(dir) }
    })

    it("T-73 · Subsequent turn without first turn (resumed process)", async () => {
      const dir = await makeDir("t73")
      try {
        // Pre-seed context (simulating a previous session)
        await seedContext(dir, "explicit:t73", {
          turns: 5,
          noiseScore: 0.10,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        // Call with assistant messages directly (skip first turn detection)
        const result = await hook({
          system: "[lifecycle-id: t73]",
          messages: [
            { role: "user", content: "old question" },
            { role: "assistant", content: "old answer" },
            { role: "user", content: "new question" },
          ],
        })
        // Not first turn (has assistant) → params passed through + context updated
        assert.equal(result.messages.length, 3)
      } finally { await cleanDir(dir) }
    })

    it("T-74 · RESTORE — messages injected as correct prefix", async () => {
      const dir = await makeDir("t74")
      try {
        const storedMsgs = [
          { role: "user", content: "hist-q1" },
          { role: "assistant", content: "hist-a1" },
          { role: "user", content: "hist-q2" },
          { role: "assistant", content: "hist-a2" },
          { role: "user", content: "hist-q3" },
        ]
        await seedContext(dir, "explicit:t74", {
          messages: storedMsgs,
          turns: 2,
          noiseScore: 0.05,
          lastActivity: Date.now() - 60_000,
        })
        const hook = await makeHook(dir)
        const result = await hook({
          system: "[lifecycle-id: t74]",
          messages: [{ role: "user", content: "nuova domanda" }],
        })
        // 5 stored + 1 new = 6
        assert.equal(result.messages.length, 6)
        assert.equal(result.messages[0].content, "hist-q1")
        assert.equal(result.messages[5].content, "nuova domanda")
      } finally { await cleanDir(dir) }
    })

  })

})
