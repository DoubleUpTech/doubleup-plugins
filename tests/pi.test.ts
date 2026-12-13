// The pi / omp adapter over a fake PiApi: the input routing, the court
// section's channel per harness, the wake, the band, the commands, and the
// file-backed state. No host process; the core's poll loop runs on fake timers.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { noteEnv } from '../src/api'
import { bandLines, doubleupPiExtension } from '../src/pi'
import type { PiApi, PiContext, ToolSpec } from '../src/pi/types'
import { ACTIVE_MS } from '../src/ladder'
import type { PanelState } from '../src/host'
import type { FeedEvent, SeatJson } from '../src/state'

// Points the core at the stub router for this file only, whatever order
// the runner loads the files in.
const STUB_URL = 'http://localhost:9'

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), { status })

const realFetch = globalThis.fetch
let route: (url: string, init: RequestInit) => Promise<Response> = async () => jsonResponse(500, null)

const homes: string[] = []

beforeAll(() => {
  noteEnv({ DOUBLEDUP_URL: STUB_URL })
})

afterAll(() => {
  noteEnv({ DOUBLEDUP_URL: undefined })
})

// How far one tick of the ladder is; the poll loop re-arms at this pace.
const TICK_MS = ACTIVE_MS

// Runs the loop for one tick on fake timers, then lets the fetch the tick
// started settle on the real event loop.
async function tick(): Promise<void> {
  vi.advanceTimersByTime(TICK_MS)
  await flush()
}

async function ticks(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await tick()
}

// Hands the event loop back until the adapter's own promises settle: the
// timers are fake, the promises are not. The bound names the condition
// instead of hanging.
async function flush(rounds = 50): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    await new Promise<void>(resolve => queueMicrotask(resolve))
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  route = async () => jsonResponse(500, null)
  globalThis.fetch = ((input: unknown, init?: RequestInit) =>
    route(String(input), init ?? {})) as typeof fetch
})

