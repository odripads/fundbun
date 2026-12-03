import type {
  ActionPreview,
  AppState,
  AuditActor,
  AuditType,
  BillFinding,
  ChatCard,
  ChatAttachment,
  ChatMessage,
  FinanceContext,
  ISODateTime,
  PendingAction,
  RecurringSeries,
  SuggestedAction,
  ToolCall,
  Transaction,
  TripwireEvent,
} from '../types'
import type { SandboxBank } from '../sandbox/bank'
import type { AiClient } from '../ai/client'
import type { LiveReply } from '../ai/types'
import type { PluginsClient } from '../plugins/client'
import type { LlmClient } from './llm'

export interface AgentLink {
  client: AiClient
  connectionId: string
  /** shown as the author of the reply */
  label: string
  /** names this conversation to the agent; a new key is a fresh agent session */
  sessionKey: string
  /** true the first time this session key is used: the agent has not seen the earlier messages */
  fresh: boolean
  /** aborts when the user presses Stop */
  signal: AbortSignal
}

/**
 * What the controller (src/core/app.ts) exposes to the agent runtime and the tool executors.
 * The runtime never touches storage or React — only this interface.
 */
export interface AgentHost {
  /** current immutable state snapshot */
  state(): AppState
  /** finance context of the current state (throws if not onboarded) */
  ctx(): FinanceContext
  /** derived analyses, memoised by the controller */
  recurring(): RecurringSeries[]
  findings(): BillFinding[]
  now(): ISODateTime
  /**
   * Atomic mutation: the controller deep-clones the state into a draft, hands the recipe the draft plus a live
   * SandboxBank wrapping draft.bank, then commits (persist + notify) if the recipe returns, or discards the draft if
   * it throws (the error propagates). Nested calls join the outer transaction.
   */
  mutate<T>(recipe: (draft: AppState, bank: SandboxBank) => T): T
  /** append a hash-chained audit entry (inside or outside mutate) */
  audit(actor: AuditActor, type: AuditType, summary: string, data?: Record<string, unknown>): void
  /** LLM client when the LLM engine is enabled, consented and reachable — otherwise null (use the offline engine) */
  llm(): LlmClient | null
  /**
   * Tell the host an LLM call just failed (timeout, network, provider error). The controller switches the LLM engine
   * off for a short cool-down so the next messages answer on-device at once instead of waiting for another timeout.
   */
  llmFailed?(error: unknown): void
  /** Tell the host an LLM turn completed, so the cool-down back-off starts from the beginning next time. */
  llmOk?(): void
  /**
   * The agent on this computer that answers (the user connected Claude Code, Codex, …), or null.
   * Its turn is streamed through the FundBun server; FundBun tools it asks for run through the same gate.
   */
  agent?(): AgentLink | null
  /** about the connected model, for prompts and time limits; null on the hosted gateway */
  llmInfo?(): { local: boolean; label: string; onDevice: boolean } | null
  /** publish (or clear) the reply as it is being written */
  live?(reply: LiveReply | null): void
  /** optional Desktop Creator Mode client (null on hosted web builds) */
  plugins?: PluginsClient | null
  /** call after transactions were added: evaluates tripwires, stores events, audits; returns new events */
  afterTransactions(txns: Transaction[]): TripwireEvent[]
}

/** Result of running one tool. */
export interface ToolOutcome {
  ok: boolean
  /** compact JSON-able result (fed to the LLM / grounding check / offline templates) */
  data: unknown
  /** one-line human summary for traces and plan steps */
  summary: string
  /** rich UI cards to attach to the assistant message */
  cards: ChatCard[]
  error?: string
  /** transactions created (for undo) */
  txnIds?: string[]
  /** the result contains untrusted text (bill rawText, memos, imports) → taints the turn */
  untrusted?: boolean
}

/** The agent runtime as the controller sees it. Implemented by src/core/agent/runtime.ts. */
export interface AgentEngine {
  /** run one user turn; appends the user + assistant messages to state.chat and returns the assistant message */
  respond(text: string, opts?: { source?: 'chat' | 'xray'; attachments?: ChatAttachment[] }): Promise<ChatMessage>
  /** route a UI SuggestedAction through the same policy gate (proposedBy 'user' when the user tapped a button) */
  propose(action: SuggestedAction, proposedBy: ToolCall['proposedBy']): Promise<PendingAction>
  /** approve a pending action (PIN required for step_up); re-verifies bindingHash and policy before executing */
  approve(pendingId: string, pin?: string, bankCode?: string): Promise<{ ok: boolean; error?: string; codeRequired?: boolean }>
  reject(pendingId: string): void
  undo(pendingId: string): { ok: boolean; error?: string }
  /** mark expired pending actions (called by the controller on load and before each turn) */
  expire(): void
  /** structured preview for a call (used by the controller for UI-initiated proposals) */
  preview(call: ToolCall): ActionPreview
}

export type AgentEngineFactory = (host: AgentHost) => AgentEngine
