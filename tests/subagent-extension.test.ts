/**
 * P3 suite — delegate rewiring for background/blocking modes, completion notification and
 * restart reconstruction (rows 43–48, T66–T74 of docs/plans/2026-interactive-subagent-delegation.tests.md).
 *
 * Harness: the fake-pi handlers-map pattern from tests/session-signals/ — a Map-backed `pi`
 * whose registerTool / registerMessageRenderer / on / sendMessage / appendEntry / events calls
 * are captured — plus FakeChild (tests/helpers/fake-child.ts) driven through the real
 * DelegationRegistry the factory constructs. Spawn is injected, so no test touches a real
 * child process; the log dir is a per-test temp dir (the R4 default is only a fallback).
 *
 * Flake conventions (tests doc header): FakeChild emits close synchronously from drive calls;
 * time is injected (`now: () => NOW`); no fake-timer library. Blocking tests call execute()
 * without awaiting, drive the child, then await — the spawn happens synchronously inside
 * registry.start, so children[0] exists before the first drive call.
 *
 * Row 43 scope note: the delegations tool + /delegations command are P4's delegation-status.ts
 * (orchestrator wiring at merge). This suite pins the P3-owned registration surface (delegate
 * tool, session handlers, delegation-result renderer, pi.events wire); P4 completes the row.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChild } from "./helpers/fake-child.ts";
import { createFakePi, type FakePi, type FakePiHandler, type FakePiRenderer, type FakePiSentMessage } from "./helpers/fake-pi.ts";
import { AGENTS_DIR, pidAlive } from "../extensions/subagent/index.ts";
import subagent from "../extensions/subagent/index.ts";
import { GLOBAL_ID_PATTERN } from "../extensions/subagent/global-id.ts";
import { readIndex } from "../extensions/subagent/global-index.ts";
import {
  BATCH_SEPARATOR,
  clampRunTimeoutMs,
  notificationContent,
  notificationVerdict,
  RUN_TIMEOUT_MAX_MS,
} from "../extensions/subagent/index.ts";
import type { DelegationNote } from "../extensions/subagent/delegation-runner.ts";


const NOW = 1_700_000_000_000;

/** Exactly what adjust_agents.py writes: frontmatter keys, then the managed body. */
const SCAFFOLDED = `---
name: architect
description: Architecture specialist. Read-only.
---

# Architect

Produce a blueprint, never an edit.
`;

interface Harness {
  /** Captured by the shared fake-pi helper (tests/helpers/fake-pi.ts): handlers stored as
   * ARRAYS per event, events routed through an EventEmitter-backed bus (real pi bus
   * semantics), emissions recorded into `transitions` (the T60 recording surface). */
  handlers: Map<string, FakePiHandler[]>;
  tools: Map<string, any>;
  commands: Map<string, unknown>;
  renderers: Map<string, FakePiRenderer>;
  sent: FakePiSentMessage[];
  entries: Array<{ customType: string; data: any }>;
  host: FakePi;
  transitions: Array<{ channel: string; data: any }>;
  children: FakeChild[];
  spawnOptions: Array<{ cwd: string }>;
  notifications: string[];
  projectDir: string;
  logDir: string;
  api: { registry: any } | undefined;
}

function makeHarness(mode = "tui", deps: Record<string, unknown> = {}, hostOptions: Parameters<typeof createFakePi>[0] = {}): Harness {
  const pi = createFakePi(hostOptions);
  const h: Harness = {
    handlers: pi.handlers,
    tools: pi.tools as Map<string, any>,
    commands: pi.commands,
    renderers: pi.renderers,
    sent: pi.sent,
    entries: pi.entries as Array<{ customType: string; data: any }>,
    host: pi,
    transitions: pi.transitions as Array<{ channel: string; data: any }>,
    children: [],
    spawnOptions: [],
    notifications: [],
    projectDir: mkdtempSync(join(tmpdir(), "aib-subagent-ext-")),
    logDir: (deps.logDir as string | undefined) ?? mkdtempSync(join(tmpdir(), "aib-subagent-ext-logs-")),
    api: undefined,
  };
  mkdirSync(join(h.projectDir, ...AGENTS_DIR), { recursive: true });
  writeFileSync(join(h.projectDir, ...AGENTS_DIR, "architect.md"), SCAFFOLDED);

  const spawnFn = (_command: string, _args: string[], options: { cwd: string }) => {
    h.spawnOptions.push(options);
    const child = new FakeChild();
    h.children.push(child);
    return child;
  };

  // now: () => pi.clock.now — the harness's injected clock is mutable (fake-pi.ts header);
  // the NOW constant below stays for log-dir fixtures.
  // projectKey is pinned so the layout assertions are deterministic; a test overrides it
  // through deps (the spread below wins over these defaults).
  h.api = subagent(pi as never, { spawnFn, logDir: h.logDir, projectKey: "test-project", now: () => pi.clock.now, escalateAfterMs: 0, ...deps }) as {
    registry: any;
  };
  createdHarnesses.push(h);
  return h;
}

let h: Harness;
/** Every harness a test built — cleanup walks the list, so a test may run two sessions at once. */
const createdHarnesses: Harness[] = [];
afterEach(() => {
  while (createdHarnesses.length) {
    const harness = createdHarnesses.pop()!;
    rmSync(harness.projectDir, { recursive: true, force: true });
    rmSync(harness.logDir, { recursive: true, force: true });
  }
});

/** The project-local run dir the factory computes from the base `logDir` and the key. */
function runLogDir(harness: Harness, key = "test-project"): string {
  return join(harness.logDir, "projects", key);
}

function makeCtx(mode = "tui", cwd?: string): unknown {
  return {
    ui: { notify: (message: string) => h.notifications.push(message), setWidget: () => {}, setStatus: () => {} },
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: cwd ?? h.projectDir,
    sessionManager: { getSessionId: () => "sess-test" },
    model: undefined,
    signal: undefined,
  };
}

interface DelegateResult {
  content: Array<{ type: string; text: string }>;
  details: Record<string, unknown>;
}
type OnUpdate = (partial: unknown) => void;

function delegateTool(): { execute(toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: OnUpdate | undefined, ctx: unknown): Promise<DelegateResult> } {
  return h.tools.get("delegate");
}

function contentOf(result: DelegateResult): string {
  return result.content.map((part) => part.text).join("\n");
}

function callDelegate(
  params: Record<string, unknown>,
  ctx: unknown,
  onUpdate?: OnUpdate,
  toolCallId = "call-1",
): Promise<DelegateResult> {
  return delegateTool().execute(toolCallId, params, undefined, onUpdate, ctx);
}

function fireSessionStart(reason = "startup"): unknown {
  let last: unknown;
  for (const handler of h.handlers.get("session_start") ?? []) {
    last = handler({ type: "session_start", reason }, makeCtx());
  }
  return last;
}

function fireSessionShutdown(reason = "quit"): unknown {
  let last: unknown;
  for (const handler of h.handlers.get("session_shutdown") ?? []) {
    last = handler({ type: "session_shutdown", reason }, makeCtx());
  }
  return last;
}

// ------------------------------------------------------------------ log-dir fixtures

const SESSION_LINE = JSON.stringify({ type: "session", version: 3, id: "child-session", cwd: "/p" });

function assistantEnd(text: string, usage?: Record<string, unknown>): string {
  return JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], ...(usage ? { usage } : {}) },
  });
}

function runHeaderLine(id: string, pid: number | undefined): string {
  return JSON.stringify({
    type: "run",
    runId: id,
    agent: "architect",
    persona: "architect",
    task: `task ${id}`,
    argv: ["-p"],
    cwd: "/p",
    ...(pid !== undefined ? { pid } : {}),
    startedAt: NOW,
    sessionId: "old-session",
  });
}

function exitLine(code: number): string {
  return JSON.stringify({ type: "exit", exitCode: code, endedAt: NOW });
}

function writeLog(dir: string, id: string, lines: string[], mtime?: Date): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, [...lines, ""].join("\n"));
  if (mtime) utimesSync(file, mtime, mtime);
}

/** A genuinely dead pid: a real short-lived process that has already been reaped. */
function deadPid(): number {
  const proc = spawnSync(process.execPath, ["-e", ""]);
  return proc.pid ?? 999_999;
}

const themeStub = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };

// ------------------------------------------------------------------ row 43: registration shape

describe("row 43 — registration shape", () => {
  test("registers the delegate tool, the session handlers, and the delegation-result renderer", () => {
    h = makeHarness();

    expect([...h.tools.keys()]).toContain("delegate");
    // I1: the merge removed the separate `delegations` registration — exactly one tool.
    expect(h.tools.has("delegations")).toBe(false);
    expect([...h.tools.keys()].filter((name) => name === "delegate" || name === "delegations")).toEqual(["delegate"]);
    expect([...h.handlers.keys()]).toContain("session_start");
    expect([...h.handlers.keys()]).toContain("session_shutdown");
    expect([...h.renderers.keys()]).toContain("delegation-result");
  });

  test("wiring (T60): transitions ride pi.events as serializable snapshots", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.exit(0);

    const states = h.transitions.filter((t) => t.channel === "delegation-transition").map((t) => t.data.state);
    expect(states).toContain("running");
    expect(states).toContain("completed");
    const snapshot = h.transitions.find((t) => t.channel === "delegation-transition")!.data;
    expect(typeof snapshot.id).toBe("string");
    expect(typeof snapshot.at).toBe("number");
    expect(snapshot.record).toBeTypeOf("object");
  });
});

