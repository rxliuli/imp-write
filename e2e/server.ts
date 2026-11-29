import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { serve } from '@hono/node-server'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

// One page serving every element the scenarios need: a plain textarea, a
// contenteditable region, and two adjacent textareas (for future
// cross-field isolation checks). The extension does not inject into
// about:blank/data: URLs, so tests must load a real http page from this
// server rather than using page.setContent().
const pages: Record<string, string> = {
  '/': `<!DOCTYPE html>
<html lang="en">
<head><title>Imp Write Test Page</title></head>
<body>
  <textarea id="ta" rows="4" cols="60"></textarea>
  <div id="ce" contenteditable="true" role="textbox" style="border:1px solid #ccc; min-height:2em; padding:4px; width:400px;"></div>
  <div id="reddit-composer">
    <div id="ce-reddit" contenteditable="true" role="textbox" style="border:1px solid #ccc; min-height:2em; padding:4px; width:400px;"></div>
  </div>
  <textarea id="ta1" rows="2" cols="30"></textarea>
  <textarea id="ta2" rows="2" cols="30"></textarea>
  <script>
    // Mirrors Reddit's <shreddit-composer>, which re-dispatches a bare
    // input event (empty inputType, data null) on its wrapper element
    // right after every real keystroke in the slotted contenteditable. This
    // is the shape that used to disarm both trigger detectors — see
    // lib/inputEvent.ts.
    document.getElementById('ce-reddit').addEventListener('input', (e) => {
      if (!e.inputType) return
      document
        .getElementById('reddit-composer')
        .dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }))
    })
  </script>
</body>
</html>`,
}

interface MockRequest {
  body: unknown
  receivedAt: number
}

interface MockFailMode {
  status: number
  body: unknown
}

// Module-level state, reset on each server start — tests run serially (one
// worker) and each test gets a fresh server instance via the `baseURL`
// fixture, so this is safe.
const mockState = {
  requests: [] as MockRequest[],
  abortedCount: 0,
  delayMs: 0,
  hang: false,
  failMode: null as MockFailMode | null,
  hangReleaseFns: new Set<() => void>(),
}

function releaseHangingRequests(): void {
  for (const release of mockState.hangReleaseFns) {
    release()
  }
  mockState.hangReleaseFns.clear()
}

// Bodies mirroring the real imp-credits service's response shape for the
// statuses error-paths.spec.ts exercises against `provider.mode === 'imp'`
// (see PLAN.md/lib/ai-client.ts's `humanizeError`, which only inspects
// `status` — these exist purely so `/mock/fail` looks like the real thing
// when a caller doesn't pass an explicit `body`, not because anything reads
// their fields).
function defaultFailBody(status: number): unknown {
  switch (status) {
    case 402:
      return {
        error:
          'insufficient balance (0.0000 USD remaining) — top up at https://imp.rxliuli.com/buy',
        balanceMicros: 0,
      }
    case 401:
      return { error: 'unauthorized' }
    default:
      return { error: `mock failure (${status})` }
  }
}

const app = new Hono()

app.use('/v1/*', cors())

// Applies the shared mock behavior (record, optional delay, programmable
// failmode) to a request, then builds the success response via `success`.
// Both the BYOK `/v1/chat/completions` and the imp `/v1/rewrite` routes use
// this so the request log / delay / fail state is consistent across modes.
async function respondMock(
  c: Context,
  success: (data: any) => unknown,
): Promise<Response> {
  const data = (await c.req.json()) as any
  mockState.requests.push({ body: data, receivedAt: Date.now() })

  const signal = c.req.raw.signal
  let countedAbort = false
  const recordAbort = () => {
    if (countedAbort) return
    countedAbort = true
    mockState.abortedCount += 1
  }
  if (signal.aborted) {
    recordAbort()
    return c.body(null, 499 as ContentfulStatusCode)
  }
  signal.addEventListener('abort', recordAbort, { once: true })

  try {
    // Lets tests hold a request open indefinitely until the client aborts it
    // (or the test server stops / resets) — see `/mock/hang`.
    if (mockState.hang) {
      await new Promise<void>((resolve) => {
        const done = () => {
          signal.removeEventListener('abort', onAbort)
          mockState.hangReleaseFns.delete(done)
          resolve()
        }
        const onAbort = () => {
          recordAbort()
          done()
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        mockState.hangReleaseFns.add(done)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      if (signal.aborted) {
        return c.body(null, 499 as ContentfulStatusCode)
      }
    }

    // Lets tests hold the response open long enough to switch tabs (or do
    // anything else async) before the write-back races against it — see
    // `/mock/delay`. Aborts wake the wait immediately so tests don't linger.
    if (mockState.delayMs > 0) {
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer)
          recordAbort()
          resolve()
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }, mockState.delayMs)
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
      if (signal.aborted) {
        return c.body(null, 499 as ContentfulStatusCode)
      }
    }

    // Programmable failure mode — see `/mock/fail`. Checked after the delay
    // (matching a real provider: a slow error still takes time to arrive) and
    // before the success path so a test can force every subsequent call to
    // fail without having to fake a different endpoint.
    if (mockState.failMode) {
      const { status, body } = mockState.failMode
      return c.json(body, status as ContentfulStatusCode)
    }
    return c.json(success(data))
  } finally {
    signal.removeEventListener('abort', recordAbort)
  }
}