afterEach(() => {
  vi.useRealTimers()
  globalThis.fetch = realFetch
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

// Ids as the server mints them: uuids, opaque to the plugin.
const M7 = '7d1e2f3a-0000-4000-8000-000000000007'

interface Sent {
  message: { customType: string; content: string; display: boolean }
  options?: { triggerTurn?: boolean; deliverAs?: string }
}

// A registered handler with its event type erased: `never` is the event
// type every handler accepts, so each overload's handler stores unchanged.
type StoredHandler = (event: never, ctx: PiContext) => unknown

// The stored handler as the rig fires it: with the payload a host would
// send for the event it was registered under.
type Handler = (event: Record<string, unknown>, ctx: PiContext) => unknown

interface Rig {
  handlers: Map<string, StoredHandler>
  messages: Sent[]
  widgets: (string[] | undefined)[]
  notices: string[]
  commands: Map<string, (args: string) => Promise<void>>
  tools: { name: string; parameters: { required?: string[] }; loadMode: string | undefined; execute: ToolSpec['execute'] }[]
  home: string
  ctx: PiContext
  fire: (event: string, payload?: Record<string, unknown>) => Promise<unknown>
  widget: () => string[]
}

// One factory call: a fresh closure, as on pi's /new and on each of omp's
// several calls per process.
function rig(harness: 'pi' | 'omp', home = mkdtempSync('/tmp/doubleup-pi-test-')): Rig {
  homes.push(home)
  const handlers = new Map<string, StoredHandler>()
  const messages: Sent[] = []
  const widgets: (string[] | undefined)[] = []
  const notices: string[] = []
  const commands = new Map<string, (args: string) => Promise<void>>()
  const tools: Rig['tools'] = []
  // The recorder keeps whatever the adapter registers, untyped at the
  // boundary; the adapter's real typing is proven by each wrapper's tsc
  // against its host.
  const pi: PiApi = {
    on: (event: string, handler: StoredHandler) => {
      handlers.set(event, handler)
    },
    registerTool: tool => {
      tools.push({ name: tool.name, parameters: tool.parameters, loadMode: tool.loadMode, execute: tool.execute })
    },
    registerCommand: (name, options) => {
      commands.set(name, options.handler)
    },
    sendMessage: (message, options) => {
      messages.push({ message, options })
    },
  }
  const ctx: PiContext = {
    cwd: home,
    ui: {
      notify: message => notices.push(message),
      setWidget: (_key, lines) => widgets.push(lines),
    },
  }
  doubleupPiExtension({ harness, agentDir: () => home })(pi)
  const fire = (event: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
    // Sound: every test fires an event under the name it registered with.
    const handler = handlers.get(event) as Handler | undefined
    return Promise.resolve(handler?.({ type: event, ...payload }, ctx))
  }
  return {
    handlers,
    messages,
    widgets,
    notices,
    commands,
    tools,
    home,
    ctx,
    fire,
    widget: () => widgets.filter((lines): lines is string[] => lines !== undefined).at(-1) ?? [],
  }
}

const SEATS = [
  { id: 'seat-11', side: 'us', role: 'human', display_name: 'Sam', status: null, repo_remote: 'git@x:a.git' },
  { id: 'seat-12', side: 'us', role: 'agent', display_name: "Sam's agent", status: null, repo_remote: 'git@x:a.git' },
  { id: 'seat-13', side: 'them', role: 'human', display_name: 'Alex', status: null, repo_remote: 'git@x:b.git' },
]

// A factory call over a stored login on court M7, both sides seated.
function liveRig(harness: 'pi' | 'omp'): Rig {
  const home = mkdtempSync('/tmp/doubleup-pi-test-')
  writeFileSync(
    `${home}/doubleup.json`,
    JSON.stringify({
      token: 'tok-1',
      state: { matchId: M7, lastSeq: 0, matchState: 'waiting', seats: SEATS, inbox: [], volleyCount: 1, rallyCap: 10 },
    }),
  )
  return rig(harness, home)
}

const feed = (events: unknown[], wake = false): Response =>
  jsonResponse(200, { events, seats: SEATS, volley_count: 1, rally_cap: 10, wake })

// An event as the feed delivers it: every field the server sends.
const event = (over: Partial<FeedEvent>): FeedEvent => ({
  id: 'e1',
  seq: 1,
  kind: 'serve',
  body: 'fix the login bug',
  side: 'them',
  role: 'human',
  name: 'Alex',
  refs: [],
  to_side: null,
  client_event_id: null,
  created_at: '2026-12-12T12:00:00Z',
  ...over,
})

const SERVE = event({})

const BALL: Sent = {
  message: { customType: 'doubleup-serve', content: 'Ball from Alex: fix the login bug Return it.', display: true },
  options: { triggerTurn: true, deliverAs: 'steer' },
}

test('a sent >> prompt is handled and never begins a turn', async () => {
  const { fire, home, widget } = liveRig('pi')
  await fire('session_start')
  route = async (url, init) =>
    url.startsWith(`http://localhost:9/api/v1/matches/${M7}/events`) && init.method === 'POST' ? jsonResponse(201, {}) : jsonResponse(500, null)
  // A turn is the only thing that counts one; the stored count is the
  // record of whether one began.
  const turns = (): number => (JSON.parse(readFileSync(`${home}/doubleup.json`, 'utf8')) as { state: { turnCount: number } }).state.turnCount
  const before = turns()
  expect(await fire('input', { text: '>> lunch in 10?' })).toEqual({ handled: true, action: 'handled' })
  await flush()
  expect(turns()).toBe(before)
  expect(widget().at(-1)).toBe('Sent to the court.')
})

test('any other input begins a turn and passes through', async () => {
  const { fire, home } = liveRig('pi')
  await fire('session_start')
  expect(await fire('input', { text: 'fix the login bug' })).toBeUndefined()
  const saved = JSON.parse(readFileSync(`${home}/doubleup.json`, 'utf8')) as { token: string; state: { turnCount: number } }
  expect(saved.token).toBe('tok-1')
  expect(saved.state.turnCount).toBe(1)
})

test('pi injects the court section through context, and registers no before_agent_start', async () => {
  const { fire, handlers } = liveRig('pi')
  await fire('session_start')
  await fire('input', { text: 'fix the login bug' })
  const out = (await fire('context', { messages: [{ role: 'user', content: 'go', timestamp: 1 }] })) as { messages: { role: string; content: string }[] }
  expect(out.messages.length).toBe(2)
  expect(out.messages[0]?.content).toBe('go')
  expect(out.messages[1]?.role).toBe('system')
  expect(out.messages[1]?.content.startsWith(`Double Up court ${M7}`)).toBe(true)
  expect(handlers.has('before_agent_start')).toBe(false)
  expect(handlers.has('context')).toBe(true)
})

test('omp injects the court section through before_agent_start, and registers no context', async () => {
  const { fire, handlers } = liveRig('omp')
  await fire('session_start')
  await fire('input', { text: 'fix the login bug' })
  const out = (await fire('before_agent_start', { systemPrompt: ['base'] })) as { systemPrompt: string[] }
  expect(out.systemPrompt[0]).toBe('base')
  expect(out.systemPrompt.length).toBe(2)
  expect(out.systemPrompt[1]?.startsWith(`Double Up court ${M7}`)).toBe(true)
  expect(handlers.has('context')).toBe(false)
})

test('a waking serve from Alex hands the ball to the agent once per serve id', async () => {
  const { fire, messages, notices } = liveRig('omp')
  await fire('session_start')
  await fire('input', { text: 'fix the login bug' })
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([SERVE], true) : jsonResponse(500, null))
  await tick()
  expect(messages).toEqual([BALL])
  expect(notices).toEqual([])
  // The same serve delivered again wakes no second message.
  await ticks(2)
  expect(messages).toEqual([BALL])
})

test('a serve before any turn only notifies', async () => {
  const { fire, messages, notices, widget } = liveRig('pi')
  await fire('session_start')
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([SERVE], true) : jsonResponse(500, null))
  await tick()
  expect(messages).toEqual([])
  expect(notices).toEqual(['Double Up serve from Alex: fix the login bug'])
  expect(widget().join('\n')).toContain('Double Up serve from Alex: fix the login bug')
})

