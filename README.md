# pi-badger-integration

Opinionated pi extensions that pair with [ai-badger](https://github.com/Arasz/ai-badger), plus the publish flow that installs them.

If you run pi with ai-badger scaffolds, install this set. One publish gives every pi session background delegation, predicate monitors, a message bus that asks before it interrupts, free-model fallback, cron, and the project's own gates.

```mermaid
flowchart LR
    subgraph repo ["This repo (canonical)"]
        EXT["extensions/*/"]
        ADAPTER["features/pi/adjustments/adapter/"]
    end
    PUBLISH["bun run publish"]
    EXT --> PUBLISH --> USER["~/.pi/agent/extensions/*/"]
    ADAPTER --> VENDOR["publish --ai-badger"] --> AB["ai-badger checkout"]
    AB --> SCAFFOLD["scaffolds"] --> USER
    USER --> PI["pi sessions"]
```

## Install

```bash
git clone https://github.com/Arasz/pi-badger-integration
cd pi-badger-integration
bun install
bun run publish
bun run check
```

`check` must exit 0. It compares the installed copy against this tree and names any file that differs.

You need `bun`, and pi 1.8.0 or newer: the extension API this repo builds against is pinned at 1.8.0 in `devDependencies`. The `rtk` extension additionally needs the `rtk` binary (0.23.0 or newer) on `PATH`. Steps with verification and removal live in [Install extensions](docs/howto/install-extensions.md).

## What you get

| Extension | What it adds |
|---|---|
| subagent | Background delegation to ai-badger personas (`delegate`, `queue`) |
| monitor | One-shot predicate monitors, and the idle `wait` tool (`monitor`, `/monitors`) |
| message-bus | Bus on the ai-badger backend: `send`, `reply`, `whoami`, `/messages`. Incoming mail waits for act / queue / discard, and an ack never starts a turn |
| router-fallback | Session-only fallback over OpenRouter `:free`, Groq and Gemini when the router fails (`/fallback`) |
| decision-router | One Jev call per turn: additive tool selection, model tier, shadow skill routing (`/decisions`) |
| pi-cron | Cron scheduling inside pi |
| task-rename | `/rename <task-id>`, and the same rename applied automatically when the task tracker asks for it |
| session-signals | Marker importance aborts, and the delegation footer status |
| update-check | Background notice when a newer integration release exists (`/update-check`) |
| console-capture | `console.*` from extensions goes to a rotating log instead of the TUI |
| rtk | Bash calls rewritten through `rtk rewrite`, tool output through the rtk pipeline, pi through rtk-proxy when it runs; proxy state and project savings in the footer |
| shift-enter-newline | Shift+Enter newline for terminals that cannot report it |
| ai-badger hooks adapter | PreToolUse gates and PostToolUse arms, vendored into ai-badger. The memory-first gate answers a text search from the ai-raccoon bank, pi's own `grep`/`find` included, and the raw output comes back through the `get-raw-text-search` skill |

Details sit in the [extension catalog](docs/reference/extension-catalog.md). Provider keys for the fallback chain are covered in [Configure provider keys](docs/howto/configure-provider-keys.md).

## Commands

```bash
bun install          # one-time
bun test             # the whole suite; every extension here has one
bun run typecheck    # tsc --noEmit over the repo
bun run publish      # install canonical source to user scope
bun run check        # drift report, exit 1 on any
```

How the publish flow works, and why the adapter vendoring step cannot be skipped: [Publish flow](docs/explanation/publish-flow.md).

## Contributing

Small project, real gates. Read [CONTRIBUTING.md](CONTRIBUTING.md) once before your first change. Security reports go through [SECURITY.md](SECURITY.md), never a public issue.

License: [MIT](LICENSE).
