import type { RunCommandInput, RunCommandResult } from './message'
import {
  getEditSelection,
  restoreSelectionSnapshot,
  type SelectionSnapshot,
} from './selection'
import { resolveTimeoutMs, type Command } from './settings'

/**
 * Extra grace period added on top of `resolveTimeoutMs(settings.timeout)` for
 * the content-side failsafe timer. The background service worker owns the
 * authoritative per-request timeout; this timer only trips if the background
 * SW dies or drops the message port without ever replying.
 */
export const FAILSAFE_TIMEOUT_BUFFER_MS = 2500

const MODIFIER_KEYS = new Set(['Shift', 'Alt', 'Control', 'Meta'])

export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key)
}

let fallbackRequestCounter = 0

export function createRequestId(): string {
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
  ) {
    return crypto.randomUUID()
  }
  fallbackRequestCounter += 1
  return `req-${Date.now()}-${fallbackRequestCounter}`
}

export interface ExecuteCommandParams {
  element: HTMLElement
  command: Command
  text: string
  scope: 'selection' | 'all'
  selectionSnapshot?: SelectionSnapshot | null
}

export interface WriteSuccessInfo {
  element: HTMLElement
  command: Command
  originalText: string
  writtenValue: string
}

export interface CommandExecutorDeps {
  getTimeoutSeconds: () => number | undefined
  isMenuOpen: () => boolean
  sendRunCommand: (input: RunCommandInput) => Promise<RunCommandResult>
  sendCancelCommand: (requestId: string) => Promise<void>
  showLoader: (element: HTMLElement) => void
  hideLoader: () => void
  showHint: (element: HTMLElement, message: string) => void
  hideHint: () => void
  onWriteSuccess?: (info: WriteSuccessInfo) => void
  getEditSelection?: typeof getEditSelection
  restoreSelectionSnapshot?: typeof restoreSelectionSnapshot
  failsafeBufferMs?: number
  createRequestId?: () => string
}

interface ActiveRun {
  requestId: string
  element: HTMLElement
  cancelled: boolean
  cleanup: () => void
  cancelSilently: () => void
}

type RaceOutcome =
  | { kind: 'result'; result: RunCommandResult }
  | { kind: 'failsafe' }
  | { kind: 'cancelled' }

/**
 * Orchestrates content-script command execution: request ID correlation,
 * post-loader cancellation listeners (`beforeinput`, `Escape` 3-way
 * precedence, `Enter`), content-side failsafe timeout, and stale write-back
 * guarding across both `'all'` and `'selection'` scopes.
 *
 * Deliberately does NOT cancel on `blur` or `visibilitychange` — switching
 * tabs while a command is in flight must still allow the write-back to land
 * (see `e2e/tab-switch.spec.ts`).
 */
