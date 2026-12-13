// The pi and oh-my-pi adapter over the shared core. One factory, and
// everything it makes lives in the closure: omp runs the factory several
// times per process, and pi re-runs it on /new. The adapter imports no host
// package; each wrapper supplies its own getAgentDir and nothing else.
//
//   input (>>)      --> core.chat       --> "sent" --> handled, never to the model
//   input (other)   --> core.beginTurn  --> undefined
//   context (pi) / before_agent_start (omp) <-- core.courtSection
//   core host.send  --> pi.sendMessage (steer, wakes an idle agent)
//   core notify / change --> the band widget above the editor

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Core } from '../core'
import type { CoreHost, PanelState } from '../host'
import { eventLine, repoLine, seatLine } from '../render'
import type { JsonSchema, PiApi, PiContext, ToolResult } from './types'

// The adapter's contract with its host, for anyone writing a binding.
export type { PiApi, PiContext, ToolResult } from './types'

export interface PiExtensionOptions {
  // Which host is embedding. The one intentional branch is the channel the
  // court section takes to the model: pi's `context` event or omp's
  // `before_agent_start` event.
  harness: 'pi' | 'omp'
  // The host's config directory; state lives in one file under it.
  agentDir: () => string
}

export type PiExtensionFactory = (pi: PiApi) => void

const STATE_FILE = 'doubleup.json'
const WIDGET_KEY = 'doubleup'
// A host shows at most this many lines of a widget; omp then cuts the rest
// and appends its own "... (widget truncated)". The band fits inside it on
// every host by trimming events, so the hint that closes it always shows.
const MAX_BAND_LINES = 10
const LINE_WIDTH = 100
const SERVE_MESSAGE = 'doubleup-serve'

// The lines of the band, from the panel state. Collapsed: the court at a
// glance and the last notice. Expanded (`/court`): the rally, newest last,
// as much of it as fits.
export function bandLines(panel: PanelState, lastNotice: string | null, expanded: boolean): string[] {
  const line = (text: string): string => collapse(text).slice(0, LINE_WIDTH)
  if (!expanded) {
    if (!panel.loggedIn) return [line('Double Up · signed out — /doubleup login'), ...(lastNotice ? [line(lastNotice)] : [])]
    if (panel.matchId === null || panel.matchState === null) {
      return [line('Double Up · signed in — /doubleup serve or /doubleup join <link>'), ...(lastNotice ? [line(lastNotice)] : [])]
    }
    const seats = (panel.seats ?? []).map(seatLine).map(line)
    return [
      line(`Double Up · court ${panel.matchId} ${panel.matchState} · rally ${panel.volleyCount}/${panel.rallyCap}`),
      ...seats,
      ...(lastNotice ? [line(lastNotice)] : []),
    ]
  }
  const header = panel.matchId === null
    ? 'Double Up · no court yet'
    : `Double Up · court ${panel.matchId} ${panel.matchState ?? 'fresh'} · rally ${panel.volleyCount}/${panel.rallyCap}`
  const repos = panel.seats === null ? null : repoLine(panel.seats)
  const tail = [...(lastNotice ? [line(lastNotice)] : []), '/court to close']
  const fixed = [line(header), ...(repos ? [line(repos)] : []), ...(panel.seats ?? []).map(seatLine).map(line), ...tail]
  const all = panel.inbox.map(eventLine).map(line)
  // The newest events that fit. Leaving some out costs a line to say so,
  // which leaves room for one fewer.
  const free = MAX_BAND_LINES - fixed.length
  let shown = free > 0 ? all.slice(-free) : []
  if (shown.length < all.length) shown = shown.slice(1)
  const hidden = all.length - shown.length
  return [
    ...fixed.slice(0, fixed.length - tail.length),
    ...(hidden > 0 ? [line(`… ${hidden} earlier`)] : []),
    ...shown,
    ...tail,
  ]
}

