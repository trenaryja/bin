# bin

Personal CLI platform — tools compiled to native binaries, available everywhere on `$PATH`.

## Philosophy

Every tool in this repo is built as a **progressive CLI**: usable both as a scriptable/AI-callable program via flags, and as a rich interactive terminal experience when flags aren't provided. The flags and prompts derive from the same definition — defined once, not twice.

This means:

- AI agents can call tools non-interactively via flags
- Humans get prompted for anything not provided
- Shell scripts can automate tools without UI interaction

## Setup

```bash
bun install   # TypeScript dependencies
bun run build # Compiles all binaries to .bin/
```

Requires [Bun](https://bun.sh) and [Rust/cargo](https://rustup.rs) for all targets; Android targets also need a JDK and the Android SDK. Missing runtimes are skipped automatically.

Binaries land in `.bin/` (gitignored). Add to PATH:

```bash
export PATH="$(git rev-parse --show-toplevel)/.bin:$PATH"
```

## Shared libraries

TypeScript modules in `lib/`, imported through the `lib/index.ts` barrel as `@/lib`.

| Module | Description                                                     |
| ------ | --------------------------------------------------------------- |
| `cli`  | `runCLI` — wraps `main()` with consistent error/Ctrl+C handling |
| `tui`  | `tuiHeading` — styled terminal heading                          |

## Adding a new tool

**TypeScript:** Add a target to `build.json` (`{ "lang": "typescript", "entry": "<dir>/cli.ts", "output": "<name>" }`).
**Rust:** Add a `[[bin]]` entry in `Cargo.toml`.
**Android (code a tool runs on a phone):** Add `{ "lang": "android", "entry": "<dir>/server", "output": "target/android/<name>.jar" }` before the TypeScript target that embeds it (`import jar from '../target/android/<name>.jar' with { type: 'file' }`). Needs `javac` and `d8` (`openjdk`, `android-commandlinetools`).

## Architecture goals

- **Single source of truth** — config, types, and CLI interface defined once, derived everywhere. `config.json` per project is the current approach; the next step is extending it to also define the CLI argument schema so flag parsers (Commander, clap) and interactive prompts are both derived from it.
- **Consistency across languages** — same UX, same behavior, same file structure regardless of implementation language.
