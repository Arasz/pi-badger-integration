# Research — pi 1.8.0 dependency bump and five extension adjustments

Task: `pbi-pi-18-extension-dependency-adjustments`. Loop: low. Date: 2026-12-05.

Every claim below names its source. Changelog citations are line numbers in
`/Users/arasz/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md`
(the installed 1.8.0 copy). "READ" = the file was opened and the quoted text seen.

## 1. Version facts

- Installed pi CLI is 1.8.0 (`pi --version`); the package at the global install path reports
  `"version": "1.8.0"` in its `package.json` (READ).
- This repo pins `@earendil-works/pi-coding-agent` at `1.4.0` in `package.json`
  `devDependencies` (READ), and `docs/howto/update-integrations.md` records the pin at 1.4.0
  (READ, section "pi 1.4.0").
- This repo's own release version is `VERSION` = 1.4.17, unrelated to pi's version (READ).
  `auto-bump.yml` owns a patch bump on pushes to main that do not touch `VERSION`
  (`docs/howto/update-integrations.md`, "For maintainers: cutting a release"; READ), so this
  task must NOT hand-bump `VERSION`.

## 2. Extension API surface between 1.4.0 and 1.8.0

`diff node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts
/Users/arasz/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts`
is additive only (READ, 114 changed lines, no removals):

- `KeybindingHints` (new), and `ToolRenderContext` / `MessageRenderOptions` /
  `EntryRenderOptions` now `extends` it — adding members, nothing removed.
- `ExtensionUIDialogOptions.blockedKind`, `ctx.ui.custom` `blocked`.
- `ExtensionRuntime.appendUsage(record: UsageRecord)`; `UsageRecord = Pick<UsageEntry,
  "kind" | "provider" | "model" | "usage" | "note">`.
- `MarkdownTransformerOptions` / `MarkdownTransformerRegistration`; the runtime field
  `markdownTransformer` changed type. No extension in this repo registers a Markdown
  transformer (grep `registerMarkdownTransformer` over `extensions/` returns nothing).

`dist/index.d.ts` differs only by added exports (`UsageRecord`, `KeybindingHints`,
`MarkdownMessageType`, `SHELL_COMMAND_ENV_VAR`, `type ShellConfig`, `PackageInstallFailure`)
(READ).

`dist/core/session-manager.d.ts` gained `getCustomSessionDir()`; `SessionManager.open()`
semantics changed for new sessions (CHANGELOG:16). No extension here calls
`SessionManager.open` or `usesDefaultSessionDir`; the only session-manager use is
`ctx.sessionManager.getSessionId()` in `mem-based-rag/index.ts:160,697`,
`message-bus/index.ts:166-168`, `rtk/index.ts:25,165,212`, `subagent/*` (9 call sites, grep).

## 3. Breaking changes checked, no code change needed

| pi change (CHANGELOG line) | Evidence here |
|---|---|
| 1.6.0: extension `render()` returns `readonly string[]`; `Container` returns a cached array (:185) | No extension subclasses `Container` or mutates render output (grep `Container` over `extensions/`: no hits). The six message renderers (`mem-based-rag/index.ts:1172,1214`, `message-bus/index.ts:1067`, `monitor/index.ts:1253`, `router-fallback/index.ts:706`, `subagent/index.ts:1113`) build a fresh `Box`/`Text` per call. |
| 1.8.0: `getShellConfig()` returns `commandTransport: "env"` (:15) | No extension calls `getShellConfig` (grep over `extensions/`, `tests/`: no hits). Child processes spawn through `node:child_process` directly (`monitor/bash-predicate.ts:217`, `mem-based-rag/index.ts:306,507`, `pi-cron/crontab.ts:113`) or through `pi.exec` (`rtk/index.ts:34,108,109,195`). |
| 1.8.0: `SessionManager.open(path)` default session dir (:16) | Only `getSessionId()` is used (see §2). |
| 1.8.0: OpenRouter `openrouter-images` renamed (:see "Breaking Changes") | No `models.json` entry in this repo names it. |
| 1.5.0: tool arguments validate on pi-schema; non-JSON-Schema TypeBox features stop applying | Tool schemas use `Type.Union` of `Type.Literal`, `Type.Optional`, `Type.String`, `Type.Array` (`message-bus/index.ts:788`, `monitor/index.ts:879,890`, `subagent/delegation-queue.ts:171-180`, `subagent/delegation-status.ts:72-92`). All are plain JSON Schema. No `Type.Refine`/`Type.Unsafe`/`Type.BigInt`/`Type.Undefined`/`StringEnum` (grep). |
| 1.6.1: `showCacheMissNotices` replaced by per-notice settings | No extension reads pi settings (grep `settingsManager`, `getNotices`, `showCacheMissNotices`: no hits). |

## 4. The five adjustments

### 4.1 `router-fallback` — reset the response latch per request (highest value)

`extensions/router-fallback/index.ts:400-401` declares `lastStatus` and `lastHeaders` for the
whole extension lifetime. `after_provider_response` writes them (:572-580). Nothing clears
them: `mintEpisode()` (:410-418) resets the switch episode but not these two.

`classifyFailure` consults the status only at the end of its ladder:
`router-fallback-core.ts:310-312` maps `afterProviderStatus === 402` to `billing-exhaustion`.
Every other status is read from the `errorMessage` prefix (:279-300).