// Mirrors the one OpenAI-compatible endpoint lib/ai-client.ts calls for
// `provider.mode === 'byok'`: POST {baseUrl}/chat/completions with a single
// user message containing the fully-rendered prompt (command template +
// `{{text}}` already substituted). The response wraps that entire received
// content in `[MOCK]...` so tests can assert both "a replacement happened"
// (contains `[MOCK]`) and "the trigger token didn't leak into the AI call"
// (doesn't contain `/fix` etc, since content.ts strips the token before
// building the prompt).
app.post('/v1/chat/completions', async (c) => {
  return respondMock(c, (data) => {
    const content: string = data.messages?.[0]?.content ?? ''
    return {
      choices: [{ message: { role: 'assistant', content: `[MOCK]${content}` } }],
    }
  })
})

// Mirrors the Imp Credits `/rewrite` endpoint lib/ai-client.ts calls for
// `provider.mode === 'imp'` (via the SDK's `rewrite`): POST {baseUrl}/rewrite
// with `{ prompt }`, responds `{ text }` wrapping the prompt in `[MOCK]...`.
app.post('/v1/rewrite', async (c) => {
  return respondMock(c, (data) => {
    const prompt: string = typeof data.prompt === 'string' ? data.prompt : ''
    return { text: `[MOCK]${prompt}` }
  })
})

// Makes every subsequent `/v1/chat/completions` call fail with `status`
// until `/mock/reset` is called. `body` defaults to a shape mirroring the
// real imp-credits service for 402/401 (see `defaultFailBody`) — pass an
// explicit `body` to override it.
app.post('/mock/fail', async (c) => {
  const { status, body } = await c.req.json()
  mockState.failMode = { status, body: body ?? defaultFailBody(status) }
  return c.json({ ok: true })
})

// Delays every subsequent /v1/chat/completions response by `ms`, so tests
// can reliably act (e.g. switch tabs) while a request is still in flight.
app.post('/mock/delay', async (c) => {
  const { ms } = await c.req.json()
  mockState.delayMs = typeof ms === 'number' ? ms : 0
  return c.json({ ok: true })
})

// Holds every subsequent request open indefinitely until aborted by the client
// or released via `/mock/hang` `{ hang: false }` / `/mock/reset`.
app.post('/mock/hang', async (c) => {
  const { hang } = await c.req.json()
  mockState.hang = !!hang
  if (!mockState.hang) {
    releaseHangingRequests()
  }
  return c.json({ ok: true })
})

// Lets tests assert "no second request happened" after an undo/Esc, and
// verify the server observed client HTTP aborts on timeout/cancel.
app.get('/mock/requests', (c) =>
  c.json({
    count: mockState.requests.length,
    abortedCount: mockState.abortedCount,
    requests: mockState.requests,
  }),
)
app.post('/mock/reset', (c) => {
  mockState.requests = []
  mockState.abortedCount = 0
  mockState.failMode = null
  mockState.hang = false
  releaseHangingRequests()
  return c.json({ ok: true })
})

app.get('/:path{.*}', (c) => {
  const html = pages[`/${c.req.param('path') ?? ''}`] ?? pages[c.req.path]
  if (html) return c.html(html)
  return c.notFound()
})

export function createTestServer(): { start(): Promise<string>; stop(): Promise<void> } {
  let server: ReturnType<typeof serve> | null = null

  return {
    async start() {
      mockState.requests = []
      mockState.abortedCount = 0
      mockState.delayMs = 0
      mockState.hang = false
      mockState.failMode = null
      releaseHangingRequests()
      return new Promise<string>((resolve) => {
        server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
          resolve(`http://127.0.0.1:${info.port}`)
        })
      })
    },
    async stop() {
      releaseHangingRequests()
      if (server) {
        if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
        server.close()
      }
    },
  }
}
