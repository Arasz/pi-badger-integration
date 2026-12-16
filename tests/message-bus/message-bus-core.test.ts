import { describe, expect, test } from "bun:test";
import {
	ACK_PREFIX,
	buildAckContent,
	composeDeliveryNotice,
	composeDirectStartNotice,
	filterDirect,
	formatList,
	gateChoices,
	decisionFromChoice,
	routeDecision,
	groupLastPerScope,
	isAck,
	normalizeSendTargets,
	scopeOf,
	type BusMessage,
} from "../../extensions/message-bus/message-bus-core.ts";

const msg = (over: Partial<BusMessage> & { id: number }): BusMessage => ({
	senderSession: "s-other",
	senderProject: "p1",
	targetSession: null,
	targetProject: null,
	content: "hello",
	timestamp: "2026-09-05T00:00:00.000Z",
	...over,
});

describe("scopeOf", () => {
	test("1:1 row is direct", () => {
		expect(scopeOf(msg({ id: 1, targetSession: "s-me", targetProject: "p1" }))).toBe("direct");
	});
	test("session-wins: session set means direct even with project set", () => {
		expect(scopeOf(msg({ id: 1, targetSession: "s-me", targetProject: "p1" }))).toBe("direct");
	});
	test("project row is project", () => {
		expect(scopeOf(msg({ id: 2, targetSession: null, targetProject: "p1" }))).toBe("project");
	});
	test("both-targets-NULL is broadcast", () => {
		expect(scopeOf(msg({ id: 3, targetSession: null, targetProject: null }))).toBe("broadcast");
	});
});

describe("normalizeSendTargets", () => {
	test("session wins over project", () => {
		expect(normalizeSendTargets("s1", "p1")).toEqual({ targetSession: "s1", targetProject: null });
	});
	test("project-only is project broadcast", () => {
		expect(normalizeSendTargets(undefined, "p1")).toEqual({ targetSession: null, targetProject: "p1" });
	});
	test("neither is machine broadcast", () => {
		expect(normalizeSendTargets(undefined, undefined)).toEqual({ targetSession: null, targetProject: null });
	});
	test("blank strings read as unset", () => {
		expect(normalizeSendTargets("  ", " ")).toEqual({ targetSession: null, targetProject: null });
	});
});

describe("ack discipline", () => {
	test("isAck matches ack: prefix case-insensitively", () => {
		expect(isAck("ack: [t] done")).toBe(true);
		expect(isAck("ACK: [t] done")).toBe(true);
		expect(isAck("  ack: x")).toBe(true);
		expect(isAck("acknowledged")).toBe(false);
		expect(isAck("done")).toBe(false);
	});
	test("buildAckContent returns a metadata-only stub, never the original body (F7 9cc29df overrides the old echo rule)", () => {
		expect(buildAckContent(msg({ id: 1, content: "[t] starting: x" }))).toBe("ack: #1 — terminal, no reply expected");
	});
	test("buildAckContent refuses an ack (no reply to ack)", () => {
		expect(buildAckContent(msg({ id: 2, content: "ack: [t] starting: x" }))).toBeUndefined();
	});
	test("F7 ack stub: request-shaped original yields a metadata-only stub, never the body (owner addendum 9cc29df)", () => {
		// F7 (owner addendum 9cc29df): ack #701 echoed the review request's
		// full text and sibling 01a08098 read the echoed second-person
		// imperative as a live request (#703). The ack must carry the id +
		// terminal marker and zero body bytes.
		const ack = buildAckContent(msg({ id: 701, content: "you authored commit abc — please reply with feedback on the proposal?" }))!;
		expect(ack).toContain("#701");
		expect(ack).toMatch(/terminal/);
		expect(ack).not.toMatch(/please/i);
		expect(ack).not.toMatch(/reply with/i);
		expect(ack).not.toContain("?");
		expect(ack).not.toContain("you authored");
	});
	test("buildAckContent stub is fixed-length, far under the wire cap (F7 9cc29df: no body bytes, so no cap needed)", () => {
		const ack = buildAckContent(msg({ id: 3, content: "x".repeat(5000) }))!;
		expect(ack).toBe("ack: #3 — terminal, no reply expected");
		expect(ack.length).toBeLessThanOrEqual(2048);
	});
});

