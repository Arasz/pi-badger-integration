/**
 * Unit tests for the delegation pure core (plan §2 R11 module map, rows 8–22 + T53–T56 of
 * docs/plans/2026-interactive-subagent-delegation.tests.md).
 *
 * Everything here is hermetic by construction: the module under test imports nothing from
 * node, spawns nothing, and never reads the wall clock — `now`, pid liveness, file listings
 * and mtimes are all parameters (flake conventions, tests doc header).
 */

import { describe, expect, test } from "bun:test";
import * as delegationCore from "../extensions/subagent/delegation-core.ts";
import {
  type ChildEvent,
  type AdmissionCaps,
  DEFAULT_PEEK_LINES,
  MAX_ACTIVITY_LEN,
  MAX_PEEK_LINES,
  MIN_PEEK_LINES,
  PEEK_PREVIEW_MAX_CHARS,
  type LogDirEntry,
  type LogRunFile,
  RUN_TIMEOUT_MAX_MS,
  RUN_WATCHDOG_MS,
  admitRequest,
  allocateRunId,
  applyLiveUsage,
  applyUsage,
  clampRunWatchdogMs,
  classifyFromLogDir,
  deriveActivity,
  elideTeeStream,
  emptyAdmission,
  emptyUsage,
  enqueueGroup,
  extractAnswer,
  formatUsage,
  liveQueuePosition,
  parseChildEvent,
  previewTextFromEvent,
  pruneLogFiles,
  releaseRun,
  removePending,
  renderDelegationStatus,
  tailLines,
  clampPeekLines,
  type DelegationStatusRun,
} from "../extensions/subagent/delegation-core.ts";

/** Fixed epoch so nothing in this suite touches the clock. */
const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** An assistant message_end line, the event shape pi's `--mode json` stream emits. */
function assistantEnd(text: string, usage?: Record<string, unknown>): string {
  return JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      ...(usage ? { usage } : {}),
    },
  });
}

function parse(line: string) {
  const event = parseChildEvent(line);
  expect(event).toBeDefined();
  return event!;
}

describe("parseChildEvent (rows 8–10)", () => {
  test("row 8: session header line parses", () => {
    const event = parse('{"type":"session","version":3,"id":"abc","cwd":"/p"}');
    expect(event.type).toBe("session");
    expect(event.id).toBe("abc");
    expect(event.cwd).toBe("/p");
  });

  test("row 9: message_end with usage parses intact", () => {
    const event = parse(
      assistantEnd("hi", {
        input: 10,
        output: 2,
        cacheRead: 3,
        cacheWrite: 1,
        cost: { total: 0.01 },
        totalTokens: 99,
      }),
    );
    expect(event.type).toBe("message_end");
    expect(event.message?.role).toBe("assistant");
    expect(event.message?.usage?.input).toBe(10);
    expect(event.message?.usage?.output).toBe(2);
    expect(event.message?.usage?.cacheRead).toBe(3);
    expect(event.message?.usage?.cacheWrite).toBe(1);
    expect(event.message?.usage?.cost?.total).toBe(0.01);
    expect(event.message?.usage?.totalTokens).toBe(99);
  });

  test("row 10: blank/garbage lines return undefined, never throw", () => {
    expect(parseChildEvent("")).toBeUndefined();
    expect(parseChildEvent("Segmentation fault")).toBeUndefined();
    expect(parseChildEvent("{oops")).toBeUndefined();
  });
});

describe("applyUsage (rows 11–13)", () => {
  test("row 11: usage accumulator bumps turns + counters", () => {
    const acc = emptyUsage();
    const event = parse(
      assistantEnd("working", {
        input: 10,
        output: 2,
        cacheRead: 3,
        cacheWrite: 1,
        cost: { total: 0.01 },
        totalTokens: 99,
      }),
    );
    applyUsage(acc, event);
    expect(acc.input).toBe(10);
    expect(acc.output).toBe(2);
    expect(acc.cacheRead).toBe(3);
    expect(acc.cacheWrite).toBe(1);
    expect(acc.cost).toBe(0.01);
    expect(acc.contextTokens).toBe(99);
    expect(acc.turns).toBe(1);
  });

  test("row 12: zero-usage assistant end still bumps turns", () => {
    const acc = emptyUsage();
    applyUsage(acc, parse(assistantEnd("no usage block")));
    expect(acc.turns).toBe(1);
    expect(acc.input).toBe(0);
    expect(acc.output).toBe(0);
    expect(acc.cacheRead).toBe(0);
    expect(acc.cacheWrite).toBe(0);
    expect(acc.cost).toBe(0);
    expect(acc.contextTokens).toBe(0);
    expect(Number.isNaN(acc.input)).toBe(false);
    expect(Number.isNaN(acc.turns)).toBe(false);
  });

  test("row 13: non-assistant message_end touches nothing", () => {
    for (const role of ["tool", "user"]) {
      const acc = emptyUsage();
      const before = { ...acc };
      applyUsage(acc, parse(JSON.stringify({ type: "message_end", message: { role, content: [] } })));
      expect(acc).toEqual(before);
    }
  });
});

