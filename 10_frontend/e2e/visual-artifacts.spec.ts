import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { finishSyntheticAssessment, openSyntheticWorkspace } from './synthetic-session'

const artifactRoot = path.resolve('test-results/visual')

async function capture(page: Page, width: number, name: string) {
  const metrics = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }))
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1)
  await page.screenshot({ path: path.join(artifactRoot, String(width), `${name}.png`), fullPage: true })
}

for (const width of [375, 768, 1024, 1440]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })

    test('登录、学生测评与结果页面', async ({ page }) => {
      await page.goto('/login')
      await expect(page.getByRole('heading', { name: '登录工作区' })).toBeVisible()
      await capture(page, width, 'login')

      await openSyntheticWorkspace(page, 'student', '/student/home')
      await expect(page.getByRole('region', { name: '学生首页轮播' })).toBeVisible()
      await capture(page, width, 'student-home')

      await page.getByRole('link', { name: '开始测评' }).click()
      await expect(page.getByRole('radio').first()).toBeVisible()
      await capture(page, width, 'cat-focus')
      await finishSyntheticAssessment(page)
      await capture(page, width, 'student-result')
    })

    test('教师、心理教师和管理员工作区', async ({ page }) => {
      await openSyntheticWorkspace(page, 'teacher', '/teacher/workspace')
      await expect(page.getByRole('main').getByText('普通教师工作区', { exact: true })).toBeVisible()
      await capture(page, width, 'teacher-workspace')
      await openSyntheticWorkspace(page, 'psychological_specialist', '/specialist/workspace')
      await expect(page.getByRole('main').getByText('心理教师工作区', { exact: true })).toBeVisible()
      await capture(page, width, 'specialist-workspace')
      await openSyntheticWorkspace(page, 'school_admin', '/admin/workspace')
      await expect(page.getByRole('main').getByText('学校管理员工作区', { exact: true })).toBeVisible()
      await capture(page, width, 'admin-workspace')
    })

    test('复核队列及详情', async ({ page }) => {
      await openSyntheticWorkspace(page, 'reviewer', '/reviewer/queue')
      await expect(page.getByRole('heading', { name: '复核队列' })).toBeVisible()
      await capture(page, width, 'review-queue')
      await page.getByTestId('review-case-REVIEW_demo_001').click()
      await expect(page.getByText('普通生成已暂停，等待人工复核')).toBeVisible()
      await capture(page, width, 'review-detail')
    })
  })
}
