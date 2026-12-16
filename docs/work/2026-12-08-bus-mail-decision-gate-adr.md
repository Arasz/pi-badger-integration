# ADR: incoming bus mail waits for a user decision

Date: 2026-12-08
Status: Accepted (owner request: "I see the message and can select: act / queue /
discard")
Supersedes: the wake matrix in `bus-prefilter.ts` (`wakeRoute`) and the adapter's
mail injection on `before_agent_start` / `turn_end`.

## Context

The bus delivered mail into a session on its own terms. Three seams did it:

- the adapter's 2 s tick woke an idle session with `followUp + triggerTurn` for
  any *addressed* row — and the store counts a project broadcast as addressed;
- `before_agent_start` injected mail into the prompt the user had just typed;
- `turn_end` steered mid-run mail into the running turn.

An `ack` is a project broadcast, by protocol and by design. So every ack woke
every idle session in the project. Measured on 2026-12-08 in one project: 13
sessions, 935 mail wakes, **476 pure acks**. Each woke a full agent run that
read "ack: #2298 — terminal, no reply expected" and stopped. With N sessions a
single message produced about N wakes, so the storm grew with the number of open
instances.

The owner's requirement is that mail never reaches the agent without an explicit
decision: act, queue, or discard.

## Decision

The adapter's tick is the one place where bus mail enters a session, and it asks
first.

- **act** — `{ deliverAs: "followUp", triggerTurn: true }`: the agent works now.
- **queue** — `{ deliverAs: "nextTurn", triggerTurn: false }`: the normal
  session queue, delivered with the next user prompt; no turn is started.
- **discard** — nothing is sent; the cursor has already moved (the delivery
  script consumes before the wake).

The dialog is `ctx.ui.select` with the three choices. It is used because it is
the one pi component that works in both the TUI and RPC (`--mode rpc`, editor
clients); `ctx.ui.custom` is TUI-only. The dialog has a 120 s timeout, and a
timeout means **queue**: an unanswered card never starts a turn.

Three supporting rules follow from the same principle:

1. **Ack-only mail is discarded silently.** An `ack:` body is terminal by the
   protocol; it is never a card, never a turn, and never a notification. A mixed
   batch is not ack-only and goes through the gate.
2. **Mail is never steered into a running turn.** A busy session queues. This
   removes the "mail takes priority over the work" behaviour.
3. **One decision surface.** In a UI session the adapter's seams
   (`before_agent_start`, `turn_end`) inject nothing: a user prompt is not
   mail's transport. The `message-bus` extension's `turn_start` hook posts a
   user-only reminder entry (`appendEntry`, deduplicated by the highest pending
   id) and consumes nothing, so mail stays queued until the gate or an explicit
   `check`/`/messages`.

The startup gate consumes before it asks: the adapter's timer is armed by its own
`session_start` handler (load order between the two extensions is not fixed), and
a peek-then-ask would let it read the same rows and raise a second card. One
batch, one card, one decision — at the cost of the consume window named under
Consequences.

Headless sessions (`ctx.hasUI === false`: `-p`, `--mode json`) keep today's
delivery **at the seams** — there is no user to ask, and silently consuming the
mail would lose it. The tick never reaches that case in practice: it is armed
only for `tui`/`rpc`, so a headless run delivers through `before_agent_start` /
`turn_end` and the tick would queue if it ever ran.

A UI session without a `select` sink (an older client) queues rather than
injecting: `hasUI === false` is the only headless predicate, and both packages
use it.

The startup gate in the `message-bus` extension uses the same three choices
instead of the old yes/no confirm.

## Consequences

- **No automatic delivery when the timer is off.** `AI_BADGER_PI_BUS_WAKE=off`
  now means "no mail enters by itself": `check`, `/messages`, the `wait` tick and
  the `turn_start` reminder still surface it. Previously the seams injected on
  every prompt.
- **The consume window is the dialog's lifetime.** The delivery script consumes
  the batch inside its transaction, before the card is shown, and a rebind cannot
  re-read it: the next read is `id > cursor` on the same session id, and a *new*
  session id never matches rows addressed to the old one (`target_session = ?`).
  Recovery is therefore owned by the runtime that consumed it:
  - `session_shutdown` runs while the runtime is still alive (pi invalidates the
    runner only after it), so a card still open at `/reload`, `/new`, `/quit` or
    a process exit **queues the batch with `nextTurn` right there**. A successful
    route clears the pending record first, so nothing is delivered twice.
  - A rebind detected inside the tick (after the spawn) makes one best-effort
    `nextTurn` attempt from the same runtime and logs when it fails.
  - If no shutdown runs at all (a killed process), the rows stay in the user DB
    and `message-bus list` still shows them; the session cursor has moved, so the
    batch does not redeliver by itself.
  The one exception is an explicit `discard it` answered after a rebind: the
  answer wins and nothing is re-queued.
- **A dialog can appear at any time in an idle session.** It is a `select`, so
  it takes the editor until answered or timed out. A session left idle with mail
  waiting will show it once per delivered batch.
- **Acks stay public but quiet.** The send shape is unchanged (project
  broadcast, one stub per message); only the receiving side stops treating it as
  work. The protocol's ack fan-out cost stays at send time, not at wake time.
- **The queue is `nextTurn`, not a user-message queue.** pi exposes no
  extension-side user-message queue; `nextTurn` is the seam that waits for the
  next prompt without interrupting or starting anything. It renders as a custom
  message, not as typed input.
- **The wake matrix is gone.** `wakeRoute` is replaced by `decideMail` /
  `routeDecision`; the policy still decides whether broadcast-only mail is
  eligible (`addressed` vs `all`), and the tests that pinned the old matrix are
  rewritten to pin the gate.

## Amendment 2026-12-14: where queued mail waits

- **Idle session:** the card is appended to the session (`followUp`, no turn), not `nextTurn`.
- **Busy session:** `nextTurn`, as before. An appended card would join the running turn.
- **Open:** pi holds `nextTurn` cards in memory, and writes no session file before the first
  prompt. In those two cases `/new`, `/resume`, `/fork` or quit loses mail that the store already
  marked read. The fix is to consume the mail later; that change is not decided yet.
