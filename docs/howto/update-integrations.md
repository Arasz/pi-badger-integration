# Update integrations

Goal: know when this repo ships a newer release, and update a pi install to it. The `update-check` extension watches; you decide.

## What it does

Shortly after a pi session starts, the extension compares the installed version (a marker file publish writes) against the latest GitHub release on `Arasz/pi-badger-integration`. When the release is newer, the session gets one notice card with the exact update commands. That is all it does. It never downloads, installs, or changes anything on its own. Offline sessions, failed fetches, and up-to-date installs stay silent.

Two things it deliberately does not do. It cannot hook into `pi update`: pi exposes no update lifecycle event to extensions, so `pi update` stays the path for pi itself. And it does not check pi's version, for the same reason. No API surface, no check, documented instead of faked.

## Commands

```text
/update-check status
/update-check check
```

`status` shows the installed version, the last remote version seen, and the last conclusion. `check` runs a check right now and reports verbosely, including fetch errors the background check stays silent about. Set `PI_BADGER_UPDATE_CHECK=0` to disable the background check; the command keeps working.

## Update

When a notice names a newer release:

```bash
cd pi-badger-integration
git pull
bun run publish
bun run check
```

`publish` refreshes the installed-version marker, so the next session compares against the new release and stays quiet.

## Migrating from pi-mcp-tools to pi's built-in MCP

pi 0.99.1 ships MCP support, so the `pi-mcp-tools` extension is retired. `bun run publish` removes a stale `~/.pi/agent/extensions/pi-mcp-tools/` and announces it; restart pi so the old tools and `mcp-*` commands are gone.

The repo's `.mcp.json` stays where it is: Claude Code reads that path. pi reads its own files: `~/.pi/agent/mcp.json` (global) and `.pi/mcp.json` (project). A project `mcp.json` is read only after the project is trusted; with `defaultProjectTrust: "ask"` (this machine's setting, and no `~/.pi/agent/trust.json` saved) a non-interactive session (print, JSON, RPC) skips it, so pass `--approve` or approve the project once interactively to save a decision.

The old surface maps to native replacements:

| retired (`pi-mcp-tools`) | pi built-in |
|---|---|
| `/mcp-list`, `/mcp-tools`, `/mcp-toggle`, `/mcp-reconnect`, `/mcp-status`, `mcp_list_servers`, `--mcp-debug` | `/mcp` (per-server manager), `pi mcp list`, `~/.pi/agent/mcp.log` |
| tool names `mcp_<server>_<tool>` | `mcp__<server>__<tool>` |

Human cards, the merge-ledger card, settings-persisted disabled tools, and the fork's `tools` filter arrays are gone; per-server `exposure` and `toolExposure` in `mcp.json` replace the filter. Dropping `tools: ["*"]` leaves each server at pi's `codemode` default (tools reachable from scripts, not declared to the model); set `"exposure": "direct"` on a server to have its tools declared to the model again.

## Moving to pi 1.0.0

The repo built and tested against pi 1.0.0 (`devDependencies` pinned `@earendil-works/pi-coding-agent` at `1.0.0` for that move), and every extension loaded in a print-mode session with no warnings. Four changes from the 0.84.4 → 1.0.0 changelog touch this integration. One of them needed a fix (see "pi 1.0.1 / 1.0.2" below for the later releases):

| pi change | Effect here |
|---|---|
| MCP tool names replace `-` with `_` (0.99.2): `mcp__ai-raccoon__query` is now `mcp__ai_raccoon__query` | The adapter's post hooks still fire. The shipped matchers accept any `mcp__<server>__` prefix, and a test pins the new spelling. |
| Tools carry an `exposure`, and MCP tools default to `codemode` (0.99) | `decision-router` now offers the classifier only tools pi declares to the model (`direct`, `model-only`). Before the fix it could promote a codemode-only MCP tool to a direct declaration. |
| `--no-extensions` also turns off pi's built-in extensions (0.99.0) | The `/ask` child in `mem-based-rag` passes it to stay isolated, so it loses the built-in MCP and codemode too, which it wants. It also loses the built-in llama.cpp provider: if your default model is a llama.cpp model, `/ask` has no model to run. `subagent` children don't pass the flag, so they load the built-ins and connect your MCP servers in the background. |
| `--provider` without `--model` is an error (1.0.0) | `subagent` never passes `--provider`; it passes `--model` or nothing. |

The TUI now starts fullscreen. If you prefer the terminal's own scrollback, set `"tuiMode": "regular"` in `~/.pi/agent/settings.json`.

## pi 1.0.1 / 1.0.2

At the time, the repo pinned `@earendil-works/pi-coding-agent` at `1.0.2`; `bun run test` and `bun run typecheck` passed against it. Two changes from these releases touch this integration:

