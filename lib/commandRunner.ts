import { humanizeError, runPrompt, type RunPromptOptions } from './ai-client'
import { applyTemplate } from './commands'
import type { RunCommandInput, RunCommandResult } from './message'
import {
  getSettings,
  resolveTimeoutMs,
  type ProviderSettings,
  type Settings,
} from './settings'

export interface InFlightCommand {
  controller: AbortController
  timedOut: boolean
  cancelled: boolean
}

export interface CommandRunnerDeps {
  getSettings?: () => Promise<Settings>
  runPrompt?: (
    provider: ProviderSettings,
    finalPrompt: string,
    options?: RunPromptOptions,
  ) => Promise<string>
  logError?: (label: string, message: unknown) => void
}

export function createCommandRunner(deps: CommandRunnerDeps = {}) {
  const loadSettings = deps.getSettings ?? getSettings
  const executePrompt = deps.runPrompt ?? runPrompt
  const logError = deps.logError ?? ((label, msg) => console.error(label, msg))

  const inFlight = new Map<string, InFlightCommand>()

  async function runCommand(input: RunCommandInput): Promise<RunCommandResult> {
    const requestId = input.requestId
    const entry: InFlightCommand = {
      controller: new AbortController(),
      timedOut: false,
      cancelled: false,
    }
    if (requestId) {
      const existing = inFlight.get(requestId)
      if (existing) {
        existing.cancelled = true
        existing.controller.abort()
      }
      inFlight.set(requestId, entry)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let providerMode: ProviderSettings['mode'] = 'byok'
    try {
      const settings = await loadSettings()
      providerMode = settings.provider.mode
      if (entry.cancelled) {
        return { ok: false, error: 'Cancelled', reason: 'aborted' }
      }
      const timeoutMs = resolveTimeoutMs(settings.timeout)
      timer = setTimeout(() => {
        if (entry.cancelled) return
        entry.timedOut = true
        entry.controller.abort()
      }, timeoutMs)

      const finalPrompt = applyTemplate(input.prompt, input.text)
      const text = await executePrompt(settings.provider, finalPrompt, {
        signal: entry.controller.signal,
      })
      if (entry.cancelled) {
        return { ok: false, error: 'Cancelled', reason: 'aborted' }
      }
      if (entry.timedOut) {
        return { ok: false, error: 'Request timed out', reason: 'timeout' }
      }
      return { ok: true, text }
    } catch (err) {
      if (entry.cancelled) {
        return { ok: false, error: 'Cancelled', reason: 'aborted' }
      }
      if (entry.timedOut) {
        return { ok: false, error: 'Request timed out', reason: 'timeout' }
      }
      // Log only the message — never the request itself (it carries the
      // Authorization header / api key).
      logError(
        '[imp-write] runCommand failed:',
        err instanceof Error ? err.message : err,
      )
      return {
        ok: false,
        error: humanizeError(err, providerMode),
        reason: 'error',
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (requestId && inFlight.get(requestId) === entry) {
        inFlight.delete(requestId)
      }
    }
  }

  function cancelCommand(requestId: string): void {
    const entry = inFlight.get(requestId)
    if (!entry) return
    entry.cancelled = true
    inFlight.delete(requestId)
    entry.controller.abort()
  }

  async function testConnection(): Promise<
    { ok: true } | { ok: false; error: string }
  > {
    const settings = await loadSettings()
    const timeoutMs = resolveTimeoutMs(settings.timeout)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      await executePrompt(
        settings.provider,
        'Reply with only the word OK',
        { signal: controller.signal },
      )
      if (timedOut) {
        return { ok: false, error: 'Request timed out' }
      }
      return { ok: true }
    } catch (err) {
      if (timedOut) {
        return { ok: false, error: 'Request timed out' }
      }
      logError(
        '[imp-write] testConnection failed:',
        err instanceof Error ? err.message : err,
      )
      return { ok: false, error: humanizeError(err, settings.provider.mode) }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    inFlight,
    runCommand,
    cancelCommand,
    testConnection,
  }
}
