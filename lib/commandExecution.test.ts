import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCommandExecutor } from './commandExecution'
import { CommandMenu } from './commandMenu'
import { hideHint, showHint } from './hint'
import { InputLoader } from './loading'
import type { RunCommandInput, RunCommandResult } from './message'
import { captureSelectionSnapshot } from './selection'
import type { Command } from './settings'

const FIX_COMMAND: Command = { name: 'fix', prompt: 'Fix: {{text}}' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createTextarea(value: string): HTMLTextAreaElement {
  const ta = document.createElement('textarea')
  ta.value = value
  document.body.append(ta)
  ta.focus()
  return ta
}

function createContentEditable(text: string): HTMLDivElement {
  const div = document.createElement('div')
  div.contentEditable = 'true'
  div.textContent = text
  document.body.append(div)
  div.focus()
  return div
}

describe('createCommandExecutor', () => {
  const cleanupNodes: HTMLElement[] = []
  let activeLoader: InputLoader | null = null
  let activeMenu: CommandMenu | null = null

  afterEach(() => {
    activeMenu?.destroy()
    activeMenu = null
    activeLoader?.destroy()
    activeLoader = null
    hideHint()
    for (const node of cleanupNodes.splice(0)) {
      node.remove()
    }
    vi.useRealTimers()
  })

  it('passes a unique requestId, detaches listeners/hides loader before write-back, and succeeds without self-cancelling', async () => {
    const ta = createTextarea('hello /fix')
    cleanupNodes.push(ta)

    const loader = new InputLoader()
    activeLoader = loader
    const sentInputs: RunCommandInput[] = []
    const cancelled: string[] = []
    const onWriteSuccess = vi.fn()
    let loaderVisibleDuringWrite = false

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => false,
      sendRunCommand: async (input) => {
        sentInputs.push(input)
        return { ok: true, text: 'Hello fixed!' }
      },
      sendCancelCommand: async (id) => {
        cancelled.push(id)
      },
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
      onWriteSuccess,
    })

    ta.addEventListener('beforeinput', () => {
      // Synthetic `beforeinput` from `replaceInputValue` must fire AFTER
      // loader.hide() and cancel listener detachment.
      loaderVisibleDuringWrite = loader.visible
    })

    await executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })

    expect(sentInputs).toHaveLength(1)
    expect(sentInputs[0]?.requestId).toBeTruthy()
    expect(cancelled).toEqual([])
    expect(loader.visible).toBe(false)
    expect(loaderVisibleDuringWrite).toBe(false)
    expect(ta.value).toBe('Hello fixed!')
    expect(onWriteSuccess).toHaveBeenCalledWith({
      element: ta,
      command: FIX_COMMAND,
      originalText: 'hello /fix',
      writtenValue: 'Hello fixed!',
    })
  })

  it('silently cancels on beforeinput, hides stale hints and loader, calls cancelCommand, and ignores late responses', async () => {
    const ta = createTextarea('hello /fix')
    cleanupNodes.push(ta)

    const loader = new InputLoader()
    activeLoader = loader
    const pending = deferred<RunCommandResult>()
    const cancelled: string[] = []
    let capturedRequestId = ''

    // Show a stale hint beforehand to confirm starting a command hides it immediately.
    showHint(ta, 'Old error')
    expect(document.getElementById('imp-write-hint')).not.toBeNull()

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => false,
      sendRunCommand: (input) => {
        capturedRequestId = input.requestId!
        return pending.promise
      },
      sendCancelCommand: async (id) => {
        cancelled.push(id)
      },
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    const execPromise = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })

    expect(loader.visible).toBe(true)
    expect(executor.isBusy()).toBe(true)
    expect(document.getElementById('imp-write-hint')).toBeNull()

    // Simulate user typing into the field.
    ta.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: 'x',
        bubbles: true,
        cancelable: true,
      }),
    )
    ta.value = 'hello /fixx'

    await execPromise

    expect(loader.visible).toBe(false)
    expect(executor.isBusy()).toBe(false)
    expect(cancelled).toEqual([capturedRequestId])
    expect(document.getElementById('imp-write-hint')).toBeNull()

    // Even if a late response resolves afterwards, it must not overwrite the field.
    pending.resolve({ ok: true, text: 'STALE RESPONSE' })
    await Promise.resolve()
    expect(ta.value).toBe('hello /fixx')
  })

  it('ignores pure modifier keys, keyup, blur, and visibilitychange while in-flight', async () => {
    const ta = createTextarea('hello /fix')
    cleanupNodes.push(ta)

    const loader = new InputLoader()
    activeLoader = loader
    const pending = deferred<RunCommandResult>()
    const cancelled: string[] = []

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => false,
      sendRunCommand: () => pending.promise,
      sendCancelCommand: async (id) => {
        cancelled.push(id)
      },
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    const execPromise = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })

    for (const key of ['Shift', 'Alt', 'Control', 'Meta']) {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      )
    }
    document.dispatchEvent(
      new KeyboardEvent('keyup', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    )
    ta.dispatchEvent(new FocusEvent('blur'))
    document.dispatchEvent(new Event('visibilitychange'))

    expect(loader.visible).toBe(true)
    expect(executor.isBusy()).toBe(true)
    expect(cancelled).toEqual([])

    pending.resolve({ ok: true, text: 'Completed after tab switch' })
    await execPromise

    expect(ta.value).toBe('Completed after tab switch')
    expect(loader.visible).toBe(false)
  })

  it('enforces Escape 3-way precedence: CommandMenu -> in-flight cancel -> undoRecord', async () => {
    const ta = createTextarea('rewritten text')
    cleanupNodes.push(ta)

    const loader = new InputLoader()
    activeLoader = loader
    const pending = deferred<RunCommandResult>()
    const cancelled: string[] = []
    let undoCount = 0

    const menu = new CommandMenu({
      onSelect: () => {},
      onOpenSettings: () => {},
    })
    activeMenu = menu

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => menu.isOpen,
      sendRunCommand: () => pending.promise,
      sendCancelCommand: async (id) => {
        cancelled.push(id)
      },
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    // Mirror content.ts's init-time undo Escape listener (registered BEFORE
    // any per-run cancel listener or CommandMenu listener).
    const undoListener = (e: KeyboardEvent) => {
      if (menu.isOpen) return
      if (e.key !== 'Escape') return
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing) {
        return
      }
      if (executor.isBusy()) return
      e.preventDefault()
      e.stopImmediatePropagation()
      undoCount += 1
    }
    document.addEventListener('keydown', undoListener, true)

    try {
      const execPromise = executor.execute({
        element: ta,
        command: FIX_COMMAND,
        text: 'rewritten text',
        scope: 'all',
      })

      // Open CommandMenu while command is in-flight so all 3 levels are active.
      menu.show(ta, [FIX_COMMAND], { anchorMode: 'caret' })
      expect(menu.isOpen).toBe(true)
      expect(executor.isBusy()).toBe(true)

      // 1st Escape: dismisses open CommandMenu ONLY (does NOT cancel or undo).
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(menu.isOpen).toBe(false)
      expect(executor.isBusy()).toBe(true)
      expect(cancelled).toHaveLength(0)
      expect(undoCount).toBe(0)

      // 2nd Escape: cancels in-flight command silently and consumes event (does NOT undo).
      const secondEsc = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      document.dispatchEvent(secondEsc)
      await execPromise

      expect(secondEsc.defaultPrevented).toBe(true)
      expect(executor.isBusy()).toBe(false)
      expect(loader.visible).toBe(false)
      expect(cancelled).toHaveLength(1)
      expect(undoCount).toBe(0)
      expect(document.getElementById('imp-write-hint')).toBeNull()

      // 3rd Escape: nothing open or in-flight -> falls through to undoRecord!
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      expect(undoCount).toBe(1)
    } finally {
      document.removeEventListener('keydown', undoListener, true)
    }
  })

  it('cancels silently on Enter when in-flight and CommandMenu is closed without blocking default action', async () => {
    const ta = createTextarea('hello')
    cleanupNodes.push(ta)

    const loader = new InputLoader()
    activeLoader = loader
    const pending = deferred<RunCommandResult>()
    const cancelled: string[] = []
    const menu = new CommandMenu({
      onSelect: () => {},
      onOpenSettings: () => {},
    })
    activeMenu = menu

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => menu.isOpen,
      sendRunCommand: () => pending.promise,
      sendCancelCommand: async (id) => {
        cancelled.push(id)
      },
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    const execPromise = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })

    // While CommandMenu is open, Enter must NOT cancel the in-flight command.
    menu.show(ta, [FIX_COMMAND], { anchorMode: 'caret' })
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(executor.isBusy()).toBe(true)
    expect(cancelled).toHaveLength(0)

    // Close menu, then press Enter -> silent cancel without preventDefault.
    menu.destroy()
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    document.dispatchEvent(enterEvent)
    await execPromise

    expect(enterEvent.defaultPrevented).toBe(false)
    expect(executor.isBusy()).toBe(false)
    expect(loader.visible).toBe(false)
    expect(cancelled).toHaveLength(1)
    expect(document.getElementById('imp-write-hint')).toBeNull()
  })

  it('triggers content-side failsafe timeout on hanging sendRunCommand, notifies cancelCommand, shows timeout hint, and unlocks', async () => {
    vi.useFakeTimers()
    const ta = createTextarea('hello /fix')
    cleanupNodes.push(ta)

    const loader = new InputLoader()
    activeLoader = loader
    const cancelled: string[] = []
    let callCount = 0

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 1, // 1000ms + 50ms buffer in test
      failsafeBufferMs: 50,
      isMenuOpen: () => false,
      sendRunCommand: () => {
        callCount += 1
        if (callCount === 1) {
          // Simulates MV3 SW dying and never responding.
          return new Promise<RunCommandResult>(() => {})
        }
        return Promise.resolve({ ok: true, text: 'Recovered!' })
      },
      sendCancelCommand: async (id) => {
        cancelled.push(id)
      },
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    const firstExec = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })

    expect(loader.visible).toBe(true)
    await vi.advanceTimersByTimeAsync(1050)
    await firstExec

    expect(loader.visible).toBe(false)
    expect(executor.isBusy()).toBe(false)
    expect(cancelled).toHaveLength(1)
    expect(document.getElementById('imp-write-hint')?.textContent).toBe(
      'Request timed out',
    )
    expect(ta.value).toBe('hello /fix')

    // Next command runs immediately and clears the stale timeout hint.
    vi.useRealTimers()
    await executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })
    expect(ta.value).toBe('Recovered!')
    expect(document.getElementById('imp-write-hint')).toBeNull()
  })

  it('handles background timeout, aborted, and transport rejection cleanly without locking loader', async () => {
    const ta = createTextarea('hello')
    cleanupNodes.push(ta)
    const loader = new InputLoader()
    activeLoader = loader

    const results: Array<() => Promise<RunCommandResult>> = [
      () =>
        Promise.resolve({
          ok: false,
          error: 'Request timed out',
          reason: 'timeout',
        }),
      () =>
        Promise.resolve({
          ok: false,
          error: 'Cancelled',
          reason: 'aborted',
        }),
      () => Promise.reject(new Error('Extension context invalidated')),
    ]

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => false,
      sendRunCommand: () => results.shift()!(),
      sendCancelCommand: async () => {},
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    // 1. reason === 'timeout' -> timeout hint
    await executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })
    expect(loader.visible).toBe(false)
    expect(document.getElementById('imp-write-hint')?.textContent).toBe(
      'Request timed out',
    )

    // 2. reason === 'aborted' -> silent cleanup, previous hint hidden
    await executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })
    expect(loader.visible).toBe(false)
    expect(document.getElementById('imp-write-hint')).toBeNull()

    // 3. rejected message (MV3 SW crash) -> error hint, loader unlocked
    await executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'all',
    })
    expect(loader.visible).toBe(false)
    expect(executor.isBusy()).toBe(false)
    expect(document.getElementById('imp-write-hint')?.textContent).toContain(
      'Extension context invalidated',
    )
  })

  it('skips stale write-back silently on scope="all" when value changes externally or element disconnects', async () => {
    const ta = createTextarea('original text')
    cleanupNodes.push(ta)
    const loader = new InputLoader()
    activeLoader = loader
    const pending1 = deferred<RunCommandResult>()
    const pending2 = deferred<RunCommandResult>()
    const queue = [pending1, pending2]

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => false,
      sendRunCommand: () => queue.shift()!.promise,
      sendCancelCommand: async () => {},
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    // Case 1: external DOM mutation without beforeinput
    const run1 = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'original text',
      scope: 'all',
    })
    ta.value = 'externally mutated'
    pending1.resolve({ ok: true, text: 'AI overwrite' })
    await run1

    expect(ta.value).toBe('externally mutated')
    expect(loader.visible).toBe(false)
    expect(document.getElementById('imp-write-hint')).toBeNull()

    // Case 2: target disconnected before response arrives
    const run2 = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'externally mutated',
      scope: 'all',
    })
    ta.remove()
    pending2.resolve({ ok: true, text: 'AI overwrite 2' })
    await run2

    expect(ta.value).toBe('externally mutated')
    expect(loader.visible).toBe(false)
    expect(document.getElementById('imp-write-hint')).toBeNull()
  })

  it('skips stale write-back silently on scope="selection" when value mutates or range detaches', async () => {
    // Subcase A: textarea value mutated externally while selection-scoped request is in flight
    const ta = createTextarea('aaa bbb ccc')
    cleanupNodes.push(ta)
    ta.setSelectionRange(4, 7)
    const taSnapshot = captureSelectionSnapshot(ta)
    expect(taSnapshot).not.toBeNull()

    const loader = new InputLoader()
    activeLoader = loader
    const pendingTa = deferred<RunCommandResult>()
    const pendingCe = deferred<RunCommandResult>()
    const queue = [pendingTa, pendingCe]

    const executor = createCommandExecutor({
      getTimeoutSeconds: () => 5,
      isMenuOpen: () => false,
      sendRunCommand: () => queue.shift()!.promise,
      sendCancelCommand: async () => {},
      showLoader: (el) => loader.show(el),
      hideLoader: () => loader.hide(),
      showHint,
      hideHint,
    })

    const runTa = executor.execute({
      element: ta,
      command: FIX_COMMAND,
      text: 'bbb',
      scope: 'selection',
      selectionSnapshot: taSnapshot,
    })
    ta.value = 'aaa CHANGED ccc'
    pendingTa.resolve({ ok: true, text: 'BBB' })
    await runTa

    expect(ta.value).toBe('aaa CHANGED ccc')
    expect(loader.visible).toBe(false)
    expect(document.getElementById('imp-write-hint')).toBeNull()

    // Subcase B: contenteditable re-renders child text node with identical text (detaching snapshot range)
    const ce = createContentEditable('hello world')
    cleanupNodes.push(ce)
    const range = document.createRange()
    range.setStart(ce.firstChild!, 0)
    range.setEnd(ce.firstChild!, 5)
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    const ceSnapshot = captureSelectionSnapshot(ce)
    expect(ceSnapshot).not.toBeNull()

    const runCe = executor.execute({
      element: ce,
      command: FIX_COMMAND,
      text: 'hello',
      scope: 'selection',
      selectionSnapshot: ceSnapshot,
    })
    // Replace DOM node with a brand-new node holding the same text (detached range).
    const oldTextNode = ce.firstChild!
    ce.replaceChildren(document.createTextNode('hello world'))
    expect(oldTextNode.isConnected).toBe(false)
    pendingCe.resolve({ ok: true, text: 'HELLO' })
    await runCe

    expect(ce.textContent).toBe('hello world')
    expect(loader.visible).toBe(false)
    expect(document.getElementById('imp-write-hint')).toBeNull()
  })
})
