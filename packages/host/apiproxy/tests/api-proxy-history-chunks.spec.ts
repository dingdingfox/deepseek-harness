/**
 * session.history chunk elision: the host omits assistant/chunk streaming
 * deltas from history pages (assistant/message events carry the full content),
 * on both the attached-session path and the detached persistence path.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { CallId, createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import {
  PersistenceCoordinator,
  SessionPersistenceRevision,
  type PersistenceBackend,
  type StoredPrefix,
} from '@deepseek-ai/dsh-session-persistence'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`chunks-${String(nextRpc++)}`), payload }
}

/** One streaming deltas run followed by its full assistant/message event. */
function chunkedAssistant(seq: number, turn: number, step: number, text: string): SessionEvent[] {
  return [
    { type: 'assistant/chunk', seq, time: seq * 10, data: { turn, step, chunk: { type: 'block-start', index: 0, blockType: 'text' } } },
    { type: 'assistant/chunk', seq: seq + 1, time: seq * 10 + 1, data: { turn, step, chunk: { type: 'text-delta', index: 0, text } } },
    { type: 'assistant/chunk', seq: seq + 2, time: seq * 10 + 2, data: { turn, step, chunk: { type: 'block-end', index: 0, block: { type: 'text', text } } } },
    {
      type: 'assistant/message', seq: seq + 3, time: seq * 10 + 3,
      data: {
        turn, step,
        message: createMessage({ role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p', model: 'm' } }),
      },
      surfaceOp: 'append',
    },
  ]
}

/** One user prompt plus one chunked assistant reply plus one tool round. */
function oneRound(startSeq: number, turn: number, prompt: string, reply: string): SessionEvent[] {
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: startSeq, time: startSeq * 10, data: { turn } },
    {
      type: 'user/message', seq: startSeq + 1, time: startSeq * 10 + 1,
      data: createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    },
  ]
  events.push(...chunkedAssistant(startSeq + 2, turn, 1, reply))
  events.push({
    type: 'tool/call', seq: startSeq + 6, time: startSeq * 10 + 6,
    data: { turn, step: 2, callId: CallId('c-t'), name: 'term', arguments: '{"cmd":"echo"}' },
  })
  events.push({
    type: 'tool/result', seq: startSeq + 7, time: startSeq * 10 + 7,
    data: {
      turn, step: 2,
      message: createToolResultMessage({ callId: CallId('c-t'), content: [{ type: 'text', text: 'ok' }], isError: false }),
    },
    surfaceOp: 'append',
  })
  events.push({ type: 'turn/end', seq: startSeq + 8, time: startSeq * 10 + 8, data: { turn, reason: { kind: 'completed' } } })
  return events
}

describe('session.history chunk elision', () => {
  it('omits assistant/chunk deltas on the attached-session path, keeping messages and tool events', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt, { persona: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(AgentRegistry)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const session = ctx.sessions.create(sid('session-chunked'))
    for (const event of oneRound(0, 1, 'prompt', 'reply')) {
      if (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result') {
        session.append(event.type, event.data, { surfaceOp: 'append' })
      } else {
        session.append(event.type, event.data)
      }
    }

    const history = await api.sessions.history(request({ sessionId: session.id, maxMessages: 10 }))
    if (!history.result.ok) throw new Error('history failed')
    const events = history.result.value.events.map(entry => entry.event)
    expect(events.some(event => event.type === 'assistant/chunk')).toBe(false)
    expect(events.map(event => event.type)).toEqual([
      'turn/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end',
    ])
    expect(history.result.value.hasMore).toBe(false)
    // The retained assistant/message still carries the full reply text.
    const message = events.find(event => event.type === 'assistant/message')
    expect(message && 'content' in message.data.message ? message.data.message.content : undefined)
      .toEqual([{ type: 'text', text: 'reply' }])
  })

  it('omits assistant/chunk deltas on the detached persistence path', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt, { persona: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(AgentRegistry)
    const sessionId = sid('session-cold-chunked')
    const stored: StoredPrefix<never> = {
      meta: { version: 0, id: sessionId, createdAt: 1000, cwd: '/proj' },
      events: oneRound(0, 1, 'prompt', 'reply'),
      revision: SessionPersistenceRevision('chunk-elision:1'),
    }
    const backend: PersistenceBackend<never> = {
      name: 'chunk-elision-test',
      loadStored: id => Promise.resolve(id === sessionId ? structuredClone(stored) : undefined),
      readStoredRevision: id => Promise.resolve(
        id === sessionId ? SessionPersistenceRevision('chunk-elision:1') : undefined,
      ),
      appendBatch: () => Promise.resolve(),
      commitRepair: () => Promise.resolve(),
      list: () => Promise.resolve([structuredClone(stored.meta)]),
    }
    const coordinator = new PersistenceCoordinator(ctx, backend)
    ctx.provide('sessionPersistence', {
      list: (signal?: AbortSignal) => backend.list(signal),
      inspect: (id: SessionId, signal?: AbortSignal) => coordinator.inspect(id, signal),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const history = await api.sessions.history(request({ sessionId, maxMessages: 10 }))
    if (!history.result.ok) throw new Error('history failed')
    const events = history.result.value.events.map(entry => entry.event)
    expect(events.some(event => event.type === 'assistant/chunk')).toBe(false)
    expect(events.map(event => event.type)).toEqual([
      'turn/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end',
    ])
    expect(history.result.value.hasMore).toBe(false)
  })
})
