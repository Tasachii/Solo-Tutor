import { chromium, devices, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { copy } from '../../src/copy'
import { deriveKey } from '../../src/core/cloudCrypto'
import { ledgerFingerprint, PRE_PULL_BACKUP_KEY, SYNC_META_KEY, unpackSnapshot } from '../../src/core/cloudSync'
import type { AppState } from '../../src/core/types'
import { installCloud, projectOrigin, providerId } from './cloudMock'
import { REAL_SLOT } from './workspace'

test.use({ serviceWorkers: 'allow' })
test.skip(({ browserName, isMobile }) => process.env.SOLO_LINE_QA !== '1' || browserName !== 'chromium' || !isMobile,
  'Runs once per choice with a Chromium mobile and separate laptop profile')

const student = 'น้องพลอย'
const email = 'conflict-tutor@example.test'
const password = 'conflict-qa-password'
const accountRoute = '#/app/settings/account'
const fixedTime = new Date('2025-09-02T09:00:00+07:00')

async function guardNetwork(context: BrowserContext, appOrigin: string) {
  let offline = false
  await context.route('**/*', route => {
    if (offline) return route.abort('internetdisconnected')
    const origin = new URL(route.request().url()).origin
    if (origin === projectOrigin) return route.fallback()
    if (origin === appOrigin) return route.continue()
    return route.abort('blockedbyclient')
  })
  // Routing must also honor the disconnect, since fulfilled mock responses can
  // otherwise succeed even with Chromium's network emulation set to offline.
  return async (value: boolean) => {
    offline = value
    await context.setOffline(value)
  }
}

const readLedger = (page: Page): Promise<AppState> =>
  page.evaluate(key => JSON.parse(localStorage.getItem(key)!), REAL_SLOT)

const cloudRevision = (page: Page): Promise<number> =>
  page.evaluate(key => JSON.parse(localStorage.getItem(key)!).cloudRevision, SYNC_META_KEY)

const status = (page: Page) => page.getByTestId('sync-status')

async function signIn(page: Page) {
  await page.getByLabel('อีเมล').fill(email)
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
}

async function sync(page: Page, expectedStatus: string = copy.account.status.synced) {
  await page.goto(accountRoute)
  const button = page.getByRole('button', { name: copy.account.syncNow })
  await expect(button).toBeEnabled()
  await Promise.all([
    page.waitForResponse(response =>
      response.url().startsWith(projectOrigin + '/rest/v1/ledger_snapshots?') && response.ok()),
    button.click(),
  ])
  await expect(status(page)).toHaveText(expectedStatus, { timeout: 15_000 })
}

function expectCompletions(ledger: AppState, unitIds: string[], rate: number) {
  expect(ledger.subjects).toHaveLength(1)
  expect(ledger.subjects[0].billing).toEqual({ mode: 'per_unit', rate })
  expect(ledger.units.map(unit => unit.id).sort()).toEqual([...unitIds].sort())
  expect(ledger.completions).toHaveLength(unitIds.length)
  expect(ledger.completions).toEqual(expect.arrayContaining(
    unitIds.map(unitId => expect.objectContaining({ unitId, unitPrice: rate }))))
}

for (const choice of ['local', 'cloud'] as const) {
  test(`two-device conflict: explicitly choose ${choice} and bill each retained lesson once`, async ({
    page: mobile, context: mobileContext, baseURL, launchOptions,
  }) => {
    test.setTimeout(90_000)
    const appOrigin = new URL(baseURL!).origin
    const cloud = await installCloud(mobile, null)
    const setMobileOffline = await guardNetwork(mobileContext, appOrigin)
    await mobileContext.clock.setFixedTime(fixedTime)

    await mobile.goto('#/app/today')
    await mobile.getByRole('button', { name: 'เมนู' }).click()
    await mobile.getByRole('dialog', { name: 'เมนู' }).getByRole('button', { name: 'เริ่มใช้จริง' }).click()
    await mobile.getByRole('dialog', { name: 'เริ่มใช้จริง' }).getByRole('button', { name: 'เริ่มใช้จริง' }).click()
    await mobile.getByLabel(copy.onboarding.providerName).fill('ครูทดสอบ')
    await mobile.getByRole('button', { name: 'ค่ะ', exact: true }).click()
    await mobile.getByRole('button', { name: 'ถัดไป' }).click()
    await mobile.getByLabel(copy.onboarding.pasteLabel).fill(student + ', คุณแม่พลอย')
    await mobile.getByLabel(copy.subjects.fieldRate).fill('675')
    await mobile.getByRole('button', { name: 'เริ่มใช้งาน (1)' }).click()
    await expect(mobile).toHaveURL(/#\/app\/today$/)
    await mobile.getByRole('button', { name: '+ เพิ่มวันนี้' }).click()
    const add = mobile.getByRole('dialog', { name: '+ เพิ่มวันนี้' })
    await add.getByRole('combobox').selectOption({ label: student })
    await add.getByRole('button', { name: 'บันทึก' }).click()
    await expect(mobile.getByRole('button', { name: 'เช็คชื่อ' })).toHaveCount(1)

    await mobile.goto(accountRoute)
    await signIn(mobile)
    await expect(status(mobile)).toHaveText(copy.account.status.synced, { timeout: 15_000 })
    expect(cloud.snapshot?.revision).toBe(1)
    expect(cloud.saves).toHaveLength(1)
    const baseline = await readLedger(mobile)
    expect(baseline.units).toHaveLength(1)
    expect(baseline.completions).toHaveLength(0)
    expect(await cloudRevision(mobile)).toBe(1)
    const unitId = baseline.units[0].id
    const key = await deriveKey(password, providerId)
    const readCloudLedger = async () => {
      const head = cloud.snapshot!
      const opened = await unpackSnapshot({
        cipher: String(head.cipher), iv: String(head.iv), kdf: String(head.kdf),
      }, key, Number(head.schema_version))
      if (!opened.ok) throw new Error('Cloud snapshot could not be restored: ' + opened.reason)
      return opened.state
    }
    expect(ledgerFingerprint(await readCloudLedger())).toBe(ledgerFingerprint(baseline))
    await mobile.evaluate(async () => { await navigator.serviceWorker.ready })

    // Separate browser process as well as context, with no copied storage or session.
    const laptopBrowser = await chromium.launch(launchOptions)
    try {
      const laptopContext = await laptopBrowser.newContext({
        ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 },
        baseURL, timezoneId: 'Asia/Bangkok', serviceWorkers: 'allow',
      })
      await cloud.attach(laptopContext)
      await guardNetwork(laptopContext, appOrigin)
      await laptopContext.clock.setFixedTime(fixedTime)
      const laptop = await laptopContext.newPage()
      await laptop.goto('#/login')
      expect(await laptop.evaluate(key => localStorage.getItem(key), REAL_SLOT)).toBeNull()
      await signIn(laptop)
      await expect(laptop).toHaveURL(/#\/app\/today$/, { timeout: 15_000 })
      await laptop.goto(accountRoute)
      await expect(status(laptop)).toHaveText(copy.account.status.synced, { timeout: 15_000 })
      expect(await cloudRevision(laptop)).toBe(1)
      expect(ledgerFingerprint(await readLedger(laptop))).toBe(ledgerFingerprint(baseline))
      expect(cloud.saves).toHaveLength(1)

      await mobile.goto('#/app/today')
      await setMobileOffline(true)
      expect(await mobile.evaluate(() => navigator.onLine)).toBe(false)
      await mobile.getByRole('button', { name: 'เช็คชื่อ' }).click()
      await expect(mobile.locator('.urow--done')).toContainText(student)
      // Record a second, mobile-only lesson, so choosing the cloud is an
      // observable replacement of local attendance as well as its price.
      await mobile.getByRole('button', { name: '+ เพิ่มวันนี้' }).click()
      const offlineAdd = mobile.getByRole('dialog', { name: '+ เพิ่มวันนี้' })
      await offlineAdd.getByRole('combobox').selectOption({ label: student })
      await offlineAdd.getByLabel(copy.today.fieldTime).fill('18:00')
      await offlineAdd.getByRole('button', { name: 'บันทึก' }).click()
      await mobile.getByRole('button', { name: 'เช็คชื่อ' }).click()
      await expect(mobile.locator('.urow--done')).toHaveCount(2)
      // Reload from the production release cache, with a separate uncached probe failing.
      const shell = await mobile.reload()
      expect(shell?.fromServiceWorker()).toBe(true)
      expect(await mobile.evaluate(() => fetch('/qa-conflict-network-probe', { cache: 'no-store' })
        .then(() => true, () => false))).toBe(false)
      await expect(mobile.locator('.urow--done')).toHaveCount(2)
      const mobileOffline = await readLedger(mobile)
      const extraLesson = mobileOffline.units.find(unit => unit.id !== unitId)
      expect(extraLesson).toMatchObject({ subjectId: baseline.subjects[0].id, time: '18:00' })
      const mobileUnitIds = [unitId, extraLesson!.id]
      expectCompletions(mobileOffline, mobileUnitIds, 675)
      expect(await cloudRevision(mobile)).toBe(1)
      expect(ledgerFingerprint(await readLedger(laptop))).toBe(ledgerFingerprint(baseline))
      expect(cloud.saves).toHaveLength(1)

      // The laptop edits the same student and completes the very same scheduled unit.
      await laptop.goto('#/app/subjects')
      await laptop.getByRole('button', { name: new RegExp(student) }).click()
      await laptop.getByRole('button', { name: copy.detail.edit, exact: true }).click()
      const edit = laptop.getByRole('dialog', { name: 'แก้ไข ' + student })
      await edit.getByLabel(copy.subjects.fieldRate).fill('925')
      await edit.getByRole('button', { name: copy.common.save }).click()
      await expect(edit).toHaveCount(0)
      await sync(laptop)
      expect(cloud.snapshot?.revision).toBe(2)
      await laptop.goto('#/app/today')
      await laptop.getByRole('button', { name: 'เช็คชื่อ' }).click()
      await expect(laptop.locator('.urow--done')).toContainText(student)
      await sync(laptop)
      const laptopEdited = await readLedger(laptop)
      expectCompletions(laptopEdited, [unitId], 925)
      expect(await cloudRevision(laptop)).toBe(3)
      expect(cloud.snapshot?.revision).toBe(3)
      expect(cloud.saves).toHaveLength(3)
      expect(ledgerFingerprint(await readCloudLedger())).toBe(ledgerFingerprint(laptopEdited))
      const laptopHead = cloud.snapshot

      // Even after reconnect and an explicit sync, neither conflicting ledger may change.
      await mobile.goto(accountRoute)
      await expect(status(mobile)).toHaveText(copy.account.status.offline)
      await setMobileOffline(false)
      await sync(mobile, copy.account.status.conflict)
      await expect(mobile.getByRole('heading', { name: copy.account.conflictTitle })).toBeVisible()
      await expect(mobile.getByRole('button', { name: copy.account.useLocal })).toBeVisible()
      await expect(mobile.getByRole('button', { name: copy.account.useCloud })).toBeVisible()
      expect(ledgerFingerprint(await readLedger(mobile))).toBe(ledgerFingerprint(mobileOffline))
      expect(await cloudRevision(mobile)).toBe(1)
      expect(cloud.snapshot).toEqual(laptopHead)
      expect(cloud.saves).toHaveLength(3)

      const label = choice === 'local' ? copy.account.useLocal : copy.account.useCloud
      const warning = choice === 'local' ? copy.account.useLocalConfirm : copy.account.useCloudConfirm
      await mobile.getByRole('button', { name: label }).click()
      const confirm = mobile.getByRole('dialog', { name: label })
      await expect(confirm).toContainText(warning)
      expect(ledgerFingerprint(await readLedger(mobile))).toBe(ledgerFingerprint(mobileOffline))
      expect(cloud.snapshot).toEqual(laptopHead)
      expect(cloud.saves).toHaveLength(3)
      await confirm.getByRole('button', { name: label }).click()
      await expect(status(mobile)).toHaveText(copy.account.status.synced, { timeout: 15_000 })
      await expect(confirm).toHaveCount(0)

      const rate = choice === 'local' ? 675 : 925
      const retainedIds = choice === 'local' ? mobileUnitIds : [unitId]
      const amount = choice === 'local' ? '1,350' : '925'
      const chosen = choice === 'local' ? mobileOffline : laptopEdited
      const revision = choice === 'local' ? 4 : 3
      expect(cloud.snapshot?.revision).toBe(revision)
      expect(await cloudRevision(mobile)).toBe(revision)
      expect(cloud.saves).toHaveLength(revision)
      if (choice === 'local') {
        expect(cloud.saves[3]).toMatchObject({ p_expected_revision: 3, p_revision: 4 })
      } else {
        expect(cloud.snapshot).toEqual(laptopHead)
        const backup: AppState = await mobile.evaluate(key => JSON.parse(localStorage.getItem(key)!).app,
          PRE_PULL_BACKUP_KEY)
        expect(ledgerFingerprint(backup)).toBe(ledgerFingerprint(mobileOffline))
      }

      // Both profiles converge on the explicitly selected ledger. Repeated reads
      // must not create a new revision or duplicate the same completed unit.
      await sync(mobile)
      await sync(mobile)
      await sync(laptop)
      expect(await cloudRevision(laptop)).toBe(revision)
      expect(cloud.saves).toHaveLength(revision)
      expect(cloud.snapshot?.revision).toBe(revision)
      for (const ledger of [await readLedger(mobile), await readLedger(laptop), await readCloudLedger()]) {
        expect(ledgerFingerprint(ledger)).toBe(ledgerFingerprint(chosen))
        expectCompletions(ledger, retainedIds, rate)
      }

      await mobile.goto('#/app/billing')
      await mobile.getByRole('button', { name: 'ปิดยอดเดือนนี้ (1)' }).click()
      await mobile.getByRole('dialog', { name: 'ปิดยอดเดือนนี้' }).getByRole('button', { name: 'ยืนยัน' }).click()
      await mobile.getByRole('button', { name: copy.billing.viewMessage }).click()
      const draft = mobile.locator('.msg__body')
      await expect(draft).toHaveCount(1)
      const url = (await draft.innerText()).match(/https?:\/\/\S+\/document\/[\w-]+/)?.[0]
      if (!url || new URL(url).origin !== appOrigin) throw new Error('Expected a local unsent invoice')
      await mobile.goto(url)
      await expect(mobile.getByRole('heading', { name: 'ใบแจ้งยอด' })).toBeVisible()
      await expect(mobile.locator('.paper__meta')).toContainText(student)
      await expect(mobile.locator('tbody tr')).toHaveCount(1)
      await expect(mobile.locator('tbody td')).toHaveText([
        new RegExp(`\\b${retainedIds.length} ครั้ง × ${rate}$`), amount,
      ])
      await expect(mobile.locator('tfoot td')).toHaveText(['ยอดรวม', amount])
    } finally {
      await laptopBrowser.close()
    }
  })
}
