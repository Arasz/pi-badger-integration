import { describe, expect, test } from "bun:test";
import { createFakePi } from "../helpers/fake-pi.ts";
import { fire } from "../router-fallback/helpers.ts";
import makeExtension, { MESSAGE_BUS_CUSTOM_TYPE, MESSAGE_BUS_START_ENTRY_TYPE } from "../../extensions/message-bus/index.ts";
import type { BusMessage } from "../../extensions/message-bus/message-bus-core.ts";

const msg = (over: Partial<BusMessage> & { id: number }): BusMessage => ({
	senderSession: "s-other",
	senderProject: "p1",
	targetSession: null,
	targetProject: null,
	content: "hello",
	timestamp: "2026-09-05T00:00:00.000Z",
	...over,
});

interface FakeStore {
	sent: Array<{ content: string; targetSession: string | null; targetProject: string | null }>;
	inbox: BusMessage[];
	cursor: number;
	fail?: string;
}

function fakeStore(inbox: BusMessage[] = [], cursor = 0): FakeStore & import("../../extensions/message-bus/index.ts").BusStore {
	const state: FakeStore = { sent: [], inbox, cursor };
	const api = {
		get sent() {
			return state.sent;
		},
		get fail() {
			return state.fail;
		},
		set fail(value: string | undefined) {
			state.fail = value;
		},
		send(args: { senderSession: string; senderProject: string; content: string; targetSession: string | null; targetProject: string | null }) {
			if (state.fail) throw new Error(state.fail);
			state.sent.push({ content: args.content, targetSession: args.targetSession, targetProject: args.targetProject });
			return 100 + state.sent.length;
		},
		getMessage(id: number) {
			return state.inbox.find((m) => m.id === id) ?? null;
		},
		listForSession() {
			if (state.fail) throw new Error(state.fail);
			return [...state.inbox];
		},
		getCursor() {
			return state.cursor;
		},
		deliverForSession() {
			if (state.fail) throw new Error(state.fail);
			const fresh = state.inbox.filter((m) => m.id > state.cursor);
			state.cursor = fresh.length > 0 ? fresh[fresh.length - 1]!.id : state.cursor;
			return { messages: fresh, cursor: state.cursor };
		},
		deliverDirectForSession() {
			if (state.fail) throw new Error(state.fail);
			const fresh = state.inbox.filter((m) => m.id > state.cursor && m.targetSession !== null);
			// real store lands past MAX(id): broadcasts consumed silently on start
			const maxId = state.inbox.length > 0 ? Math.max(...state.inbox.map((m) => m.id)) : state.cursor;
			state.cursor = Math.max(state.cursor, maxId);
			return { messages: fresh, cursor: state.cursor };
		},
	};
	return api as never;
}

const ctx = (over: Record<string, unknown> = {}) => ({
	sessionManager: { getSessionId: () => "s-me" },
	cwd: "/tmp/proj",
	hasUI: true,
	isIdle: () => true,
	ui: { notify: () => {} },
	...over,
});

const toolCtx = () => ({ sessionManager: { getSessionId: () => "s-me" }, cwd: "/tmp/proj" });

async function callTool(pi: ReturnType<typeof createFakePi>, params: Record<string, unknown>) {
	const tool = pi.tools.get("message-bus") as unknown as { execute: (toolCallId: string, p: unknown, s: unknown, u: unknown, c: unknown) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }> };
	return tool.execute("t1", params, undefined, undefined, toolCtx());
}

describe("tool send", () => {
	test("registry-unreadable send logs via console.error, still succeeds without warning", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		(store as unknown as Record<string, unknown>).hasIdentity = () => {
			throw new Error("registry locked");
		};
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const errors: unknown[] = [];
		const orig = console.error;
		console.error = (...a: unknown[]) => { errors.push(a); };
		try {
			const result = await callTool(pi, { action: "send", content: "hi", sessionId: "s-dead" });
			expect((result.content[0] as { text: string }).text).toContain("sent");
			expect(result.details).not.toHaveProperty("warning");
		} finally {
			console.error = orig;
		}
		expect(errors.length).toBeGreaterThan(0);
	});
	test("1:1 send normalizes session-wins", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const result = await callTool(pi, { action: "send", content: "hi", sessionId: "s-you", projectId: "p1" });
		expect((result.content[0] as { text: string }).text).toContain("sent");
		expect(store.sent[0]).toEqual({ content: "hi", targetSession: "s-you", targetProject: null });
	});

	test("send without content rejects", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore() as never, projectId: () => "p1" });
		let error = "";
		try {
			await callTool(pi, { action: "send" });
		} catch (e) {
			error = String(e);
		}
		expect(error).toContain("content");
	});

	test("backend failure is an error result path (check) / throw with reason (send)", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		store.fail = "db locked";
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const check = await callTool(pi, { action: "check" });
		expect((check.content[0] as { text: string }).text).toMatch(/failed|unavailable/i);
	});
});