describe("subagent usage record", () => {
  const usage = { input: 10, output: 2, cacheRead: 3, cacheWrite: 1, cost: 0.01, contextTokens: 99, turns: 2 };

  test("maps accumulated usage to pi's accounting shape without inventing provider costs", () => {
    expect(delegationCore.buildUsageRecord("architect", usage, "anthropic", "claude-test")).toEqual({
      kind: "subagent",
      note: "architect",
      provider: "anthropic",
      model: "claude-test",
      usage: {
        input: 10, output: 2, cacheRead: 3, cacheWrite: 1, totalTokens: 12,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
    });
    expect(usage.contextTokens).toBe(99);
  });

  test("skips zero turns and missing or empty attribution", () => {
    expect(delegationCore.buildUsageRecord("architect", { ...usage, turns: 0 }, "anthropic", "claude-test")).toBeUndefined();
    for (const [provider, model] of [[undefined, "claude-test"], ["anthropic", undefined], ["", "claude-test"], ["anthropic", ""]]) {
      expect(delegationCore.buildUsageRecord("architect", usage, provider, model)).toBeUndefined();
    }
  });
});

describe("classifyFromLogDir (rows 14–17)", () => {
  function runHeader(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      type: "run",
      runId: "d-1",
      sessionId: "s1",
      agent: "architect",
      task: "do the thing",
      pid: 4242,
      startedAt: 1000,
      ...overrides,
    });
  }

  test("row 14: header present, no exit line, pid dead → lost with agent/task/startedAt from header", () => {
    const file: LogRunFile = {
      id: "d-1",
      lines: [runHeader(), '{"type":"session","version":3,"id":"child"}'],
    };
    const summaries = classifyFromLogDir([file], () => false);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].state).toBe("lost");
    expect(summaries[0].agent).toBe("architect");
    expect(summaries[0].task).toBe("do the thing");
    expect(summaries[0].startedAt).toBe(1000);
  });

  test("row 15: exit line present → completed regardless of session receipts or pid", () => {
    const file: LogRunFile = {
      id: "d-1",
      lines: [runHeader(), '{"type":"session","version":3,"id":"child"}', '{"type":"exit","exitCode":3,"endedAt":2000}'],
    };
    const summaries = classifyFromLogDir([file], () => true);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].state).toBe("completed");
    expect(summaries[0].exitCode).toBe(3);
  });

  test("row 16: spawn-failed run is failed, not lost", () => {
    const file: LogRunFile = {
      id: "d-1",
      lines: [runHeader(), '{"type":"spawnError","error":"spawn ENOENT"}'],
    };
    const summaries = classifyFromLogDir([file], () => false);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].state).toBe("failed");
    expect(summaries[0].spawnError).toBe("spawn ENOENT");
  });

  test("row 17: empty log dir → no orphans", () => {
    expect(classifyFromLogDir([], () => true)).toEqual([]);
  });

  test("header without exit and pid alive → still running", () => {
    const file: LogRunFile = { id: "d-1", lines: [runHeader()] };
    const summaries = classifyFromLogDir([file], (pid) => pid === 4242);
    expect(summaries[0].state).toBe("running");
  });

  test("file with no run header at all is lost with only its id", () => {
    const file: LogRunFile = { id: "d-9", lines: ["garbage", '{"type":"session","version":3}'] };
    const summaries = classifyFromLogDir([file], () => true);
    expect(summaries).toEqual([{ id: "d-9", state: "lost" }]);
  });
});

describe("renderDelegationStatus (rows 18–21)", () => {
  test("row 18: one running run — label + 1m32s + activity + usage in one line", () => {
    const line = renderDelegationStatus(
      [
        {
          id: "d-1",
          agent: "architect",
          state: "running",
          startedAt: 0,
          activity: "reading files",
          usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 1, cost: 0.01, contextTokens: 99, turns: 1 },
        },
      ],
      92_000,
    );
    expect(line).toBeDefined();
    expect(line).toContain("d-1 architect");
    expect(line).toContain("1m32s");
    expect(line).toContain("reading files");
    expect(line).toContain("↑10 ↓2");
    expect(line).toContain("ctx:99");
    expect(line?.split("\n")).toHaveLength(1);
  });

  test("row 18b: with a contextWindow, CR renders the cache-hit share and ctx the window share", () => {
    const line = renderDelegationStatus(
      [
        {
          id: "d-1",
          agent: "architect",
          state: "running",
          startedAt: 0,
          usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 1, cost: 0.01, contextTokens: 99, turns: 1 },
        },
      ],
      92_000,
      1000,
    );
    expect(line).toContain("CR21.4%"); // 3 of 14 prompt tokens cached
    expect(line).toContain("ctx:9.9%"); // 99 of a 1000-token window
    expect(line).not.toContain("R3"); // the raw cached-token glyph is gone
  });

  test("formatUsage compiles token counts: k under a million, m above; sub-k verbatim", () => {
    expect(
      formatUsage(
        { input: 18014, output: 587, cacheRead: 0, cacheWrite: 0, cost: 0.0015, contextTokens: 18583, turns: 1 },
        1_000_000,
      ),
    ).toBe("↑18k ↓587 ctx:1.9% $0.0015");
    expect(
      formatUsage({
        input: 18014,
        output: 1_250_400,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        contextTokens: 1_250_400,
        turns: 1,
      }),
    ).toBe("↑18k ↓1.3m ctx:1.3m"); // absolute-ctx fallback is formatted too
    expect(
      formatUsage({ input: 999, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 }),
    ).toBe("↑999 ↓20"); // sub-k verbatim
  });

  test("row 19: three runs sort by start; queued shows phase not clock", () => {
    const runs: DelegationStatusRun[] = [
      { id: "d-3", agent: "gamma", state: "queued", startedAt: NOW - 1000 },
      { id: "d-1", agent: "alpha", state: "running", startedAt: NOW - 3000 },
      { id: "d-2", agent: "beta", state: "running", startedAt: NOW - 2000 },
    ];
    const lines = renderDelegationStatus(runs, NOW)!.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("d-1 alpha");
    expect(lines[0]).toContain("3s");
    expect(lines[1]).toContain("d-2 beta");
    expect(lines[1]).toContain("2s");
    expect(lines[2]).toBe("d-3 gamma — queued");
    expect(lines[2]).not.toContain("1s");
  });

  test("row 20: exited/orphaned phases render distinctly", () => {
    const lines = renderDelegationStatus(
      [
        { id: "d-1", agent: "architect", state: "completed", startedAt: NOW - 5000, exitCode: 1 },
        { id: "d-2", agent: "architect", state: "lost", startedAt: NOW - 5000 },
      ],
      NOW,
    )!.split("\n");
    expect(lines[0]).toContain("exited 1");
    expect(lines[1]).toContain("lost");
  });

  test("row 21: empty status renders undefined", () => {
    expect(renderDelegationStatus([], NOW)).toBeUndefined();
  });
});

