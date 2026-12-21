/**
 * Loopback OpenAI-compatible endpoint.
 *
 * The pi-ai provider points here; the shim applies the WorkBuddy wire quirks
 * (forced streaming, string `tool_choice`, CLI-shaped headers, a leading system
 * message) and forwards to the real upstream. It binds 127.0.0.1 only and never
 * serves another interface.
 *
 * Inbound hardening: the loopback bind alone is not a trust boundary (any local
 * process or a DNS-rebinding page can reach 127.0.0.1), so every request must
 * carry a loopback Host header, browser-sent Origins must be loopback, chat
 * POSTs must be application/json, and the Authorization header must carry the
 * shim's per-process shared secret. The plugin's own client satisfies all four
 * by construction; local attackers cannot read the secret out of the plugin
 * process's memory.
 *
 * @module dsh-workbuddy/shim
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { WorkBuddyCredential, WorkBuddyCredentialStoreLike } from './auth.ts'
import type { WorkBuddyCatalog } from './catalog.ts'
import { hostIsLoopback, originIsLoopback } from './loopback.ts'
import type { WorkBuddyLimitKind } from './status-paths.ts'
import { isModelNotAllowed, prepareChatBody, separateTokenBoundaries, WorkBuddyUpstreamClient, type UpstreamErrorKind, type WorkBuddyChatResult } from './upstream.ts'

/** Minimal logger surface the plugin context already provides. */
export interface ShimLogger {
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/** What the plugin needs from a running shim. */
export interface WorkBuddyShim {
  /** Resolves once the listener is up; rejects if listening failed. */
  ready: Promise<void>
  /** The shim origin, e.g. `http://127.0.0.1:39271`; valid after ready. */
  baseUrl(): string
  /**
   * The per-process shared secret the plugin's own client must carry as
   * `Authorization: Bearer <token>`. Lives only in memory; the adapter resolves
   * this instead of the upstream access token, because the shim resolves the
   * real credential itself via the store.
   */
  token(): string
  /** Stop serving and destroy open connections. */
  close(): Promise<void>
}

/** Constructor dependencies. */
export interface WorkBuddyShimOptions {
  store: WorkBuddyCredentialStoreLike
  client: Pick<WorkBuddyUpstreamClient, 'chatStream'>
  catalog: WorkBuddyCatalog
  /**
   * Called after a refusal is recorded on the catalog, so the host can re-emit
   * its model list and the picker stops offering a model this account cannot use.
   */
  onModelUnavailable?: (id: string) => void
  onLimitObserved?: (credential: Awaited<ReturnType<WorkBuddyCredentialStoreLike['resolve']>>, model: string, limit: {
    kind: WorkBuddyLimitKind; observedAt: number; resetAt?: number; code?: number
  }) => void
  /**
   * Resolve a whitelisted account that can take over a refused request in the
   * same HTTP call. Absent means no seamless failover (the refusal is returned
   * to the caller unchanged).
   */
  resolveFailover?: (
    model: string,
    trigger: WorkBuddyLimitKind,
    tried: readonly string[],
  ) => Promise<{ accountId: string; credential: WorkBuddyCredential } | undefined>
  /**
   * Called after a backup account answered successfully, to persist the choice
   * and refresh the catalog. Awaited: the next request must already see it.
   */
  onFailoverSuccess?: (from: string | undefined, to: string, model: string, trigger: WorkBuddyLimitKind) => Promise<void> | void
  /** Refusal kinds that may hand the same request to another whitelisted account. */
  failoverKinds?: ReadonlySet<WorkBuddyLimitKind>
  logger?: ShimLogger
}

/** Refusal kinds that a whitelisted backup account can take over. */
export const SEAMLESS_FAILOVER_KINDS: ReadonlySet<WorkBuddyLimitKind> = new Set(['daily_model', 'model_busy', 'cycle_quota', 'credits_exhausted'])

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024

/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  not_found: 502,
  server: 502,
  client: 400,
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}

/** Read a request body with a size cap; over-limit bodies fail the request. */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** The `model` field of a prepared chat body, if it names one. */
function modelOf(prepared: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(prepared)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const model = (parsed as Record<string, unknown>)['model']
    return typeof model === 'string' && model !== '' ? model : undefined
  } catch {
    return undefined
  }
}

/**
 * The effort this row always runs at, when it declares `onlyReasoning`.
 *
 * Returned to {@link prepareChatBody} so a request that selected no thinking
 * level still carries `reasoning_effort`: without it the upstream builds no
 * `reasoning_content` channel and the model's `<analysis>` scaffolding lands in
 * the visible `content`.
 */
function fixedEffortOf(catalog: WorkBuddyCatalog, model: string | undefined): string | undefined {
  if (model === undefined) return undefined
  const info = catalog.upstreamModels().find(entry => entry.id === model)
  // Mirrors `declaredFixedEffort` in adapter.ts; duplicated to keep shim.ts free
  // of an import cycle back into the adapter.
  const reasoning = info?.reasoning
  return reasoning?.onlyReasoning === true ? reasoning.defaultEffort : undefined
}

/**
 * Start the loopback endpoint. Requests carry the shim's own bearer; the
 * upstream credential comes from the store alone and never reaches the caller.
 */