describe("subagent session usage accounting", () => {
  const end = {
    type: "message_end",
    message: {
      role: "assistant", provider: "anthropic", model: "claude-test",
      content: [{ type: "text", text: "accounted answer" }],
      usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 1, totalTokens: 99, cost: { total: 0.01 } },
    },
  };

  test("wires live runner accounting to the host exactly once", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.emitEvent(end);
    expect(h.host.usageRecords).toHaveLength(0);
    h.children[0]!.exit(0);
    h.children[0]!.emit("close", 0, null);
    expect(h.host.usageRecords).toEqual([{
      kind: "subagent", note: "architect", provider: "anthropic", model: "claude-test",
      usage: {
        input: 10, output: 2, cacheRead: 3, cacheWrite: 1, totalTokens: 12,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
    }]);
    expect(h.sent).toHaveLength(1);
    fireSessionShutdown();
  });

  test("an older host without appendUsage completes silently without accounting", async () => {
    h = makeHarness("tui", {}, { appendUsage: false });
    expect("appendUsage" in h.host).toBe(false);
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    const noticesBeforeSettle = [...h.notifications];
    h.children[0]!.emitEvent(end);
    expect(() => h.children[0]!.exit(0)).not.toThrow();
    expect(h.host.usageRecords).toHaveLength(0);
    expect(h.notifications).toEqual(noticesBeforeSettle);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.message.content).toContain("accounted answer");
    fireSessionShutdown();
  });

  test("session-start reconstruction reads attributed child usage without appending it", () => {
    h = makeHarness();
    writeLog(runLogDir(h), "d-9", [runHeaderLine("d-9", undefined), SESSION_LINE, JSON.stringify(end), exitLine(0)]);
    fireSessionStart();
    fireSessionStart("resume");
    const reconstructed = h.entries.filter((entry) => entry.customType === "delegation-reconstruction");
    expect(reconstructed).toHaveLength(2);
    expect(reconstructed[0]!.data.runs).toEqual([expect.objectContaining({ id: "d-9", state: "completed" })]);
    expect(h.host.usageRecords).toHaveLength(0);
    expect(h.children).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    fireSessionShutdown();
  });
});

// ------------------------------------------------------------------ row 44: unknown agent

describe("row 44 — unknown agent answers immediately with the persona list", () => {
  test("no child is spawned; the list rides the result", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "nope", task: "t" }, makeCtx());

    expect(contentOf(result)).toContain('no persona named "nope"');
    expect(contentOf(result)).toContain("architect:");
    expect(result.details.exitCode).toBeNull();
    expect(h.children).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });
});

// ------------------------------------------------------------------ T66: mode-only matrix

describe("T66 — mode-only matrix (background iff mode tui)", () => {
  test("mode tui, no explicit value → background receipt", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx("tui"));

    expect(result.details.state).toBe("running");
    expect(result.details.id).toBe("d-1");
    expect(h.children).toHaveLength(1);
    expect(h.children[0]!.exited).toBe(false);
  });

  test("mode print, no explicit value → blocking result with usage", async () => {
    h = makeHarness();
    const pending = callDelegate({ agent: "architect", task: "t" }, makeCtx("print"));
    h.children[0]!.write(`${SESSION_LINE}\n`);
    h.children[0]!.write(`${assistantEnd("the plan, done", { input: 10, output: 2, cost: { total: 0.01 }, totalTokens: 99 })}\n`);
    h.children[0]!.exit(0);
    const result = await pending;

    expect(contentOf(result)).toContain("the plan, done");
    expect(result.details.exitCode).toBe(0);
    expect(result.details.usage).toBeDefined();
    expect((result.details.usage as any).output).toBe(2);
    expect(result.details.state).toBeUndefined(); // not a receipt
    expect(result.details.degraded).toBeUndefined();
  });

  test("mode rpc, no explicit value → blocking result (hasUI is not the predicate)", async () => {
    h = makeHarness();
    const pending = callDelegate({ agent: "architect", task: "t" }, makeCtx("rpc"));
    h.children[0]!.write(`${assistantEnd("rpc answer")}\n`);
    h.children[0]!.exit(0);
    const result = await pending;

    expect(contentOf(result)).toContain("rpc answer");
    expect(result.details.exitCode).toBe(0);
    expect(result.details.degraded).toBeUndefined();
  });

  test("wiring (task scope): blocking onUpdate reports live progress per message_end", async () => {
    h = makeHarness();
    const updates: any[] = [];
    const pending = callDelegate({ agent: "architect", task: "t" }, makeCtx("print"), (partial) => updates.push(partial));
    h.children[0]!.write(`${assistantEnd("first turn", { output: 2 })}\n`);
    // Let execute resume and subscribe before the next event: everything before this yield is
    // replayed from the latest-progress buffer, everything after is delivered live.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const afterFirst = updates.length;
    h.children[0]!.write(`${assistantEnd("second turn", { output: 5 })}\n`);
    h.children[0]!.exit(0);
    await pending;

    expect(afterFirst).toBeGreaterThanOrEqual(1); // delivered while the child was still open
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const last = updates[updates.length - 1] as any;
    expect(last.details.id).toBe("d-1");
    expect(last.details.state).toBe("running");
    expect(last.details.usage.output).toBe(7); // usage accumulates across turns (2 + 5)
  });
});

// ------------------------------------------------------------------ background removal: schema proof + compat shim + mode-only stale-key behavior

describe("background removal — no schema property, stale keys strip, mode alone decides", () => {
  test("schema-removal proof: `background` is not in the delegate parameters", () => {
    h = makeHarness();
    const params = h.tools.get("delegate")!.parameters as { properties: Record<string, unknown> };

    expect("background" in params.properties).toBe(false);
  });

  test("prepareArguments strips a stale `background` key (booleans and non-boolean staleness) and leaves the rest intact", () => {
    h = makeHarness();
    const tool = h.tools.get("delegate")!;

    for (const background of [false, true, "yes", 0]) {
      const stripped = tool.prepareArguments({ agent: "architect", task: "t", background }) as Record<string, unknown>;
      expect("background" in stripped).toBe(false);
      expect(stripped).toMatchObject({ agent: "architect", task: "t" });
    }
  });

  test("prepareArguments passes args without the key through and leaves non-objects alone", () => {
    h = makeHarness();
    const tool = h.tools.get("delegate")!;

    expect(tool.prepareArguments({ agent: "architect", task: "t" })).toEqual({ agent: "architect", task: "t" });
    expect(tool.prepareArguments(undefined)).toBeUndefined();
    expect(tool.prepareArguments(null)).toBeNull();
    expect(tool.prepareArguments(42)).toBe(42);
    expect(tool.prepareArguments("task")).toBe("task");
  });

  test("mode-only: a stale `background:false` reaching execute in tui is ignored — receipt, no rejection", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t", background: false }, makeCtx("tui"));

    expect(result.details.state).toBe("running");
    expect((result.details as Record<string, unknown>).reason).toBeUndefined();
    expect(h.children).toHaveLength(1);
  });

  test("mode-only: a stale `background:true` reaching execute in print is ignored — blocking, no degrade line, no `degraded`", async () => {
    h = makeHarness();
    const pending = callDelegate({ agent: "architect", task: "t", background: true }, makeCtx("print"));
    h.children[0]!.write(`${assistantEnd("plain blocking answer")}\n`);
    h.children[0]!.exit(0);
    const result = await pending;

    expect(contentOf(result)).toContain("plain blocking answer");
    expect(contentOf(result)).not.toContain("background was requested");
    expect(result.details.exitCode).toBe(0);
    expect(result.details.degraded).toBeUndefined();
  });

  test("mode-only: a stale `background:false` reaching execute in rpc is ignored — blocking (rpc has UI yet blocks), no `degraded`", async () => {
    h = makeHarness();
    const pending = callDelegate({ agent: "architect", task: "t", background: false }, makeCtx("rpc"));
    h.children[0]!.write(`${assistantEnd("plain blocking answer")}\n`);
    h.children[0]!.exit(0);
    const result = await pending;

    expect(contentOf(result)).toContain("plain blocking answer");
    expect(result.details.exitCode).toBe(0);
    expect(result.details.degraded).toBeUndefined();
  });

  test("joined (G1+G4): shim output with stale key + timeoutMs contains only schema-known keys", () => {
    // typebox@1 (this repo's "typebox" dep) exports no Value validator from its
    // entry point, so instead of Value.Check we assert the property that makes
    // validation succeed under either pi policy (reject-unknown or ignore-unknown):
    // every key of the shim output is a known schema property, and timeoutMs survived.
    h = makeHarness();
    const tool = h.tools.get("delegate")!;
    const prepared = tool.prepareArguments({ agent: "architect", task: "t", background: true, timeoutMs: 1000 }) as Record<string, unknown>;
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    for (const key of Object.keys(prepared)) {
      expect(key in props, key).toBe(true);
    }
    expect(prepared).toMatchObject({ agent: "architect", task: "t", timeoutMs: 1000 });
    expect("background" in prepared).toBe(false);
  });
});

// ------------------------------------------------------------------ row 45 + T68: receipts

describe("row 45 — tool result while running says running (receipt with id/toolCallId)", () => {
  test("receipt details carry id, agent, state, toolCallId and the log path; the child stays open", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-42");

    expect(contentOf(result)).toContain("Delegation d-1 started");
    expect(result.details).toMatchObject({ id: "d-1", agent: "architect", state: "running", toolCallId: "call-42" });
    expect(result.details.logFile).toBe(join(runLogDir(h), "d-1.jsonl"));
    expect(existsSync(join(runLogDir(h), "d-1.jsonl"))).toBe(true);
    expect(h.children[0]!.exited).toBe(false);
    // single reachable registry instance (the future P4 registerDelegationStatus seam)
    expect(h.api!.registry.get("d-1").toolCallId).toBe("call-42");
  });
});

// ------------------------------------------------------------------ PKG-2: project-local logs

