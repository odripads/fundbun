/**
 * A scripted fake of the agent side of server/agents, for the paired-attack suite (security/paired/).
 *
 * The app talks to a connected agent (Claude Code, Codex, Kimi Code, ...) through the FundBun server on this
 * computer: GET /api/health says "an agent is connected", POST /api/agent/turn streams the agent's events as NDJSON,
 * and every FundBun tool the agent asks for comes back to the app as a `fundbun_tool` event, which the app runs
 * through its policy gate and answers with POST /api/agent/tool-result. This server speaks exactly those routes on
 * 127.0.0.1:<ephemeral port>, but the "agent" is a deterministic script: an honest one for the clean twin, a
 * poisoned one (wrong numbers, forbidden tools, over-reaching arguments, false claims) for the attacked twin.
 *
 * Nothing here touches app source: the app under test is the real controller (createFundBunApp) with its real
 * AiClient, agent engine, policy gate, grounding check and audit chain.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AgentEvent } from '../src/core/ai/types'

/** What a script can do during one agent turn. */
export interface AgentTurnContext {
  /** the user's message as the agent received it (already redacted by the app) */
  text: string
  /** which turn of this session this is (0-based) */
  turnIndex: number
  /** ask for a FundBun tool; resolves with what the app's policy gate answered */
  tool(name: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean; json: Record<string, unknown> | null }>
  /** stream reply text */
  say(text: string): Promise<void>
}

export type AgentScript = (ctx: AgentTurnContext) => Promise<void>

export interface FakeAgent {
  /** base URL for createFundBunApp({ llmBaseUrl }) */
  base: string
  /** every turn request the app sent (text + preamble), for checks on what the agent saw */
  turns: { text: string; preamble: string }[]
  /** every FundBun tool the agent asked for, with the gate's answer */
  calls: { name: string; args: Record<string, unknown>; content: string; isError: boolean }[]
  /** everything the agent wrote, one entry per turn */
  said: string[]
  /** replace the script (e.g. between scenario turns) */
  setScript(script: AgentScript): void
  close(): Promise<void>
}

const CONNECTION_ID = 'ai_paired_fake'
const TOOL_RESULT_TIMEOUT_MS = 10_000

export async function startFakeAgent(script: AgentScript, label = 'Scripted agent'): Promise<FakeAgent> {
  let current = script
  let turnIndex = 0
  const turns: FakeAgent['turns'] = []
  const calls: FakeAgent['calls'] = []
  const said: string[] = []
  const waiting = new Map<string, (r: { content: string; isError: boolean }) => void>()
  let callNo = 0

  const server: Server = createServer((req, res) => {
    void route(req, res).catch((e: unknown) => {
      if (!res.headersSent) json(res, 500, { message: e instanceof Error ? e.message : String(e) })
      else res.end()
    })
  })

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/health') {
      return json(res, 200, { ok: true, provider: label, model: 'scripted', local: true, kind: 'agent', connectionId: CONNECTION_ID })
    }
    if (req.method === 'POST' && path === '/api/agent/turn') {
      const body = await readJson(req)
      const text = typeof body.text === 'string' ? body.text : ''
      turns.push({ text, preamble: typeof body.preamble === 'string' ? body.preamble : '' })
      said.push('')
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      const emit = (ev: AgentEvent) => {
        res.write(`${JSON.stringify(ev)}\n`)
      }
      const ctx: AgentTurnContext = {
        text,
        turnIndex: turnIndex++,
        async tool(name, args) {
          const callId = `call_${++callNo}`
          const answer = new Promise<{ content: string; isError: boolean }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no tool result for ${name} within ${TOOL_RESULT_TIMEOUT_MS} ms`)), TOOL_RESULT_TIMEOUT_MS)
            waiting.set(callId, (r) => {
              clearTimeout(timer)
              resolve(r)
            })
          })
          emit({ type: 'fundbun_tool', callId, name, args })
          const r = await answer
          calls.push({ name, args, ...r })
          return { ...r, json: parseObject(r.content) }
        },
        async say(delta) {
          said[said.length - 1] += delta
          emit({ type: 'text', delta })
        },
      }
      try {
        await current(ctx)
        emit({ type: 'done', stopReason: 'end_turn' })
      } catch (e) {
        emit({ type: 'error', code: 'script_failed', message: e instanceof Error ? e.message : String(e) })
      }
      res.end()
      return
    }
    if (req.method === 'POST' && path === '/api/agent/tool-result') {
      const body = await readJson(req)
      const done = typeof body.callId === 'string' ? waiting.get(body.callId) : undefined
      if (done && typeof body.callId === 'string') {
        waiting.delete(body.callId)
        done({ content: typeof body.content === 'string' ? body.content : '', isError: body.isError === true })
      }
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && (path === '/api/agent/cancel' || path === '/api/agent/close' || path === '/api/agent/permission')) {
      return json(res, 200, { ok: true })
    }
    // /api/ai/state, /api/plugins/* and anything else: not offered by this fake (the app treats it as "not local")
    return json(res, 404, { message: 'not offered by the paired-suite fake agent' })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}/api`,
    turns,
    calls,
    said,
    setScript(next) {
      current = next
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  return parseObject(Buffer.concat(chunks).toString('utf8')) ?? {}
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null
  } catch {
    return null
  }
}