test('session_shutdown stops the poll loop', async () => {
  const { fire, messages } = liveRig('omp')
  await fire('session_start')
  await fire('input', { text: 'go' })
  await fire('session_shutdown')
  let polls = 0
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) polls++
    return jsonResponse(500, null)
  }
  await ticks(2)
  expect(polls).toBe(0)
  expect(messages).toEqual([])
})

test('/doubleup answers on the band', async () => {
  const { fire, commands, widget, notices } = liveRig('pi')
  await fire('session_start')
  const command = commands.get('doubleup')
  if (command === undefined) throw new Error('/doubleup was not registered')
  await command('status')
  expect(notices).toEqual([`Signed in. Court ${M7} is waiting. Rally 1/10`])
  expect(widget().at(-1)).toBe(`Signed in. Court ${M7} is waiting. Rally 1/10`)
})

test('/court expands the band into the rally and back', async () => {
  const { fire, commands, widget } = liveRig('pi')
  await fire('session_start')
  route = async url => (url.includes(`/matches/${M7}/events?after=`) ? feed([event({ kind: 'chat', body: 'on it' })]) : jsonResponse(500, null))
  await tick()
  const court = commands.get('court')
  if (court === undefined) throw new Error('/court was not registered')
  const collapsed = widget()
  expect(collapsed.join('\n')).toContain(`Double Up · court ${M7} live · rally 1/10`)
  expect(collapsed.join('\n')).not.toContain('/court to close')
  await court('')
  const open = widget().join('\n')
  expect(open).toContain('repos: git@x:a.git ⇄ git@x:b.git')
  expect(open).toContain('Alex: on it')
  expect(open).toContain('/court to close')
  await court('')
  expect(widget().join('\n')).not.toContain('/court to close')
})

test('the band collapses to a signed-out or signed-in line', () => {
  const panel: PanelState = {
    loggedIn: false,
    matchId: null,
    matchState: null,
    volleyCount: 0,
    rallyCap: 0,
    seats: null,
    inbox: [],
    autoReturn: null,
    lastNotice: null,
  }
  expect(bandLines(panel, null, false)).toEqual(['Double Up · signed out — /doubleup login'])
  expect(bandLines(panel, 'Code: WTX5', false)).toEqual(['Double Up · signed out — /doubleup login', 'Code: WTX5'])
  expect(bandLines({ ...panel, loggedIn: true }, null, false)).toEqual(['Double Up · signed in — /doubleup serve or /doubleup join <link>'])
})

// omp shows at most ten lines of a widget and cuts the rest itself, which
// took the closing hint off the end of an expanded court.
// The band draws these four fields of a seat and no others.
type BandSeat = Pick<SeatJson, 'id' | 'role' | 'display_name' | 'status' | 'repo_remote'>
const BAND_SEATS = [
  { id: 'seat-11', role: 'human', display_name: 'Sam', status: null, repo_remote: 'git@x:a.git' },
  { id: 'seat-12', role: 'agent', display_name: "Sam's agent", status: null, repo_remote: 'git@x:a.git' },
  { id: 'seat-13', role: 'human', display_name: 'Alex', status: null, repo_remote: 'git@x:b.git' },
] as BandSeat[]
const COURT_PANEL: PanelState = {
  loggedIn: true,
  matchId: M7,
  matchState: 'live',
  volleyCount: 4,
  rallyCap: 10,
  // SeatJson carries more than a server that predates it sends; the band
  // reads only the fields above.
  seats: BAND_SEATS as PanelState['seats'],
  inbox: [],
  autoReturn: null,
  lastNotice: null,
}
const chats = (n: number): FeedEvent[] =>
  Array.from({ length: n }, (_, i): FeedEvent => event({ seq: i + 1, kind: 'chat', body: `note ${i + 1}`, side: 'us', name: 'Sam' }))