describe("admission policy (row 22)", () => {
  const caps: AdmissionCaps = { cap: 2, queueCap: 16 };

  test("cap then FIFO: two admitted, one queued; release admits the queued head", () => {
    let state = emptyAdmission();

    let step = admitRequest(state, "r1", caps);
    state = step.state;
    expect(step.decision).toEqual({ action: "admit" });

    step = admitRequest(state, "r2", caps);
    state = step.state;
    expect(step.decision).toEqual({ action: "admit" });

    step = admitRequest(state, "r3", caps);
    state = step.state;
    expect(step.decision).toEqual({ action: "queue", queuePosition: 1 });

    const release = releaseRun(state, "r1", caps);
    // plan v2 R2: release is group-aware and generalized — `admitted` is the list of ids the
    // drain admitted (a single is a one-element serial group, so exactly one here).
    expect(release.admitted).toEqual(["r3"]);
    expect(release.state.running).toEqual(["r2", "r3"]);
    expect(release.state.queue).toEqual([]);
  });

  test("queue cap rejects loudly once full", () => {
    const tight: AdmissionCaps = { cap: 1, queueCap: 1 };
    let state = emptyAdmission();
    state = admitRequest(state, "r1", tight).state;
    state = admitRequest(state, "r2", tight).state;
    const step = admitRequest(state, "r3", tight);
    expect(step.decision.action).toBe("reject");
    expect(step.decision.action === "reject" ? step.decision.reason : "").toContain("full");
    expect(step.state).toBe(state);
  });
});

// ------------------------------------------------------------------ group admission (plan v2 R2/R3/R4 — packages P1)

/** The R2 contract itself: ≤4 running, ≤16 queued. */
const GROUP_CAPS: AdmissionCaps = { cap: 4, queueCap: 16 };

function memberIds(n: number, prefix = "m"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
}

describe("enqueueGroup (Q-A1, Q-A2 — plan v2 R3 serial-overflow, all-or-nothing)", () => {
  test("Q-A1: a parallel group bigger than the running cap is rejected at enqueue, naming the cap, the env override and the split remedy", () => {
    const state = emptyAdmission();
    const step = enqueueGroup(state, "g1", "parallel", memberIds(5), GROUP_CAPS);

    expect(step.decision.action).toBe("reject");
    const reason = step.decision.action === "reject" ? step.decision.reason : "";
    expect(reason).toContain("5"); // the group size
    expect(reason).toContain("cap of 4"); // the running cap
    expect(reason).toContain("PI_BADGER_SUBAGENT_MAX_CONCURRENT"); // the env override
    expect(reason).toContain("split"); // the split remedy
    expect(step.state).toBe(state); // all-or-nothing: the state is untouched, never partially applied
  });

  test("Q-A2: enqueueing past the 16-task queue cap rejects the whole group; exactly-full is admitted", () => {
    // idle system, serial group of 18: one member would admit now, 17 pending > 16 → reject
    const state = emptyAdmission();
    const step = enqueueGroup(state, "g1", "serial", memberIds(18), GROUP_CAPS);
    expect(step.decision.action).toBe("reject");
    const reason = step.decision.action === "reject" ? step.decision.reason : "";
    expect(reason).toContain("16"); // the queue cap
    expect(reason).toContain("split"); // the split remedy
    expect(step.state).toBe(state); // all-or-nothing

    // boundary: serial group of 17 → 1 admits now + exactly 16 pending → accepted
    const ok = enqueueGroup(emptyAdmission(), "g2", "serial", memberIds(17), GROUP_CAPS);
    expect(ok.decision.action).toBe("accepted");
    expect(ok.decision.action === "accepted" ? ok.decision.admittedNow : []).toEqual(["m1"]);
    expect(ok.state.queue).toHaveLength(16);

    // behind a full flat queue even a one-member group is rejected (the cap is flat, not per-group)
    let full = emptyAdmission();
    for (let i = 1; i <= 4; i++) full = admitRequest(full, `r${i}`, GROUP_CAPS).state;
    for (let i = 5; i <= 20; i++) full = admitRequest(full, `r${i}`, GROUP_CAPS).state;
    expect(full.queue).toHaveLength(16);
    const over = enqueueGroup(full, "g3", "serial", ["x"], GROUP_CAPS);
    expect(over.decision.action).toBe("reject");
    expect(over.state).toBe(full);
  });
});