export function createCommandExecutor(deps: CommandExecutorDeps) {
  const resolveSelection = deps.getEditSelection ?? getEditSelection
  const restoreSnapshot =
    deps.restoreSelectionSnapshot ?? restoreSelectionSnapshot
  const failsafeBufferMs =
    deps.failsafeBufferMs ?? FAILSAFE_TIMEOUT_BUFFER_MS
  const nextRequestId = deps.createRequestId ?? createRequestId

  let activeRun: ActiveRun | null = null
  let writingBack = false

  function isBusy(): boolean {
    return activeRun !== null || writingBack
  }

  function cancelInFlight(): boolean {
    if (!activeRun) return false
    activeRun.cancelSilently()
    return true
  }

  async function execute({
    element,
    command,
    text,
    scope,
    selectionSnapshot = null,
  }: ExecuteCommandParams): Promise<void> {
    if (isBusy()) {
      // Already mid-flight; ignore re-entrant triggers.
      return
    }

    const selection = resolveSelection(element)
    const snapshotFullValue = selection.getInputValue()
    const requestId = nextRequestId()

    // Dismiss any stale hint from an earlier failed/timed-out request right
    // away, then show the loader before attaching cancellation listeners.
    deps.hideHint()
    deps.showLoader(element)

    let failsafeTimer: ReturnType<typeof setTimeout> | null = null
    let detachListeners: (() => void) | null = null
    let resolveCancelled: (() => void) | null = null

    const cancelledPromise = new Promise<RaceOutcome>((resolve) => {
      resolveCancelled = () => resolve({ kind: 'cancelled' })
    })

    const run: ActiveRun = {
      requestId,
      element,
      cancelled: false,
      cleanup() {
        if (failsafeTimer !== null) {
          clearTimeout(failsafeTimer)
          failsafeTimer = null
        }
        if (detachListeners) {
          const detach = detachListeners
          detachListeners = null
          detach()
        }
      },
      cancelSilently() {
        if (run.cancelled || activeRun !== run) return
        run.cancelled = true
        activeRun = null
        run.cleanup()
        deps.hideLoader()
        deps.hideHint()
        resolveCancelled?.()
        void deps.sendCancelCommand(requestId).catch(() => {})
      },
    }

    activeRun = run

    // Attach cancellation listeners AFTER `showLoader(element)` (and after
    // trigger paths have already finished any `/token` or 3-space residue
    // stripping). Never cancel on `blur`, `visibilitychange`, `keyup`, or pure
    // modifier keys.
    const onBeforeInput = () => {
      run.cancelSilently()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      // Precedence 1: an open CommandMenu owns Escape (and Enter while open) —
      // do not cancel the in-flight command or trigger undo.
      if (deps.isMenuOpen()) return
      if (isModifierKey(e.key)) return
      if (e.key === 'Escape') {
        if (
          e.ctrlKey ||
          e.altKey ||
          e.metaKey ||
          e.shiftKey ||
          e.isComposing
        ) {
          return
        }
        // Precedence 2: an in-flight command cancels silently and consumes
        // Escape so it does NOT fall through to `undoRecord`.
        e.preventDefault()
        e.stopImmediatePropagation()
        run.cancelSilently()
        return
      }
      if (e.key === 'Enter') {
        if (e.isComposing) return
        // Cancel silently without preventing Enter's own default action
        // (submitting a form or inserting a newline).
        run.cancelSilently()
      }
    }

    element.addEventListener('beforeinput', onBeforeInput, true)
    document.addEventListener('keydown', onKeyDown, true)
    detachListeners = () => {
      element.removeEventListener('beforeinput', onBeforeInput, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }

    const failsafeMs =
      resolveTimeoutMs(deps.getTimeoutSeconds()) + failsafeBufferMs

    let result: RunCommandResult
    try {
      const runPromise = deps.sendRunCommand({
        prompt: command.prompt,
        text,
        requestId,
      })
      // Suppress unhandled rejections if the failsafe timer or silent cancel
      // settles the race before the underlying message rejects (e.g. MV3 SW
      // termination).
      runPromise.catch(() => {})

      const failsafePromise = new Promise<RaceOutcome>((resolve) => {
        failsafeTimer = setTimeout(() => {
          failsafeTimer = null
          resolve({ kind: 'failsafe' })
        }, failsafeMs)
      })

      const outcome = await Promise.race<RaceOutcome>([
        runPromise.then(
          (res): RaceOutcome => ({ kind: 'result', result: res }),
        ),
        failsafePromise,
        cancelledPromise,
      ])

      if (run.cancelled || activeRun !== run || outcome.kind === 'cancelled') {
        return
      }

      if (outcome.kind === 'failsafe') {
        activeRun = null
        run.cleanup()
        deps.hideLoader()
        void deps.sendCancelCommand(requestId).catch(() => {})
        if (element.isConnected) {
          deps.showHint(element, 'Request timed out')
        }
        return
      }

      result = outcome.result
    } catch (err) {
      if (run.cancelled || activeRun !== run) {
        return
      }
      activeRun = null
      run.cleanup()
      deps.hideLoader()
      if (element.isConnected) {
        const detail =
          err instanceof Error && err.message ? `: ${err.message}` : ''
        deps.showHint(element, `Something went wrong${detail}`)
      }
      return
    } finally {
      run.cleanup()
    }

    if (!result.ok) {
      if (activeRun === run) {
        activeRun = null
        deps.hideLoader()
      }
      if (result.reason === 'aborted') {
        deps.hideHint()
        return
      }
      if (element.isConnected) {
        deps.showHint(
          element,
          result.reason === 'timeout' ? 'Request timed out' : result.error,
        )
      }
      return
    }

    // Stale write-back guard (for BOTH scope='all' AND scope='selection'):
    // verify the run is still active/uncancelled, the target is still
    // connected, and the field's full value still matches the pre-send
    // snapshot. If anything changed externally, skip write-back silently.
    if (
      run.cancelled ||
      activeRun !== run ||
      !element.isConnected ||
      selection.getInputValue() !== snapshotFullValue
    ) {
      if (activeRun === run) {
        activeRun = null
        deps.hideLoader()
      }
      return
    }

    // Cancel listeners were already detached in Phase 1's `finally`; clear
    // `activeRun` and hide the loader BEFORE writing back so synthetic
    // `beforeinput`/`input` events from writing back never self-cancel.
    activeRun = null
    deps.hideLoader()

    writingBack = true
    try {
      // Write back immediately — no waiting for the document to be focused.
      // See lib/selection.ts and e2e/tab-switch.spec.ts.
      if (scope === 'selection') {
        if (
          !selectionSnapshot ||
          !restoreSnapshot(element, selectionSnapshot)
        ) {
          return
        }
      }
      const written =
        scope === 'selection'
          ? await selection.replaceSelection(result.text)
          : await selection.replaceInputValue(result.text)
      if (!written) {
        if (element.isConnected) {
          deps.showHint(element, 'Failed to write the result back')
        }
        return
      }
      // Read back the actual (possibly normalized) value rather than
      // `result.text` — contenteditable hosts can reshape what was written,
      // and `isCandidate` compares against `selection.getInputValue()`.
      deps.onWriteSuccess?.({
        element,
        command,
        originalText: snapshotFullValue,
        writtenValue: selection.getInputValue(),
      })
    } catch (err) {
      if (element.isConnected) {
        const detail =
          err instanceof Error && err.message ? `: ${err.message}` : ''
        deps.showHint(element, `Something went wrong${detail}`)
      }
    } finally {
      writingBack = false
    }
  }

  return {
    execute,
    isBusy,
    cancelInFlight,
  }
}