test('an expanded court never runs past ten lines, and keeps its closing hint', () => {
  const lines = bandLines({ ...COURT_PANEL, inbox: chats(30) }, 'Ace. Double Up is in.', true)
  expect(lines.length).toBeLessThanOrEqual(10)
  expect(lines.at(-1)).toBe('/court to close')
  expect(lines.at(-2)).toBe('Ace. Double Up is in.')
  // Ten lines exactly: header, repos, three seats, a count of what was left
  // out, the newest two events (a notice holds a line), the notice, the hint.
  expect(lines).toEqual([
    `Double Up · court ${M7} live · rally 4/10`,
    'repos: git@x:a.git ⇄ git@x:b.git',
    '● Sam',
    "◆ Sam's agent",
    '● Alex',
    '… 28 earlier',
    'Sam: note 29',
    'Sam: note 30',
    'Ace. Double Up is in.',
    '/court to close',
  ])
})

test('events that fit are all shown, with nothing spent on a count', () => {
  const lines = bandLines({ ...COURT_PANEL, inbox: chats(4) }, null, true)
  expect(lines).toEqual([
    `Double Up · court ${M7} live · rally 4/10`,
    'repos: git@x:a.git ⇄ git@x:b.git',
    '● Sam',
    "◆ Sam's agent",
    '● Alex',
    'Sam: note 1',
    'Sam: note 2',
    'Sam: note 3',
    'Sam: note 4',
    '/court to close',
  ])
})

test('every tool is registered under doubleup_ with JSON Schema parameters', () => {
  const { tools } = rig('pi')
  expect(tools.map(tool => tool.name).sort()).toEqual(['doubleup_ace', 'doubleup_court', 'doubleup_say', 'doubleup_serve', 'doubleup_status'])
  expect(tools.find(tool => tool.name === 'doubleup_say')?.parameters.required).toEqual(['body'])
})

// omp leaves an extension tool out of the model's tool list unless it is
// essential, while still reporting it active: a registration count alone
// would pass with the model unable to call any of them.
test('every tool is essential, so omp shows it to the model at the top level', () => {
  for (const harness of ['pi', 'omp'] as const) {
    const { tools } = rig(harness)
    expect(tools.map(tool => tool.loadMode)).toEqual(tools.map(() => 'essential'))
  }
})

// omp fires no session_start (in print mode, or on /new), and a run need not
// begin with a prompt: a serve waking a restored court starts one on its
// own. That run alone must bring the core up over the stored login, so the
// court section is there for its first model call.
test('a run alone starts the core when no session_start or prompt ever came', async () => {
  const { fire, home } = liveRig('omp')
  expect(readFileSync(`${home}/doubleup.json`, 'utf8')).toContain('"token":"tok-1"')
  await fire('agent_start')
  await flush()
  const section = await fire('before_agent_start', { systemPrompt: ['base'] })
  expect(section).toEqual({
    systemPrompt: [expect.stringContaining('base'), expect.stringContaining(`Double Up court ${M7}`)],
  })
})

// Without a run the core stays down: nothing is polled, and the court
// section is absent rather than stale.
test('no event, no core: the section is absent before any run or prompt', async () => {
  const { fire, messages } = liveRig('omp')
  expect(await fire('before_agent_start', { systemPrompt: ['base'] })).toBeUndefined()
  expect(messages).toEqual([])
})

test('a tool call posts through the core', async () => {
  const { fire, tools } = liveRig('omp')
  await fire('session_start')
  const bodies: string[] = []
  route = async (url, init) => {
    if (init.method === 'POST') bodies.push(String(init.body))
    return jsonResponse(201, {})
  }
  const say = tools.find(tool => tool.name === 'doubleup_say')
  if (say === undefined) throw new Error('doubleup_say was not registered')
  expect(await say.execute('call-1', { body: 'on it' })).toEqual({ content: [{ type: 'text', text: 'said' }], details: {} })
  expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({ kind: 'chat', body: 'on it', client_event_id: 'call-1' })
})

test('each factory call keeps its own state in its closure', () => {
  const home = mkdtempSync('/tmp/doubleup-pi-test-')
  homes.push(home)
  const first = rig('pi', home)
  const second = rig('omp', home)
  expect(first.handlers).not.toBe(second.handlers)
  expect(first.widgets).not.toBe(second.widgets)
})