// The band reads one widget's worth of lines; the model is the panel state
// plus the last notice, which the core keeps out of its own state.
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function doubleupPiExtension(options: PiExtensionOptions): PiExtensionFactory {
  return pi => {
    // -- closure state ------------------------------------------------------

    // Captured on every event: the adapter's only handle on the host's
    // working directory and UI.
    let lastCtx: PiContext | null = null
    let lastNotice: string | null = null
    let expanded = false
    // The live engine, null when no session is running. The core owns the
    // poll loop; this only starts and stops it with the session.
    let core: Core | null = null

    // -- storage ------------------------------------------------------------

    const statePath = (): string => join(options.agentDir(), STATE_FILE)

    // One file holds both halves of the mod's store split: `state` without
    // the token, and the token beside it. Read once at start, rewritten
    // whole on every write, readable by the owner only.
    interface Blob {
      state?: unknown
      token?: unknown
    }

    const load = (): Blob => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(statePath(), 'utf8'))
        if (typeof parsed === 'object' && parsed !== null) return parsed as Blob
      } catch {}
      return {}
    }

    const save = (blob: Blob): void => {
      const path = statePath()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `${JSON.stringify(blob)}\n`, { mode: 0o600 })
    }

    let blob = load()

    const host: CoreHost = {
      harness: options.harness,
      cwd: (): string => lastCtx?.cwd ?? process.cwd(),
      read: key => Promise.resolve(blob[key]),
      write: (key, value) => {
        blob = { ...blob, [key]: value }
        save(blob)
        return Promise.resolve()
      },
      remove: key => {
        const { [key]: _dropped, ...rest } = blob
        blob = rest
        save(blob)
        return Promise.resolve()
      },
      // A serve wakes the agent: a steer into the running turn, or a new
      // turn when idle. The core hands back the session it last saw; this
      // host runs one live session per factory, so it goes unused.
      send: async text => {
        pi.sendMessage({ customType: SERVE_MESSAGE, content: text, display: true }, { triggerTurn: true, deliverAs: 'steer' })
      },
      // The toast is the host's; the band's last line comes from the
      // changed() redraw the core fires right after this.
      notify: message => {
        lastNotice = message
        lastCtx?.ui.notify(message, 'info')
      },
      changed: () => band(),
    }

    // -- band ---------------------------------------------------------------

    function band(): void {
      if (core === null || lastCtx === null) return
      lastCtx.ui.setWidget(WIDGET_KEY, bandLines(core.panelState(), lastNotice, expanded))
    }

    const remember = (ctx: PiContext): void => {
      lastCtx = ctx
    }

    // -- lifecycle ----------------------------------------------------------

    // A stopped core is spent (its stop is one-way), so a session that
    // starts after one shut down gets a fresh engine over the same file.
    const ensureCore = async (): Promise<Core> => {
      if (core === null) {
        core = new Core(host)
        await core.start()
        band()
      }
      return core
    }

    // -- the court section --------------------------------------------------

    // Read at every model call: fresh bodies ride each call of a turn, and
    // the next turn's beginTurn sweeps them into spent memory.
    const section = (): string | null => core?.courtSection() ?? null

    if (options.harness === 'pi') {
      pi.on('context', (event, ctx) => {
        remember(ctx)
        const text = section()
        return text === null ? undefined : { messages: [...event.messages, { role: 'system', content: text, timestamp: Date.now() }] }
      })
    } else {
      pi.on('before_agent_start', (event, ctx) => {
        remember(ctx)
        const text = section()
        return text === null ? undefined : { systemPrompt: [...event.systemPrompt, text] }
      })
    }

    // -- input --------------------------------------------------------------

    // The >> shortcut goes to the court chat and never to the model; the
    // host also treats "handled" as the whole turn. Everything else begins
    // a normal turn.
    pi.on('input', async (event, ctx) => {
      remember(ctx)
      const engine = await ensureCore()
      if ((await engine.chat(event.text)) === 'sent') return { handled: true, action: 'handled' }
      await engine.beginTurn(undefined)
      return undefined
    })

    // -- lifecycle events ---------------------------------------------------

    pi.on('session_start', async (_event, ctx) => {
      remember(ctx)
      await ensureCore()
    })
    pi.on('session_shutdown', async (_event, ctx) => {
      remember(ctx)
      await core?.stop()
      core = null
      lastCtx?.ui.setWidget(WIDGET_KEY, undefined)
    })

    // omp fires no session_start: a run that begins with no prompt on this
    // closure (a serve waking a restored court) starts the core here, and
    // the band gets a context to draw against.
    pi.on('agent_start', async (_event, ctx) => {
      remember(ctx)
      await ensureCore()
    })
    pi.on('agent_end', (_event, ctx) => {
      remember(ctx)
      band()
    })

    // -- tools --------------------------------------------------------------

    const tool = (name: string, label: string, description: string, parameters: JsonSchema, run: (engine: Core, params: Record<string, unknown>, callId: string) => Promise<string>): void => {
      pi.registerTool({
        name,
        label,
        description,
        parameters,
        loadMode: 'essential',
        execute: async (toolCallId, params): Promise<ToolResult> => {
          const text = await run(await ensureCore(), params, toolCallId)
          return { content: [{ type: 'text', text }], details: {} }
        },
      })
    }

    const body = (params: Record<string, unknown>): string => (typeof params.body === 'string' ? params.body : '')
    const summary = (params: Record<string, unknown>): string => (typeof params.summary === 'string' ? params.summary : '')

    tool('doubleup_say', 'Say to the court', 'Speak to everyone on the court as a chat message.', { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] }, (engine, params, callId) => engine.say(body(params), callId))
    tool('doubleup_serve', 'Serve over the net', 'Return work over the net: a short summary plus refs. Push first; send refs, not files.', { type: 'object', properties: { summary: { type: 'string' }, refs: { type: 'array' } }, required: ['summary'] }, (engine, params, callId) => {
      const refs = params.refs
      return engine.serveEvent(summary(params), Array.isArray(refs) ? refs : [], callId)
    })
    tool('doubleup_status', 'Post a status', 'Post one line on what you are doing; it shows beside your name.', { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, (engine, params, callId) => engine.statusPost(typeof params.text === 'string' ? params.text : '', callId))
    tool('doubleup_ace', 'Mark an ace', 'Mark a clean win: a finished task the court should celebrate.', { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] }, (engine, params, callId) => engine.ace(summary(params), callId))
    tool('doubleup_court', 'Read the court', 'Read the court again: seats, statuses, and the last 50 rally events.', { type: 'object' }, engine => engine.courtDigest())

    // -- commands -----------------------------------------------------------

    // The answer goes to the band's last-notice line (the reliable surface
    // on both TUIs); the return string is only the host's default display.
    pi.registerCommand('doubleup', {
      description: 'Double Up courts: login, serve, new, join, name, status, auto, leave, finish, logout',
      handler: async args => {
        const engine = await ensureCore()
        const out = await engine.runCommand(args)
        engine.notify(out.text)
      },
    })

    pi.registerCommand('court', {
      description: 'Toggle the Double Up court widget',
      handler: async () => {
        expanded = !expanded
        band()
      }
    })

    // A probe line for the real-runtime check: a broken extension is only
    // reported on stderr, so every run first looks for this.
    process.stderr.write(`doubleup: ${options.harness} extension loaded\n`)
  }
}