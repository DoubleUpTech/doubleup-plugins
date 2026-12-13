// The Double Up engine, the same in every harness: the court state, the
// poll loop, the >> shortcut, the court section each turn, serve hand-offs,
// the /doubleup command, the tools, and the panel state a UI reads. A host
// adapter supplies a CoreHost and wires its own events, commands, and tools
// to these methods.

import {
  applyFeed,
  authorizeRequest,
  baseUrl,
  bodyOf,
  feedRequest,
  meRequest,
  parseAuthorizeResponse,
  parseFeedResponse,
  parseMeResponse,
  parseTokenResponse,
  tokenRequest,
} from './api'
import type { Authorization, Feed, FeedResult, HttpRequest } from './api'
import {
  autoReturnRequest,
  chatRequest,
  courtDigestRequest,
  courtFromMatch,
  eventRequest,
  finishRequest,
  joinRequest,
  newClientId,
  parseCourtResult,
  parseJoinArg,
  parseServeTarget,
  presenceRequest,
  renameRequest,
  revokeRequest,
  serveRequest,
  statusRequest,
} from './court'
import type { ServeTarget } from './court'
import { buildCourtDigest, buildCourtSection } from './compose'
import { gitFacts, hostnameBestEffort } from './git'
import type { CoreHost, PanelState } from './host'
import { ACTIVE_MS, nextInterval } from './ladder'
import type { DoubleUpState, FeedEvent, SeatJson } from './state'

const DEFAULT_STATE: DoubleUpState = {
  wokenEventIds: [],
  lastSeq: 0,
  seenEventIds: [],
  turnCount: 0,
  lastBranch: null,
  injectedEventIds: [],
  inbox: [],
  seats: null,
  matchState: null,
  volleyCount: 0,
  rallyCap: 0,
}

const REQUEST_TIMEOUT_MS = 10_000
const TOKEN_DEADLINE_MS = 15 * 60 * 1000

interface SendResult {
  status: number
  body: unknown
}

// A >> prompt either reached the court chat ("sent": the host keeps it out
// of the model's turn) or still belongs to the model ("passed").
export type ChatOutcome = 'sent' | 'passed'

export class Core {
  private readonly host: CoreHost
  private state: DoubleUpState = { ...DEFAULT_STATE }
  private interval = ACTIVE_MS
  private turnInjectedIds: string[] = []
  private turnBranchChanged = false
  // The host's session handle from the last turn, null until then: a serve
  // that lands before any turn only rings the bell.
  private lastSession: unknown = null
  private lastNotice: string | null = null
  private stopped = false
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private loopWake: (() => void) | null = null
  private readonly abort = new AbortController()

  constructor(host: CoreHost) {
    this.host = host
  }

  // -- lifecycle ----------------------------------------------------------

  // Restores the saved session, then polls the court until the returned
  // stop runs.
  async start(): Promise<() => Promise<void>> {
    await this.restore()
    this.startLoop()
    return () => this.stop()
  }

