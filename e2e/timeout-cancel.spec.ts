import { test, expect } from './fixtures'
import {
  configureMockProvider,
  getMockRequests,
  getServiceWorker,
  resetMock,
  setMockDelay,
  setMockHang,
} from './helpers'

test.describe('timeout & cancellation', () => {
  test('options page Timeout (seconds): save, ignore 0, clear to default, and testConnection times out cleanly', async ({
    context,
    extensionId,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL)

    const page = await context.newPage()
    await page.goto(`chrome-extension://${extensionId}/options.html`)

    const timeoutInput = page.getByLabel('Timeout (seconds)')
    await expect(timeoutInput).toBeVisible()
    await expect(timeoutInput).toHaveAttribute('placeholder', '5')

    // Save 2 -> reload persists.
    await timeoutInput.click()
    await timeoutInput.fill('2')
    await timeoutInput.blur()

    const sw = await getServiceWorker(context)
    await expect
      .poll(async () =>
        sw.evaluate(
          async () =>
            ((await chrome.storage.local.get('settings')).settings as { timeout?: number } | undefined)
              ?.timeout,
        ),
      )
      .toBe(2)

    await page.reload()
    await expect(page.getByLabel('Timeout (seconds)')).toHaveValue('2')

    // 0 is ignored and reverts to committed value on blur.
    const reloadedInput = page.getByLabel('Timeout (seconds)')
    await reloadedInput.click()
    await reloadedInput.fill('0')
    await reloadedInput.blur()
    await expect(reloadedInput).toHaveValue('2')
    expect(
      await sw.evaluate(
        async () =>
          ((await chrome.storage.local.get('settings')).settings as { timeout?: number } | undefined)
            ?.timeout,
      ),
    ).toBe(2)

    // Clearing resets to empty / default 5s (timeout key deleted).
    await reloadedInput.click()
    await reloadedInput.fill('')
    await reloadedInput.blur()
    await expect
      .poll(async () =>
        sw.evaluate(async () => {
          const settings = (await chrome.storage.local.get('settings'))
            .settings as Record<string, unknown> | undefined
          return settings ? 'timeout' in settings : false
        }),
      )
      .toBe(false)

    await page.reload()
    const clearedInput = page.getByLabel('Timeout (seconds)')
    await expect(clearedInput).toHaveValue('')
    await expect(clearedInput).toHaveAttribute('placeholder', '5')

    // Set timeout to 2s and verify Test connection times out cleanly on a hanging server.
    await clearedInput.click()
    await clearedInput.fill('2')
    await clearedInput.blur()
    await expect
      .poll(async () =>
        sw.evaluate(
          async () =>
            ((await chrome.storage.local.get('settings')).settings as { timeout?: number } | undefined)
              ?.timeout,
        ),
      )
      .toBe(2)

    await setMockHang(baseURL, true)

    const testBtn = page.getByRole('button', { name: 'Test connection' })
    await expect(testBtn).toBeVisible()
    await testBtn.click()

    await expect(page.getByRole('button', { name: 'Testing…' })).toBeDisabled()
    await expect(page.getByText('Request timed out')).toBeVisible({ timeout: 6000 })
    // Never stuck on "Testing…"
    await expect(page.getByRole('button', { name: 'Test connection' })).toBeEnabled()
    await expect
      .poll(async () => (await getMockRequests(baseURL)).abortedCount, { timeout: 5000 })
      .toBeGreaterThanOrEqual(1)

    await resetMock(baseURL)
  })

  test('timeout (2s) on hanging server stops loader, shows hint, aborts HTTP, avoids late overwrite, and unlocks next command', async ({
    context,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL, { timeout: 2 })
    await setMockHang(baseURL, true)

    const page = await context.newPage()
    await page.goto(baseURL)

    const ta = page.locator('#ta')
    const loader = page.locator('.input-loader-container')
    const hint = page.locator('#imp-write-hint')

    await ta.click()
    const original = 'hello world /fix'
    await ta.pressSequentially(original, { delay: 20 })

    await expect(loader).toBeVisible({ timeout: 5000 })
    await expect
      .poll(async () => (await getMockRequests(baseURL)).count, { timeout: 5000 })
      .toBe(1)

    // After ~2s, timeout fires: loader hides, non-blocking hint appears, server observes abort.
    await expect(hint).toBeVisible({ timeout: 6000 })
    await expect(hint).toHaveText('Request timed out')
    await expect(hint).toHaveAttribute('role', 'status')
    await expect(hint).toHaveAttribute('aria-live', 'polite')
    await expect(loader).toHaveCount(0)
    await expect
      .poll(async () => (await getMockRequests(baseURL)).abortedCount, { timeout: 5000 })
      .toBe(1)

    // Release hanging mode — no late overwrite should happen.
    await setMockHang(baseURL, false)
    await page.waitForTimeout(400)
    expect(await ta.inputValue()).toBe(original)

    // Loader is unlocked: a subsequent command immediately succeeds (and clears any stale hint).
    await ta.fill('')
    await ta.click()
    await ta.pressSequentially('second attempt /fix', { delay: 20 })

    await expect.poll(() => ta.inputValue(), { timeout: 5000 }).toContain('[MOCK]')
    expect(await ta.inputValue()).toContain('second attempt')
    expect(await ta.inputValue()).not.toContain('/fix')
    await expect(loader).toHaveCount(0)

    await resetMock(baseURL)
  })

  test('silent cancel on typing (beforeinput) hides loader without hint, aborts HTTP, and preserves newly typed text', async ({
    context,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL, { timeout: 10 })
    await setMockHang(baseURL, true)

    const page = await context.newPage()
    await page.goto(baseURL)

    const ta = page.locator('#ta')
    const loader = page.locator('.input-loader-container')
    const hint = page.locator('#imp-write-hint')

    await ta.click()
    await ta.pressSequentially('hello world /fix', { delay: 20 })

    await expect(loader).toBeVisible({ timeout: 5000 })
    await expect
      .poll(async () => (await getMockRequests(baseURL)).count, { timeout: 5000 })
      .toBe(1)

    // User keeps typing while the request is in flight -> beforeinput silently cancels.
    await ta.pressSequentially(' more words', { delay: 20 })

    await expect(loader).toHaveCount(0)
    await expect(hint).toHaveCount(0)
    await expect
      .poll(async () => (await getMockRequests(baseURL)).abortedCount, { timeout: 5000 })
      .toBe(1)

    // Newly typed text is preserved and never overwritten even if mock stops hanging.
    await setMockHang(baseURL, false)
    await page.waitForTimeout(400)
    expect(await ta.inputValue()).toBe('hello world /fix more words')
    await expect(hint).toHaveCount(0)

    await resetMock(baseURL)
  })

  test('silent cancel on Escape after a prior rewrite cancels in-flight without undoing, then a second Escape undoes', async ({
    context,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL, {
      shortcuts: { fix: 'Alt+F' },
      timeout: 10,
    })

    const page = await context.newPage()
    await page.goto(baseURL)

    const ta = page.locator('#ta')
    const loader = page.locator('.input-loader-container')
    const hint = page.locator('#imp-write-hint')

    // 1. First rewrite succeeds and populates `undoRecord`.
    await ta.click()
    const original = 'hello world /fix'
    await ta.pressSequentially(original, { delay: 20 })
    await expect.poll(() => ta.inputValue(), { timeout: 5000 }).toContain('[MOCK]')
    const firstRewrite = await ta.inputValue()
    expect(firstRewrite).toContain('[MOCK]')

    // 2. Start a second request (via shortcut) against a hanging server.
    await setMockHang(baseURL, true)
    await page.keyboard.press('Alt+f')

    await expect(loader).toBeVisible({ timeout: 5000 })
    await expect
      .poll(async () => (await getMockRequests(baseURL)).count, { timeout: 5000 })
      .toBe(2)

    // 3. First Escape: cancels in-flight request silently WITHOUT undoing the prior rewrite!
    await page.keyboard.press('Escape')

    await expect(loader).toHaveCount(0)
    await expect(hint).toHaveCount(0)
    await expect
      .poll(async () => (await getMockRequests(baseURL)).abortedCount, { timeout: 5000 })
      .toBe(1)
    expect(await ta.inputValue()).toBe(firstRewrite)

    // 4. Second Escape: now nothing is in-flight, so it undoes the prior rewrite!
    await page.keyboard.press('Escape')
    await expect.poll(() => ta.inputValue(), { timeout: 5000 }).toBe(original)

    await resetMock(baseURL)
  })

  test('silent cancel on Enter hides loader silently and aborts HTTP even when beforeinput does not fire', async ({
    context,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL, {
      shortcuts: { fix: 'Alt+F' },
      timeout: 10,
    })
    await setMockHang(baseURL, true)

    const page = await context.newPage()
    await page.goto(baseURL)

    // Single-line <input type="text"> where Enter submits/doesn't fire beforeinput —
    // proves Enter cancels via the capture-phase keydown listener directly.
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.id = 'single-line'
      input.type = 'text'
      document.body.append(input)
    })

    const input = page.locator('#single-line')
    const loader = page.locator('.input-loader-container')
    const hint = page.locator('#imp-write-hint')

    await input.click()
    await input.fill('send this message')
    await page.keyboard.press('Alt+f')

    await expect(loader).toBeVisible({ timeout: 5000 })
    await expect
      .poll(async () => (await getMockRequests(baseURL)).count, { timeout: 5000 })
      .toBe(1)

    await page.keyboard.press('Enter')

    await expect(loader).toHaveCount(0)
    await expect(hint).toHaveCount(0)
    await expect
      .poll(async () => (await getMockRequests(baseURL)).abortedCount, { timeout: 5000 })
      .toBe(1)
    expect(await input.inputValue()).toBe('send this message')

    await resetMock(baseURL)
  })

  test('stale write-back guard silently skips write-back on scope="all" after external DOM mutation', async ({
    context,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL, { timeout: 10 })
    await setMockDelay(baseURL, 800)

    const page = await context.newPage()
    await page.goto(baseURL)

    const ta = page.locator('#ta')
    const loader = page.locator('.input-loader-container')
    const hint = page.locator('#imp-write-hint')

    await ta.click()
    await ta.pressSequentially('hello world /fix', { delay: 20 })

    await expect(loader).toBeVisible({ timeout: 5000 })
    await expect
      .poll(async () => (await getMockRequests(baseURL)).count, { timeout: 5000 })
      .toBe(1)

    // Mutate the DOM programmatically (no beforeinput event!) while the request is in flight.
    await ta.evaluate((el: HTMLTextAreaElement) => {
      el.value = 'externally updated whole field'
    })

    // Wait for the delayed response to finish cleanly (loader disappears, not aborted).
    await expect(loader).toHaveCount(0, { timeout: 5000 })
    await page.waitForTimeout(200)

    expect(await ta.inputValue()).toBe('externally updated whole field')
    await expect(hint).toHaveCount(0)
    expect((await getMockRequests(baseURL)).abortedCount).toBe(0)

    await resetMock(baseURL)
  })

  test('stale write-back guard silently skips write-back on scope="selection" after external DOM mutation', async ({
    context,
    baseURL,
  }) => {
    await configureMockProvider(context, baseURL, {
      shortcuts: { fix: 'Alt+F' },
      timeout: 10,
    })
    await setMockDelay(baseURL, 800)

    const page = await context.newPage()
    await page.goto(baseURL)

    const ta = page.locator('#ta')
    const loader = page.locator('.input-loader-container')
    const hint = page.locator('#imp-write-hint')

    await ta.click()
    await ta.fill('aaa bbb ccc')
    await ta.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 7)) // "bbb"

    await page.keyboard.press('Alt+f')

    await expect(loader).toBeVisible({ timeout: 5000 })
    await expect
      .poll(async () => (await getMockRequests(baseURL)).count, { timeout: 5000 })
      .toBe(1)

    // Mutate the DOM programmatically (no beforeinput event!) while the selection-scoped request is in flight.
    await ta.evaluate((el: HTMLTextAreaElement) => {
      el.value = 'aaa MUTATED ccc'
    })

    // Wait for the delayed response to finish cleanly (loader disappears, not aborted).
    await expect(loader).toHaveCount(0, { timeout: 5000 })
    await page.waitForTimeout(200)

    expect(await ta.inputValue()).toBe('aaa MUTATED ccc')
    await expect(hint).toHaveCount(0)
    expect((await getMockRequests(baseURL)).abortedCount).toBe(0)

    await resetMock(baseURL)
  })
})
