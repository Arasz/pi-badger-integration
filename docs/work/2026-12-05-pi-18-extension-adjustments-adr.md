# ADR — pi 1.8.0 adoption: per-request response latch, subagent usage accounting

Status: accepted. Task: `pbi-pi-18-extension-dependency-adjustments`. Date: 2026-12-05.
Evidence: `docs/work/2026-12-05-pi-18-extension-adjustments-research.md`.

## Context

The repo pins `@earendil-works/pi-coding-agent` at 1.4.0. pi is at 1.8.0. The extension
API surface between the two is additive (research §2), so no extension fails to compile or
load. Two of pi's changes nonetheless alter what this repo's extensions should do:

1. pi 1.6.1 makes `after_provider_response` fire for HTTP error responses and for every
   retried attempt (CHANGELOG:136). `router-fallback` writes `lastStatus`/`lastHeaders`
   from that hook and never clears them, so a 402 from one turn stays latched and turns any
   later unmatched failure into `billing-exhaustion` — a model switch for the wrong reason.
2. pi 1.8.0 adds `pi.appendUsage()` for usage the session's messages do not carry, naming a
   subagent as the example (CHANGELOG:23). `subagent` children run `--no-session`, so their
   cost reaches only the result card; the footer and `/session` never count it.

## Decision

### D1 — Adopt pi 1.8.0 as the pinned type/runtime contract

Bump the `devDependencies` pin to 1.8.0 and regenerate `bun.lock`. The extension API diff is
additive, so no consumer code must change for the bump itself. `VERSION` is untouched:
`auto-bump.yml` owns it.

### D2 — The response latch is per request, not per process

`router-fallback` clears `lastStatus` and `lastHeaders` in `before_provider_request`, so a
failure is classified against its own request's response. The 402 latch keeps its meaning
(billing exhaustion), and the classifier ladder is unchanged. `Retry-After` therefore comes
from the response that produced the current failure, not from an earlier retry's attempt.

Alternative rejected: clear the latch in `mintEpisode`. An episode spans several attempts of
one turn (retries and a fallback switch), so an episode-scoped latch would still classify a
retry's failure against the first attempt's status.

### D3 — Subagent child usage is appended once per live settle

The runner appends one usage record through an injected sink when a run settles with
`usage.turns > 0` and both `provider` and `model` captured from the child's last assistant
`message_end`. The host call is `pi.appendUsage` and is skipped when the host does not expose
it (extensions load on older pi builds).

- `kind: "subagent"`, `note`: the agent name.
- `totalTokens = input + output`; `cost.total` carried; per-field cost split zeros, because
  the child reports one cost total and pi's `Usage.cost` requires all five fields.
- Reconstruction from a log dir never appends: it runs in the core from a saved stream, and
  a resumed session would otherwise count another session's runs again.

Alternative rejected: appending at `deliverNote`. Delivery also carries notes rebuilt for
runs this process never executed (log-dir reconstruction and lost-run recovery), so the
double-count guard would have to be a second predicate rather than a structural property of
the seam.

### D4 — The remaining pi 1.6/1.8 deltas need no code change

`render()` returning `readonly string[]`, `getShellConfig()`'s `commandTransport`,
`SessionManager.open()`'s default directory, the OpenRouter image-API rename, pi-schema tool
validation, and the replaced notice settings were each checked against this repo and none
reaches it (research §3). The tracked `.pi/mcp.json` gains the published `$schema` for
editor validation only.

### D5 — Low-value candidates are retired with a reason, not silently dropped

`blockedKind` on the message-bus confirm (already the default), `maxBuffer` on `rtk`'s
`pi.exec` (one-line verdicts), injected `keyText`/`keyHint` (no extension prints a key hint),
and the `pi.exec` signal exit codes (`decideRewrite` already passes a killed run) are
recorded in the research record as no-ops. No code changes for them.

## Consequences

- One commit per step, every commit green: pin + schema, router-fallback, subagent usage,
  integration notes. The ADR and research record land first.
- The subagent step must precede nothing; the pin lands first so `pi.appendUsage` types exist
  when its tests are written. This is the ordering the plan review corrected.
- Tests: a characterization test for D2 (402 latched, then an unrelated failure on a new
  request boundary classifies `not-fallback`) and runner tests for D3 (one append per live
  settle; none for reconstruction, zero turns, a missing host sink, or a missing
  provider/model).
- Rollback: revert the four commits; no persisted state or generated artifact outside the
  repo changes shape.