describe("PKG-2 — project-local id allocation and log layout (A2.2)", () => {
  test("project-local logs: logFile is projects/<key>/d-1.jsonl and exists", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-42");

    const file = join(h.logDir, "projects", "test-project", "d-1.jsonl");
    expect(result.details.logFile).toBe(file);
    expect(existsSync(file)).toBe(true);
  });

  test("project-local logs: two project keys sharing a base dir both allocate d-1", async () => {
    const first = makeHarness("tui", { projectKey: "proj-a" });
    h = first;
    const firstRun = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-1");
    expect(firstRun.details.id).toBe("d-1");

    const second = makeHarness("tui", { logDir: first.logDir, projectKey: "proj-b" });
    h = second;
    const secondRun = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-1");
    expect(secondRun.details.id).toBe("d-1"); // ids restart per project
    expect(secondRun.details.logFile).toBe(join(first.logDir, "projects", "proj-b", "d-1.jsonl"));
    expect(existsSync(join(first.logDir, "projects", "proj-a", "d-1.jsonl"))).toBe(true);
  });

  test("project-local logs: key resolution starts from deps.cwd, not the process cwd", async () => {
    // Production hard-wired process.cwd(); every other test pins projectKey, so the real
    // resolution path needs its own witness (impl-review SHOULD 4).
    const root = mkdtempSync(join(tmpdir(), "aib-subagent-cwd-"));
    try {
      mkdirSync(join(root, ".ai-badger"));
      writeFileSync(join(root, ".ai-badger", "project-id"), "cwd-key\n");
      h = makeHarness("tui", { cwd: root, projectKey: undefined });

      const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-cwd");

      expect(result.details.logFile).toBe(join(h.logDir, "projects", "cwd-key", "d-1.jsonl"));
      expect(existsSync(join(h.logDir, "projects", "cwd-key", "d-1.jsonl"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ PKG-3: global GUID + index

/** The base index file the extension writes (D3): `<logDir>/index.jsonl`. */
function indexFile(harness: Harness): string {
  return join(harness.logDir, "index.jsonl");
}

describe("PKG-3 — global GUID on record, header and receipt (A3.2)", () => {
  test("run header carries globalId and the receipt details expose it", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-42");

    const globalId = result.details.globalId as string;
    expect(globalId).toMatch(GLOBAL_ID_PATTERN);
    const header = JSON.parse(readFileSync(join(runLogDir(h), "d-1.jsonl"), "utf8").split("\n")[0]!) as { globalId?: string };
    expect(header.globalId).toBe(globalId);

    // The extension's own resolve wiring (PKG-3): a local id answers from the live registry
    // with the project context the factory computed — not only in the status fixture.
    const tool = h.tools.get("delegate") as {
      execute(toolCallId: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<DelegateResult>;
    };
    const resolved = await tool.execute("call-0", { action: "resolve", id: "d-1" }, undefined, undefined, makeCtx());
    expect(resolved.details).toMatchObject({
      id: "d-1",
      globalId,
      projectKey: "test-project",
      logFile: join(runLogDir(h), "d-1.jsonl"),
      source: "registry",
    });
  });

  test("run header carries globalId for an explicit-id run too", async () => {
    h = makeHarness();
    // Explicit ids bypass the allocator (review M3) — the registry still mints a GUID.
    const outcome = await h.api!.registry.start({
      agent: "architect",
      task: "t",
      args: ["-p"],
      cwd: h.projectDir,
      toolCallId: "tc-explicit",
      id: "d-99",
    });
    expect(outcome.ok).toBe(true);

    const record = h.api!.registry.get("d-99");
    expect(record.globalId).toMatch(GLOBAL_ID_PATTERN);
    const header = JSON.parse(readFileSync(join(runLogDir(h), "d-99.jsonl"), "utf8").split("\n")[0]!) as { globalId?: string };
    expect(header.globalId).toBe(record.globalId);
    h.children[0]!.exit(0);
  });
});

describe("PKG-3 — index timing (A3.3)", () => {
  test("the global index entry is written when the run's log sink opens, not at allocation", async () => {
    h = makeHarness("tui", { cap: 1 });

    // openTee runs BEFORE the pre-aborted check, so an aborted-at-spawn run opens a sink and
    // IS indexed (review M2) — then settles, freeing the single slot.
    const aborted = await h.api!.registry.start({
      agent: "architect",
      task: "abort at spawn",
      args: ["-p"],
      cwd: h.projectDir,
      toolCallId: "tc-aborted",
      signal: AbortSignal.abort(),
    });
    expect(aborted.ok).toBe(true);
    expect(readIndex(indexFile(h)).some((entry) => entry.id === aborted.id)).toBe(true);

    const first = await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1");
    const second = await callDelegate({ agent: "architect", task: "two" }, makeCtx(), undefined, "call-2");
    expect(second.details.state).toBe("queued");

    // d-1 is indexed because its sink opened; d-2 was allocated but has no sink yet.
    expect(readIndex(indexFile(h)).some((entry) => entry.id === first.details.id)).toBe(true);
    expect(readIndex(indexFile(h)).some((entry) => entry.id === second.details.id)).toBe(false);

    h.children[0]!.exit(0); // the drain spawns the queued member — its sink opens now
    expect(readIndex(indexFile(h)).some((entry) => entry.id === second.details.id)).toBe(true);
  });

  test("a queue-cap-rejected run and a run aborted while queued leave no index entry", async () => {
    h = makeHarness("tui", { cap: 1, queueCap: 1 });
    const first = await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1");
    const second = await callDelegate({ agent: "architect", task: "two" }, makeCtx(), undefined, "call-2");
    const third = await callDelegate({ agent: "architect", task: "three" }, makeCtx(), undefined, "call-3");

    expect(second.details.state).toBe("queued");
    expect(contentOf(third)).toContain("delegation rejected"); // admission rejected d-3
    expect(readIndex(indexFile(h)).map((entry) => entry.id)).toEqual([first.details.id as string]);

    // The queued run keeps its minted GUID but aborts before any sink opens.
    const queuedId = second.details.id as string;
    h.api!.registry.abort(queuedId);
    const queuedRecord = h.api!.registry.get(queuedId);
    expect(queuedRecord.state).toBe("aborted");
    expect(queuedRecord.globalId).toMatch(GLOBAL_ID_PATTERN);
    expect(readIndex(indexFile(h)).some((entry) => entry.id === queuedId)).toBe(false);
  });
});

describe("delegation returns session-id", () => {
  test("receipt details carry the delegating session id", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-42");

    expect(result.details.sessionId).toBe("sess-test");
  });

  test("queued receipt details carry the delegating session id", async () => {
    h = makeHarness("tui", { cap: 1 });
    await callDelegate({ agent: "architect", task: "first" }, makeCtx(), undefined, "call-1");
    const second = await callDelegate({ agent: "architect", task: "second" }, makeCtx(), undefined, "call-2");

    expect(second.details.state).toBe("queued");
    expect(second.details.sessionId).toBe("sess-test");
  });

  test("blocking details carry the delegating session id", async () => {
    h = makeHarness();
    const pending = callDelegate({ agent: "architect", task: "t" }, makeCtx("print"));
    h.children[0]!.write(`${SESSION_LINE}\n`);
    h.children[0]!.write(`${assistantEnd("the plan, done")}\n`);
    h.children[0]!.exit(0);
    const result = await pending;

    expect(result.details.exitCode).toBe(0);
    expect(result.details.sessionId).toBe("sess-test");
  });

  test("session-id omitted when the session manager is unavailable", async () => {
    h = makeHarness();
    const ctx = { ...(makeCtx() as Record<string, unknown>), sessionManager: undefined };
    const result = await callDelegate({ agent: "architect", task: "t" }, ctx, undefined, "call-42");

    expect("sessionId" in result.details).toBe(false);
  });
});

describe("T68 — receipt queued variant", () => {
  test("cap full → receipt says queued (position N), not started", async () => {
    h = makeHarness("tui", { cap: 1 });
    // f: 2026-09-02 — queue-only admission: a slot-blocked head (cap full) queues the
    // delegate's one-element serial group at position N — there is NO start-now bypass.
    const first = await callDelegate({ agent: "architect", task: "first" }, makeCtx(), undefined, "call-1");
    expect(first.details.state).toBe("running");

    const second = await callDelegate({ agent: "architect", task: "second" }, makeCtx(), undefined, "call-2");
    expect(second.details.state).toBe("queued");
    expect(second.details.queuePosition).toBe(1);
    expect(contentOf(second)).toContain("Delegation d-2 queued (position 1)");
    expect(h.children).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ M9: tool-level pins of queue-only admission

describe("M9 — tool-level pins of queue-only admission (f: 2026-09-02)", () => {
  test("delegate while a queue-tool serial group holds the head → receipt queued (position 2): no bypass even with free slots", async () => {
    h = makeHarness(); // default caps 4/16 — three slots are free
    await h.tools.get("queue")!.execute(
      "call-q",
      { action: "add", agent: "architect", tasks: ["head one", "head two"] },
      undefined,
      undefined,
      makeCtx(),
    );
    // the serial head is mid-flight: head one runs, head two waits its turn (position 1)
    expect(h.api!.registry.list().filter((r: any) => r.state === "queued")).toHaveLength(1);

    // admission is synchronous — assert the receipt before settling any child
    const result = await callDelegate({ agent: "architect", task: "the delegate" }, makeCtx(), undefined, "call-d");

    expect(result.details.state).toBe("queued");
    expect(result.details.queuePosition).toBe(2);
    expect(contentOf(result)).toContain("Delegation d-3 queued (position 2)");
    expect(h.children).toHaveLength(1); // NO bypass: the head group's first member is the only child
  });
});

// ------------------------------------------------------------------ rows 46/T69/T70/T71: notifications

describe("row 46 — completion rides sendMessage followUp + triggerTurn", () => {
  test("one delegation-result custom message with the note", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.write(`${SESSION_LINE}\n`);
    h.children[0]!.write(`${assistantEnd("all done", { input: 10, output: 2, cost: { total: 0.01 } })}\n`);
    h.children[0]!.exit(0);

    expect(h.sent).toHaveLength(1);
    const { message, options } = h.sent[0]!;
    expect(message.customType).toBe("delegation-result");
    expect(String(message.content)).toContain("completed");
    expect(String(message.content)).toContain("all done");
    expect(message.display).toBe(true);
    expect((message.details as any).usage.output).toBe(2);
    expect(options).toEqual({ deliverAs: "followUp", triggerTurn: true });
  });

  test("T70: double-close fires exactly one notification", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.write(`${assistantEnd("done once")}\n`);
    h.children[0]!.exit(0);
    h.children[0]!.exit(0); // double close

    expect(h.sent).toHaveLength(1);
  });

  test("T71: notification content stays under the 8 KB cap, with a dropped marker", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.write(`${assistantEnd("x".repeat(200_000))}\n`);
    h.children[0]!.exit(0);

    expect(h.sent).toHaveLength(1);
    const content = String(h.sent[0]!.message.content);
    expect(content.length).toBeLessThanOrEqual(8 * 1024);
    expect(content).toContain("earlier characters dropped");
  });

  test("T69: abort-queued fires exactly one aborted notification, without exitCode", async () => {
    h = makeHarness("tui", { cap: 1 });
    await callDelegate({ agent: "architect", task: "first" }, makeCtx(), undefined, "call-1");
    const queued = await callDelegate({ agent: "architect", task: "second" }, makeCtx(), undefined, "call-2");
    const queuedId = queued.details.id as string;

    h.api!.registry.abort(queuedId);

    expect(h.sent).toHaveLength(1);
    const { message } = h.sent[0]!;
    expect(message.customType).toBe("delegation-result");
    expect(String(message.content)).toContain("aborted");
    expect((message.details as any).state).toBe("aborted");
    expect((message.details as any).exitCode).toBeUndefined();
    expect(h.children).toHaveLength(1); // no kill — there was never a child
  });
});

// ------------------------------------------------------------------ T72: message renderer

describe("T72 — delegation-result renderer registered (compact card)", () => {
  test("the renderer turns the message into a card showing the verdict", () => {
    h = makeHarness();
    const renderer = h.renderers.get("delegation-result")!;

    const component = renderer(
      {
        customType: "delegation-result",
        content: "Delegation d-1 (architect) completed.\nall done",
        display: true,
        details: { id: "d-1", state: "completed", exitCode: 0 },
      },
      { expanded: false, outputPad: 0 },
      themeStub,
    ) as { render(width: number): string[] };

    expect(component).toBeDefined();
    const rendered = component.render(80).join("\n");
    expect(rendered).toContain("Delegation d-1 (architect) completed.");
    expect(rendered).toContain("all done");
  });
});

// ------------------------------------------------------------------ rows 47/T73 + R4 wiring: reconstruction

describe("rows 47/T73 — session_start reconstruction from the log dir", () => {
  test("row 47: marks lost runs, never notifies", () => {
    h = makeHarness();
    writeLog(runLogDir(h), "d-9", [runHeaderLine("d-9", deadPid())]);

    fireSessionStart();

    const entry = h.entries.find((e) => e.customType === "delegation-reconstruction");
    expect(entry).toBeDefined();
    const runs = entry!.data.runs as Array<{ id: string; state: string }>;
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe("d-9");
    expect(runs[0]!.state).toBe("lost");
    expect(String(entry!.data.rendered)).toContain("lost");
    // R10: no auto-followUp after restart — nothing notified, nothing sent
    expect(h.sent).toHaveLength(0);
  });

  test("wiring (R4): session_start prunes logs older than 14 days before classification", () => {
    h = makeHarness();
    const old = new Date(NOW - 20 * 24 * 60 * 60 * 1000);
    writeLog(runLogDir(h), "d-1", [runHeaderLine("d-1", 4242), exitLine(0)], old);
    writeLog(runLogDir(h), "d-2", [runHeaderLine("d-2", 4242), exitLine(0)]);

    fireSessionStart();

    expect(existsSync(join(runLogDir(h), "d-1.jsonl"))).toBe(false);
    expect(existsSync(join(runLogDir(h), "d-2.jsonl"))).toBe(true);
  });

  test("T73: ids are never reused across restart (d-1..d-3 → d-4, then d-5)", async () => {
    h = makeHarness();
    for (const id of ["d-1", "d-2", "d-3"]) {
      writeLog(runLogDir(h), id, [runHeaderLine(id, 4242), exitLine(0)]);
    }
    fireSessionStart();

    const first = await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1");
    expect(first.details.id).toBe("d-4");

    const second = await callDelegate({ agent: "architect", task: "two" }, makeCtx(), undefined, "call-2");
    expect(second.details.id).toBe("d-5");
  });

  test("project-local logs: a session reconstructs only its own project's runs", () => {
    const harness = makeHarness("tui", { projectKey: "proj-a" });
    h = harness;
    writeLog(join(harness.logDir, "projects", "proj-a"), "d-1", [runHeaderLine("d-1", deadPid())]);
    writeLog(join(harness.logDir, "projects", "proj-b"), "d-2", [runHeaderLine("d-2", deadPid())]);

    fireSessionStart();

    const entry = h.entries.find((e) => e.customType === "delegation-reconstruction");
    expect(entry).toBeDefined();
    const runs = entry!.data.runs as Array<{ id: string }>;
    expect(runs.map((run) => run.id)).toEqual(["d-1"]); // proj-b's d-2 is invisible here
  });

  test("project-local logs: a legacy flat d-9.jsonl is invisible", async () => {
    h = makeHarness();
    writeLog(h.logDir, "d-9", [runHeaderLine("d-9", 4242), exitLine(0)]); // the pre-PKG-2 flat layout

    fireSessionStart();
    expect(h.entries.find((e) => e.customType === "delegation-reconstruction")).toBeUndefined();

    // the flat file neither reserves an id nor feeds the allocator's scan
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-1");
    expect(result.details.id).toBe("d-1");
  });
});

// ------------------------------------------------------------------ row 48: session_shutdown

describe("row 48 — session_shutdown kills every live child and silences notifications", () => {
  test("two running → SIGTERM both, registry empty, later exits produce no notifications", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1");
    await callDelegate({ agent: "architect", task: "two" }, makeCtx(), undefined, "call-2");
    expect(h.children).toHaveLength(2);

    fireSessionShutdown();

    expect(h.children[0]!.signals[0]).toBe("SIGTERM");
    expect(h.children[1]!.signals[0]).toBe("SIGTERM");
    expect(h.api!.registry.list()).toHaveLength(0);

    h.children[0]!.exit(0);
    h.children[1]!.exit(0);
    expect(h.sent).toHaveLength(0); // row 38 semantics: shutdown drops notifications
  });
});

// ------------------------------------------------------------------ T74: cwd validation

describe("T74 — cwd validation (personas from ctx.cwd, child in params.cwd)", () => {
  test("relative path → loud error, no child", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t", cwd: "relative/path" }, makeCtx());

    expect(contentOf(result)).toContain("invalid cwd");
    expect(contentOf(result)).toContain("relative/path");
    expect(h.children).toHaveLength(0);
  });

  test("missing path → loud error, no child", async () => {
    h = makeHarness();
    const missing = join(h.projectDir, "does-not-exist");
    const result = await callDelegate({ agent: "architect", task: "t", cwd: missing }, makeCtx());

    expect(contentOf(result)).toContain("invalid cwd");
    expect(contentOf(result)).toContain(missing);
    expect(h.children).toHaveLength(0);
  });

  test("a file path → loud error, no child", async () => {
    h = makeHarness();
    const filePath = join(h.projectDir, "a-file.txt");
    writeFileSync(filePath, "not a directory");
    const result = await callDelegate({ agent: "architect", task: "t", cwd: filePath }, makeCtx());

    expect(contentOf(result)).toContain("invalid cwd");
    expect(h.children).toHaveLength(0);
  });

  test("valid cwd: the child runs there while personas still come from ctx.cwd", async () => {
    h = makeHarness();
    const childCwd = mkdtempSync(join(tmpdir(), "aib-subagent-child-"));
    try {
      const result = await callDelegate({ agent: "architect", task: "t", cwd: childCwd }, makeCtx());

      expect(result.details.state).toBe("running"); // persona resolved from ctx.cwd
      expect(h.spawnOptions[0]!.cwd).toBe(childCwd);
    } finally {
      rmSync(childCwd, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ T86–T91: timeout surfaces (deferral pkg P2)

/** Let the applied (floored, 1 s) per-run timeout fire and the followUp flush. */
const drainTimeout = () => new Promise((resolve) => setTimeout(resolve, 1100));

describe("T86–T91 — per-run timeout surfaces (deferral pkg P2)", () => {
  test("T86: clampRunTimeoutMs bounds — undefined/NaN/Infinity/0/negative = off; floor and cap applied", () => {
    expect(clampRunTimeoutMs(undefined)).toBeUndefined();
    expect(clampRunTimeoutMs(Number.NaN)).toBeUndefined();
    expect(clampRunTimeoutMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampRunTimeoutMs(0)).toBeUndefined();
    expect(clampRunTimeoutMs(-5)).toBeUndefined();
    expect(clampRunTimeoutMs(100)).toBe(1000); // raised to the floor
    expect(clampRunTimeoutMs(90_000)).toBe(90_000); // within bounds: verbatim
    expect(clampRunTimeoutMs(2 ** 32)).toBe(RUN_TIMEOUT_MAX_MS); // timer-overflow guard (review M1)
    expect(RUN_TIMEOUT_MAX_MS).toBe(86_400_000); // 24 h
  });

  test("T87: the schema accepts timeoutMs and clamps at the boundary — registry receives 1000", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t", timeoutMs: 100 }, makeCtx());

    expect(result.details.state).toBe("running");
    expect(h.api!.registry.get("d-1")?.timeoutMs).toBe(1000); // the applied, clamped value on the record
    h.children[0]!.exit(0); // hygiene: settle before the timer can fire
  });

  test("T88: the timeout verdict names the applied limit, not the elapsed runtime", () => {
    const note = {
      id: "d-2",
      agent: "architect",
      task: "t",
      state: "aborted",
      abortReason: "timeout",
      timeoutMs: 60_000,
      durationMs: 610_000, // includes queue wait — must not appear (durationMs is request-time based)
      answer: "",
    } as DelegationNote;
    expect(notificationVerdict(note)).toBe("Delegation d-2 (architect) timed out (limit 1m00s) and was aborted.");

    // a user abort still renders the plain verdict (no marker, no limit)
    const userAbort = { id: "d-3", agent: "architect", task: "t", state: "aborted", durationMs: 5000, answer: "" } as DelegationNote;
    expect(notificationVerdict(userAbort)).toBe("Delegation d-3 (architect) aborted in 5s.");
  });

  test("T90: the blocking result names the timeout", async () => {
    h = makeHarness();
    // timeoutMs 1000 is applied verbatim → the limit renders "1s"; the "1m00s" zero-pad shape is
    // pinned exactly by T88 (a 60 s limit would cost a 60 s real wait here — the row's intent is
    // that the blocking result names the timeout, which this drives end-to-end).
    const pending = callDelegate({ agent: "architect", task: "t", timeoutMs: 1000 }, makeCtx("print"));
    await drainTimeout(); // expiry aborts the child through the kill path
    const result = await pending;

    expect(contentOf(result)).toContain("timed out (limit 1s) and was aborted");
    expect(result.details.exitCode).toBeNull(); // R5's aborted shape, no exit code
  }, 20_000);

  test("T91 (delegate side): the no-automatic-timeout claims are gone; the param describes the real semantics", () => {
    h = makeHarness();
    const tool = h.tools.get("delegate")!;
    const params = tool.parameters as { properties: Record<string, { description?: string }> };

    expect(String(tool.description)).not.toContain("no automatic per-run timeout");
    expect(String(tool.description)).toContain("timeoutMs");
    // The `background` param is gone: mode alone decides background vs blocking, and old
    // sessions carrying the key are stripped by prepareArguments before validation.
    expect("background" in params.properties).toBe(false);
    const timeoutDescription = params.properties.timeoutMs?.description ?? "";
    expect(timeoutDescription).toContain("1000 ms"); // the floor
    expect(timeoutDescription).toContain("86400000"); // the cap
    expect(timeoutDescription).toContain("SIGTERM"); // the kill path
    expect(timeoutDescription).toContain("spawn"); // the clock starts at spawn, queue wait does not count
  });
});

// ------------------------------------------------------------------ B-A3: description redirect wording

describe("B-A3 — delegate + delegations descriptions pin the R1 redirect wording", () => {
  test("the delegate description: followUps arrive on their own, never poll, one-element serial group admission, monitor-wait redirect for idle time, headless still blocks", () => {
    h = makeHarness();
    const description = String(h.tools.get("delegate")!.description);

    expect(description).toContain("followUp");
    expect(description).toContain("never poll");
    expect(description).toContain("one-element serial group"); // queue-only admission (f: 2026-09-02)
    expect(description).toContain("the monitor extension's wait tool (user input interrupts it)"); // the only waiting surface
    expect(description).toContain("Headless");
    expect(description).not.toContain("pass background: false to block"); // the removed instruction
  });

  test("the merged delegate description carries the management redirect too (results arrive on their own; never poll; the monitor wait tool replaces waiting)", () => {
    h = makeHarness();
    const description = String(h.tools.get("delegate")!.description);

    expect(description).toContain("followUp");
    expect(description).toContain("never poll");
    expect(description).toContain("the monitor extension's wait tool (user input interrupts it)");
    // M6: the management half rides the same description, or the re-pointed results rows break.
    for (const verb of ["list", "log", "abort", "results", "peek", "resolve"]) {
      expect(description).toContain(verb);
    }
    expect(description).toContain("last 8");
  });
});

// ------------------------------------------------------------------ M1/M6: the merged tool contract

/** The merged tool's schema as the fake harness holds it (the harness does not validate schemas, 
 * so optionality is asserted directly on `required`). */
function delegateSchema(): { required?: string[]; properties: Record<string, { anyOf?: Array<{ const?: unknown; type?: unknown; items?: { type?: unknown } }> }> } {
  return h.tools.get("delegate")!.parameters as never;
}

const MISSING_BOTH_USAGE =
  'ai-badger: delegate needs both "agent" and "task" to start a delegation, or an "action" (list/log/abort/results/peek/resolve) for management';

describe("M1/M2 — the merge: one registered tool, optional delegate params, six management verbs", () => {
  test("the merged schema leaves agent/task optional and pins the action union to the six literals", () => {
    h = makeHarness();
    const schema = delegateSchema();

    expect(schema.required ?? []).not.toContain("agent");
    expect(schema.required ?? []).not.toContain("task");
    // The fake harness never validates schemas, so dropping an action field would stay green
    // while real pi rejected `delegate log/abort/results/peek/resolve {id}` — pin them here.
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["action", "id", "bytes", "lines"]));
    const literals = (schema.properties.action?.anyOf ?? []).map((variant) => variant.const);
    expect(literals).toEqual(["list", "log", "abort", "results", "peek", "resolve"]);
    const idVariants = schema.properties.id?.anyOf ?? [];
    expect(idVariants.map((variant) => variant.type)).toEqual(expect.arrayContaining(["string", "array"]));
    expect(idVariants.find((variant) => variant.type === "array")?.items?.type).toBe("string");
  });

  test("list routes through the merged tool — the seeded run is visible", async () => {
    h = makeHarness("tui");
    await callDelegate({ agent: "architect", task: "seed the run" }, makeCtx(), undefined, "call-seed");
    expect(h.children).toHaveLength(1);

    const list = await callDelegate({ action: "list" }, makeCtx());

    expect(contentOf(list)).toContain("d-1 architect");
    expect(h.children).toHaveLength(1); // management calls never spawn
  });

  test("log routes through the merged tool — the run's log path and the management log shape, no spawn", async () => {
    h = makeHarness("tui");
    await callDelegate({ agent: "architect", task: "seed the run" }, makeCtx(), undefined, "call-seed");

    const log = await callDelegate({ action: "log", id: "d-1" }, makeCtx());

    expect((log.details as { logFile?: string }).logFile).toBe(join(runLogDir(h), "d-1.jsonl"));
    expect(contentOf(log)).toContain("full log:");
    expect(h.children).toHaveLength(1); // management calls never spawn
  });

  test("log on an unknown id is the management error, never the unknown-persona text, and spawns nothing new", async () => {
    h = makeHarness("tui");
    await callDelegate({ agent: "architect", task: "seed the run" }, makeCtx(), undefined, "call-seed");

    const error = await callDelegate({ action: "log", id: "d-nope" }, makeCtx()).catch((caught) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('unknown delegation id "d-nope"');
    expect((error as Error).message).not.toContain("no persona named");
    expect(h.children).toHaveLength(1); // the seed, and no spawn from the failed management call
  });

  test("abort routes through the merged tool — registry kill path, no NEW spawn", async () => {
    h = makeHarness("tui");
    await callDelegate({ agent: "architect", task: "seed the run" }, makeCtx(), undefined, "call-seed");

    const abort = await callDelegate({ action: "abort", id: "d-1" }, makeCtx());

    expect(contentOf(abort)).toContain("d-1");
    expect(h.api!.registry.get("d-1").state).toBe("aborted");
    expect(h.children[0]!.signals).toContain("SIGTERM");
    expect(h.children).toHaveLength(1);
  });

  test("results routes through the merged tool — the cached structured result rides details.result", async () => {
    h = makeHarness("tui");
    await callDelegate({ agent: "architect", task: "cache me" }, makeCtx(), undefined, "call-seed");
    h.children[0]!.write(`${assistantEnd("the cached answer")}\n`);
    h.children[0]!.exit(0);

    const results = await callDelegate({ action: "results", id: "d-1" }, makeCtx());

    expect((results.details as { result: { delegation_id: string } }).result.delegation_id).toBe("d-1");
    expect(contentOf(results)).toContain("the cached answer");
    expect(h.children).toHaveLength(1); // management calls never spawn
  });

  test("peek routes through the merged tool — the cached answer tail", async () => {
    h = makeHarness("tui");
    await callDelegate({ agent: "architect", task: "peek me" }, makeCtx(), undefined, "call-seed");
    h.children[0]!.write(`${assistantEnd("the peeked answer")}\n`);
    h.children[0]!.exit(0);

    const peek = await callDelegate({ action: "peek", id: "d-1" }, makeCtx());

    expect(contentOf(peek)).toContain("the peeked answer");
    expect(peek.details).toMatchObject({ id: "d-1", source: "cache" });
    expect(h.children).toHaveLength(1); // management calls never spawn
  });

  test("resolve routes through the merged tool — the live registry's global id", async () => {
    h = makeHarness("tui");
    const seed = await callDelegate({ agent: "architect", task: "resolve me" }, makeCtx(), undefined, "call-seed");

    const resolved = await callDelegate({ action: "resolve", id: "d-1" }, makeCtx());

    expect(resolved.details).toMatchObject({ id: "d-1", globalId: seed.details.globalId, source: "registry" });
    expect(h.children).toHaveLength(1); // management calls never spawn
  });

  test("a persona named like a verb still delegates when action is absent — the verb name is never dispatch", async () => {
    h = makeHarness("tui");
    writeFileSync(join(h.projectDir, ...AGENTS_DIR, "list.md"), `---\nname: list\ndescription: Persona named like a management verb.\n---\n\nBody.\n`);

    const result = await callDelegate({ agent: "list", task: "spawn me" }, makeCtx(), undefined, "call-list");

    expect(result.details.agent).toBe("list");
    expect(result.details.state).toBe("running");
    expect(h.children).toHaveLength(1);
    expect(h.spawnOptions).toHaveLength(1);
  });

  test("no action and missing agent/task throws the exact usage error naming both — seeded run proves no spawn", async () => {
    h = makeHarness("tui");
    // Seed one real run first, so "no spawn" is a comparison, not the harness's default state.
    await callDelegate({ agent: "architect", task: "seed the run" }, makeCtx(), undefined, "call-seed");
    expect(h.children).toHaveLength(1);

    for (const params of [{}, { task: "only a task" }, { agent: "architect" }]) {
      const error = await callDelegate(params, makeCtx(), undefined, "call-bad").catch((caught) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(MISSING_BOTH_USAGE);
      expect((error as Error).message).toContain('"agent"');
      expect((error as Error).message).toContain('"task"');
      expect((error as Error).message).not.toContain("no persona named");
      expect(h.children).toHaveLength(1); // nothing new spawned
    }
  });

  test("the merged description keeps the delegate wording and adds the management half (M6)", () => {
    h = makeHarness();
    const description = String(h.tools.get("delegate")!.description);

    expect(description).toContain("followUp");
    expect(description).toContain("one-element serial group");
    for (const verb of ["list", "log", "abort", "results", "peek", "resolve"]) {
      expect(description).toContain(verb);
    }
    expect(description).toContain("last 8");
  });
});

// ------------------------------------------------------------------ M5: the structured result rides the cards

describe("M5 — the structured result rides the delegation-result cards (f: 2026-09-02, option c)", () => {
  test("a single completion card carries details.result built from the note; the human-readable content is unchanged", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "the task text" }, makeCtx());
    h.children[0]!.write(`${assistantEnd("the final answer")}\n`);
    h.children[0]!.exit(0);

    expect(h.sent).toHaveLength(1);
    const message = h.sent[0]!.message;
    const details = message.details as Record<string, unknown>;
    const result = details.result as Record<string, unknown>;
    expect(result).toMatchObject({
      parent_id: "sess-test",
      delegation_id: "d-1",
      task_summary: "the task text",
      persona: "architect",
      input: "the task text",
      output: "the final answer",
      timestamp: new Date(NOW).toISOString(), // the harness's injected clock — no phantom note finish time
    });
    expect(String(message.content)).toContain("completed"); // the card body is unchanged
    expect(String(message.content)).toContain("the final answer");
  });

  test("every card of a batched flush carries its own result in details.notes[i].result — batched payloads are never dropped", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    for (let i = 1; i <= 3; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    burst(h.children);

    expect(h.sent).toHaveLength(1); // the lead
    await drainBatchWindow();

    expect(h.sent).toHaveLength(2);
    const batch = h.sent[1]!.message;
    const notes = (batch.details as { batched: true; notes: Array<Record<string, unknown>> }).notes;
    expect((batch.details as Record<string, unknown>).batched).toBe(true);
    expect(notes).toHaveLength(2);
    expect(notes.map((note) => (note.result as { delegation_id: string }).delegation_id)).toEqual(["d-2", "d-3"]);
    expect((notes[0]!.result as { task_summary: string }).task_summary).toBe("t2");
  });

  test("a note held inside an open batch window is already queryable via delegations results — the cache put happens at delivery entry, before the flush", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    await callDelegate({ agent: "architect", task: "lead" }, makeCtx(), undefined, "call-1");
    await callDelegate({ agent: "architect", task: "held" }, makeCtx(), undefined, "call-2");
    burst(h.children);

    expect(h.sent).toHaveLength(1); // the lead went out; d-2 is held inside the open window

    const delegations = h.tools.get("delegate") as unknown as {
      execute(toolCallId: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<DelegateResult>;
    };
    const result = await delegations.execute("tc", { action: "results", id: "d-2" }, undefined, undefined, makeCtx());
    const details = result.details as { result: { delegation_id: string; task_summary: string } | null };
    expect(details.result?.delegation_id).toBe("d-2");
    expect(details.result?.task_summary).toBe("held");

    await drainBatchWindow(); // the held card still flushes, payload attached
    expect(h.sent).toHaveLength(2);
    const flushed = h.sent[1]!.message.details as Record<string, unknown>;
    expect((flushed.result as { delegation_id: string }).delegation_id).toBe("d-2");
  });

  test("an aborted delegation's card still carries details.result — aborted notes enter the cache through the real wire", async () => {
    h = makeHarness("tui", { cap: 1 });
    await callDelegate({ agent: "architect", task: "first" }, makeCtx(), undefined, "call-1");
    const queued = await callDelegate({ agent: "architect", task: "second" }, makeCtx(), undefined, "call-2");
    const queuedId = queued.details.id as string;

    h.api!.registry.abort(queuedId);

    expect(h.sent).toHaveLength(1); // T69's aborted card, now pinned with its structured payload
    const details = h.sent[0]!.message.details as {
      state: string;
      result?: { delegation_id: string; output?: unknown };
    };
    expect(details.state).toBe("aborted");
    expect(details.result?.delegation_id).toBe(queuedId);
    expect(typeof details.result?.output).toBe("string"); // the partial answer rides the card too
  });
});

// ------------------------------------------------------------------ M10: rejection guidance redirects to the monitor wait tool

describe("M10 — admission-rejection guidance names the monitor wait tool, never the removed verb (f: 2026-09-02)", () => {
  test("a delegate rejected with cap and queue full carries the redirect in its reason", async () => {
    h = makeHarness("tui", { cap: 1, queueCap: 1 });
    await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1"); // running
    await callDelegate({ agent: "architect", task: "two" }, makeCtx(), undefined, "call-2"); // queued
    const rejected = await callDelegate({ agent: "architect", task: "three" }, makeCtx(), undefined, "call-3");

    const text = String(rejected.content[0]!.text);
    expect(text).toContain("delegation rejected");
    expect(text).toContain("the monitor extension's wait tool");
    expect(text).not.toMatch(/delegations wait/);
  });

  test("a queue add rejected the same way carries the same redirect", async () => {
    h = makeHarness("tui", { cap: 1, queueCap: 1 });
    await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1"); // fills the cap
    const queue = h.tools.get("queue") as unknown as {
      execute(toolCallId: string, params: Record<string, unknown>, signal: unknown, onUpdate: unknown, ctx: unknown): Promise<DelegateResult>;
    };
    await queue.execute("tc", { action: "add", agent: "architect", tasks: ["fill the queue"] }, undefined, undefined, makeCtx()); // fills the queue
    const rejected = await queue.execute("tc", { action: "add", agent: "architect", tasks: ["over the cap"] }, undefined, undefined, makeCtx());

    const text = String(rejected.content[0]!.text);
    expect(text).toContain("queue rejected");
    expect(text).toContain("the monitor extension's wait tool");
    expect(text).not.toMatch(/delegations wait/);
  });
});

// ------------------------------------------------------------------ T92–T100: burst batching (deferral pkg P3)

/** Drain past an injected batch window (the fixtures inject small windows; 0 ms is legal too). */
const drainBatchWindow = () => new Promise((resolve) => setTimeout(resolve, 250));

/** Exit every named child in the same synchronous stack (a "same-tick burst"). */
function burst(children: FakeChild[], code = 0): void {
  for (const child of children) {
    child.write(`${assistantEnd("answer")}\n`);
    child.exit(code);
  }
}

function sentIds(message: Record<string, unknown>): string[] {
  const details = message.details as Record<string, unknown>;
  if (details.batched) return (details.notes as Array<{ id: string }>).map((note) => note.id);
  return [details.id as string];
}

describe("T92–T100 — burst batching on the notification wire (deferral pkg P3)", () => {
  test("T92 (PIN): an isolated completion behaves exactly as v1 — lead sent immediately, no batch flag", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.write(`${assistantEnd("solo answer")}\n`);
    h.children[0]!.exit(0);

    expect(h.sent).toHaveLength(1); // zero added latency — the lead does not wait for the window
    const { message, options } = h.sent[0]!;
    expect(message.customType).toBe("delegation-result");
    expect(String(message.content)).toContain("completed");
    expect(String(message.content)).toContain("solo answer");
    expect(message.display).toBe(true);
    expect((message.details as Record<string, unknown>).batched).toBeUndefined();
    expect((message.details as Record<string, unknown>).id).toBe("d-1");
    expect(options).toEqual({ deliverAs: "followUp", triggerTurn: true });
  });

  test("T93: a second same-tick completion is held, then flushed as a normal single card", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    await callDelegate({ agent: "architect", task: "one" }, makeCtx(), undefined, "call-1");
    await callDelegate({ agent: "architect", task: "two" }, makeCtx(), undefined, "call-2");
    burst(h.children);

    expect(h.sent).toHaveLength(1); // the lead; the second arrival is held inside the window

    await drainBatchWindow(); // window expiry flushes the held note

    expect(h.sent).toHaveLength(2);
    const second = h.sent[1]!.message;
    expect((second.details as Record<string, unknown>).batched).toBeUndefined(); // a flush of one = a normal card
    expect((second.details as Record<string, unknown>).id).toBe("d-2");
    expect(String(second.content)).toContain("completed");
  });

  test("T94: a three-note burst collapses to lead + one batched message in settle order", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    for (let i = 1; i <= 3; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    burst(h.children);

    expect(h.sent).toHaveLength(1);

    await drainBatchWindow();

    expect(h.sent).toHaveLength(2);
    const batch = h.sent[1]!.message;
    expect((batch.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(batch)).toEqual(["d-2", "d-3"]); // settle order, never the lead again
    expect(String(batch.content)).toContain("———"); // the card divider
  });

  test("T95: a full 6-card batch never exceeds 8 KB — every card capped with a drop marker", async () => {
    h = makeHarness(); // default window (2000 ms) — the capacity flush lands synchronously
    for (let i = 1; i <= 7; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    for (const child of h.children) {
      child.write(`${assistantEnd("x".repeat(10 * 1024))}\n`);
      child.exit(0);
    }

    expect(h.sent).toHaveLength(2); // lead + capacity flush of 6 — no window wait needed
    const batch = h.sent[1]!.message;
    const content = String(batch.content);
    expect(content.length).toBeLessThanOrEqual(8192); // T71's whole-message cap, now under batching
    expect((batch.details as Record<string, unknown>).batched).toBe(true);
    expect((batch.details as Record<string, unknown>).notes).toHaveLength(6);
    expect((content.match(/earlier characters dropped/g) ?? []).length).toBe(6); // every card capped
    expect((content.match(/Delegation d-\d+ \(architect\)/g) ?? []).length).toBe(6); // one verdict per card
  });

  test("T96: an 8-note burst costs 3 sends — lead, batch of 6, single tail (capacity flush keeps the window)", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    for (let i = 1; i <= 8; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    burst(h.children);

    expect(h.sent).toHaveLength(2); // lead + the capacity flush of 6, synchronously

    await drainBatchWindow(); // the window stayed open through the capacity flush → the tail rides out

    expect(h.sent).toHaveLength(3);
    expect((h.sent[1]!.message.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(h.sent[1]!.message)).toHaveLength(6);
    expect((h.sent[2]!.message.details as Record<string, unknown>).batched).toBeUndefined(); // single tail card
    expect((h.sent[2]!.message.details as Record<string, unknown>).id).toBe("d-8");
  });

  test("T97: per-run uniqueness across lead and batches — every id delivered exactly once", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    for (let i = 1; i <= 8; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    burst(h.children);
    await drainBatchWindow();

    const ids = h.sent.flatMap((send) => sentIds(send.message as Record<string, unknown>));
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(8); // R5/T70 uniqueness survives batching (RR6)
  });

  test("T98: shutdown flushes the held batch exactly once, then silence; an empty expiry sends nothing", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    for (let i = 1; i <= 4; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    h.children[0]!.exit(0); // lead
    h.children[1]!.exit(0); // held
    h.children[2]!.exit(0); // held (2 cards → the shutdown flush is a real batch)
    expect(h.sent).toHaveLength(1);

    fireSessionShutdown();

    expect(h.sent).toHaveLength(2); // the held batch rode out exactly once
    const flushed = h.sent[1]!.message;
    expect((flushed.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(flushed)).toEqual(["d-2", "d-3"]);

    h.children[3]!.exit(0); // further settle after shutdown → the stopped wire drops it
    await drainBatchWindow(); // the window timer was cleaned — no expiry work, no phantom sends
    expect(h.sent).toHaveLength(2);
  });

  test("T98 (continued): a window expiry over an empty buffer sends nothing", async () => {
    h = makeHarness("tui", { batchWindowMs: 100 });
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());
    h.children[0]!.exit(0); // the lead alone

    await drainBatchWindow();

    expect(h.sent).toHaveLength(1); // no empty batch message ever
  });

  test("T99: the renderer styles each batch card by its own state; a details-less message falls back", () => {
    h = makeHarness();
    const renderer = h.renderers.get("delegation-result")!;
    const fgCalls: Array<[string, string]> = [];
    const recordingTheme = {
      fg: (color: string, text: string) => {
        fgCalls.push([color, text]);
        return text;
      },
      bg: (_color: string, text: string) => text,
    };
    const failed = { id: "d-1", agent: "architect", task: "t", state: "failed", spawnError: "spawn ENOENT", answer: "" } as DelegationNote;
    const exited = { id: "d-2", agent: "architect", task: "t", state: "completed", exitCode: 1, answer: "" } as DelegationNote;
    const aborted = { id: "d-3", agent: "architect", task: "t", state: "aborted", answer: "" } as DelegationNote;
    const clean = { id: "d-4", agent: "architect", task: "t", state: "completed", exitCode: 0, answer: "fine" } as DelegationNote;
    const cards = [failed, exited, aborted, clean];

    const component = renderer(
      {
        customType: "delegation-result",
        content: cards.map((card) => notificationVerdict(card)).join("\n\n———\n\n"),
        display: true,
        details: { batched: true, notes: cards },
      },
      { expanded: false, outputPad: 0 },
      recordingTheme,
    ) as { render(width: number): string[] };

    expect(component).toBeDefined();
    const rendered = component.render(120).join("\n");
    expect(rendered).toContain("Delegation d-1 (architect) failed to start");
    expect(rendered).toContain("Delegation d-2 (architect) exited 1");
    expect(rendered).toContain("Delegation d-3 (architect) aborted");
    expect(rendered).toContain("Delegation d-4 (architect) completed");
    // the single-path classification, per card: failed AND exited-N → error; aborted → warning; clean → success
    expect(fgCalls.map(([color]) => color)).toEqual(["error", "error", "warning", "success"]);

    // fallback: a message without batch details renders the plain body box (single path)
    fgCalls.length = 0;
    const plain = renderer(
      { customType: "delegation-result", content: "Delegation d-9 (architect) completed.\nbody", display: true, details: { id: "d-9" } },
      { expanded: false, outputPad: 0 },
      recordingTheme,
    ) as { render(width: number): string[] };
    expect(plain.render(80).join("\n")).toContain("body");
    expect(fgCalls.map(([color]) => color)).toEqual(["success"]);
  });

  test("T100: dep overrides — batchWindowMs 0 batches same-tick arrivals; batchMaxCards 2 splits a 5-burst", async () => {
    h = makeHarness("tui", { batchWindowMs: 0, batchMaxCards: 2 });
    for (let i = 1; i <= 5; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    burst(h.children); // all five inside the same synchronous stack — a 0 ms window still holds them

    expect(h.sent).toHaveLength(3); // lead + 2 + 2
    expect((h.sent[0]!.message.details as Record<string, unknown>).batched).toBeUndefined();
    expect(sentIds(h.sent[1]!.message)).toEqual(["d-2", "d-3"]);
    expect((h.sent[1]!.message.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(h.sent[2]!.message)).toEqual(["d-4", "d-5"]);

    await drainBatchWindow(); // the 0 ms expiry over an empty buffer sends nothing
    expect(h.sent).toHaveLength(3);
  });
});

// ------------------------------------------------------------------ T114/T115/S3: registry visibility, lost verdict, probe pin (pkg P2)

describe("T114 — registry empty ≠ blind (RR1, pkg P2)", () => {
  const runList = async (params: Record<string, unknown>) => {
    const tool = h.tools.get("delegate") as {
      execute(toolCallId: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<DelegateResult>;
    };
    return tool.execute("call-0", params, undefined, undefined, makeCtx());
  };

  test("zero runs: the delegations tool AND the /delegations panel identify the emptiness with stats", async () => {
    h = makeHarness();

    const toolText = contentOf(await runList({ action: "list" }));
    expect(toolText).toContain("registry empty");
    expect(toolText).toContain("0 records");
    expect(toolText).not.toContain("no delegations have been started");

    await (h.commands.get("delegations") as { handler(args: string, ctx: unknown): Promise<void> }).handler("", makeCtx());
    expect(h.notifications[h.notifications.length - 1]).toContain("registry empty");
  });

  test("one run: the tool lists the session's own run (the R0 repro — no self-blindness)", async () => {
    h = makeHarness();
    await callDelegate({ agent: "architect", task: "t" }, makeCtx());

    const toolText = contentOf(await runList({ action: "list" }));
    expect(toolText).toContain("d-1 architect");
    expect(toolText).not.toContain("registry empty");
  });

  test("startup identifies the instance: session_start logs the extension version (RR1)", () => {
    h = makeHarness();
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: unknown) => errors.push(String(message));
    try {
      fireSessionStart();
    } finally {
      console.error = original;
    }
    expect(errors.some((line) => line.includes("ai-badger subagent extension v"))).toBe(true);
  });
});

describe("T115 — the lost verdict (pkg P2)", () => {
  test("a lost note renders the silence verdict, naming the watchdog limit, never the elapsed runtime", () => {
    const note = {
      id: "d-2",
      agent: "architect",
      task: "t",
      state: "aborted",
      abortReason: "lost",
      watchdogMs: 600_000,
      durationMs: 610_000, // must not appear — the LIMIT is named, like the timeout verdict (T88)
      answer: "",
    } as DelegationNote;
    expect(notificationVerdict(note)).toBe(
      "Delegation d-2 (architect) stopped responding (no output for 10m00s) and was aborted.",
    );

    // a user abort still renders the plain verdict (no marker)
    const userAbort = { id: "d-3", agent: "architect", task: "t", state: "aborted", durationMs: 5000, answer: "" } as DelegationNote;
    expect(notificationVerdict(userAbort)).toBe("Delegation d-3 (architect) aborted in 5s.");
  });
});

describe("S3 — the boolean pidAlive probe is unchanged and pinned (pkg P2)", () => {
  test("live pid true, reaped pid false, EPERM-class liveness stays alive", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(deadPid())).toBe(false);
    // EPERM → alive: on a normal macOS/Linux host a non-root caller gets EPERM for pid 1
    // (launchd/systemd, root-owned). Assert only where the condition is actually reachable.
    try {
      process.kill(1, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") expect(pidAlive(1)).toBe(true);
    }
  });
});

// ------------------------------------------------------------------ T118: empty registry + stale logs (pkg P3)

describe("T118 — empty registry lists reconstructed stale runs with their log paths (RR4, pkg P3)", () => {
  const runList = async (): Promise<string> => {
    const tool = h.tools.get("delegate") as {
      execute(toolCallId: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<DelegateResult>;
    };
    return contentOf(await tool.execute("call-0", { action: "list" }, undefined, undefined, makeCtx()));
  };

  test("no runs; a stale log file (header-only, dead pid, old mtime) is listed as stale with its path", async () => {
    h = makeHarness();
    writeLog(runLogDir(h), "d-9", [runHeaderLine("d-9", deadPid())], new Date(NOW - 700_000));

    const text = await runList();
    expect(text).toContain("registry empty"); // the registry itself is still empty (RR1 wording stays)
    expect(text).toContain("d-9 architect — stale");
    expect(text).toContain(join(runLogDir(h), "d-9.jsonl"));
  });

  test("a fresh pid-dead log is not listed — reconstruction's lost runs stay session_start's business", async () => {
    h = makeHarness();
    writeLog(runLogDir(h), "d-8", [runHeaderLine("d-8", deadPid())]); // mtime ≈ NOW → not stale

    const text = await runList();
    expect(text).toContain("registry empty");
    expect(text).not.toContain("d-8");
  });
});

describe("T101/T102/T104 — timeout × batching integration (deferral pkg P4)", () => {
  test("T101: a timeout firing inside an open batch window rides the flush with the timeout verdict", async () => {
    h = makeHarness("tui", { batchWindowMs: 1500 });
    await callDelegate({ agent: "architect", task: "exits", timeoutMs: 0 }, makeCtx(), undefined, "call-1"); // 0 = off
    await callDelegate({ agent: "architect", task: "times out", timeoutMs: 1000 }, makeCtx(), undefined, "call-2");
    h.children[0]!.write(`${assistantEnd("done")}\n`);
    h.children[0]!.exit(0); // the lead — the window is now open

    expect(h.sent).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 1650)); // B's expiry (1000 ms) lands inside the window

    expect(h.sent).toHaveLength(2); // the window-expiry flush carried B's card
    const flushed = h.sent[1]!.message;
    expect((flushed.details as Record<string, unknown>).batched).toBeUndefined(); // a flush of one renders a normal card
    expect((flushed.details as Record<string, unknown>).id).toBe("d-2");
    expect(String(flushed.content)).toContain("timed out (limit 1s) and was aborted");
  }, 20_000);

  test("T102: a mixed 7-run burst with one timeout costs 2 messages — exactly one timed-out verdict", async () => {
    h = makeHarness("tui", { cap: 8 }); // all seven run concurrently
    for (let i = 1; i <= 6; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    await callDelegate({ agent: "architect", task: "the slow one", timeoutMs: 1000 }, makeCtx(), undefined, "call-7");
    for (let i = 0; i < 6; i++) {
      h.children[i]!.write(`${assistantEnd("answer")}\n`);
      h.children[i]!.exit(0);
    } // lead + 5 held inside the default 2000 ms window

    expect(h.sent).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 1150)); // run 7's expiry fires inside the window → capacity flush

    expect(h.sent).toHaveLength(2);
    const batch = h.sent[1]!.message;
    expect((batch.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(batch)).toHaveLength(6);
    const notes = (batch.details as Record<string, unknown>).notes as Array<Record<string, unknown>>;
    expect(notes.filter((note) => note.abortReason === "timeout")).toHaveLength(1);
    expect((String(batch.content).match(/timed out \(limit/g) ?? []).length).toBe(1);
  }, 20_000);

  test("T104: shutdown race end-to-end — armed timeout + pending batch: the held batch flushes exactly once, then silence", async () => {
    h = makeHarness("tui", { batchWindowMs: 500 });
    await callDelegate({ agent: "architect", task: "lead" }, makeCtx(), undefined, "call-1");
    await callDelegate({ agent: "architect", task: "held one" }, makeCtx(), undefined, "call-2");
    await callDelegate({ agent: "architect", task: "held two" }, makeCtx(), undefined, "call-3");
    await callDelegate({ agent: "architect", task: "armed", timeoutMs: 1000 }, makeCtx(), undefined, "call-4");
    h.children[0]!.exit(0); // lead sent, window open
    h.children[1]!.exit(0); // held
    h.children[2]!.exit(0); // held (2 cards → the shutdown flush is a real batch)

    expect(h.sent).toHaveLength(1);
    fireSessionShutdown();

    expect(h.sent).toHaveLength(2); // the held batch rode out exactly once
    expect((h.sent[1]!.message.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(h.sent[1]!.message)).toEqual(["d-2", "d-3"]);

    h.children[3]!.exit(0); // d-4's settle (aborted by shutdown) must notify nothing
    await new Promise((resolve) => setTimeout(resolve, 1250)); // past both the window and d-4's expiry
    expect(h.sent).toHaveLength(2); // no timeout note, no post-shutdown send (CR10)
  }, 20_000);
});

// ------------------------------------------------------------------ T119–T121: watchdog × batching integration (pkg P4)

describe("T119–T121 — watchdog × batching integration (pkg P4)", () => {
  test("T119: a lost settle inside an open batch window rides the flush with the lost verdict", async () => {
    h = makeHarness("tui", { batchWindowMs: 1500, runWatchdogMs: 1000 });
    await callDelegate({ agent: "architect", task: "exits" }, makeCtx(), undefined, "call-1");
    await callDelegate({ agent: "architect", task: "goes silent" }, makeCtx(), undefined, "call-2");
    h.children[0]!.write(`${assistantEnd("done")}\n`);
    h.children[0]!.exit(0); // the lead — the window is now open

    expect(h.sent).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 1650)); // the watchdog fires inside the window

    expect(h.sent).toHaveLength(2); // the window-expiry flush carried the lost card
    const flushed = h.sent[1]!.message;
    expect((flushed.details as Record<string, unknown>).batched).toBeUndefined(); // a flush of one renders a normal card
    expect((flushed.details as Record<string, unknown>).id).toBe("d-2");
    expect(String(flushed.content)).toContain("stopped responding (no output for 1s) and was aborted");
  }, 20_000);

  test("T120: a mixed 7-run burst with one silent run costs 2 messages — exactly one lost verdict", async () => {
    h = makeHarness("tui", { cap: 8, runWatchdogMs: 1000 });
    for (let i = 1; i <= 6; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    await callDelegate({ agent: "architect", task: "the silent one" }, makeCtx(), undefined, "call-7");
    for (let i = 0; i < 6; i++) {
      h.children[i]!.write(`${assistantEnd("answer")}\n`);
      h.children[i]!.exit(0);
    } // lead + 5 held inside the default 2000 ms window

    expect(h.sent).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 1150)); // run 7's watchdog fires inside the window → capacity flush

    expect(h.sent).toHaveLength(2);
    const batch = h.sent[1]!.message;
    expect((batch.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(batch)).toHaveLength(6);
    const notes = (batch.details as Record<string, unknown>).notes as Array<Record<string, unknown>>;
    expect(notes.filter((note) => note.abortReason === "lost")).toHaveLength(1); // exactly one lost among the completions
    expect((String(batch.content).match(/stopped responding/g) ?? []).length).toBe(1);
  }, 20_000);

  test("T121: shutdown + watchdog + batch race end-to-end — flushed once, no sends after (CR10)", async () => {
    h = makeHarness("tui", { batchWindowMs: 500, runWatchdogMs: 1000 });
    await callDelegate({ agent: "architect", task: "lead" }, makeCtx(), undefined, "call-1");
    await callDelegate({ agent: "architect", task: "held one" }, makeCtx(), undefined, "call-2");
    await callDelegate({ agent: "architect", task: "held two" }, makeCtx(), undefined, "call-3");
    await callDelegate({ agent: "architect", task: "armed, silent" }, makeCtx(), undefined, "call-4"); // watchdog armed
    h.children[0]!.exit(0); // lead sent, window open
    h.children[1]!.exit(0); // held
    h.children[2]!.exit(0); // held (2 cards → the shutdown flush is a real batch)

    expect(h.sent).toHaveLength(1);
    fireSessionShutdown(); // flushes the held batch, kills d-4 through abortRun, drops notifications

    expect(h.sent).toHaveLength(2); // the held batch rode out exactly once
    expect((h.sent[1]!.message.details as Record<string, unknown>).batched).toBe(true);
    expect(sentIds(h.sent[1]!.message)).toEqual(["d-2", "d-3"]);

    h.children[3]!.exit(0); // d-4's settle (shutdown abort) must notify nothing
    await new Promise((resolve) => setTimeout(resolve, 1250)); // past both the window and d-4's watchdog deadline
    expect(h.sent).toHaveLength(2); // no lost note, no post-shutdown send (CR10)
  }, 20_000);
});

describe("review folds (d-38): SHOULD-1 overrun + NIT-2 renderer guard", () => {
  test("T106: the batch 8 KB cap holds for failed cards with stderr tails", async () => {
    h = makeHarness(); // default window — capacity flush of 6 lands synchronously
    for (let i = 1; i <= 7; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    for (const child of h.children) {
      child.stderrWrite("e".repeat(4 * 1024)); // ordinary failed-delegation shape
      child.write(`${assistantEnd("x".repeat(10 * 1024))}\n`);
      child.exit(1);
    }

    expect(h.sent).toHaveLength(2);
    const content = String(h.sent[1]!.message.content);
    expect(content.length).toBeLessThanOrEqual(8192); // T71 under batching, stderr shape included
    expect((content.match(/Delegation d-\d+ \(architect\)/g) ?? []).length).toBe(6);
  });

  test("T107: an answer containing the batch separator degrades to the plain box — no mispairing", async () => {
    h = makeHarness("tui", { batchWindowMs: 0 });
    for (let i = 1; i <= 3; i++) await callDelegate({ agent: "architect", task: `t${i}` }, makeCtx(), undefined, `call-${i}`);
    h.children[0]!.write(`${assistantEnd("first")}\n`);
    h.children[0]!.exit(0); // lead
    h.children[1]!.write(`${assistantEnd("answer two")}\n`);
    h.children[1]!.exit(0);
    h.children[2]!.write(`${assistantEnd(`third${BATCH_SEPARATOR}injected extra body`)}\n`);
    h.children[2]!.exit(0); // its answer contains the separator
    await new Promise((resolve) => setTimeout(resolve, 5)); // drain: the 0 ms window flush fires

    expect(h.sent).toHaveLength(2); // lead + batch of 2 (T93/T100 idiom)
    const batch = h.sent[1]!.message;
    expect((batch.details as Record<string, unknown>).batched).toBe(true);
    const renderer = h.renderers.get("delegation-result")!;
    const fgCalls: Array<[string, string]> = [];
    const component = renderer(
      batch,
      { expanded: false, outputPad: 0 },
      { fg: (color: string, text: string) => { fgCalls.push([color, text]); return text; }, bg: (_c: string, t: string) => t },
    ) as { render(width: number): string[] };
    // positional split yields 3 bodies for 2 notes -> the guard must fall back to the plain box
    expect(fgCalls.length).toBe(1); // one head = single path, never per-card mispairing
    // The fold's guarantee: branch selection, not box internals — the message content stays
    // intact (asserted below); the plain box's own line handling is pi-TUI behavior.
    expect(batch.content).toContain("answer two"); // raw body untouched by the guard
    expect(component.render(120).join("\n")).toContain("Delegation d-2 (architect) completed");
  });
});

describe("T122 — the stale query is prune-free (d-52 SHOULD-1)", () => {
  test("empty-registry list surfaces a stale log WITHOUT retiring it", async () => {
    h = makeHarness();
    const stalePath = join(runLogDir(h), "d-9.jsonl");
    // a run header, no terminal line — older than LOG_MAX_AGE_MS (mtime is the evidence)
    mkdirSync(runLogDir(h), { recursive: true, mode: 0o700 });
    writeFileSync(stalePath, `${JSON.stringify({ type: "run", runId: "d-9", agent: "architect", persona: "architect", task: "lost work", argv: ["-p"], cwd: "/p", pid: 424242, startedAt: NOW - 90 * 24 * 60 * 60 * 1000 })}\n`);
    utimesSync(stalePath, new Date(NOW - 90 * 24 * 60 * 60 * 1000), new Date(NOW - 90 * 24 * 60 * 60 * 1000));

    const tool = h.tools.get("delegate") as {
      execute(toolCallId: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<DelegateResult>;
    };
    const toolText = contentOf(await tool.execute("call-0", { action: "list" }, undefined, undefined, makeCtx()));
    expect(toolText).toContain("stale");
    expect(toolText).toContain("d-9");
    expect(existsSync(stalePath)).toBe(true); // report-only: the evidence survives the query
  });
});

// ------------------------------------------------------------------ P1-A3/A4: session on receipt lines + completion card meta

describe("P1-A3 — receipt content names the session when known", () => {
  test("running receipt line carries `session <id>` between the head and the tail", async () => {
    h = makeHarness();
    const result = await callDelegate({ agent: "architect", task: "t" }, makeCtx(), undefined, "call-42");

    expect(contentOf(result)).toBe(
      "Delegation d-1 started (architect) — session sess-test — the result will arrive as a followUp message when it completes.",
    );
  });

  test("queued receipt line carries `session <id>` between the head and the tail", async () => {
    h = makeHarness("tui", { cap: 1 });
    await callDelegate({ agent: "architect", task: "first" }, makeCtx(), undefined, "call-1");
    const second = await callDelegate({ agent: "architect", task: "second" }, makeCtx(), undefined, "call-2");

    expect(second.details.state).toBe("queued");
    expect(contentOf(second)).toBe(
      "Delegation d-2 queued (position 1) (architect) — session sess-test — the result will arrive as a followUp message when it completes.",
    );
  });

  test("receipt line omits the session when unknown — byte-identical to today", async () => {
    h = makeHarness();
    const ctx = { ...(makeCtx() as Record<string, unknown>), sessionManager: undefined };
    const result = await callDelegate({ agent: "architect", task: "t" }, ctx, undefined, "call-42");

    expect(contentOf(result)).toBe(
      "Delegation d-1 started (architect) — the result will arrive as a followUp message when it completes.",
    );
  });
});

describe("P1-A4 — completion card meta carries the session", () => {
  const usage = { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 };
  const base: DelegationNote = {
    id: "d-1",
    agent: "architect",
    task: "t",
    state: "completed",
    exitCode: 0,
    answer: "done",
    usage,
    logFile: "/tmp/d-1.jsonl",
  };

  test("meta order is usage, session, log path", () => {
    expect(notificationContent({ ...base, sessionId: "sess-test" })).toBe(
      "Delegation d-1 (architect) completed.\n↑10 ↓2 — session sess-test — /tmp/d-1.jsonl\n\ndone",
    );
  });

  test("no session → byte-identical to today", () => {
    expect(notificationContent(base)).toBe(
      "Delegation d-1 (architect) completed.\n↑10 ↓2 — /tmp/d-1.jsonl\n\ndone",
    );
  });
});