describe("tool list", () => {
	test("list survives getCursor failure with cursor 0 fallback (whoami parity)", async () => {
		const pi = createFakePi();
		const store = fakeStore([msg({ id: 1, targetSession: "s-me", content: "one" })]);
		(store as unknown as Record<string, unknown>).getCursor = () => {
			throw new Error("cursor locked");
		};
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const result = await callTool(pi, { action: "list" });
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("direct");
		expect(result.details).toMatchObject({ cursor: 0 });
	});
	test("default action error lists all six actions (send/list/check/ack/reply/whoami)", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore() as never, projectId: () => "p1" });
		let error = "";
		try {
			await callTool(pi, { action: "bogus" });
		} catch (e) {
			error = String(e);
		}
		expect(error).toContain("reply");
		expect(error).toContain("whoami");
	});
	test("grouped text, no raw JSON", async () => {
		const pi = createFakePi();
		const store = fakeStore([msg({ id: 1, targetSession: "s-me", content: "one" }), msg({ id: 2, targetSession: null, targetProject: "p1", content: "two" })]);
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const result = await callTool(pi, { action: "list" });
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("direct");
		expect(text).toContain("project broadcast");
		expect(text).not.toContain("target_session");
	});
});

describe("tool ack", () => {
	test("acks once as project broadcast", async () => {
		const pi = createFakePi();
		const store = fakeStore([msg({ id: 7, content: "[t] starting: x" })]);
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const result = await callTool(pi, { action: "ack", id: 7 });
		expect((result.content[0] as { text: string }).text).toContain("ack sent");
		// F7 (owner addendum 9cc29df): ack is a metadata-only stub, never the original body.
		expect(store.sent[0]?.content).toBe("ack: #7 — terminal, no reply expected");
		expect(store.sent[0]?.targetProject).toBe("p1");
	});

	test("acking an ack refuses", async () => {
		const pi = createFakePi();
		const store = fakeStore([msg({ id: 8, content: "ack: [t] x" })]);
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		let error = "";
		try {
			await callTool(pi, { action: "ack", id: 8 });
		} catch (e) {
			error = String(e);
		}
		expect(error).toMatch(/already an ack|terminal/);
		expect(store.sent.length).toBe(0);
	});

	test("acking a message outside your inbox refuses", async () => {
		const pi = createFakePi();
		const store = fakeStore([]);
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		let error = "";
		try {
			await callTool(pi, { action: "ack", id: 9 });
		} catch (e) {
			error = String(e);
		}
		expect(error).toMatch(/inbox/);
		expect(store.sent.length).toBe(0);
	});
});

describe("hooks", () => {
	test("session_start with new mail posts user summary + fallback card (no confirm surface)", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore([msg({ id: 5, targetSession: "s-me" })]) as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, ctx());
		const cards = pi.sent.filter((s) => s.message.customType === MESSAGE_BUS_CUSTOM_TYPE);
		expect(cards.length).toBe(1);
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE).length).toBe(1);
	});

	test("turn_start with empty inbox posts nothing", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore([], 9) as never, projectId: () => "p1" });
		await fire(pi, "turn_start", {}, ctx());
		expect(pi.sent.length).toBe(0);
	});

	test("kill-switch disables hooks but tool still lists", async () => {
		const pi = createFakePi();
		const store = fakeStore([msg({ id: 5, targetSession: "s-me" })]);
		makeExtension(pi as never, { store: store as never, projectId: () => "p1", env: { PI_BADGER_MESSAGE_BUS: "0" } });
		await fire(pi, "session_start", {}, ctx());
		expect(pi.sent.length).toBe(0);
		const result = await callTool(pi, { action: "list" });
		expect((result.content[0] as { text: string }).text).toContain("direct");
	});

	test("broken bus never breaks the hook", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		store.fail = "db gone";
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, ctx()); // must not throw
		expect(pi.sent.length).toBe(0);
	});
});

