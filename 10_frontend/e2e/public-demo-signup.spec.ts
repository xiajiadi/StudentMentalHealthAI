import { expect, test } from '@playwright/test'

const origin = process.env.PSYNOVA_AGENT_QA_ORIGIN
test.skip(!origin, 'Requires the public synthetic demo origin')

test('signup preserves entered details while the visitor reloads verification', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 390, height: 840 })
  let widgetRequests = 0
  let signups = 0
  await page.route(/^https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js/, (route) => {
    widgetRequests++
    return route.abort('failed')
  })
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/api/v1/auth/public-demo')) signups++
  })
  await page.goto(origin + '/login')
  await page.getByRole('button', { name: '注册体验账号', exact: true }).click()
  await expect(page.getByRole('heading', { name: '注册体验账号' })).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('人机验证暂时无法加载')
  await page.getByRole('textbox', { name: '账号', exact: true }).fill('practice-signup-demo')
  await page.getByLabel('密码', { exact: true }).fill('synthetic-fixture-password')
  await page.getByLabel('确认密码', { exact: true }).fill('synthetic-fixture-password')
  await page.getByRole('checkbox', { name: /只使用合成数据/ }).check()
  await expect(page.getByRole('button', { name: '创建体验账号' })).toBeDisabled()
  const reload = page.getByRole('button', { name: '重新加载验证' })
  await reload.press('Enter')
  await expect.poll(() => widgetRequests).toBe(2)
  await expect(page.getByRole('alert')).toContainText('人机验证暂时无法加载')
  await expect(page.getByRole('textbox', { name: '账号', exact: true })).toHaveValue('practice-signup-demo')
  await expect(page.getByLabel('确认密码', { exact: true })).toHaveValue('synthetic-fixture-password')
  await expect(page.getByRole('checkbox', { name: /只使用合成数据/ })).toBeChecked()
  await expect(page.getByRole('button', { name: '创建体验账号' })).toBeDisabled()
  expect(signups).toBe(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})
