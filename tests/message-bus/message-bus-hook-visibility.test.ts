import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePi, type FakePiSentMessage } from "../helpers/fake-pi.ts";
import { fire } from "../router-fallback/helpers.ts";
import makeExtension, {
	MESSAGE_BUS_CUSTOM_TYPE,
	MESSAGE_BUS_START_ENTRY_TYPE,
	createSqliteStore,
	type BusStore,
} from "../../extensions/message-bus/index.ts";
import type { BusMessage } from "../../extensions/message-bus/message-bus-core.ts";

// A1 hook-visibility: hook-path delivery must be agent-visible BEFORE the
// cursor passes it. runCheck advances the cursor in-DB synchronously and only
// then posts the card as an async followUp — under rapid back-to-back turns
// the followUp lands late, so a same-turn `check` reports `no new messages`
// at the advanced cursor with the mail in neither tool result nor transcript.

const msg = (over: Partial<BusMessage> & { id: number }): BusMessage => ({
	senderSession: "s-other",
	senderProject: "p1",
	targetSession: "s-me",
	targetProject: null,
	content: "hello",
	timestamp: "2026-09-05T00:00:00.000Z",
	...over,
});

const ctx = (over: Record<string, unknown> = {}) => ({
	sessionManager: { getSessionId: () => "s-me" },
	cwd: "/tmp/proj",
	hasUI: true,
	isIdle: () => true,
	ui: { notify: () => {} },
	...over,
});

/** Fake pi whose followUp cards are ACCEPTED synchronously but FLUSHED only on
 * demand — the live ~2min followUp delay. The shared `order` log records
 * card-accept vs cursor-write so the test pins which passed first. */
function deferredPi() {
	const pi = createFakePi();
	const order: string[] = [];
	const queued: FakePiSentMessage[] = [];
	let rejectCards = false;
	let onlyTurnCards = false; // lets a turn-less card through while turn cards fail
	const inner = pi.sendMessage.bind(pi);
	pi.sendMessage = (message, options) => {
		if (message.customType === MESSAGE_BUS_CUSTOM_TYPE && options?.deliverAs === "followUp" && !(onlyTurnCards && !options.triggerTurn)) {
			if (rejectCards) throw new Error("followUp queue full (injected)");
			order.push("card-accepted");
			queued.push({ message, options });
			return;
		}
		inner(message, options);
	};
	const flush = (): void => {
		for (const q of queued.splice(0)) pi.sent.push(q);
	};
	return {
		pi,
		order,
		queued,
		flush,
		setRejectCards: (value: boolean): void => {
			rejectCards = value;
		},
		rejectTurnCardsOnly: (): void => {
			rejectCards = true;
			onlyTurnCards = true;
		},
	};
}

interface TrackingStore extends BusStore {
	cursor: number;
}

/** Fake store with the peek seam + a cursor-write spy on the shared order log. */
function trackingStore(order: string[], inbox: BusMessage[], drops: { directs: number; broadcasts: number } = { directs: 0, broadcasts: 0 }): TrackingStore {
	let cursor = 0;
	const api: TrackingStore = {
		get cursor() {
			return cursor;
		},
		send(args) {
			return 100;
		},
		getMessage(id) {
			return inbox.find((m) => m.id === id) ?? null;
		},
		listForSession() {
			return [...inbox];
		},
		getCursor() {
			return cursor;
		},
		peekForSession() {
			const fresh = inbox.filter((m) => m.id > cursor);
			return { messages: fresh, cursor: fresh.length > 0 ? fresh[fresh.length - 1]!.id : cursor };
		},
		deliverForSession() {
			const fresh = inbox.filter((m) => m.id > cursor);
			cursor = fresh.length > 0 ? fresh[fresh.length - 1]!.id : cursor;
			order.push("cursor-write");
			return { messages: fresh, cursor };
		},
		peekDirectForSession() {
			const fresh = inbox.filter((m) => m.id > cursor && m.targetSession !== null);
			const maxId = inbox.length > 0 ? Math.max(...inbox.map((m) => m.id)) : cursor;
			return { messages: fresh, cursor: Math.max(cursor, maxId), droppedDirects: drops.directs, droppedBroadcasts: drops.broadcasts };
		},
		deliverDirectForSession() {
			const fresh = inbox.filter((m) => m.id > cursor && m.targetSession !== null);
			const maxId = inbox.length > 0 ? Math.max(...inbox.map((m) => m.id)) : cursor;
			cursor = Math.max(cursor, maxId);
			order.push("cursor-write");
			return { messages: fresh, cursor, droppedDirects: drops.directs, droppedBroadcasts: drops.broadcasts };
		},
	};
	return api;
}