| pi change | Effect here |
|---|---|
| "Selected model is at capacity" errors are retried instead of ending the turn (1.0.1); pi-ai `retry.js` gained `model is at capacity`, `currently experiencing high demand`, `520`, and the ChatGPT `subscription_sharing_*` signals (1.0.2) | `router-fallback` keeps inline copies of those pattern sets (plus `overflow.js`'s). They are re-synced to 1.0.2: at-capacity/demand text now classifies as `throttle` (cooldown-only) instead of `not-fallback`, `subscription_sharing_usage_limit_exceeded` is billing (hours-scale, non-retryable), the `*_unavailable` twins are retryable, and z.ai's `Prompt too long` / `Prompt exceeds max length` overflow texts match again. |
| Project overrides for MCP servers: a `.pi/mcp.json` entry without `command`/`url` sets only `enabled`/`exposure`/`toolExposure` of a user-level server, and `/mcp` can enable/disable a server per project (1.0.1) | No code change here — the tracked `.pi/mcp.json` carries full server definitions. Useful when one project should tweak a global server's exposure without duplicating it. |

Also new in 1.0.2 and unrelated to this repo's extensions: `samplingParamsByThinkingLevel` in `models.json` sets per-thinking-level sampling parameters on OpenAI-compatible APIs.

## pi 1.0.3

The repo pins `@earendil-works/pi-coding-agent` at `1.0.3`; `bun run test` and `bun run typecheck` pass against it. Five changelog items are worth checking here, plus a row re-verifying the pi-ai signal sets; none needs a code change:

| pi change | Effect here |
|---|---|
| The Azure provider is renamed `azure-openai-responses` → `azure`, and `azure` also serves Foundry Chat Completions deployments, starting with `azure/deepseek-v4-pro` | Neither name appears in `extensions/` or `tests/`, so nothing here to update. On your own config, rename the provider key in `auth.json` (or run `/login` again), `models.json` and `settings.json` (`defaultProvider`, `enabledModels` patterns and `modelThinkingLevels` keys). The `AZURE_OPENAI_*` environment variables are unchanged. A session that used the old key falls back to another model on resume and loses its prompt cache. |
| Codemode `image()` also writes each image to a temp file and names the path in the result | No consumer here. No extension imports the helper, and `console-capture` keeps its own rotating log instead of pi's temp files. |
| Output files (full text of truncated tool output, binary MCP resources, codemode images) are readable only by the user | pi-internal hardening; no repo consumer on either side of it. |
| `Home`/`End` now always move the editor cursor to the line start/end, and fullscreen transcript top/bottom moved to `Ctrl+Home`/`Ctrl+End` | `shift-enter-newline` binds through the editor path; its only keybinding read is `getKeybindings()` for its own debug command (`tui.input.newLine`/`tui.input.submit`), so none of the moved defaults is read. No change. |
| Fixed an OAuth refresh cancel (`refresh_token_invalidated`), codemode failing for the rest of a session after a pnpm global update (new additive `detectInstallChange`), and an interactive `read EIO`/`setRawMode EIO` crash | No action here. `detectInstallChange` is a new export in `config.d.ts`; nothing existing changed shape, and no extension calls it. |
| pi-ai's `retry.js` and `overflow.js` are byte-identical between 1.0.2 and 1.0.3 | `router-fallback`'s inline signal sets, re-synced in #42 (`22d27bb`), stay current; `cmp` against the 1.0.3 files exits 0. |

## pi 1.1.0 - 1.3.0

The pin moved to 1.3.0 in the 2026-10-17 maintenance sweep (#53) without a changelog pass, so those three releases are recorded here in one go. Only one of them touched this repo:

| pi change | Effect here |
|---|---|
| `before_agent_start` became a union on `messageType` (1.2.0): a `user` event carries `prompt` and `images`, a `custom` event carries `message` and no `prompt` | `mem-based-rag` reads `event.prompt` through a narrowing check, so a custom-triggered run no longer looks like a prompt. The `rtk` and adapter handlers ignore the event payload. No further change. |
| MCP servers report `resources: true` in `pi mcp list --json` instead of resource counts (1.2.0) | Nothing here parses that output; `.pi/mcp.json` is the tracked config. |
| Themes moved to the published schema at `https://pi.dev/schemas/theme.schema.json` (1.2.0) | This repo ships no theme. |
| Resumed sessions keep their active tools (1.3.0) | `subagent`, `message-bus` and `monitor` register tools without `defaultActive`, so they stay active on resume. No change. |
| pi-ai `retry.js` gained load and gateway signals: `server_busy`, `servers are currently busy`, `service is temporarily unavailable`, `provider returned an error`, `unable to forward upstream`, `pending stream has been canceled` (1.3.0) | `router-fallback`'s inline copy of the retryable set still carried the 1.0.2 wording, so those failures were classified `not-fallback` while pi retried them. The re-sync in the 1.4.0 pass below picked them up. |

## pi 1.4.0

The repo pins `@earendil-works/pi-coding-agent` at `1.4.0`; `bun run test` and `bun run typecheck` pass against it, with the extension API type surface byte-identical to 1.3.0 (`dist/index.d.ts` and `dist/core/extensions/types.d.ts` compare equal). One change needed a code edit, the rest are notes:

| pi change | Effect here |
|---|---|
| pi-ai `retry.js` and `overflow.js` both changed (1.4.0): new retryable gateway signals (`upstream request failed`, `upstream_stream_read_error`, `stream was interrupted`, `http/2 stream failed`, `stream disconnected before completion`, `request to <url> failed, reason:`), a new non-retryable billing signal (`subscription_sharing_workplace_individual_usage_limit_exceeded`), status codes bounded so a code inside a request id no longer matches, and HTTP 413 counted as request-size overflow | `router-fallback` keeps inline copies of both files and had drifted since 1.0.2. The copies are re-synced: the missing signals are recognized, a workplace usage-limit failure is `billing-exhaustion` (never a model switch), a `429` inside a request id is no longer a throttle, and a 413 fold is caught by the overflow pre-check. |
| Provider attribution headers moved into pi-ai's client identity, so `before_provider_headers` handlers no longer see the OpenRouter, NVIDIA NIM and OpenCode attribution headers (1.4.0) | `rtk` is the only handler here and it adds its own proxy headers for the `anthropic` provider; the removed headers never belonged to that provider. No change. |
| Extension tools the branch never added or removed are active again on resume and on `/tree` navigation, unless registered with `defaultActive: false` (1.4.0) | The tools this repo registers (`delegate`, the message-bus tool, the monitor and wait tools) are meant to be available, so making them active on resume is the wanted behavior. No change. |
| Extensions can import `@earendil-works/pi-ai/models` (the loader now aliases that subpath) (1.4.0) | No extension imports pi-ai at runtime. No change. |
| The `grep` tool runs `rg --no-config` (1.4.0) | No extension shells out to ripgrep. No change. |
| Compaction and branch summaries use the model's output limit; `generateSummary()` ignores `reserveTokens` (1.4.0) | Nothing here calls `generateSummary`. No change. |
| The GitHub Copilot default model moves to `gpt-6.1-sol`, the NVIDIA default to `nemotron-3.5-super-vl-120b-a12b`, the Xiaomi default to `mimo-v2.6-pro`, and `openai-codex` drops `gpt-5.5` and `gpt-5.3-codex-spark` (1.4.0) | `router-fallback`'s frozen chain (`openrouter/free`, `inclusionai/ling-3.1-flash`, `groq/llama-3.3-70b-versatile`, `google/gemini-3.1-flash-lite`, `google/gemini-3.1-pro-preview`) is unaffected; every id is still in the 1.4.0 catalog. No repo code names a retired model. |
| Codemode scripts wait up to 60 s for a free worker; `PI_CODEMODE_MAX_WORKERS` raises the limit of two (1.4.0) | No extension calls the codemode API. No change. |

The extension `node_modules` trees keep their own `pi-coding-agent` copy, and that is deliberate: pi's extension loader aliases `@earendil-works/pi-coding-agent` to the host's own `dist/index.js`, so the bundled copy is only ever a type source. Its 1.3.0 `.d.ts` files are byte-identical to 1.4.0's extension surface, so the bundled types stay valid.

## pi 1.5.0 - 1.8.0

The pin moved from 1.4.0 to 1.8.0 across four releases. The extension API surface is
additive between them (`dist/core/extensions/types.d.ts` gains `KeybindingHints`,
`blockedKind`, `appendUsage`, `MarkdownTransformerOptions`, `UsageRecord`; nothing is
removed), so no extension failed to compile. Two changes alter behaviour, and one adds a
capability this repo now uses:

| pi change | Effect here |
|---|---|
| `after_provider_response` fires for HTTP error responses (4xx/5xx) and for each retried attempt, on OpenAI, Azure OpenAI, Anthropic and Google as well (1.6.1) | `router-fallback` read the status from a latch that was never cleared, so a 402 from one turn classified any later unmatched failure as `billing-exhaustion` and switched the model. The latch is now per request, cleared at `before_provider_request`: a failure is classified against its own request's response. Pinned by a test pair — a stale 402 followed by an unrecognized failure is `not-fallback`, a 402 on the current request is still `billing-exhaustion`. |
| `pi.appendUsage()` records usage the session's messages do not carry (1.8.0) | `subagent` children run `--no-session`, so their cost reached only the result card. The runner now appends one record per live settle with `turns > 0` and a known `provider`/`model`, so the footer, session stats and `/session` count delegated work. Log-dir reconstruction stays read-only (a resumed session would otherwise count another session's runs twice), and the call is skipped on hosts older than 1.8.0. |
| Published JSON schema for `mcp.json` (1.8.0) | The tracked `.pi/mcp.json` declares `"$schema": "https://pi.dev/schemas/mcp.schema.json"` for editor validation and completion. pi ignores the key. |
| Tool arguments validate on pi-schema (1.5.0): TypeBox features outside JSON Schema no longer apply | This repo's tool schemas are plain JSON Schema — `Type.Union` of `Type.Literal`, `Type.Optional`, `Type.String`, `Type.Array` — so nothing changed. |
| Extension `render()` returns `readonly string[]`; `Container` returns a cached array while its children are unchanged (1.6.0) | No extension here subclasses `Container` or mutates render output; each message renderer builds a fresh `Box`/`Text` per call. |
| `getShellConfig()` returns `commandTransport: "env"` for Git Bash and other `bash.exe` on Windows (1.8.0) | No extension calls `getShellConfig`. Children spawn through `node:child_process` directly (`monitor`, `mem-based-rag`, `pi-cron`) or through `pi.exec` (`rtk`). |
| `SessionManager.open(path)` without `sessionDir` creates new sessions in the default directory (1.8.0) | Only `ctx.sessionManager.getSessionId()` is used here. |
| OpenRouter's chat-completions image API renamed to `openrouter-chat-images` (1.8.0) | No `models.json` entry in this repo names either API. |
| `showCacheMissNotices` replaced by one setting per transcript notice (1.6.1) | No extension reads pi settings. |
| `pi.exec()` gained `maxBuffer`/`truncated` (1.5.0) and reports `128 + signal` for a signal-ended command (1.6.0) | `rtk`'s three calls read a one-line verdict or a small JSON status, far inside the default cap; `decideRewrite` already passes a killed run through. |

Three candidates were retired rather than implemented: `blockedKind` on the message-bus
startup confirm (already `"permission"` for `confirm()`), injected `keyText`/`keyHint`
(no extension prints a key hint), and `maxBuffer` on `rtk`'s `pi.exec` calls. The reasons
are recorded in `docs/work/2026-12-05-pi-18-extension-adjustments-research.md` §4.5.

## Behavior matrix

Every combination holds without erroring a session. Session start stays silent unless a newer release is confirmed; the `check` subcommand reports everything.

| Network | Installed marker | Remote release | Session start | `check` reports |
|---|---|---|---|---|
| off | anything | anything | silent | the fetch error |
| on | missing | anything | guidance (publish once) | same guidance |
| on | corrupt | anything | guidance (re-publish) | same guidance |
| on | known | none published yet | silent | no releases yet |
| on | known | malformed tag | silent | the tag problem, silently |
| on | known | fetch failed | silent | the error |
| on | known | same or newer than remote | silent | up to date |
| on | known | newer than installed | update notice | the update |

## For maintainers: cutting a release

Releases are GitHub releases with `vX.Y.Z` tags. Prerelease suffixes and non-semver tags are ignored by the check (silently, by design).

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
gh release create vX.Y.Z --title "vX.Y.Z" --notes "Summary of what changed."
```

`VERSION` at the repo root is the version of record, so a hand-chosen version goes into it too: the version-bump step edits it, `release.yml` tags `main` from it, and `auto-bump.yml` patch-bumps it when a push to main does not touch it. The extension manifests carry their own versions. After pushing the tag, verify the check end to end with a stale marker against the live API before announcing.

### The auto-bump token (one-time)

`auto-bump.yml` pushes its bump branch and opens its bump pull request with the **`AUTO_BUMP_TOKEN`** secret. Use a fine-grained PAT with **Contents: read/write** and **Pull requests: read/write** on this repository; a classic token needs the `repo` scope.

The secret is not optional decoration. A branch pushed and a PR opened with the workflow's own `GITHUB_TOKEN` get their `pull_request` run parked in `action_required`: the run needs a human approval, so the required `test` check never appears, `--auto` never merges, and the merge that would have triggered `release.yml` never happens. Measured twice on 2026-12-09; the first attempt tagged and released `v1.5.2` against the pre-bump commit.

Without the secret the job still runs: it warns, pushes with `GITHUB_TOKEN`, and the run then needs an approval per merge. With the secret the bump is self-serve, and `release.yml` tags the bump commit itself. The job never tags a version main does not carry: if the bump has not landed by the end of the wait, it fails loudly and leaves the tagging to `release.yml`.