Consequence: a 402 latched in one turn classifies any later failure whose `errorMessage`
matches no pattern as `billing-exhaustion`, which switches the session model for the wrong
reason. The same staleness feeds the selector's `Retry-After` cooldown (`headers: () =>
lastHeaders`, :380).

Why now: pi 1.6.1 changed `after_provider_response` to fire for 4xx/5xx and for every retried
attempt on OpenAI, Azure, Anthropic and Google (CHANGELOG:136; `docs/extensions.md:883-895`,
"Fired for each HTTP response ... including error responses (4xx/5xx) and responses to
retried attempts"). Before that, most providers fired it only for a successful response, so
the latch filled rarely. It now fills on every failure and every retry.

Fix: clear both in `before_provider_request` (:632), which runs per attempt before the
response, so a failure is classified against its own request's status.

Doc: `docs/reference/extension-catalog.md:291` says "plus the last `after_provider_response`
status"; it must say the current request's status.

### 4.2 `subagent` — record child usage with `pi.appendUsage()` (new in 1.8.0)

`pi.appendUsage()` records usage the session's messages do not carry; pi's own example is a
subagent (CHANGELOG:23; `docs/extensions.md:1701-1716`). Children run with `--no-session`
(`subagent/index.ts:352`), so today their cost reaches only the result card
(`subagent/index.ts:638-650`) and the per-run log; the footer, session stats and `/session`
never count it.

The runner already accumulates child usage: `applyUsage` (`delegation-core.ts:104-118`) sums
`input`/`output`/`cacheRead`/`cacheWrite`/`cost.total` per assistant `message_end`, and the
settled record carries it (`delegation-runner.ts:945`). Assistant messages carry `provider`
and `model` (`docs/message-types.md:126-127`); `ChildMessage` does not expose them today
(`delegation-core.ts:32-46`).

Design constraints (recorded in the task ADR):

- One usage entry per **live** settle with `usage.turns > 0`. Reconstruction from a log dir
  (`delegation-core.ts:304-315`) must not append, or a resumed session double-counts runs
  another session already recorded.
- `usage` must satisfy pi's `Usage` shape (`@earendil-works/pi-ai` `Usage`, READ):
  `{ input, output, cacheRead, cacheWrite, totalTokens, cost: { input, output, cacheRead,
  cacheWrite, total } }`. The accumulator has one `cost` total and no per-field cost split, so
  `cost.input/output/cacheRead/cacheWrite` are 0 and `totalTokens` is `input + output`.
- `provider`/`model` come from the last assistant `message_end` the runner saw; when absent,
  skip the append (pi's `UsageRecord` requires a real model attribution).
- Guard the call: `typeof pi.appendUsage === "function"` — the shipped extensions load on
  hosts older than 1.8.0.
- `kind: "subagent"`, `note`: the persona/agent name.

### 4.3 `.pi/mcp.json` — `$schema` (new in 1.8.0)

1.8.0 publishes `https://pi.dev/schemas/mcp.schema.json` for editor validation
(CHANGELOG:8,24). The tracked `.pi/mcp.json` has no `$schema` key (READ). One line.

### 4.4 Dependency bump 1.4.0 → 1.8.0 plus a changelog table

`package.json` pins 1.4.0 (READ). The repo's convention is one `## pi X` section per upgrade
pass in `docs/howto/update-integrations.md` (READ: sections 1.0.0, 1.0.1/1.0.2, 1.0.3,
1.1.0-1.3.0, 1.4.0). This task adds the 1.5.0-1.8.0 section covering §3 and §4.1/4.2.

`bun.lock` must be regenerated by `bun install` after the edit (READ: it is tracked).

### 4.5 Low-value items, decided rather than skipped

- `message-bus/index.ts:11` confirms with `ctx.ui.confirm`; 1.6.1 lets it pass
  `blockedKind` (CHANGELOG: "Dialog status kind for extensions", 1.6.1). `confirm` already
  defaults to `"permission"` (`types.d.ts` 1.8.0 `ExtensionUIDialogOptions.blockedKind`
  comment: "Defaults to `"permission"` for `confirm()`"), so passing it is a no-op — no change,
  recorded here.
- `rtk` `pi.exec` output caps: 1.5.0 added `maxBuffer`/`truncated`. All three call sites
  (`rtk/index.ts:34,108,109,195`) read a one-line verdict or a small JSON status; the default
  256 MiB cap is far away. No change.
- `keyText`/`keyHint` injected helpers: no extension prints a hardcoded key hint (grep
  `ctrl+`, `press`, `keyHint`: the only keybinding read is `shift-enter-newline/index.ts:174`
  for its own command). No change.
- Exec exit codes: 1.6.0 makes `pi.exec` report `128 + signal` instead of 0 for a
  signal-ended command. `rtk-core.ts` `decideRewrite` already returns `pass` for
  `result.killed` and for any code other than 0/2/3, so a timed-out rewrite already passes
  through. No change.

## 5. Gates

- `commands.test` = `bun run test`; `commands.lint` = `bun run typecheck`
  (`.ai-badger/config.json`, READ).
- CI is alive (`.github/workflows/ci.yml` exists; the repo is public), so the push gate is
  the touched surface locally, once, and CI's run is the verdict.
- `VERSION` is owned by `auto-bump.yml`; do not hand-bump (see §1).