describe("group release (Q-A3–Q-A5 — plan v2 R2 FIFO of groups)", () => {
  test("Q-A3: a serial group admits its next member only when none of that group is running and a slot is free", () => {
    let state = emptyAdmission();
    const step = enqueueGroup(state, "g1", "serial", ["a", "b"], GROUP_CAPS);
    state = step.state;
    // idle: the serial group admits exactly its FIRST member, one at a time
    expect(step.decision.action === "accepted" ? step.decision.admittedNow : []).toEqual(["a"]);
    expect(state.running).toEqual(["a"]);
    expect(state.queue).toEqual(["b"]);

    // release the running member → none of the group is running and a slot is free → b admits
    const release = releaseRun(state, "a", GROUP_CAPS);
    expect(release.admitted).toEqual(["b"]);
    expect(release.state.running).toEqual(["b"]);
    expect(release.state.queue).toEqual([]);
  });

  test("Q-A3 (slot occupied): a serial head with a free queue waits for a slot; the release admits it", () => {
    const tight: AdmissionCaps = { cap: 1, queueCap: 16 };
    let state = admitRequest(emptyAdmission(), "r1", tight).state; // the one slot is busy
    const step = enqueueGroup(state, "g1", "serial", ["a"], tight);
    state = step.state;
    expect(step.decision.action === "accepted" ? step.decision.admittedNow : ["sentinel"]).toEqual([]);
    expect(state.queue).toEqual(["a"]);

    const release = releaseRun(state, "r1", tight);
    expect(release.admitted).toEqual(["a"]);
    expect(release.state.running).toEqual(["a"]);
  });

  test("Q-A4: a parallel group is admitted atomically only when every member fits — never partially", () => {
    let state = emptyAdmission();
    state = admitRequest(state, "s1", GROUP_CAPS).state;
    state = admitRequest(state, "s2", GROUP_CAPS).state;
    state = admitRequest(state, "s3", GROUP_CAPS).state; // 3 of 4 slots busy
    const step = enqueueGroup(state, "g1", "parallel", ["p1", "p2", "p3"], GROUP_CAPS);
    state = step.state;
    // 3 + 3 > 4: the whole group waits
    expect(step.decision.action === "accepted" ? step.decision.admittedNow : ["sentinel"]).toEqual([]);
    expect(state.queue).toEqual(["p1", "p2", "p3"]);

    // one slot freed → 2 + 3 > 4: still nothing admits (no partial admission)
    let release = releaseRun(state, "s1", GROUP_CAPS);
    expect(release.admitted).toEqual([]);
    expect(release.state.queue).toEqual(["p1", "p2", "p3"]);

    // the next slot frees → 1 + 3 ≤ 4: all three admit atomically, in order, never partially
    release = releaseRun(release.state, "s2", GROUP_CAPS);
    expect(release.admitted).toEqual(["p1", "p2", "p3"]);
    expect(release.state.running).toEqual(["s3", "p1", "p2", "p3"]);
    expect(release.state.queue).toEqual([]);
  });

  test("Q-A5: a fully-settled head group is popped before the next is considered; later groups never overtake", () => {
    let state = emptyAdmission();
    state = enqueueGroup(state, "gA", "serial", ["a1"], GROUP_CAPS).state; // a1 running
    state = enqueueGroup(state, "gB", "serial", ["b1", "b2"], GROUP_CAPS).state; // behind gA
    state = enqueueGroup(state, "gC", "serial", ["c1"], GROUP_CAPS).state; // behind gB
    expect(state.queue).toEqual(["b1", "b2", "c1"]);

    // a1 settles → gA pops, gB admits b1; gC never overtakes
    let release = releaseRun(state, "a1", GROUP_CAPS);
    expect(release.admitted).toEqual(["b1"]);
    expect(release.state.groups.map((g) => g.groupId)).toEqual(["gB", "gC"]); // gA popped
    expect(release.state.queue).toEqual(["b2", "c1"]);

    // b1 settles → gB is mid-flight: b2 admits, c1 still waits
    release = releaseRun(release.state, "b1", GROUP_CAPS);
    expect(release.admitted).toEqual(["b2"]);
    expect(release.state.queue).toEqual(["c1"]);

    // b2 settles → gB pops → only now does gC dequeue
    release = releaseRun(release.state, "b2", GROUP_CAPS);
    expect(release.admitted).toEqual(["c1"]);
    expect(release.state.groups.map((g) => g.groupId)).toEqual(["gC"]);
    expect(release.state.queue).toEqual([]);
  });

  test("run-now (M2): a single start queues behind a mid-serial-group head even though a slot is free", () => {
    let state = enqueueGroup(emptyAdmission(), "g1", "serial", ["a", "b"], GROUP_CAPS).state;
    const step = admitRequest(state, "run-now", GROUP_CAPS);
    expect(step.decision.action).toBe("queue");
    expect(step.decision.action === "queue" && step.decision.queuePosition).toBe(2); // behind b
  });

  test("run-now (M2): a single start queues when the parallel head cannot use the freed slot", () => {
    let state = emptyAdmission();
    state = admitRequest(state, "s1", GROUP_CAPS).state;
    state = admitRequest(state, "s2", GROUP_CAPS).state;
    state = admitRequest(state, "s3", GROUP_CAPS).state; // 3 of 4 busy
    state = enqueueGroup(state, "gP", "parallel", ["p1", "p2", "p3"], GROUP_CAPS).state; // 3 + 3 > 4
    const release = releaseRun(state, "s1", GROUP_CAPS); // 2 free slots, but the head needs all 3
    expect(release.admitted).toEqual([]);

    const step = admitRequest(release.state, "run-now", GROUP_CAPS);
    expect(step.decision.action).toBe("queue"); // the slot-blocked head blocks run-now too
    expect(step.decision.action === "queue" && step.decision.queuePosition).toBe(4); // behind p1..p3
  });
});

describe("member abort semantics (Q-A6 — plan v2 R4)", () => {
  test("Q-A6: an all-aborted group collapses and the next group dequeues", () => {
    const tight: AdmissionCaps = { cap: 2, queueCap: 16 };
    let state = admitRequest(emptyAdmission(), "r1", tight).state;
    state = admitRequest(state, "r2", tight).state; // both slots busy, none free
    state = enqueueGroup(state, "gP", "serial", ["p1", "p2"], tight).state; // waits: no free slot
    state = enqueueGroup(state, "gB", "serial", ["b1"], tight).state; // behind gP
    expect(state.queue).toEqual(["p1", "p2", "b1"]);

    // every member of gP is aborted while queued → the group collapses…
    let step = removePending(state, "p1", tight);
    expect(step.admitted).toEqual([]); // no free slot yet — nothing promotes
    step = removePending(step.state, "p2", tight);
    expect(step.admitted).toEqual([]);
    expect(step.state.groups.map((g) => g.groupId)).toEqual(["r1", "r2", "gB"]); // gP collapsed away
    expect(step.state.queue).toEqual(["b1"]);

    // …and the next group dequeues at the next release
    const release = releaseRun(step.state, "r1", tight);
    expect(release.admitted).toEqual(["b1"]);
    expect(release.state.groups.map((g) => g.groupId)).toEqual(["r2", "gB"]);
  });

  test("Q-A6: a member abort lets the group continue with its remaining members", () => {
    let state = enqueueGroup(emptyAdmission(), "gS", "serial", ["s1", "s2", "s3"], GROUP_CAPS).state;
    expect(state.running).toEqual(["s1"]);
    expect(state.queue).toEqual(["s2", "s3"]);

    state = removePending(state, "s2", GROUP_CAPS).state; // the middle member aborts while queued
    expect(state.queue).toEqual(["s3"]); // the group continues
    expect(state.groups[0]!.pending).toEqual(["s3"]);

    const release = releaseRun(state, "s1", GROUP_CAPS);
    expect(release.admitted).toEqual(["s3"]); // the remaining member still runs in turn
  });
});

