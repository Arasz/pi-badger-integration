# Plan: bus mail decision gate (act / queue / discard)

Task: `pbi-bus-mail-decision-gate` · loop: low · ADR:
[bus mail decision gate](../work/2026-12-08-bus-mail-decision-gate-adr.md)

## Problem

Incoming bus mail starts agent runs by itself. Measured on 2026-12-08 in
`~/.pi/agent/sessions/…ai-raccoon--/`: 13 sessions, 935 mail wakes, **476 of them
pure acks** ("ack: #2298 — terminal, no reply expected"). Path: `ack` sends a
project broadcast → the adapter tick (2 s) → the store counts a project row as
*addressed* → the wake routes to `followUp + triggerTurn` on an idle session.

## Scope

1. **Decision gate.** Incoming mail is offered to the user as act / queue /
   discard before it reaches the agent. `ctx.ui.select` (TUI and RPC), timeout
   120 s, timeout default = queue.
2. **Ack-only mail is discarded silently** — terminal by protocol, never a card,
   never a turn.
3. **No mid-run steering.** Busy session ⇒ queue (`nextTurn`), never `steer`.
4. **One decision surface.** Adapter seams (`before_agent_start`, `turn_end`) do
   not inject in UI sessions; the extension's `turn_start` posts a user-only
   reminder and does not consume. Headless (`hasUI === false`) keeps today's
   delivery.
5. **Startup gate becomes the same three-way choice** (was yes/no).

Out of scope: the Python store's summary contract, the ack send shape (still a
project broadcast), the `wait` tick.

## Test list (red first)

| # | where | behaviour | failure mode it targets |
|---|---|---|---|
| T1 | bus-prefilter | `isAckContent` true for `ack:`, `ACK:`, leading whitespace; false for a normal body and for `ack #1` | ack detection too loose/narrow |
| T2 | bus-prefilter | `isAckBatch` true for one ack doc, an array of acks, JSONL of acks; false for mixed, plain text, empty | the flood reaching the gate |
| T3 | bus-prefilter | `decideMail`: ackOnly ⇒ discard (idle or busy); idle+eligible ⇒ gate; busy ⇒ queue; broadcast-only under `addressed` ⇒ queue | a policy cell flipping back to a wake |
| T4 | bus-prefilter | `routeDecision`: act ⇒ followUp+triggerTurn, queue ⇒ nextTurn no trigger, discard ⇒ null | a wake sneaking into queue |
| T5 | bus-prefilter | `decisionFromChoice`: the three labels; `undefined` (timeout) ⇒ queue; unknown ⇒ queue | a timeout starting a turn |
| T6 | adapter wiring | idle + addressed ⇒ dialog shown once, act ⇒ followUp+triggerTurn | gate not wired, or act not starting work |
| T7 | adapter wiring | queue choice ⇒ nextTurn, no triggerTurn | queue waking the agent |
| T8 | adapter wiring | discard choice ⇒ nothing sent | discard still delivering |
| T9 | adapter wiring | ack-only content ⇒ no dialog, nothing sent | the 476-ack flood |
| T10 | adapter wiring | busy session ⇒ nextTurn without a dialog | mid-run steer returning |
| T11 | adapter wiring | `hasUI:false` ⇒ no dialog, queue | headless blocking on a dialog |
| T12 | adapter wiring | `before_agent_start`/`turn_end` inject nothing in a UI session; headless unchanged | two surfaces delivering at once |
| T13 | message-bus extension | startup gate offers three choices; act/queue/discard route as above | startup still yes/no |
| T14 | message-bus extension | `turn_start` in a UI session appends a user-only reminder, consumes nothing | mail entering a turn without a decision |

## Acceptance criteria

- All 14 behaviours are covered by tests that fail before the change.
- `bun test` and `bun run typecheck` pass.
- `bun publish.ts --check` reports no drift after `bun publish.ts`.
- The ADR is linked from `docs/README.md`; the catalog and the wait how-to
  describe the gate.
- A user can answer with three choices, and the default (timeout) never starts a
  turn.