describe("A1 hook-visibility (agent-visible before the cursor passes it)", () => {
	test("hook-path delivery is agent-visible before the cursor passes it", async () => {
		const { pi, order, queued, flush } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, ctx({ hasUI: false }));
		// The hook resolved with the card accepted but NOT yet flushed — and
		// the cursor must still have been behind it at accept time.
		expect(queued.length).toBe(1);
		expect(order).toEqual(["card-accepted", "cursor-write"]);
		flush();
		expect(pi.sent.length).toBe(1);
		expect(String(pi.sent[0]!.message.content)).toContain("private one");
	});

	test("headless session_start carries the same guarantee", async () => {
		const { pi, order, queued, flush } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		// No confirm surface (headless): mail must surface to the agent, card
		// accepted before the cursor passes it.
		await fire(pi, "session_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(1);
		expect(order).toEqual(["card-accepted", "cursor-write"]);
		flush();
		expect(pi.sent.length).toBe(1);
	});

	test("a rejected card holds the cursor so the next turn redelivers (hook-path at-least-once)", async () => {
		const { pi, order, queued, setRejectCards } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		setRejectCards(true);
		await fire(pi, "turn_start", {}, ctx({ hasUI: false })); // fail-open: must not throw
		expect(queued.length).toBe(0);
		expect(order).toEqual([]); // cursor held — mail stays queued
		setRejectCards(false);
		await fire(pi, "turn_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(1);
		expect(order).toEqual(["card-accepted", "cursor-write"]);
	});

	test("sqlite peek reads the deliver selection without writing the cursor", () => {
		const dir = mkdtempSync(join(tmpdir(), "mbus-"));
		const path = join(dir, "ai-badger.db");
		writeFileSync(path, "");
		const store = createSqliteStore(path, () => 1_700_000_000_000);
		store.send({ senderSession: "s-a", senderProject: "p1", content: "private one", targetSession: "s-me", targetProject: null });
		const peeked = store.peekForSession!("s-me", "p1");
		expect(peeked.messages.map((m) => m.content)).toEqual(["private one"]);
		expect(store.getCursor("s-me")).toBe(0); // no write happened
		const delivered = store.deliverForSession("s-me", "p1");
		expect(delivered.messages.map((m) => m.id)).toEqual(peeked.messages.map((m) => m.id));
		expect(store.getCursor("s-me")).toBeGreaterThan(0);
		rmSync(dir, { recursive: true, force: true });
	});

	test("startup rejects the turn-starting card but retries once without a turn", async () => {
		const { pi, order, queued, setRejectCards, rejectTurnCardsOnly } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		rejectTurnCardsOnly();
		await fire(pi, "session_start", {}, ctx({ hasUI: false })); // headless ctx; fail-open: must not throw
		expect(queued.length).toBe(0); // the followUp card was rejected
		// ...and the batch is not lost: the retry appends it without a turn.
		expect(pi.sent.length).toBe(1);
		expect(pi.sent[0]!.options).toEqual({ deliverAs: "followUp", triggerTurn: false });
		expect(order).toContain("cursor-write"); // consumed once, delivered once
		const delivered = pi.sent.length;
		setRejectCards(false);
		await fire(pi, "session_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(0); // nothing left to redeliver
		expect(pi.sent.length).toBe(delivered); // and no second card
		expect(store.cursor).toBe(5);
	});

	test("old store without peek keeps deliver-then-post order", async () => {
		const { pi, order, queued } = deferredPi();
		const inbox = [msg({ id: 5, content: "private one" })];
		let cursor = 0;
		const oldStore = {
			send: () => 100,
			getMessage: (id: number) => inbox.find((m) => m.id === id) ?? null,
			listForSession: () => [...inbox],
			getCursor: () => cursor,
			deliverForSession: () => {
				const fresh = inbox.filter((m) => m.id > cursor);
				cursor = fresh.length > 0 ? fresh[fresh.length - 1]!.id : cursor;
				order.push("cursor-write");
				return { messages: fresh, cursor };
			},
		};
		makeExtension(pi as never, { store: oldStore as unknown as BusStore, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(1);
		expect(order).toEqual(["cursor-write", "card-accepted"]);
	});

	test("startup act settles the cursor so the next start stays silent", async () => {
		const { pi, order, queued, flush } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		const confirmCtx = { ...ctx(), ui: { notify: () => {}, select: async () => "act on it" } };
		await fire(pi, "session_start", {}, confirmCtx);
		expect(queued.length).toBe(1);
		// Consume-then-ask in the gate path: the cursor moves BEFORE the dialog, so the
		// adapter's timer cannot gate the same rows a second time (S1).
		expect(order).toEqual(["cursor-write", "card-accepted"]);
		expect(store.cursor).toBe(5);
		flush();
		expect(pi.sent.length).toBe(1);
		await fire(pi, "session_start", {}, confirmCtx);
		expect(queued.length).toBe(0); // nothing new posted
		expect(pi.sent.length).toBe(1);
		expect(store.cursor).toBe(5);
	});

	test("startup discard advances the cursor with no agent card", async () => {
		const { pi, order, queued } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		const confirmCtx = { ...ctx(), ui: { notify: () => {}, select: async () => "discard it" } };
		await fire(pi, "session_start", {}, confirmCtx);
		expect(queued.length).toBe(0);
		expect(pi.sent.length).toBe(0);
		expect(store.cursor).toBe(5); // marked read per contract
		await fire(pi, "session_start", {}, confirmCtx);
		expect(queued.length).toBe(0);
		expect(pi.sent.length).toBe(0);
		expect(store.cursor).toBe(5);
	});

	test("turn_start with empty preview posts no card", async () => {
		const { pi, order, queued } = deferredPi();
		const store = trackingStore(order, []);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(0);
		expect(pi.sent.length).toBe(0);
		expect(order).not.toContain("card-accepted");
	});

	test("broadcasts-only startup settles the cursor past swept mail", async () => {
		const { pi, order, queued } = deferredPi();
		const store = trackingStore(order, [msg({ id: 6, targetSession: null, targetProject: null, content: "machine noise" })], { directs: 0, broadcasts: 1 });
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "session_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(0); // user-only entry, never an agent card
		expect(pi.sent.length).toBe(0);
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE).length).toBe(1);
		expect(store.cursor).toBe(6); // swept past — second start stays silent
		await fire(pi, "session_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(0);
		expect(pi.sent.length).toBe(0);
		expect(store.cursor).toBe(6);
	});

	test("empty startup settles the cursor without a card", async () => {
		const { pi, order, queued } = deferredPi();
		// Foreign mail only: the real store filters directs by session, so the
		// peek is empty for us while MAX(id) still advances past it.
		const store = trackingStore(order, [msg({ id: 9, targetSession: null, targetProject: "p-other" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "session_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(0);
		expect(pi.sent.length).toBe(0);
		expect(store.cursor).toBe(9);
		await fire(pi, "session_start", {}, ctx({ hasUI: false }));
		expect(queued.length).toBe(0);
		expect(pi.sent.length).toBe(0);
		expect(store.cursor).toBe(9);
	});
});

// T14 — a UI session is told what waits; it is never handed the mail (ADR 2026-12-08).
describe("T14 turn_start in a user session announces, never injects", () => {
	const gateCtx = () => ({ ...ctx(), ui: { notify: () => {}, select: async () => "queue it" } });

	test("pending mail appends one user-only entry and leaves the cursor alone", async () => {
		const { pi, order, queued } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, gateCtx());

		const entries = pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE);
		expect(entries.length).toBe(1);
		expect(String((entries[0]!.data as { text: string }).text)).toContain("1 waiting");
		expect(queued.length).toBe(0); // nothing entered the agent's context
		expect(pi.sent.length).toBe(0);
		expect(order).not.toContain("cursor-write"); // delivery stays with the gate
		expect(store.cursor).toBe(0);
	});

	test("the same pending mail is announced once, not once per turn", async () => {
		const { pi, order } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, gateCtx());
		await fire(pi, "turn_start", {}, gateCtx());
		await fire(pi, "turn_start", {}, gateCtx());
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE).length).toBe(1);
	});

	test("a newer message is announced again", async () => {
		const order: string[] = [];
		const { pi } = deferredPi();
		const inbox = [msg({ id: 5, content: "private one" })];
		const store = trackingStore(order, inbox);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, gateCtx());
		inbox.push(msg({ id: 6, content: "private two" }));
		await fire(pi, "turn_start", {}, gateCtx());
		const entries = pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE);
		expect(entries.length).toBe(2);
		expect(String((entries[1]!.data as { text: string }).text)).toContain("2 waiting");
	});

	test("a UI session without a select sink announces, never injects (S2)", async () => {
		const { pi, order, queued } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, ctx()); // hasUI: true, ui.notify only — no select
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE).length).toBe(1);
		expect(queued.length).toBe(0);
		expect(order).not.toContain("cursor-write");
	});

	test("the headless hook keeps its passive routing: followUp, no triggerTurn", async () => {
		const { pi, queued, flush } = deferredPi();
		const store = trackingStore([], [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, ctx({ hasUI: false }));
		expect(queued).toHaveLength(1);
		expect(queued[0]!.options).toEqual({ deliverAs: "followUp", triggerTurn: false }); // no new agent work
		flush();
	});

	test("a failed reminder stays eligible for the next turn and announces once it lands", async () => {
		const { pi, order } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "private one" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		let failures = 1;
		const inner = pi.appendEntry.bind(pi);
		pi.appendEntry = (customType, data) => {
			if (customType === MESSAGE_BUS_START_ENTRY_TYPE && failures > 0) {
				failures -= 1;
				throw new Error("session write failed");
			}
			inner(customType, data);
		};
		await fire(pi, "turn_start", {}, gateCtx()); // appendEntry throws: nothing recorded
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE)).toHaveLength(0);
		await fire(pi, "turn_start", {}, gateCtx()); // retried, not suppressed by the dedupe
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE)).toHaveLength(1);
	});

	test("acks are not counted as waiting", async () => {
		const { pi, order } = deferredPi();
		const store = trackingStore(order, [msg({ id: 5, content: "ack: #4 — terminal, no reply expected" })]);
		makeExtension(pi as never, { store, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, gateCtx());
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE).length).toBe(0);
	});
});

// The label list is mirrored across two packages (each extension installs its own), so a
// test — not a comment — is what keeps the two copies equal.
describe("gate labels stay one vocabulary", () => {
	test("the extension's labels and the adapter's are the same three, in order", async () => {
		const extension = await import("../../extensions/message-bus/message-bus-core.ts");
		const adapter = await import("../../features/pi/adjustments/adapter/bus-prefilter.ts");
		expect(extension.GATE_LABELS).toEqual(adapter.GATE_LABELS);
		expect(extension.gateChoices()).toEqual(adapter.gateChoices());
		expect(extension.MAIL_GATE_TIMEOUT_MS).toBe(adapter.MAIL_GATE_TIMEOUT_MS);
	});

	test("the ack marker is a third copy — the same prefix and the same verdict", async () => {
		const extension = await import("../../extensions/message-bus/message-bus-core.ts");
		const adapter = await import("../../features/pi/adjustments/adapter/bus-prefilter.ts");
		expect(extension.ACK_PREFIX).toBe(adapter.ACK_PREFIX);
		for (const body of ["ack: #1 — terminal", "  ACK: #2 — done", "ack #3", "a body that says ack: later", ""]) {
			expect(extension.isAck(body)).toBe(adapter.isAckContent(body));
		}
	});
});
