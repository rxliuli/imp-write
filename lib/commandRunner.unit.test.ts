import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './ai-client'
import { createCommandRunner } from './commandRunner'
import { DEFAULT_SETTINGS, type Settings } from './settings'

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...DEFAULT_SETTINGS,
    commandsSeeded: true,
    provider: {
      mode: 'byok',
      byok: {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-test',
      },
    },
    ...overrides,
  }
}

function abortablePendingPrompt(
  onStart?: (signal?: AbortSignal) => void,
): (
  provider: Settings['provider'],
  finalPrompt: string,
  options?: { signal?: AbortSignal },
) => Promise<string> {
  return (_provider, _finalPrompt, options) => {
    onStart?.(options?.signal)
    return new Promise((_resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
        return
      }
      options?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    })
  }
}

describe('createCommandRunner', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('runCommand', () => {
    it('resolves text on success and removes the in-flight entry', async () => {
      const runner = createCommandRunner({
        getSettings: async () => makeSettings(),
        runPrompt: async (_provider, prompt, options) => {
          expect(prompt).toBe('Fix: hello')
          expect(options?.signal).toBeInstanceOf(AbortSignal)
          expect(options?.signal?.aborted).toBe(false)
          return 'Hello.'
        },
        logError: vi.fn(),
      })

      const result = await runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
        requestId: 'req-1',
      })
      expect(result).toEqual({ ok: true, text: 'Hello.' })
      expect(runner.inFlight.size).toBe(0)
    })

    it('times out after default 5000ms, aborts signal, and skips humanizeError', async () => {
      let seenSignal: AbortSignal | undefined
      const logError = vi.fn()
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: undefined }),
        runPrompt: abortablePendingPrompt((sig) => {
          seenSignal = sig
        }),
        logError,
      })

      const promise = runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
        requestId: 'req-timeout-default',
      })

      // Flush getSettings() microtask so timer starts.
      await vi.advanceTimersByTimeAsync(4999)
      expect(seenSignal?.aborted).toBe(false)
      expect(runner.inFlight.has('req-timeout-default')).toBe(true)

      await vi.advanceTimersByTimeAsync(1)
      const result = await promise

      expect(seenSignal?.aborted).toBe(true)
      expect(result).toEqual({
        ok: false,
        error: 'Request timed out',
        reason: 'timeout',
      })
      expect(runner.inFlight.size).toBe(0)
      expect(logError).not.toHaveBeenCalled()
    })

    it('uses custom settings.timeout (in seconds) for the abort timer', async () => {
      let seenSignal: AbortSignal | undefined
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: 12 }),
        runPrompt: abortablePendingPrompt((sig) => {
          seenSignal = sig
        }),
        logError: vi.fn(),
      })

      const promise = runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
        requestId: 'req-timeout-12',
      })

      await vi.advanceTimersByTimeAsync(11999)
      expect(seenSignal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(await promise).toEqual({
        ok: false,
        error: 'Request timed out',
        reason: 'timeout',
      })
      expect(runner.inFlight.size).toBe(0)
    })

    it('still enforces timeout when requestId is omitted (backwards-compatible)', async () => {
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: 2 }),
        runPrompt: abortablePendingPrompt(),
        logError: vi.fn(),
      })

      const promise = runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
      })

      await vi.advanceTimersByTimeAsync(2000)
      expect(await promise).toEqual({
        ok: false,
        error: 'Request timed out',
        reason: 'timeout',
      })
      expect(runner.inFlight.size).toBe(0)
    })

    it('cancels an in-flight command via cancelCommand and returns aborted reason', async () => {
      let seenSignal: AbortSignal | undefined
      const logError = vi.fn()
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: 30 }),
        runPrompt: abortablePendingPrompt((sig) => {
          seenSignal = sig
        }),
        logError,
      })

      const promise = runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
        requestId: 'req-cancel',
      })

      await vi.advanceTimersByTimeAsync(100)
      expect(runner.inFlight.has('req-cancel')).toBe(true)

      runner.cancelCommand('req-cancel')
      expect(runner.inFlight.has('req-cancel')).toBe(false)
      expect(seenSignal?.aborted).toBe(true)

      expect(await promise).toEqual({
        ok: false,
        error: 'Cancelled',
        reason: 'aborted',
      })
      expect(logError).not.toHaveBeenCalled()
    })

    it('cancels cleanly even if cancelCommand arrives before getSettings() resolves', async () => {
      let resolveSettings!: (s: Settings) => void
      const runPromptSpy = vi.fn()
      const runner = createCommandRunner({
        getSettings: () =>
          new Promise<Settings>((resolve) => {
            resolveSettings = resolve
          }),
        runPrompt: runPromptSpy,
        logError: vi.fn(),
      })

      const promise = runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
        requestId: 'req-early-cancel',
      })

      runner.cancelCommand('req-early-cancel')
      resolveSettings(makeSettings())

      expect(await promise).toEqual({
        ok: false,
        error: 'Cancelled',
        reason: 'aborted',
      })
      expect(runPromptSpy).not.toHaveBeenCalled()
      expect(runner.inFlight.size).toBe(0)
    })

    it('cancelling one requestId leaves other concurrent requests untouched', async () => {
      let resolveB!: (text: string) => void
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: 10 }),
        runPrompt: (_provider, prompt, options) => {
          if (prompt.includes('first')) {
            return abortablePendingPrompt()(_provider, prompt, options)
          }
          return new Promise<string>((resolve) => {
            resolveB = resolve
          })
        },
        logError: vi.fn(),
      })

      const promiseA = runner.runCommand({
        prompt: '{{text}}',
        text: 'first',
        requestId: 'req-a',
      })
      const promiseB = runner.runCommand({
        prompt: '{{text}}',
        text: 'second',
        requestId: 'req-b',
      })

      await vi.advanceTimersByTimeAsync(10)
      runner.cancelCommand('req-a')
      resolveB('second done')

      expect(await promiseA).toEqual({
        ok: false,
        error: 'Cancelled',
        reason: 'aborted',
      })
      expect(await promiseB).toEqual({ ok: true, text: 'second done' })
      expect(runner.inFlight.size).toBe(0)
    })

    it('cancelCommand is a no-op for unknown requestIds', () => {
      const runner = createCommandRunner({
        getSettings: async () => makeSettings(),
        runPrompt: async () => 'ok',
        logError: vi.fn(),
      })
      expect(() => runner.cancelCommand('does-not-exist')).not.toThrow()
    })

    it('returns humanized error with reason="error" on API failure and cleans up', async () => {
      const logError = vi.fn()
      const runner = createCommandRunner({
        getSettings: async () => makeSettings(),
        runPrompt: async () => {
          throw new ApiError('unauthorized', 401)
        },
        logError,
      })

      const result = await runner.runCommand({
        prompt: 'Fix: {{text}}',
        text: 'hello',
        requestId: 'req-err',
      })
      expect(result).toEqual({
        ok: false,
        error: 'Invalid API key',
        reason: 'error',
      })
      expect(logError).toHaveBeenCalledTimes(1)
      expect(runner.inFlight.size).toBe(0)
    })
  })

  describe('testConnection', () => {
    it('returns { ok: true } when runPrompt succeeds before timeout', async () => {
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: 5 }),
        runPrompt: async (_provider, prompt, options) => {
          expect(prompt).toBe('Reply with only the word OK')
          expect(options?.signal).toBeInstanceOf(AbortSignal)
          return 'OK'
        },
        logError: vi.fn(),
      })

      expect(await runner.testConnection()).toEqual({ ok: true })
    })

    it('times out using resolveTimeoutMs(settings.timeout) and returns Request timed out', async () => {
      let seenSignal: AbortSignal | undefined
      const logError = vi.fn()
      const runner = createCommandRunner({
        getSettings: async () => makeSettings({ timeout: 3 }),
        runPrompt: abortablePendingPrompt((sig) => {
          seenSignal = sig
        }),
        logError,
      })

      const promise = runner.testConnection()

      await vi.advanceTimersByTimeAsync(2999)
      expect(seenSignal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(await promise).toEqual({ ok: false, error: 'Request timed out' })
      expect(seenSignal?.aborted).toBe(true)
      expect(logError).not.toHaveBeenCalled()
    })

    it('returns humanized error when runPrompt fails with an API error', async () => {
      const logError = vi.fn()
      const runner = createCommandRunner({
        getSettings: async () => makeSettings(),
        runPrompt: async () => {
          throw new ApiError('nope', 401)
        },
        logError,
      })

      expect(await runner.testConnection()).toEqual({
        ok: false,
        error: 'Invalid API key',
      })
      expect(logError).toHaveBeenCalledTimes(1)
    })
  })
})