describe("liveQueuePosition (plan v2 R2/S3 — flat live 1-based index over pending members)", () => {
  test("positions are flat across groups, 1-based, and recompute live after a removal", () => {
    let state = emptyAdmission();
    state = admitRequest(state, "s1", GROUP_CAPS).state;
    state = admitRequest(state, "s2", GROUP_CAPS).state;
    state = admitRequest(state, "s3", GROUP_CAPS).state; // 3 of 4 busy
    state = enqueueGroup(state, "gA", "serial", ["a1", "a2"], GROUP_CAPS).state; // behind the singles
    state = enqueueGroup(state, "gB", "parallel", ["b1", "b2"], GROUP_CAPS).state; // 3 + 2 > 4
    expect(state.queue).toEqual(["a1", "a2", "b1", "b2"]);

    expect(liveQueuePosition(state, "a1")).toBe(1);
    expect(liveQueuePosition(state, "a2")).toBe(2);
    expect(liveQueuePosition(state, "b1")).toBe(3);
    expect(liveQueuePosition(state, "b2")).toBe(4);
    expect(liveQueuePosition(state, "s1")).toBeUndefined(); // running — not a pending position
    expect(liveQueuePosition(state, "ghost")).toBeUndefined();

    // a1 leaves the queue → its group's next member takes the free slot; survivor positions recompute
    const after = removePending(state, "a1", GROUP_CAPS).state;
    expect(liveQueuePosition(after, "a2")).toBeUndefined(); // promoted out of the queue
    expect(liveQueuePosition(after, "b1")).toBe(1);
    expect(liveQueuePosition(after, "b2")).toBe(2);
  });
});

describe("allocateRunId (T53)", () => {
  test("empty log dir → d-1", () => {
    expect(allocateRunId([])).toBe("d-1");
  });

  test("d-1,d-3 present → next-free d-4 (never the gap d-2)", () => {
    expect(allocateRunId(["d-1.jsonl", "d-3.jsonl"])).toBe("d-4");
    expect(allocateRunId(["d-1.jsonl", "d-3.jsonl"])).not.toBe("d-2");
  });

  test("existing file at the chosen name → skip to the next free id", () => {
    const exists = (id: string) => id === "d-4";
    expect(allocateRunId(["d-1.jsonl", "d-3.jsonl"], exists)).toBe("d-5");
  });

  test("foreign file names are ignored", () => {
    expect(allocateRunId([".DS_Store", "d-2.jsonl", "notes.txt"])).toBe("d-3");
  });
});

describe("extractAnswer (T54)", () => {
  test("last assistant text wins", () => {
    const events = [
      parse('{"type":"session","version":3,"id":"s"}'),
      parse(assistantEnd("first draft")),
      parse(assistantEnd("final answer")),
    ];
    expect(extractAnswer(events, 0)).toEqual({ kind: "text", text: "final answer" });
  });

  test("zero agent events + exit 0 → silent-JSON variant marker", () => {
    const events = [parse('{"type":"session","version":3,"id":"s"}')];
    const answer = extractAnswer(events, 0);
    expect(answer.kind).toBe("silent");
    expect(answer.kind === "silent" ? answer.reason : "").toContain("silent-JSON");
  });

  test("no session header + exit 0 is not the silent variant (non-JSON stdout)", () => {
    expect(extractAnswer([], 0)).toEqual({ kind: "text", text: "" });
  });

  test("non-zero exit without assistant text is a plain empty tail, not silent", () => {
    const events = [parse('{"type":"session","version":3,"id":"s"}')];
    expect(extractAnswer(events, 2)).toEqual({ kind: "text", text: "" });
  });
});

describe("pruneLogFiles (T55)", () => {
  test("older than 14 days deleted, young kept, oldest-first delete order", () => {
    const files: LogDirEntry[] = [
      { name: "d-1.jsonl", mtimeMs: NOW - 20 * DAY },
      { name: "d-2.jsonl", mtimeMs: NOW - 1 * DAY },
      { name: "d-3.jsonl", mtimeMs: NOW - 15 * DAY },
    ];
    const plan = pruneLogFiles(files, NOW);
    expect(plan.delete).toEqual(["d-1.jsonl", "d-3.jsonl"]);
    expect(plan.keep).toEqual(["d-2.jsonl"]);
  });

  test("exactly 14 days old is kept (prune is strictly older-than)", () => {
    const files: LogDirEntry[] = [{ name: "d-1.jsonl", mtimeMs: NOW - 14 * DAY }];
    expect(pruneLogFiles(files, NOW).keep).toEqual(["d-1.jsonl"]);
  });

  test("dir cap trims the oldest files first", () => {
    const files: LogDirEntry[] = [
      { name: "d-5.jsonl", mtimeMs: NOW - 5 * DAY },
      { name: "d-2.jsonl", mtimeMs: NOW - 2 * DAY },
      { name: "d-4.jsonl", mtimeMs: NOW - 4 * DAY },
      { name: "d-1.jsonl", mtimeMs: NOW - 1 * DAY },
      { name: "d-3.jsonl", mtimeMs: NOW - 3 * DAY },
    ];
    const plan = pruneLogFiles(files, NOW, { cap: 2 });
    expect(plan.keep).toEqual(["d-2.jsonl", "d-1.jsonl"]);
    expect(plan.delete).toEqual(["d-5.jsonl", "d-4.jsonl", "d-3.jsonl"]);
  });

  test("empty dir → nothing to do", () => {
    expect(pruneLogFiles([], NOW)).toEqual({ delete: [], keep: [] });
  });
});

