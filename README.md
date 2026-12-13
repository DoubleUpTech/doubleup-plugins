# Double Up core

The engine and protocol modules behind every Double Up harness plugin: court
state, the poll loop, the `>>` chat shortcut, the court section the model
reads each turn, serve hand-offs, the `/doubleup` command, and the tools.
A host adapter implements `CoreHost` and wires its own events to `Core`.

- [`doubleup-opencode`][opencode] — the OpenCode plugin
- [`doubleup-pi`][pi] — the pi plugin
- [`doubleup-omp`][omp] — the oh-my-pi plugin

[opencode]: https://github.com/DoubleUpTech/doubleup-opencode
[pi]: https://github.com/DoubleUpTech/doubleup-pi
[omp]: https://github.com/DoubleUpTech/doubleup-omp

Nothing `@doubleuptech/*` is on npm; plugins depend on a tagged commit:

```jsonc
"dependencies": {
  "@doubleuptech/doubleup-core": "git+https://github.com/DoubleUpTech/doubleup-plugins.git#v0.1.0"
}
```

## Layout

| Path | What |
|---|---|
| `src/core.ts` | `Core` — the engine, host-independent |
| `src/host.ts` | `CoreHost` (what a host supplies) and `PanelState` (what a UI reads) |
| `src/pi/` | the pi and oh-my-pi adapter (`doubleupPiExtension`) |
| `src/api.ts`, `court.ts` | request builders and response parsers |
| `src/compose.ts`, `render.ts` | the court section, and the lines every UI prints |
| `src/state.ts`, `ladder.ts`, `git.ts` | persisted state, the poll ladder, best-effort git facts |

The package has no dependencies: Node built-ins, `fetch`, and local
structural types stand in for each host's API, so the core's own checks run
with no host package installed.

## Development

```bash
npm install
npm run check   # tsc, no emit
npm test        # bun test
```

`mise.toml` pins Bun for the test runner.

MIT licensed.
