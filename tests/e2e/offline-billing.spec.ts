import { expect, test } from '@playwright/test'
import { copy } from '../../src/copy'
import { deriveKey } from '../../src/core/cloudCrypto'
import { unpackSnapshot } from '../../src/core/cloudSync'
import { installCloud, projectOrigin, providerId } from './cloudMock'

test.use({ serviceWorkers: 'allow' })
test.skip(({ browserName }) => process.env.SOLO_LINE_QA !== '1' || browserName !== 'chromium',
  'Requires Chromium release worker and the synthetic sync API')

test('an offline lesson survives closing the app and is billed once after repeat sync', async ({
  page, context, baseURL,
}) => {
  const student = 'น้องพลอย'
  const password = 'offline-qa-password'
  const appOrigin = new URL(baseURL!).origin
  const cloud = await installCloud(page, null)
  let offline = false
  // A fulfilled Playwright route can succeed even in offline mode. Cut off the
  // stand-in too, and let only the local preview server reach the network.
  await context.route('**/*', route => {
    if (offline) return route.abort('internetdisconnected')
    const origin = new URL(route.request().url()).origin
    if (origin === projectOrigin) return route.fallback()
    if (origin === appOrigin) return route.continue()
    return route.abort('blockedbyclient')
  })
  await context.clock.setFixedTime(new Date('2025-09-02T09:00:00+07:00'))
  await page.goto('#/app/today')
  await page.getByRole('button', { name: 'เมนู' }).click()
  await page.getByRole('dialog', { name: 'เมนู' }).getByRole('button', { name: 'เริ่มใช้จริง' }).click()
  await page.getByRole('dialog', { name: 'เริ่มใช้จริง' }).getByRole('button', { name: 'เริ่มใช้จริง' }).click()
  await page.getByLabel(copy.onboarding.providerName).fill('ครูทดสอบ')
  await page.getByRole('button', { name: 'ค่ะ', exact: true }).click()
  await page.getByRole('button', { name: 'ถัดไป' }).click()
  await page.getByLabel(copy.onboarding.pasteLabel).fill(student + ', คุณแม่พลอย')
  await page.getByLabel(copy.subjects.fieldRate).fill('675')
  await page.getByRole('button', { name: 'เริ่มใช้งาน (1)' }).click()
  await expect(page).toHaveURL(/#\/app\/today$/)

  await page.goto('#/app/settings/account')
  await page.getByLabel('อีเมล').fill('offline-tutor@example.test')
  await page.getByLabel('รหัสผ่าน').fill(password)
  await page.getByRole('button', { name: 'เข้าสู่ระบบ' }).click()
  await expect(page.getByTestId('sync-status')).toHaveText(copy.account.status.synced)
  expect(cloud.saves).toHaveLength(1)
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  await page.goto('#/app/today')

  offline = true
  await context.setOffline(true)
  expect(await page.evaluate(() => navigator.onLine)).toBe(false)
  await page.getByRole('button', { name: '+ เพิ่มวันนี้' }).click()
  const add = page.getByRole('dialog', { name: '+ เพิ่มวันนี้' })
  await add.getByRole('combobox').selectOption({ label: student })
  await add.getByRole('button', { name: 'บันทึก' }).click()
  await page.getByRole('button', { name: 'เช็คชื่อ' }).click()
  await expect(page.locator('.urow--done')).toContainText(student)

  await page.close()
  const reopened = await context.newPage()
  const shell = await reopened.goto('./#/app/today')
  expect(shell?.fromServiceWorker()).toBe(true)
  // Probe outside the release cache: only precached resources can load at this point.
  expect(await reopened.evaluate(() => fetch('/qa-network-probe', { cache: 'no-store' }).then(() => true, () => false))).toBe(false)
  await expect(reopened.locator('.urow')).toHaveCount(1)
  await expect(reopened.locator('.urow--done')).toContainText(student)
  await reopened.goto('#/app/settings/account')
  const status = reopened.getByTestId('sync-status')
  await expect(status).toHaveText(copy.account.status.offline)
  expect(cloud.saves).toHaveLength(1)

  offline = false
  await context.setOffline(false)
  const syncNow = reopened.getByRole('button', { name: copy.account.syncNow })
  await syncNow.click()
  await expect(status).toHaveText(copy.account.status.synced)
  expect(cloud.saves).toHaveLength(2)
  const saved = cloud.saves[1]
  expect(saved).toMatchObject({ p_expected_revision: 1, p_revision: 2 })
  const reads = cloud.reads
  await syncNow.click()
  await expect.poll(() => cloud.reads).toBeGreaterThan(reads)
  await expect(status).toHaveText(copy.account.status.synced)
  expect(cloud.saves).toHaveLength(2)

  const snapshot = await unpackSnapshot({ cipher: String(saved.p_cipher), iv: String(saved.p_iv), kdf: String(saved.p_kdf) },
    await deriveKey(password, providerId), Number(saved.p_schema_version))
  if (!snapshot.ok) throw new Error('Synced ledger could not be restored: ' + snapshot.reason)
  expect(snapshot.state.units).toHaveLength(1)
  expect(snapshot.state.completions).toEqual([expect.objectContaining({ unitId: snapshot.state.units[0].id, unitPrice: 675 })])

  await reopened.goto('#/app/billing')
  await reopened.getByRole('button', { name: 'ปิดยอดเดือนนี้ (1)' }).click()
  await reopened.getByRole('dialog', { name: 'ปิดยอดเดือนนี้' }).getByRole('button', { name: 'ยืนยัน' }).click()
  await reopened.getByRole('button', { name: copy.billing.viewMessage }).click()
  const draft = reopened.locator('.msg__body')
  await expect(draft).toHaveCount(1)
  // Open the local bill from the unsent draft. Publishing or sending is unnecessary.
  const url = (await draft.innerText()).match(/https?:\/\/\S+\/document\/[\w-]+/)?.[0]
  if (!url || new URL(url).origin !== appOrigin) throw new Error('Expected a local invoice in the draft')
  await reopened.goto(url)
  await expect(reopened.getByRole('heading', { name: 'ใบแจ้งยอด' })).toBeVisible()
  await expect(reopened.locator('.paper__meta')).toContainText(student)
  await expect(reopened.locator('tbody tr')).toHaveCount(1)
  await expect(reopened.locator('tbody td')).toHaveText([/\b1 ครั้ง × 675$/, '675'])
  await expect(reopened.locator('tfoot td')).toHaveText(['ยอดรวม', '675'])
})