describe("elideTeeStream (T56)", () => {
  const header = JSON.stringify({ type: "run", runId: "d-1", agent: "architect", task: "t", pid: 7, startedAt: 5 });
  const lines = Array.from({ length: 20 }, (_, i) =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `answer line ${i}` }] } }),
  );
  const stream = lines.join("\n") + "\n";

  test("stream within cap → header + stream verbatim, no marker", () => {
    const out = elideTeeStream(header, stream, stream.length);
    expect(out).toBe(`${header}\n${stream}`);
    expect(out).not.toContain("tee-elided");
  });

  test("stream over cap → header kept, middle elided with marker, tail kept on line boundaries", () => {
    const out = elideTeeStream(header, stream, 200);
    const outLines = out.split("\n");
    expect(outLines[0]).toBe(header);

    const marker = parseChildEvent(outLines[1]);
    expect(marker?.type).toBe("tee-elided");
    const dropped = marker?.droppedBytes;
    expect(typeof dropped).toBe("number");
    expect(dropped as number).toBeGreaterThan(0);
    expect(dropped as number).toBeLessThan(stream.length);

    // The tail is whole original lines, ending with the last line of the stream.
    const tailLines = outLines.slice(2).filter((l) => l.length > 0);
    expect(tailLines[tailLines.length - 1]).toBe(lines[lines.length - 1]);
    for (const line of tailLines) expect(lines).toContain(line);

    // The kept tail is bounded by the cap (plus at most one snapped partial line).
    const keptChars = tailLines.join("\n").length + 1;
    expect(keptChars).toBeLessThanOrEqual(200 + lines[lines.length - 1].length + 2);

    // The marker accounts for every dropped byte: header + marker + kept = total.
    const markerChars = outLines[1].length + 1;
    expect(dropped).toBe(stream.length - keptChars);
  });
});

// ------------------------------------------------------------------ clampRunWatchdogMs (liveness watchdog, pkg P1)

describe("clampRunWatchdogMs (RR2, pkg P1)", () => {
  test("undefined → the 10 min default; 0/negative/NaN → off; floor and cap applied", () => {
    expect(RUN_WATCHDOG_MS).toBe(600_000);
    expect(clampRunWatchdogMs(undefined)).toBe(600_000); // default arms the watchdog
    expect(clampRunWatchdogMs(0)).toBeUndefined(); // 0 = off (the test-fixture idiom)
    expect(clampRunWatchdogMs(-5)).toBeUndefined();
    expect(clampRunWatchdogMs(Number.NaN)).toBeUndefined();
    expect(clampRunWatchdogMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampRunWatchdogMs(100)).toBe(1000); // raised to the floor (S2)
    expect(clampRunWatchdogMs(90_000)).toBe(90_000); // within bounds: verbatim
    expect(clampRunWatchdogMs(3e9)).toBe(RUN_TIMEOUT_MAX_MS); // M1: setTimeout's >2^31-1 clamp would fire in ~1 ms
    expect(RUN_TIMEOUT_MAX_MS).toBe(86_400_000);
  });
});

// ------------------------------------------------------------------ deriveActivity (R9 activity labels)