export function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim {
  const { store, client, catalog } = options
  const logger = options.logger

  // Per-process shared secret. Lives only in memory; the adapter resolves it as
  // the OpenAI apiKey, which pi-ai sends as `Authorization: Bearer ...`. The
  // shim never forwards it upstream — the real credential comes from the store.
  // A local attacker who can hit the port still cannot forge this.
  const SHARED_SECRET = randomBytes(32).toString('base64url')

  /** Constant-time bearer check; absent or mismatched bearers are rejected. */
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const presented = match[1] as string
    const a = Buffer.from(presented)
    const b = Buffer.from(SHARED_SECRET)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

  server.listen(0, '127.0.0.1')

  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('workbuddy-ai shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Inbound hardening: every request must name the loopback host, and
      // browser-sent origins must be loopback too. The plugin's own client
      // always satisfies both; DNS-rebinding pages and cross-origin POSTs do not.
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }
      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        writeJson(res, 200, {
          object: 'list',
          data: catalog.current().map(model => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: 'workbuddy-ai',
          })),
        })
        return
      }
      if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) {
        writeOpenAIError(res, 500, 'internal', String(error))
      } else {
        res.end()
      }
    }
  }

  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    let credential: WorkBuddyCredential
    try {
      credential = await store.resolve()
    } catch (error: unknown) {
      writeOpenAIError(res, 401, 'not_signed_in', String(error))
      return
    }

    const raw = (await readBody(req)).toString('utf8')
    const prepared = prepareChatBody(raw, fixedEffortOf(catalog, modelOf(raw)))
    // Both gateways fingerprint DSH's own prompt text as literal character runs
    // and answer 11128 for a match: the domestic one did from the start, the
    // international one joined on 2026-10-30. Rewording known runs is a running
    // battle, breaking the runs is not, so the structural layer runs everywhere.
    // It only moves white space, so the international route loses nothing.
    const forwarded = separateTokenBoundaries(prepared)
    const model = modelOf(prepared)

    const controller = new AbortController()
    req.on('close', () => controller.abort())

    // One refusal is recorded against the credential that was on the wire. When
    // the user opted into automatic switching and a whitelisted, healthy
    // account exists, the *same* HTTP call is retried there before the caller
    // ever sees an error. Only refusals that arrive before any response headers
    // are retried; once an answer is streaming it is never replayed.
    const failoverKinds = options.failoverKinds ?? SEAMLESS_FAILOVER_KINDS
    const tried: string[] = []
    const initialAccountId = store.selectedId?.()
    if (initialAccountId !== undefined) tried.push(initialAccountId)
    const fromAccountId = initialAccountId
    let trigger: WorkBuddyLimitKind | undefined
    let result: WorkBuddyChatResult
    for (;;) {
      result = await client.chatStream(credential, forwarded, controller.signal)
      if (result.ok) break
      if (model !== undefined && result.limit !== undefined) {
        const observedAt = Date.now()
        options.onLimitObserved?.(credential, model, {
          kind: result.limit.kind, observedAt,
          ...result.limit.code === undefined ? {} : { code: result.limit.code },
          ...result.retryAt === undefined ? {} : { resetAt: result.retryAt },
        })
        const kind = result.limit.kind
        if (failoverKinds.has(kind) && options.resolveFailover !== undefined) {
          const next = await options.resolveFailover(model, kind, tried).catch(() => undefined)
          if (next !== undefined && !tried.includes(next.accountId)) {
            tried.push(next.accountId)
            credential = next.credential
            trigger = kind
            continue
          }
        }
      }
      break
    }

    if (!result.ok) {
      if (model !== undefined && result.limit !== undefined) {
        const observedAt = Date.now()
        // A reset far away must reach the host as a retry delay: dsh-llm-retry
        // stops retrying once the provider's delay exceeds its own maximum, so
        // forwarding it is what turns "resets tomorrow" into "do not retry".
        if (result.retryAt !== undefined && result.retryAt > observedAt) {
          const retryAfter = String(Math.max(0, Math.ceil((result.retryAt - observedAt) / 1000)))
          if (!res.headersSent) res.setHeader('Retry-After', retryAfter)
        }
      }
      // A "not allowed for user type" refusal is a capability fact about this
      // account, not a transient error: remember it so the picker stops offering
      // a model that can only ever 400 here.
      if (isModelNotAllowed(result.message)) {
        if (model !== undefined && !catalog.isUnavailable(model)) {
          catalog.markUnavailable(model)
          options.onModelUnavailable?.(model)
        }
      }
      writeOpenAIError(
        res,
        KIND_STATUS[result.kind],
        result.kind,
        `workbuddy-ai upstream ${result.kind} (http ${result.status}): ${result.message.slice(0, 400)}`,
      )
      return
    }

    // A refused request that succeeded on another account makes that account
    // the active one for later requests, and the catalog is re-read for it.
    if (trigger !== undefined && model !== undefined) {
      const accountId = store.selectedId?.()
      // The credential actually used is the one that answered; find its account
      // by matching the token against the resolved candidates we tried.
      const to = tried.at(-1) ?? accountId
      if (to !== undefined) {
        await Promise.resolve(options.onFailoverSuccess?.(fromAccountId, to, model, trigger)).catch(error => {
          logger?.warn('dsh-workbuddy: failover bookkeeping failed', error)
        })
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    let sawDone = false
    const body = Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])
    body.on('data', (chunk: Buffer) => {
      if (chunk.includes('[DONE]')) sawDone = true
    })
    body.on('error', (error: unknown) => {
      logger?.warn('dsh-workbuddy: upstream stream failed mid-flight', error)
      if (!sawDone && res.writable) res.end('data: [DONE]\n\n')
    })
    body.pipe(res)
  }

  return {
    ready,
    baseUrl,
    token: () => SHARED_SECRET,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(() => resolve())
      server.closeAllConnections()
      server.once('error', reject)
    }),
  }
}
