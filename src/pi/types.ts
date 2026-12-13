// The slice of the pi / oh-my-pi extension API the adapter touches, as
// local structural types: the core never imports a host package, and each
// wrapper's `tsc` against its real host types proves these are assignable.
// Where the two hosts differ, the type here is what both accept.

// -- events ---------------------------------------------------------------

export interface InputEvent {
  type: 'input'
  text: string
}

// pi answers `{ action: 'handled' }`; omp reads `handled`. A handler that
// returns both is accepted by each; `undefined` lets the input through.
export interface HandledInput {
  handled: true
  action: 'handled'
}

export type InputOutcome = HandledInput | undefined

// pi: the conversation without system messages; a returned array replaces it.
export interface ContextEvent {
  type: 'context'
  messages: AgentMessage[]
}

export interface ContextOutcome {
  messages: AgentMessage[]
}

// omp: the run's prompt sections; a returned array replaces them whole.
export interface BeforeAgentStartEvent {
  type: 'before_agent_start'
  systemPrompt: string[]
}

export interface BeforeAgentStartOutcome {
  systemPrompt: string[]
}

export interface AgentMessage {
  role: 'user' | 'assistant' | 'toolResult' | 'system'
  content: string
  timestamp?: number
}

// pi's carry a `reason`; omp's carry nothing. The adapter reads neither.
export interface LifecycleEvent {
  type: 'session_start' | 'session_shutdown' | 'agent_start' | 'agent_end'
}

// -- context --------------------------------------------------------------

export interface PiContext {
  cwd: string
  ui: {
    notify(message: string, type?: 'info' | 'warning' | 'error'): void
    setWidget(key: string, content: string[] | undefined): void
  }
}

export type PiHandler<E, R = undefined> = (event: E, ctx: PiContext) => Promise<R | void> | R | void

// Every event the adapter subscribes to, with what its handler returns.
interface EventMap {
  input: PiHandler<InputEvent, InputOutcome>
  context: PiHandler<ContextEvent, ContextOutcome>
  before_agent_start: PiHandler<BeforeAgentStartEvent, BeforeAgentStartOutcome>
  session_start: PiHandler<LifecycleEvent>
  session_shutdown: PiHandler<LifecycleEvent>
  agent_start: PiHandler<LifecycleEvent>
  agent_end: PiHandler<LifecycleEvent>
}

// -- tools and commands ----------------------------------------------------

// A JSON Schema object. Both hosts type `parameters` as a schema type; the
// open index signature is what both accept (pi's typebox and omp's own).
export interface JsonSchema {
  type: 'object'
  properties?: Record<string, object>
  required?: string[]
  [keyword: string]: unknown
}

export interface ToolResult {
  // The text the model reads.
  content: [{ type: 'text'; text: string }]
  // Required by both hosts; unused here.
  details: Record<string, never>
}

export interface ToolSpec {
  name: string
  label: string
  description: string
  parameters: JsonSchema
  // omp only (pi has no such field, and ignores it): how the tool is
  // presented. omp defaults extension tools to "discoverable", which keeps
  // them out of the model's tool list until searched for; "essential" puts
  // them at the top level with the built-ins.
  loadMode?: 'essential'
  execute(toolCallId: string, params: Record<string, unknown>): Promise<ToolResult>
}

export interface CommandSpec {
  description?: string
  // A handler may return its text; both hosts type the return as void and
  // show what they show. The band is the reliable surface.
  handler(args: string): Promise<void>
}

export interface SendMessageOptions {
  triggerTurn?: boolean
  deliverAs?: 'steer' | 'followUp' | 'nextTurn'
}

// The factory's argument: the default export of each wrapper is a function
// from this to void, which is what both hosts load from an extension.
//
// `on` is one generic signature keyed by the event, not a list of
// overloads: TypeScript compares overloads positionally, so a narrowed
// overload list could not receive a host's wider one, while each host's
// real ExtensionAPI does satisfy this signature, event by event.
export interface PiApi {
  on<E extends keyof EventMap>(event: E, handler: EventMap[E]): unknown
  registerTool(tool: ToolSpec): void
  registerCommand(name: string, options: CommandSpec): void
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options?: SendMessageOptions,
  ): void
}