describe("deriveActivity (R9: stable keyword labels, constant length)", () => {
  const toolStart = (toolName: string, args?: unknown) => ({
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName,
    args,
  });

  test("read with a path arg → 'reading <basename>…'", () => {
    expect(deriveActivity(toolStart("read", { path: "src/helpers/deep/util.ts" }))).toBe("reading util.ts…");
  });

  test("edit and write map to editing/writing with a short target", () => {
    expect(deriveActivity(toolStart("edit", { path: "core.ts" }))).toBe("editing core.ts…");
    expect(deriveActivity(toolStart("write", { path: "/tmp/new-file.ts" }))).toBe("writing new-file.ts…");
  });

  test("bash/powershell → bare 'running…' (command text never leaks)", () => {
    expect(deriveActivity(toolStart("bash", { command: "bun run test --ci" }))).toBe("running…");
  });

  test("search-family tools → 'searching…'", () => {
    for (const tool of ["grep", "find", "ls"]) {
      expect(deriveActivity(toolStart(tool, { pattern: "x", path: "/y" }))).toBe("searching…");
    }
  });

  test("delegate → 'delegating…'", () => {
    expect(deriveActivity(toolStart("delegate"))).toBe("delegating…");
  });

  test("unknown tool → 'using <name>…'", () => {
    expect(deriveActivity(toolStart("sqlite_query"))).toBe("using sqlite_query…");
  });

  test("toolcall_start inside message_update maps like a tool start", () => {
    expect(
      deriveActivity({
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_start", toolName: "read", contentIndex: 0, id: "t1" },
      }),
    ).toBe("reading…");
  });

  test("text_delta → constant 'responding…', raw delta never surfaces", () => {
    const event = {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "some very long partial jsonl {text}" },
    };
    const label = deriveActivity(event);
    expect(label).toBe("responding…");
    expect(label).not.toContain("jsonl");
  });

  test("thinking_delta → constant 'thinking…'", () => {
    expect(
      deriveActivity({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" } }),
    ).toBe("thinking…");
  });

  test("labels stay within MAX_ACTIVITY_LEN", () => {
    const label = deriveActivity(toolStart("read", { path: "a-very-long-directory-name-that-keeps-going/and-a-file.ts" }));
    expect(label!.length).toBeLessThanOrEqual(MAX_ACTIVITY_LEN);
  });

  test("other events → undefined (caller keeps the previous label)", () => {
    expect(deriveActivity({ type: "agent_start" })).toBeUndefined();
    expect(deriveActivity({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0 } })).toBeUndefined();
    expect(deriveActivity({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", result: {}, isError: false })).toBeUndefined();
  });
});

// ------------------------------------------------------------------ applyLiveUsage (live usage fidelity)

describe("applyLiveUsage (message_update cumulative usage → live view)", () => {
  const msgUpdate = (usage: unknown) => ({ type: "message_update", usage });

  test("mid-turn cumulative input appears in the live view before any message_end", () => {
    const base = emptyUsage();
    const live = applyLiveUsage(base, msgUpdate({ input: 14556, output: 982, cacheRead: 27840, totalTokens: 43378 }));
    expect(live.input).toBe(14556);
    expect(live.output).toBe(982);
    expect(live.cacheRead).toBe(27840);
    expect(live.contextTokens).toBe(43378);
  });

  test("cumulative reports are a floor: smaller later reports never clobber larger ones", () => {
    let live = emptyUsage();
    live = applyLiveUsage(live, msgUpdate({ input: 10000, output: 500 }));
    live = applyLiveUsage(live, msgUpdate({ input: 20, output: 900 }));
    expect(live.input).toBe(10000);
    expect(live.output).toBe(900);
  });

  test("cost folds from the nested cost.total", () => {
    const live = applyLiveUsage(emptyUsage(), msgUpdate({ input: 10, cost: { total: 0.5 } }));
    expect(live.cost).toBeCloseTo(0.5);
  });

  test("turns are never touched by live reports (message_end counts turns, not this)", () => {
    const base = emptyUsage();
    base.turns = 3;
    expect(applyLiveUsage(base, msgUpdate({ input: 1 })).turns).toBe(3);
  });

  test("non-message_update events and usage-less updates return the input unchanged", () => {
    const base = emptyUsage();
    expect(applyLiveUsage(base, { type: "message_end" })).toBe(base);
    expect(applyLiveUsage(base, msgUpdate(undefined))).toBe(base);
    expect(applyLiveUsage(base, msgUpdate("not an object"))).toBe(base);
  });
});

// ------------------------------------------------------------------ T89: timeout rendering (deferral pkg P2)

describe("T89 — renderRunLine renders a timed-out run (deferral pkg P2)", () => {
  test("an aborted run with abortReason 'timeout' renders 'aborted (timeout)' (panel + reconstruction path)", () => {
    const line = renderDelegationStatus(
      [{ id: "d-2", agent: "architect", state: "aborted", abortReason: "timeout", startedAt: NOW - 60_000 }],
      NOW,
    );
    expect(line).toBe("d-2 architect — aborted (timeout)");
  });

  test("a user-aborted run renders plain 'aborted'", () => {
    const line = renderDelegationStatus([{ id: "d-3", agent: "beta", state: "aborted", startedAt: NOW }], NOW);
    expect(line).toBe("d-3 beta — aborted");
  });
});

// ------------------------------------------------------------------ T115: renderRunLine lost branch (pkg P2)

describe("T115 — renderRunLine renders a lost run (pkg P2)", () => {
  test("an aborted run with abortReason 'lost' renders 'aborted (lost)' (panel + reconstruction path)", () => {
    const line = renderDelegationStatus(
      [{ id: "d-2", agent: "architect", state: "aborted", abortReason: "lost", startedAt: NOW - 60_000 }],
      NOW,
    );
    expect(line).toBe("d-2 architect — aborted (lost)");
  });

  test("a user-aborted run still renders plain 'aborted'", () => {
    const line = renderDelegationStatus([{ id: "d-3", agent: "beta", state: "aborted", startedAt: NOW }], NOW);
    expect(line).toBe("d-3 beta — aborted");
  });
});

// ------------------------------------------------------------------ T105: RR5 accounting pin (deferral pkg P4)

describe("T105 — a timed-out run's log classifies lost (RR5 pin, deferral pkg P4)", () => {
  test("header + stream lines, no exit line, pid dead → lost — timeout behaves exactly like abort for accounting", () => {
    const file: LogRunFile = {
      id: "d-7",
      lines: [
        JSON.stringify({
          type: "run", runId: "d-7", agent: "architect", persona: "architect", task: "do the thing",
          argv: ["-p"], cwd: "/p", pid: 4242, startedAt: 1000,
        }),
        assistantEnd("partial answer before the kill"),
        '{"type":"stderr","text":"SIGTERM received"}',
        // NO exit line — abortRun (and therefore the timeout expiry) never writes one (RR5)
      ],
    };
    const summaries = classifyFromLogDir([file], () => false);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.state).toBe("lost"); // the documented consequence — not "fixed", pinned
    expect(summaries[0]!.agent).toBe("architect");
    expect(summaries[0]!.task).toBe("do the thing");
  });
});

// ------------------------------------------------------------------ T117: stale classification with M2 precedence (pkg P3)

describe("T117 — stale classification with M2 precedence (RR4, pkg P3)", () => {
  const header = (overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({ type: "run", runId: "d-1", agent: "architect", task: "t", pid: 4242, startedAt: 1000, ...overrides });
  const opts = { now: 700_000 }; // default stale threshold: 600_000 (RUN_WATCHDOG_MS)

  test("header-only log, dead pid, mtime older than the threshold → stale", () => {
    const summaries = classifyFromLogDir([{ id: "d-1", lines: [header()], mtimeMs: 0 }], () => false, opts);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.state).toBe("stale");
    expect(summaries[0]!.agent).toBe("architect");
    expect(summaries[0]!.task).toBe("t");
  });

  test("live pid + old mtime → running, NEVER stale (M2: the tee writes only header+tail, so mtime ≈ spawn time)", () => {
    const summaries = classifyFromLogDir([{ id: "d-1", lines: [header()], mtimeMs: 0 }], () => true, opts);
    expect(summaries[0]!.state).toBe("running");
  });

  test("pid-dead + mtime within the threshold → lost (existing behavior pinned)", () => {
    const summaries = classifyFromLogDir([{ id: "d-1", lines: [header()], mtimeMs: 100_000 }], () => false, opts);
    expect(summaries[0]!.state).toBe("lost");
  });

  test("an exit line + old mtime → completed, never stale (terminal lines take precedence)", () => {
    const lines = [header(), JSON.stringify({ type: "exit", exitCode: 0, endedAt: 2000 })];
    const summaries = classifyFromLogDir([{ id: "d-1", lines, mtimeMs: 0 }], () => false, opts);
    expect(summaries[0]!.state).toBe("completed");
  });

  test("a caller without mtimes or without now is never stale (backward compat with rows 14–17)", () => {
    expect(classifyFromLogDir([{ id: "d-1", lines: [header()] }], () => false, opts)[0]!.state).toBe("lost");
    expect(classifyFromLogDir([{ id: "d-1", lines: [header()], mtimeMs: 0 }], () => false)[0]!.state).toBe("lost");
  });

  test("a custom threshold is honored", () => {
    const summaries = classifyFromLogDir([{ id: "d-1", lines: [header()], mtimeMs: 0 }], () => false, {
      now: 700_000,
      staleThresholdMs: 800_000,
    });
    expect(summaries[0]!.state).toBe("lost"); // 700_000 < 800_000 — not stale yet
  });
});

describe("deriveActivity target hygiene (R9)", () => {
  const readEvent = (args: unknown): ChildEvent =>
    ({ type: "tool_execution_start", toolName: "read", args }) as unknown as ChildEvent;

  test("keeps path-like targets", () => {
    expect(deriveActivity(readEvent({ path: "/a/b/c.md" }))).toBe("reading c.md…");
    expect(deriveActivity(readEvent({ path: "./src/util.ts" }))).toBe("reading util.ts…");
    expect(deriveActivity(readEvent({ path: "README.md" }))).toBe("reading README.md…");
  });

  test("drops non-path words — a bare word must never become the label", () => {
    expect(deriveActivity(readEvent({ path: "them" }))).toBe("reading…");
    expect(deriveActivity(readEvent({ path: "the settings" }))).toBe("reading…");
    expect(deriveActivity(readEvent({ path: "  " }))).toBe("reading…");
  });
});

// ------------------------------------------------------------------ P1: conditional session segment on panel lines

describe("P1-A2 — session segment on delegation panel lines (DelegationStatusRun.sessionId)", () => {
  const run: DelegationStatusRun = {
    id: "d-1",
    agent: "architect",
    state: "running",
    startedAt: NOW - 3000,
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
  };

  test("run with sessionId renders a trailing `session <id>` segment", () => {
    expect(renderDelegationStatus([{ ...run, sessionId: "sess-1" }], NOW)).toBe(
      "d-1 architect — 3s — ↑10 ↓2 — session sess-1",
    );
  });

  test("run without sessionId is byte-identical to today", () => {
    expect(renderDelegationStatus([run], NOW)).toBe("d-1 architect — 3s — ↑10 ↓2");
  });
});

// ------------------------------------------------------------------ P2: live peek helpers

describe("P2 — peek helpers (preview cap, line clamp, preview filter)", () => {
  test("PEEK_PREVIEW_MAX_CHARS is 3000 (within the 2000–4000 range)", () => {
    expect(PEEK_PREVIEW_MAX_CHARS).toBe(3000);
    expect(PEEK_PREVIEW_MAX_CHARS).toBeGreaterThanOrEqual(2000);
    expect(PEEK_PREVIEW_MAX_CHARS).toBeLessThanOrEqual(4000);
  });

  test("clampPeekLines mirrors clampLogTailBytes: default 20, round, clamp 1–100", () => {
    expect(DEFAULT_PEEK_LINES).toBe(20);
    expect(MIN_PEEK_LINES).toBe(1);
    expect(MAX_PEEK_LINES).toBe(100);
    expect(clampPeekLines(undefined)).toBe(20);
    expect(clampPeekLines(Number.NaN)).toBe(20);
    expect(clampPeekLines(Number.POSITIVE_INFINITY)).toBe(20);
    expect(clampPeekLines(5)).toBe(5);
    expect(clampPeekLines(2.6)).toBe(3);
    expect(clampPeekLines(0)).toBe(1);
    expect(clampPeekLines(-40)).toBe(1);
    expect(clampPeekLines(1000)).toBe(100);
  });

  test("tailLines returns the last N lines; short text verbatim; trailing newline ignored", () => {
    expect(tailLines("a\nb\nc\nd", 2)).toBe("c\nd");
    expect(tailLines("only", 20)).toBe("only");
    expect(tailLines("a\nb\n", 2)).toBe("a\nb");
    expect(tailLines("", 20)).toBe("");
  });

  test("previewTextFromEvent: text_delta yields its delta verbatim", () => {
    expect(
      previewTextFromEvent({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial " },
      }),
    ).toBe("partial ");
  });

  test("previewTextFromEvent: thinking/toolcall deltas and bare updates never contribute", () => {
    expect(
      previewTextFromEvent({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" },
      }),
    ).toBeUndefined();
    expect(
      previewTextFromEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0 } }),
    ).toBeUndefined();
    expect(previewTextFromEvent({ type: "message_update" })).toBeUndefined();
    expect(previewTextFromEvent({ type: "tool_execution_start", toolName: "bash" })).toBeUndefined();
  });

  test("previewTextFromEvent: message_end assistant text matches extractAnswer's filter, newline-terminated", () => {
    const event = parse(assistantEnd("final answer"));
    expect(extractAnswer([event], 0)).toEqual({ kind: "text", text: "final answer" });
    expect(previewTextFromEvent(event)).toBe("final answer\n");
  });

  test("previewTextFromEvent: non-assistant ends, tool-only and empty text yield nothing", () => {
    const userEnd = parse(
      JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
    );
    expect(previewTextFromEvent(userEnd)).toBeUndefined();
    const toolOnly = parse(
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolcall", id: "t1" }] } }),
    );
    expect(previewTextFromEvent(toolOnly)).toBeUndefined();
    expect(previewTextFromEvent(parse(assistantEnd("")))).toBeUndefined();
    expect(previewTextFromEvent(parse('{"type":"session","version":3,"id":"s"}'))).toBeUndefined();
  });
});