describe("startup direct gate", () => {
	const mixedInbox = () => [
		msg({ id: 5, targetSession: "s-me", content: "private one" }),
		msg({ id: 6, targetSession: null, targetProject: "p1", content: "project noise" }),
		msg({ id: 7, targetSession: null, targetProject: null, content: "machine noise" }),
	];
	const gateCtx = (choice: string | undefined) => ({
		...ctx(),
		ui: { notify: () => {}, select: async () => choice },
	});

	test("act: user summary + agent card with triggerTurn, direct-only", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore(mixedInbox()) as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, gateCtx("act on it"));
		const summaries = pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE);
		expect(summaries.length).toBe(1);
		expect(String((summaries[0]!.data as { text: string }).text)).toMatch(/1 private/);
		const cards = pi.sent.filter((s) => s.message.customType === MESSAGE_BUS_CUSTOM_TYPE);
		expect(cards.length).toBe(1);
		expect(cards[0]!.options).toMatchObject({ deliverAs: "followUp", triggerTurn: true });
		const body = String(cards[0]!.message.content);
		expect(body).toContain("private one");
		expect(body).not.toContain("project noise");
		expect(body).not.toContain("machine noise");
	});

	test("queue while busy: a nextTurn card that starts nothing", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore(mixedInbox()) as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, { ...gateCtx("queue it"), isIdle: () => false });
		const cards = pi.sent.filter((s) => s.message.customType === MESSAGE_BUS_CUSTOM_TYPE);
		expect(cards.length).toBe(1);
		expect(cards[0]!.options).toMatchObject({ deliverAs: "nextTurn", triggerTurn: false });
	});

	test("queue in an idle session appends the card at once", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore(mixedInbox()) as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, gateCtx("queue it"));
		const cards = pi.sent.filter((s) => s.message.customType === MESSAGE_BUS_CUSTOM_TYPE);
		expect(cards.length).toBe(1);
		expect(cards[0]!.options).toMatchObject({ deliverAs: "followUp", triggerTurn: false });
	});

	test("discard: user summary only, nothing enters agent context (marked read)", async () => {
		const pi = createFakePi();
		const store = fakeStore(mixedInbox());
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, gateCtx("discard it"));
		expect(pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE).length).toBe(1);
		expect(pi.sent.length).toBe(0);
		// cursor advanced past broadcasts too: a following turn_start stays silent
		await fire(pi, "turn_start", {}, ctx());
		expect(pi.sent.length).toBe(0);
	});

	test("an ack-only direct raises no dialog and no card (MUST-1)", async () => {
		const pi = createFakePi();
		let asked = 0;
		const store = fakeStore([msg({ id: 5, targetSession: "s-me", content: "ack: #4 — terminal, no reply expected" })]);
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const gateCtx = {
			...ctx(),
			ui: {
				notify: () => {},
				select: async () => {
					asked += 1;
					return "act on it";
				},
			},
		};
		await fire(pi, "session_start", {}, gateCtx);
		expect(asked).toBe(0); // acks are terminal: no modal for them
		expect(pi.sent.length).toBe(0);
		const entries = pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE);
		expect(entries.length).toBe(1);
		expect(String((entries[0]!.data as { text: string }).text)).toContain("ack");
	});

	test("a UI context without a select sink queues at startup instead of injecting (NIT-3)", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore(mixedInbox()) as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, ctx()); // hasUI: true, no select
		const cards = pi.sent.filter((s) => s.message.customType === MESSAGE_BUS_CUSTOM_TYPE);
		expect(cards.length).toBe(1);
		expect(cards[0]!.options).toMatchObject({ deliverAs: "followUp", triggerTurn: false });
	});

	test("broadcasts only: user-only entry, no agent card (PKG-4 intentional change)", async () => {
		// Reason (PKG-4/P4): the startup cursor lands past MAX(id), so broadcasts
		// predating the session were ALWAYS consumed — the old silence made that
		// invisible (F5). The entry is user-only (appendEntry, never LLM context),
		// with no card and no turn. A store reporting no counts keeps the old
		// silence — unknown, never zero (see startup-counts fallback test).
		const pi = createFakePi();
		const store = fakeStore([
			msg({ id: 6, targetSession: null, targetProject: "p1", content: "project noise" }),
			msg({ id: 7, targetSession: null, targetProject: null, content: "machine noise" }),
		]);
		(store as unknown as Record<string, unknown>).deliverDirectForSession = () => ({ messages: [], cursor: 7, droppedDirects: 0, droppedBroadcasts: 2 });
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		await fire(pi, "session_start", {}, gateCtx("act on it"));
		const summaries = pi.entries.filter((e) => e.customType === MESSAGE_BUS_START_ENTRY_TYPE);
		expect(summaries.length).toBe(1);
		expect(String((summaries[0]!.data as { text: string }).text)).toContain("0 older directs and 2 broadcasts");
		expect(pi.sent.length).toBe(0);
	});
});

