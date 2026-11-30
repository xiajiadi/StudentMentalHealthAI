import { expect, type Page } from '@playwright/test'
import { URL } from 'node:url'
import type { Role } from '../src/types/contracts'

export async function openSyntheticWorkspace(page: Page, role: Role, target: string) {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: '登录工作区' })).toBeVisible()
  await page.evaluate(async ({ role, target }) => {
    // Use the Vite dev server with the project's mock API, which intentionally has no login.
    const sessionModule = '/src/stores/session.ts'
    const routerModule = '/src/router/index.ts'
    const { useSessionStore } = await import(sessionModule)
    const { default: router } = await import(routerModule)
    useSessionStore().signIn({
      userId: `USER_synthetic_${role}`,
      role,
      subjectId: role === 'student' ? 'SUBJ_demo_student_001' : null,
      displayName: '合成演示',
      initials: '演示',
    })
    await router.push(target)
  }, { role, target })
  await expect(page).toHaveURL(new URL(target, page.url()).href)
}

export async function finishSyntheticAssessment(page: Page) {
  for (let index = 1; index <= 3; index += 1) {
    await expect(page.locator('.question-card__number')).toHaveText(String(index).padStart(2, '0'))
    await page.getByRole('radio').first().click()
    await page.getByRole('button', { name: '下一题', exact: true }).click()
  }
  await page.getByRole('button', { name: '完成测评', exact: true }).click()
  await expect(page).toHaveURL(/\/student\/assessment\/ASSESS_.*\/result/)
  await expect(page.getByRole('heading', { name: '本次合成测评已完成' })).toBeVisible()
}
