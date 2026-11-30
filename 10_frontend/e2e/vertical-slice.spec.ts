import { expect, test } from '@playwright/test'
import { finishSyntheticAssessment, openSyntheticWorkspace } from './synthetic-session'

test('合成学生作答并查看测评结果', async ({ page }) => {
  await openSyntheticWorkspace(page, 'student', '/student/assessment')
  await finishSyntheticAssessment(page)
  await expect(page.getByText('合成演示，教育用途')).toBeVisible()
  await expect(page.getByText('独立教育支持暂不可用')).toBeVisible()
  await expect(page.locator('body')).not.toContainText('theta')
})

test('未登录不能进入学生工作区，演示接口提供登录说明', async ({ page }) => {
  await page.goto('/student/home')
  await expect(page).toHaveURL(/\/login\?redirect=/)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByText('请输入账号', { exact: true })).toBeVisible()
  await expect(page.getByText('请输入密码', { exact: true })).toBeVisible()
  await page.getByRole('textbox', { name: '账号' }).fill('synthetic-student')
  await page.getByLabel('密码', { exact: true }).fill('synthetic-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('请连接 Backend 后再登录')
})

test('手机尺寸下可以键盘选答案并离开测评', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await openSyntheticWorkspace(page, 'student', '/student/assessment')
  const firstOption = page.getByRole('radio').first()
  await firstOption.focus()
  await page.keyboard.press('Space')
  await expect(firstOption).toHaveAttribute('aria-checked', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(376)

  const leave = page.getByRole('link', { name: '离开测评并返回我的测评' })
  await leave.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/student\/assessments$/)
})

test('安全复核可以人工确认且隐藏普通生成操作', async ({ page }) => {
  await openSyntheticWorkspace(page, 'reviewer', '/reviewer/queue')
  await expect(page.getByRole('heading', { name: '复核队列' })).toBeVisible()
  await page.getByTestId('review-case-REVIEW_demo_001').click()
  await expect(page.getByText('普通生成已暂停，等待人工复核')).toBeVisible()
  await expect(page.getByRole('button', { name: /生成/ })).toHaveCount(0)
  await page.getByRole('button', { name: '通过', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('button', { name: '确认通过' }).click()
  await expect(page.getByText('本次复核已完成')).toBeVisible()
})