describe("groupLastPerScope", () => {
	test("last 3 per scope, oldest-first within group", () => {
		const all = [
			msg({ id: 1, targetSession: "s-me" }),
			msg({ id: 2, targetSession: "s-me" }),
			msg({ id: 3, targetSession: "s-me" }),
			msg({ id: 4, targetSession: "s-me" }),
			msg({ id: 10, targetSession: null, targetProject: "p1" }),
			msg({ id: 20 }),
		];
		const g = groupLastPerScope(all, 3);
		expect(g.direct.map((m) => m.id)).toEqual([2, 3, 4]);
		expect(g.project.map((m) => m.id)).toEqual([10]);
		expect(g.broadcast.map((m) => m.id)).toEqual([20]);
	});
	test("empty input groups empty", () => {
		expect(groupLastPerScope([], 3)).toEqual({ direct: [], project: [], broadcast: [] });
	});
});

describe("formatList", () => {
	test("groups with headers, received marks, no raw JSON", () => {
		const all = [
			msg({ id: 1, targetSession: "s-me", content: "one" }),
			msg({ id: 2, targetSession: null, targetProject: "p1", content: "two" }),
			msg({ id: 3, content: "three" }),
		];
		const text = formatList(all, 0, 3);
		expect(text).toContain("direct");
		expect(text).toContain("project");
		expect(text).toContain("broadcast");
		expect(text).toContain("one");
		expect(text).not.toContain('"target_session"');
		expect(text).not.toContain('"content"');
		// cursor 0 → everything is new
		expect(text).toContain("●");
	});
	test("delivered rows marked received", () => {
		const all = [msg({ id: 1, targetSession: "s-me", content: "one" })];
		const text = formatList(all, 1, 3);
		expect(text).toContain("✓");
	});
	test("empty inbox states so", () => {
		expect(formatList([], 0, 3)).toMatch(/no messages/i);
	});
});

describe("composeDeliveryNotice", () => {
	test("names counts, empty states silent-shape", () => {
		const notice = composeDeliveryNotice([msg({ id: 1, targetSession: "s-me" }), msg({ id: 2 })]);
		expect(notice).toContain("1");
		const empty = composeDeliveryNotice([]);
		expect(empty).toBe("");
	});
});

describe("startup direct gate", () => {
	test("filterDirect keeps only 1:1 rows", () => {
		const all = [
			msg({ id: 1, targetSession: "s-me", content: "one" }),
			msg({ id: 2, targetSession: null, targetProject: "p1", content: "two" }),
			msg({ id: 3, content: "three" }),
		];
		expect(filterDirect(all).map((m) => m.id)).toEqual([1]);
	});
	test("composeDirectStartNotice names private count, skips broadcasts", () => {
		const notice = composeDirectStartNotice([
			msg({ id: 1, targetSession: "s-me", content: "one" }),
			msg({ id: 2, targetSession: null, targetProject: "p1", content: "two" }),
			msg({ id: 3, content: "three" }),
		]);
		expect(notice).toContain("1 private");
		expect(notice).toContain("one");
		expect(notice).not.toContain("two");
		expect(notice).not.toContain("three");
		expect(notice).toMatch(/broadcasts skipped/i);
	});
	test("composeDirectStartNotice empty states silent-shape", () => {
		expect(composeDirectStartNotice([])).toBe("");
		expect(composeDirectStartNotice([msg({ id: 2, targetSession: null, targetProject: "p1" })])).toBe("");
	});
	test("the gate offers the three decisions in the order the dialog shows them", () => {
		expect(gateChoices()).toEqual(["act on it", "queue it", "discard it"]);
		expect(decisionFromChoice("act on it")).toBe("act");
		expect(decisionFromChoice("queue it")).toBe("queue");
		expect(decisionFromChoice("discard it")).toBe("discard");
		expect(decisionFromChoice(undefined)).toBe("queue"); // unanswered = queue
		expect(routeDecision("act")).toEqual({ deliverAs: "followUp", triggerTurn: true });
		expect(routeDecision("queue")).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
		expect(routeDecision("queue", true)).toEqual({ deliverAs: "followUp", triggerTurn: false });
		expect(routeDecision("discard")).toBeNull();
	});
});

describe("ACK_PREFIX", () => {
	test("is the ack: prefix", () => {
		expect(ACK_PREFIX).toBe("ack:");
	});
});