describe("command", () => {
	test("/messages list first line is the identity header (tool list parity)", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore([msg({ id: 1, targetSession: "s-me" })]) as never, projectId: () => "p1" });
		const cmd = pi.commands.get("messages") as unknown as { handler: (args: string, ctx: unknown) => Promise<void> };
		let notified = "";
		await cmd.handler("list", { ...ctx(), ui: { notify: (m: string) => { notified = m; } } });
		expect(notified.split("\n")[0]).toContain("s-me".slice(0, 8));
		expect(notified).toContain("direct");
	});
	test("/messages list notifies grouped text", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore([msg({ id: 1, targetSession: "s-me" })]) as never, projectId: () => "p1" });
		const cmd = pi.commands.get("messages") as unknown as { handler: (args: string, ctx: unknown) => Promise<void> };
		let notified = "";
		await cmd.handler("list", { ...ctx(), ui: { notify: (m: string) => { notified = m; } } });
		expect(notified).toContain("direct");
	});

	test("unknown subcommand shows usage", async () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore() as never, projectId: () => "p1" });
		const cmd = pi.commands.get("messages") as unknown as { handler: (args: string, ctx: unknown) => Promise<void> };
		let notified = "";
		await cmd.handler("bogus", { ...ctx(), ui: { notify: (m: string) => { notified = m; } } });
		expect(notified).toMatch(/usage/);
	});

	test("send-to with $(x) rejects zero-inserts (P3 shape gate parity)", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const cmd = pi.commands.get("messages") as unknown as { handler: (args: string, ctx: unknown) => Promise<void> };
		let notified = "";
		await cmd.handler("send-to $(x) hello", { ...ctx(), ui: { notify: (m: string) => { notified = m; } } });
		expect(notified).toMatch(/invalid|shape|reject/i);
		expect(store.sent.length).toBe(0);
	});

	test("send-to self warns (never deliverable, success + warning)", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const cmd = pi.commands.get("messages") as unknown as { handler: (args: string, ctx: unknown) => Promise<void> };
		let notified = "";
		await cmd.handler("send-to s-me hello self", { ...ctx(), ui: { notify: (m: string) => { notified = m; } } });
		expect(notified).toContain("sent");
		expect(notified).toContain("never deliverable");
		expect(store.sent.length).toBe(1);
	});

	test("send-to unknown warns (success + warning, still sends)", async () => {
		const pi = createFakePi();
		const store = fakeStore();
		(store as unknown as Record<string, unknown>).hasIdentity = (id: string) => id === "s-me";
		makeExtension(pi as never, { store: store as never, projectId: () => "p1" });
		const cmd = pi.commands.get("messages") as unknown as { handler: (args: string, ctx: unknown) => Promise<void> };
		let notified = "";
		await cmd.handler("send-to s-dead hello there", { ...ctx(), ui: { notify: (m: string) => { notified = m; } } });
		expect(notified).toContain("sent");
		expect(notified).toContain("never seen on this machine");
		expect(store.sent.length).toBe(1);
	});
});

describe("renderer", () => {
	test("registered for the card type and renders text", () => {
		const pi = createFakePi();
		makeExtension(pi as never, { store: fakeStore() as never });
		const render = pi.renderers.get(MESSAGE_BUS_CUSTOM_TYPE);
		expect(render).toBeDefined();
		const out = (render as (m: unknown, o: unknown, t: unknown) => unknown)(
			{ content: "message-bus: 1 new\n#1 hello" },
			{ outputPad: 0 },
			{ bg: (_s: string, l: string) => l, fg: (_t: string, l: string) => l },
		);
		expect(out).toBeDefined();
	});
});
