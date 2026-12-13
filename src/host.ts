// What a host gives the core: a place to keep state, a way to wake the
// agent, a way to reach the person, and the word the server records as the
// harness. Every host adapter implements this; the core imports no host.

import type { FeedEvent, SeatJson } from './state'

export interface CoreHost {
  // The harness name the server records on the seats ("opencode", "pi", "omp").
  readonly harness: string
  cwd(): string
  read(key: 'state' | 'token'): Promise<unknown>
  write(key: 'state' | 'token', value: unknown): Promise<void>
  remove(key: 'token'): Promise<void>
  // Wake the agent with a steer, or ring the person when it cannot be woken.
  send(text: string, session: unknown): Promise<void>
  notify(message: string): void
  // State the UI reads changed; redraw.
  changed(): void
}

// The panel every host UI draws from: the band, the court widget.
export interface PanelState {
  loggedIn: boolean
  matchId: string | null
  matchState: 'waiting' | 'live' | 'finished' | null
  volleyCount: number
  rallyCap: number
  seats: SeatJson[] | null
  inbox: FeedEvent[]
  autoReturn: boolean | null
  lastNotice: string | null
}