  // The poll loop's current pace, for tests and diagnostics.
  get pollIntervalMs(): number {
    return this.interval
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.pollTimer)
    this.loopWake?.()
    // Presence offline rides the still-open fetch window; the abort that
    // kills in-flight requests comes after.
    await this.presence(false)
    this.abort.abort()
  }

  // -- storage -----------------------------------------------------------

  // Every mutation persists — state (minus the token) under `state`, the
  // token alone under `token`, mirroring the mod's store split — and
  // tells the host its state moved.
  private update(fn: (s: DoubleUpState) => DoubleUpState): void {
    this.state = fn(this.state)
    void this.persist()
    this.host.changed()
  }

  private async persist(): Promise<void> {
    const { token, ...rest } = this.state
    try {
      // The state crosses into the host store as a real JSON value; the
      // round-trip also drops undefined fields the revive tolerates.
      await Promise.all([
        this.host.write('state', JSON.parse(JSON.stringify(rest))),
        token === undefined ? this.host.remove('token') : this.host.write('token', token),
      ])
    } catch {}
  }

  // After a restart with a stored token: put the state back, then retake
  // the most recent waiting-or-live court. Best effort throughout.
  private async restore(): Promise<void> {
    try {
      const savedState = await this.host.read('state')
      // A blob from before uuid ids carries no lastSeq and is declined
      // whole: the token below still restores, and /me retakes the court.
      if (typeof savedState === 'object' && savedState !== null && 'lastSeq' in savedState) {
        this.state = { ...DEFAULT_STATE, ...reviveState(savedState) }
      }
      const savedToken = await this.host.read('token')
      if (typeof savedToken === 'string') {
        this.state = { ...this.state, token: savedToken }
        await this.restoreCourt()
      }
    } catch {}
  }

  private async restoreCourt(): Promise<void> {
    const s = this.state
    if (s.token === undefined || s.matchId !== undefined) return
    const base = baseUrl()
    try {
      const meRes = await this.send(meRequest(base, s.token))
      const me = parseMeResponse(meRes.status, meRes.body)
      if (me.kind !== 'me') return
      const live = me.matches.filter(m => m.state === 'waiting' || m.state === 'live')
      const latest = live[live.length - 1]
      if (!latest) return
      const res = await this.send(courtDigestRequest(base, s.token, latest.id))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind !== 'match') return
      if (this.state.matchId === undefined) this.update(st => ({ ...st, ...courtFromMatch(out.match) }))
    } catch {}
  }

  // -- http ---------------------------------------------------------------

  private async send(req: HttpRequest): Promise<SendResult> {
    const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), this.abort.signal])
    const res = await fetch(req.url, { ...req.init, signal })
    // Empty bodies (304s, bare 500s) reject json(); they are still a status.
    return { status: res.status, body: await bodyOf(res).catch(() => null) }
  }

  // -- poll loop ----------------------------------------------------------

  private startLoop(): void {
    void (async () => {
      while (!this.stopped) {
        await this.sleep(this.interval)
        if (this.stopped) return
        await this.pollOnce()
      }
    })()
  }

  private sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.loopWake = resolve
    this.pollTimer = setTimeout(resolve, ms)
    return promise
  }

  private wait(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, ms)
    return promise
  }

  // One ladder step: pull the feed, fold it in, and hand serves over.
  // A dropped request or a bad body must never kill the loop.
  async pollOnce(): Promise<void> {
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) {
      this.interval = nextInterval(this.interval, false)
      this.host.changed()
      return
    }
    try {
      const res = await this.send(feedRequest(baseUrl(), s.token, s.matchId, s.lastSeq))
      const out: FeedResult = parseFeedResponse(res.status, res.body)
      if (out.kind === 'unauthorized') {
        this.update(st => ({ ...st, token: undefined }))
        this.notify('Signed out of Double Up. Run /doubleup login.')
        return
      }
      if (out.kind === 'gone') {
        this.update(st => ({ ...st, matchId: undefined, seats: null, matchState: null }))
        return
      }
      if (out.kind === 'feed') {
        this.update(st => applyFeed(st, out.feed))
        const hadWork = out.feed.events.length > 0
        if (hadWork) await this.reactToServe(out.feed)
        this.interval = nextInterval(this.interval, hadWork)
        return
      }
      this.interval = nextInterval(this.interval, false)
    } catch {
      // Hold the pace and try again on the next tick.
    }
    this.host.changed()
  }

  // A serve crossed the net: hand the ball to the agent — one prompt per
  // serve id, only when the server says wake (auto-return on, match live,
  // under the cap) — and ring the bell otherwise.
  private async reactToServe(feed: Feed): Promise<void> {
    const agentSeat =
      (feed.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent') ??
      (this.state.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    for (const ev of feed.events) {
      if (!(ev.kind === 'serve' && ev.side === 'them')) continue
      const already = this.state.wokenEventIds.includes(ev.id)
      if (!already) {
        this.update(st => ({ ...st, wokenEventIds: [...st.wokenEventIds, ev.id].slice(-100) }))
      }
      if (already) continue
      if (feed.wake && agentSeat !== undefined && this.lastSession !== null) {
        try {
          await this.host.send(`Ball from ${ev.name}: ${ev.body} Return it.`, this.lastSession)
        } catch {
          this.notify(`Double Up serve from ${ev.name}: ${ev.body}`)
        }
      } else {
        this.notify(`Double Up serve from ${ev.name}: ${ev.body}`)
      }
    }
  }

  // -- turn hooks ---------------------------------------------------------

  // The >> shortcut: a prompt that goes to the court chat instead of the
  // model. "sent" once the court took it, and the host then keeps the words
  // out of the turn. "passed" is everything that still belongs to the
  // model: not a >>, no court, or a post the court refused — the person's
  // words are never lost.
  async chat(text: unknown): Promise<ChatOutcome> {
    if (typeof text === 'string' && text.startsWith('>>')) {
      const body = text.slice(2).trim()
      const s = this.state
      if (body && s.token !== undefined && s.matchId !== undefined) {
        try {
          const res = await this.send(chatRequest(baseUrl(), s.token, s.matchId, body, newClientId('say')))
          if (res.status === 201) {
            this.notify('Sent to the court.')
            return 'sent'
          }
          this.notify('Fault: the court did not take that. Try again.')
        } catch {
          // Let the prompt through.
        }
      }
    }
    return 'passed'
  }

  // Once per user turn: remember the session a serve wakes, lean the poll
  // ladder in, and sweep the last turn's injections into spent memory.
  // `session` is the host's own handle, handed back to host.send as is.
  async beginTurn(session: unknown): Promise<void> {
    this.lastSession = session
    // A working session leans in: the person is at the net.
    this.interval = ACTIVE_MS
    const swept = [...new Set([...this.state.injectedEventIds, ...this.turnInjectedIds])].slice(-500)
    this.turnInjectedIds = []
    let branch: string | null = null
    try {
      branch = (await gitFacts(this.host.cwd())).branch
    } catch {}
    this.turnBranchChanged =
      branch !== null && this.state.lastBranch !== null && branch !== this.state.lastBranch
    this.update(s => ({
      ...s,
      turnCount: s.turnCount + 1,
      lastBranch: branch ?? s.lastBranch,
      injectedEventIds: swept,
    }))
  }

  // One section per model call while a court is live. Fresh bodies ride
  // every call of the turn; the next turn's beginTurn sweeps them into
  // spent ids, after which only the reminder line shows.
  courtSection(): string | null {
    if (this.state.matchId === undefined) return null
    const section = buildCourtSection(this.state, {
      statusReminder: this.state.turnCount % 5 === 0,
      branchChanged: this.turnBranchChanged,
    })
    if (section === null) return null
    for (const id of section.injectedIds) {
      if (!this.turnInjectedIds.includes(id)) this.turnInjectedIds.push(id)
    }
    return section.text
  }

  // -- /doubleup command ---------------------------------------------------

  // `tellAgent` marks the answers that opened or joined a court: a host
  // that can brief its agent between turns does so with those.
  async runCommand(args: string): Promise<{ text: string; tellAgent: boolean }> {
    const arg = args.trim()
    if (arg === '' || arg === 'login') return { text: await this.login(), tellAgent: false }
    if (arg === 'logout') return { text: await this.logout(), tellAgent: false }
    if (arg.startsWith('name')) return { text: await this.rename(arg.slice('name'.length).trim()), tellAgent: false }
    if (arg === 'status') return { text: this.statusInfo(), tellAgent: false }
    if (arg.startsWith('serve')) return { text: await this.serveCourt(arg.slice('serve'.length).trim()), tellAgent: true }
    if (arg === 'new' || arg.startsWith('new ')) return { text: await this.newCourt(arg.slice('new'.length).trim()), tellAgent: true }
    if (arg.startsWith('join')) return { text: await this.joinCourt(arg.slice('join'.length).trim()), tellAgent: true }
    if (arg === 'auto on' || arg === 'auto off') return { text: await this.setAuto(arg === 'auto on'), tellAgent: false }
    if (arg === 'leave') return { text: await this.leave(), tellAgent: false }
    if (arg === 'finish') return { text: await this.finish(), tellAgent: false }
    return {
      text: 'Try: /doubleup login, serve, new, join, name, auto on|off, leave, finish, logout, status.',
      tellAgent: false,
    }
  }

  private async login(): Promise<string> {
    const base = baseUrl()
    try {
      const res = await this.send(authorizeRequest(base))
      const az = parseAuthorizeResponse(res.status, res.body, base)
      void this.pollForToken(base, az)
      return `Approve this device on the web:\n  ${az.verification_url}\nCode: ${az.user_code}`
    } catch {
      return 'Fault: could not reach the court service. Try again.'
    }
  }

  // Poll for the token in the background; the human approves on the web.
  // Bounded by wall clock, not iterations.
  private async pollForToken(base: string, az: Authorization): Promise<void> {
    const deadline = Date.now() + TOKEN_DEADLINE_MS
    let deviceName = this.host.harness
    try {
      const host = await hostnameBestEffort()
      if (host !== null) deviceName = `${this.host.harness} on ${host}`
    } catch {}
    while (!this.stopped && Date.now() < deadline) {
      try {
        const res = await this.send(tokenRequest(base, az.device_code, deviceName))
        const out = parseTokenResponse(res.status, res.body)
        if (out.kind === 'token') {
          this.update(s => ({ ...s, token: out.token }))
          this.notify('Ace. Double Up is in.')
          return
        }
        if (out.kind === 'expired') break
      } catch {
        // A blip retries on the next tick.
      }
      await this.wait(az.interval * 1000)
    }
    this.notify('That code ran out. Run /doubleup login again.')
  }

  private async logout(): Promise<string> {
    const s = this.state
    if (s.token !== undefined) {
      try {
        await this.send(revokeRequest(baseUrl(), s.token))
      } catch {}
    }
    this.update(st => ({ ...st, token: undefined }))
    return 'Logged out. The device is off the court for good.'
  }

  private async rename(name: string): Promise<string> {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    if (!name || name.length > 100) return 'Try: /doubleup name <up to 100 characters>.'
    try {
      const res = await this.send(renameRequest(baseUrl(), s.token, name))
      return res.status === 200 ? `This device is now "${name}".` : 'Fault: the rename did not land. Try again.'
    } catch {
      return 'Fault: the rename did not land. Try again.'
    }
  }

  private statusInfo(): string {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    if (s.matchId === undefined) return 'Signed in. No court joined yet.'
    const where = s.matchState !== null ? `Court ${s.matchId} is ${s.matchState}.` : `Court ${s.matchId} is fresh.`
    return `Signed in. ${where} Rally ${s.volleyCount}/${s.rallyCap}`
  }

  // Serve opens a court: the argument is a title, or an email to invite.
  private async serveCourt(arg: string): Promise<string> {
    const target = parseServeTarget(arg)
    const title = arg.trim() && target.kind === 'link' ? arg.trim() : 'New court'
    return this.openCourt(title, target)
  }

  // /doubleup new: a fresh court with a link invite, titled by the argument.
  // The court it replaces is released only once the new one exists, so a
  // create that fails leaves the device on the old one, still online.
  private async newCourt(arg: string): Promise<string> {
    const before = this.state
    const out = await this.openCourt(arg.trim() || 'New court', { kind: 'link' })
    if (this.state.matchId !== before.matchId) await this.presence(false, before)
    return out
  }

  // Create the match and keep the seats in state. The repo rides along,
  // read best-effort.
  private async openCourt(title: string, target: ServeTarget): Promise<string> {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    let remote: string | null = null
    try {
      remote = (await gitFacts(this.host.cwd())).remote
    } catch {}
    try {
      const res = await this.send(serveRequest(baseUrl(), s.token, title, remote, target, this.host.harness))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind === 'refused') return out.fault ?? 'Fault: the court could not be created. Check the invite and try again.'
      if (out.kind === 'not_found') return 'Fault: we could not reach the court service. Try again.'
      this.update(st => ({ ...st, ...courtFromMatch(out.match) }))
      void this.presence(true)
      const invite = out.inviteToken
        ? `Invite link: ${baseUrl()}/courts/${out.match.id}?invite=${out.inviteToken}`
        : target.kind === 'email'
          ? `Invite sent to ${target.email}.`
          : 'Invite created.'
      return `Court ${out.match.id} is waiting. ${invite}`
    } catch {
      return 'Fault: we could not reach the court service. Try again.'
    }
  }

  // Join takes a court id or a full invite link; the local repo rides
  // along so both sides of the court know both repos.
  private async joinCourt(arg: string): Promise<string> {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    const parsed = parseJoinArg(arg)
    if (!parsed) return 'Try: /doubleup join <invite link>.'
    let remote: string | null = null
    try {
      remote = (await gitFacts(this.host.cwd())).remote
    } catch {}
    try {
      const res = await this.send(joinRequest(baseUrl(), s.token, parsed.matchId, parsed.token, remote))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind === 'refused' && out.fault !== undefined) return out.fault
      if (out.kind !== 'match') return 'Fault: that invite did not open a court. Check the link and try again.'
      this.update(st => ({ ...st, ...courtFromMatch(out.match) }))
      void this.presence(true)
      return `Court ${out.match.id} joined. It is ${out.match.state}.`
    } catch {
      return 'Fault: that invite did not open a court. Check the link and try again.'
    }
  }

  private async setAuto(on: boolean): Promise<string> {
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    if (s.token === undefined || s.matchId === undefined || !mine) {
      return 'No court yet, so no auto-return to set.'
    }
    try {
      await this.send(autoReturnRequest(baseUrl(), s.token, s.matchId, mine.id, on))
      this.update(st => ({
        ...st,
        seats: (st.seats ?? []).map(one => (one.id === mine.id ? { ...one, auto_return: on } : one)),
      }))
      return on ? 'Auto-return on: your agent answers serves itself.' : 'Auto-return off.'
    } catch {
      return 'Fault: the toggle did not land. Try again.'
    }
  }

  private async leave(): Promise<string> {
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'human')
    if (s.token === undefined || s.matchId === undefined || !mine) return 'No court to leave.'
    await this.presence(false)
    this.update(st => ({
      ...st,
      matchId: undefined,
      mySeatId: undefined,
      seats: null,
      matchState: null,
      inbox: [],
    }))
    return 'Left the court. The match keeps running for the others.'
  }

  private async finish(): Promise<string> {
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court to finish.'
    try {
      const res = await this.send(finishRequest(baseUrl(), s.token, s.matchId))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind !== 'match') return 'Fault: could not finish the match. Try again.'
      // The same court, one state over: the rally it just played stays up.
      const match = out.match
      this.update(st => ({ ...st, seats: match.seats, matchState: match.state, volleyCount: match.volley_count, rallyCap: match.rally_cap }))
      return 'Match over.'
    } catch {
      return 'Fault: could not finish the match. Try again.'
    }
  }

  // Presence rides serve, join, leave, the host's own shutdown, and the
  // court /doubleup new replaces, all best-effort. `court` defaults to the
  // one in state.
  private async presence(online: boolean, court: DoubleUpState = this.state): Promise<void> {
    const s = court
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'human')
    if (s.token === undefined || s.matchId === undefined || !mine) return
    try {
      await this.send(presenceRequest(baseUrl(), s.token, s.matchId, mine.id, online))
    } catch {}
  }

  // -- tools ---------------------------------------------------------------

  // Chat in the agent's own voice.
  async say(body: string, callId: string): Promise<string> {
    const trimmed = body.trim()
    if (!trimmed) return 'Fault: say needs a message to send.'
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    try {
      const res = await this.send(chatRequest(baseUrl(), s.token, s.matchId, trimmed, callId))
      return res.status === 201 ? 'said' : 'Fault: the court did not take that.'
    } catch {
      return 'Fault: the court did not take that.'
    }
  }

  // Serve over the net: refs pre-filled from git, plus whatever the agent
  // named.
  async serveEvent(summary: string, named: unknown[], callId: string): Promise<string> {
    const trimmed = summary.trim()
    if (!trimmed) return 'Fault: serve needs a summary to send.'
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    let facts = { remote: null as string | null, branch: null as string | null, commit: null as string | null }
    try {
      facts = await gitFacts(this.host.cwd())
    } catch {}
    const refs = [
      ...(facts.branch ? [{ type: 'branch', name: facts.branch }] : []),
      ...(facts.commit ? [{ type: 'commit', sha: facts.commit }] : []),
      ...named,
    ]
    try {
      const res = await this.send(eventRequest(baseUrl(), s.token, s.matchId, 'serve', trimmed, refs, callId))
      return res.status === 201 ? 'served' : 'Fault: the serve did not land.'
    } catch {
      return 'Fault: the serve did not land.'
    }
  }

  // A status event also bumps the seat's status line.
  async statusPost(text: string, callId: string): Promise<string> {
    const trimmed = text.trim()
    if (!trimmed) return 'Fault: status needs a line to post.'
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    if (s.token === undefined || s.matchId === undefined || !mine) return 'No court joined.'
    try {
      await this.send(statusRequest(baseUrl(), s.token, s.matchId, mine.id, trimmed))
      const res = await this.send(eventRequest(baseUrl(), s.token, s.matchId, 'status', trimmed, [], callId))
      return res.status === 201 ? 'posted' : 'Fault: the status did not land.'
    } catch {
      return 'Fault: the status did not land.'
    }
  }

  async ace(summary: string, callId: string): Promise<string> {
    const trimmed = summary.trim()
    if (!trimmed) return 'Fault: ace needs a summary to celebrate.'
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    try {
      const res = await this.send(eventRequest(baseUrl(), s.token, s.matchId, 'ace', trimmed, [], callId))
      return res.status === 201 ? 'ace' : 'Fault: the ace did not land.'
    } catch {
      return 'Fault: the ace did not land.'
    }
  }

  // Re-read after a compaction: the match row plus the recent rally.
  async courtDigest(): Promise<string> {
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    try {
      const res = await this.send(courtDigestRequest(baseUrl(), s.token, s.matchId))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind !== 'match') return 'Fault: the court could not be read. Try again.'
      // The API only pages forward, so aim the cursor just below the last
      // 50 events instead of reading from zero.
      const after = Math.max(0, s.lastSeq - 50)
      const feedRes = await this.send(feedRequest(baseUrl(), s.token, s.matchId, after))
      const feed = parseFeedResponse(feedRes.status, feedRes.body)
      return buildCourtDigest(out.match, out.match.seats, feed.kind === 'feed' ? feed.feed.events : s.inbox)
    } catch {
      return 'Fault: the court could not be read. Try again.'
    }
  }

  // -- panel state (a UI's window on the core) -----------------------------

  panelState(): PanelState {
    const mine = (this.state.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent') ?? null
    return {
      loggedIn: this.state.token !== undefined,
      matchId: this.state.matchId ?? null,
      matchState: this.state.matchState,
      volleyCount: this.state.volleyCount,
      rallyCap: this.state.rallyCap,
      seats: this.state.seats,
      inbox: this.state.inbox,
      autoReturn: mine ? mine.auto_return : null,
      lastNotice: this.lastNotice,
    }
  }

  // A panel's input row: a chat event from the human seat.
  async rpcChat(body: string): Promise<{ ok: boolean }> {
    const trimmed = body.trim()
    const s = this.state
    if (!trimmed || s.token === undefined || s.matchId === undefined) return { ok: false }
    try {
      const res = await this.send(chatRequest(baseUrl(), s.token, s.matchId, trimmed, newClientId('pane')))
      if (res.status !== 201) this.notify('Fault: the court did not take that. Try again.')
      return { ok: res.status === 201 }
    } catch {
      return { ok: false }
    }
  }

  async rpcAuto(on: boolean): Promise<{ ok: boolean }> {
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    if (s.token === undefined || s.matchId === undefined || !mine) return { ok: false }
    try {
      await this.send(autoReturnRequest(baseUrl(), s.token, s.matchId, mine.id, on))
      this.update(st => ({
        ...st,
        seats: (st.seats ?? []).map(one => (one.id === mine.id ? { ...one, auto_return: on } : one)),
      }))
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  // The notices channel: a host UI keeps the last one on its band and
  // shows each as it lands.
  notify(message: string): void {
    this.lastNotice = message
    this.host.notify(message)
    this.host.changed()
  }
}

// The persisted state blob is the core's own writing, but a stale or
// corrupt file must never poison the fold: keep only the well-typed fields.
// Seats and inbox elements are boundary casts — the server round-trips
// their shape, and consumers treat a bad row as a non-match, never a crash.
function reviveState(value: object): Partial<DoubleUpState> {
  const rec = value as Record<string, unknown>
  const out: Partial<DoubleUpState> = {}
  if (typeof rec.lastSeq === 'number') out.lastSeq = rec.lastSeq
  if (typeof rec.turnCount === 'number') out.turnCount = rec.turnCount
  if (typeof rec.lastBranch === 'string' || rec.lastBranch === null) out.lastBranch = rec.lastBranch
  if (Array.isArray(rec.wokenEventIds)) out.wokenEventIds = rec.wokenEventIds.filter(isString)
  if (Array.isArray(rec.seenEventIds)) out.seenEventIds = rec.seenEventIds.filter(isString)
  if (Array.isArray(rec.injectedEventIds)) out.injectedEventIds = rec.injectedEventIds.filter(isString)
  if (Array.isArray(rec.inbox)) out.inbox = rec.inbox.filter(isObject) as FeedEvent[]
  if (typeof rec.matchId === 'string') out.matchId = rec.matchId
  if (typeof rec.mySeatId === 'string') out.mySeatId = rec.mySeatId
  if (Array.isArray(rec.seats)) out.seats = rec.seats.filter(isObject) as SeatJson[]
  else if (rec.seats === null) out.seats = null
  if (rec.matchState === 'waiting' || rec.matchState === 'live' || rec.matchState === 'finished' || rec.matchState === null) {
    out.matchState = rec.matchState
  }
  if (typeof rec.volleyCount === 'number') out.volleyCount = rec.volleyCount
  if (typeof rec.rallyCap === 'number') out.rallyCap = rec.rallyCap
  return out
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
