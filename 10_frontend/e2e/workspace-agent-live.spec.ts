/* global Event, HTMLImageElement, HTMLInputElement, HTMLTextAreaElement */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { URL } from 'node:url'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { workbook } from '../tests/fixtures/workbook'
import { readSchoolFeedbackContent } from '../src/services/school-feedback-content'

const origin = process.env.PSYNOVA_AGENT_QA_ORIGIN
const account = process.env.PSYNOVA_AGENT_QA_USERNAME
const password = process.env.PSYNOVA_AGENT_QA_PASSWORD
const imageReadTimeout = 200_000

async function waitForImageRecognition(preview: Locator) {
  await expect(preview).toBeVisible({ timeout: 60_000 })
  await expect(preview.getByText('正在读取图片文字')).toHaveCount(0, { timeout: imageReadTimeout })
  await expect(preview.getByRole('alert')).toHaveCount(0)
}

type Role = 'ADMIN' | 'TEACHER' | 'STUDENT' | 'PSYCHOLOGICAL_SPECIALIST'
type SchoolContext = { role: Role; school_ref: string }

test.skip(!origin || !account || !password, 'Requires an isolated synthetic school QA account')
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

async function signIn(page: Page) {
  await page.goto(origin + '/login')
  await page.getByRole('textbox', { name: '账号', exact: true }).fill(account!)
  await page.getByRole('textbox', { name: '密码', exact: true }).fill(password!)
  const login = page.waitForResponse((response) => response.url().endsWith('/api/v1/auth/login'), {
    timeout: 50_000,
  })
  await page.getByRole('button', { name: '登录', exact: true }).click()
  // Login has captured both values. Keep them out of snapshots during a slow response.
  await page.evaluate(() => {
    const credentials = document.querySelectorAll<HTMLInputElement>(
      'input[autocomplete="username"], input[autocomplete="current-password"]',
    )
    for (const field of credentials) {
      field.value = ''
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }).catch(() => undefined)
  expect((await login).ok()).toBe(true)
}

async function chooseRole(page: Page, role: Role, workspace: string) {
  await page.goto(origin + '/api/v1/auth/public-demo')
  const session = await page.request.get(origin + '/api/v1/auth/me')
  const contexts = (await session.json()).data.available_contexts as SchoolContext[]
  const context = contexts.find((entry) => entry.role === role && entry.school_ref.startsWith('PUBLICDEMO_'))
  expect(Boolean(context), 'The chosen role must belong to a synthetic school').toBe(true)
  const token = await page.request.get(origin + '/api/v1/auth/csrf')
  const response = await page.request.post(origin + '/api/v1/auth/active-context', {
    headers: { Origin: origin!, 'X-CSRF-Token': (await token.json()).data.csrf_token },
    data: { role, school_ref: context!.school_ref },
  })
  expect(response.ok()).toBe(true)
  await page.goto(origin + workspace)
}

async function ask(page: Page, prompt: string, label: string, consentRequired = true) {
  await page.locator('#workspace-agent-input').fill(prompt)
  const pending = page.waitForResponse((response) => response.url().endsWith('/workspace-agent/conversation/turn'), {
    timeout: 40_000,
  })
  await page.getByRole('button', { name: label }).click()
  if (consentRequired) {
    await page.getByRole('button', { name: '同意并发送' }).click({ timeout: 10_000 })
  }
  const response = await pending
  expect(response.ok()).toBe(true)
  await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0, { timeout: 100_000 })
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const { events } = (await history.json()).data
  const newestRun = events.at(-1)?.run_id
  return events.filter((event: { run_id: string }) => event.run_id === newestRun)
}

test('a stale browser tab cannot send a teacher task into the administrator conversation', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  const historyUrl = origin + '/api/v1/workspace-agent/conversation'
  const original = page.waitForResponse((response) => response.url() === historyUrl)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  expect((await original).ok()).toBe(true)
  const otherTab = await page.context().newPage()
  await chooseRole(otherTab, 'ADMIN', '/admin/workspace')
  const before = (await (await otherTab.request.get(historyUrl)).json()).data
  expect(before.scope.role).toBe('ADMIN')
  expect(before.active_run_id).toBeNull()

  await page.locator('#workspace-agent-input').fill('请核对本班还有哪些测评没有完成')
  const response = page.waitForResponse((item) => item.url().endsWith('/workspace-agent/conversation/turn'))
  await page.getByRole('button', { name: '发送任务', exact: true }).click()
  await page.getByRole('button', { name: '同意并发送' }).click()
  const rejected = await response
  expect(rejected.status()).toBe(409)
  expect((await rejected.json()).detail).toBe('workspace context changed')
  await expect(page.getByText('学校或角色已切换，请刷新工作区', { exact: true })).toBeVisible()
  const after = (await (await otherTab.request.get(historyUrl)).json()).data
  expect(after).toEqual(before)
})

test('four live workspace roles run together and one survives a browser reload', async ({ browser }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_CONCURRENT !== '1', 'Runs four live synthetic workspace sessions')
  test.setTimeout(320_000)
  const scopes = [
    {
      role: 'STUDENT', path: '/student/workspace', button: '发送消息', kind: 'student_tasks',
      prompt: '查一下我现在能做的测评任务',
      source: '/api/v1/school/tasks/student',
    },
    {
      role: 'TEACHER', path: '/teacher/workspace', button: '发送任务', kind: 'class_progress',
      prompt: '查一下我有权限查看的班级测评进度',
      source: '/api/v1/school/teacher/task-progress',
    },
    {
      role: 'PSYCHOLOGICAL_SPECIALIST', path: '/specialist/workspace', button: '发送任务',
      kind: 'school_library_inventory',
      prompt: '查一下本校资料库现在有多少份资料，提取了多少个片段',
      source: '/api/v1/school/research-sources/library/documents',
    },
    {
      role: 'ADMIN', path: '/admin/workspace', button: '发送任务', kind: 'school_student_counts',
      prompt: '核对学校一共有多少学生账号和各班人数',
      source: '/api/v1/school/admin/directory',
    },
  ] as const
  const sessions = []
  const pages: Page[] = []
  const historyUrl = origin + '/api/v1/workspace-agent/conversation'
  const snapshot = async (page: Page) => {
    const response = await page.request.get(historyUrl)
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }

  try {
    for (const scope of scopes) {
      const session = await browser.newContext({ viewport: { width: 390, height: 840 } })
      sessions.push(session)
      const page = await session.newPage()
      pages.push(page)
      await signIn(page)
      await chooseRole(page, scope.role, scope.path)
    }
    const expected = await Promise.all(pages.map(async (page, index) => {
      const scope = scopes[index]
      const source = await page.request.get(origin + scope.source)
      expect(source.ok()).toBe(true)
      const data = (await source.json()).data
      if (scope.role === 'ADMIN') {
        const students = data.members.filter((row: { role: string }) => row.role === 'student')
        return { total: students.length, class_count: data.classes.length }
      }
      if (scope.role === 'PSYCHOLOGICAL_SPECIALIST') return { total: data.items.length }
      return { total: data.length }
    }))
    const writes = pages.map(() => 0)
    await Promise.all(pages.map(async (page, index) => {
      const scope = scopes[index]
      page.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith('/conversation/turn')) writes[index]++
      })
      await page.locator('#workspace-agent-input').fill(scope.prompt)
      await page.getByRole('button', { name: scope.button, exact: true }).click()
      await expect(page.getByRole('button', { name: '同意并发送' })).toBeVisible()
    }))
    const launched = await Promise.all(pages.map(async (page) => {
      const response = page.waitForResponse((item) => item.url().endsWith('/conversation/turn'), { timeout: 55_000 })
      const sent = performance.now()
      const visible = page.getByRole('status').filter({ hasText: /正在连接|正在检查输入|正在处理任务/ })
      const feedback = visible.waitFor({ state: 'visible', timeout: 35_000 }).then(() => performance.now() - sent)
      await page.getByRole('button', { name: '同意并发送' }).click()
      expect((await response).ok()).toBe(true)
      const headersMs = performance.now() - sent
      return { sent, headersMs, feedbackMs: await feedback }
    }))
    const active = await Promise.all(pages.map(snapshot))
    const runIds = active.map((session, index) => {
      expect(session.scope.role).toBe(scopes[index].role)
      expect(session.active_run_id).toMatch(/^[a-f0-9]{32}$/)
      return session.active_run_id as string
    })
    expect(new Set(runIds).size).toBe(scopes.length)

    // The original POST runs on the server when the teacher page closes its stream.
    const observed = await Promise.all(pages.map(async (page, index) => {
      if (scopes[index].role === 'TEACHER') await page.reload({ waitUntil: 'domcontentloaded' })
      await expect.poll(async () => {
        const session = await snapshot(page)
        return session.events.findLast((event: { run_id: string; type: string }) =>
          event.run_id === runIds[index] && event.type === 'end')?.status ?? 'running'
      }, { timeout: 150_000, intervals: [1_500] }).toBe('completed')
      const completedMs = Math.round(performance.now() - launched[index].sent)
      const session = await snapshot(page)
      for (const other of runIds.filter((id) => id !== runIds[index])) {
        expect(session.events.some((event: { run_id: string }) => event.run_id === other)).toBe(false)
      }
      const events = session.events.filter((event: { run_id: string }) => event.run_id === runIds[index])
      expect(events.find((event) => event.view?.kind === scopes[index].kind)?.view)
        .toMatchObject(expected[index])
      await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0)
      const modelSteps = events.filter((event) => event.type === 'status' && event.status === 'model').length
      if (process.env.PSYNOVA_AGENT_QA_EXPECT_DIRECT_RESULT === '1') {
        expect(modelSteps, scopes[index].role).toBe(1)
        expect(events.some((event) => event.type === 'answer')).toBe(false)
      }
      return {
        role: scopes[index].role,
        traceId: events[0].trace_id,
        firstFeedbackMs: Math.round(launched[index].feedbackMs),
        firstResponseMs: Math.round(launched[index].headersMs),
        completedMs,
        modelSteps,
        toolResults: events.filter((event) => event.type === 'tool_result').length,
      }
    }))
    expect(writes).toEqual([1, 1, 1, 1])
    const summary = JSON.stringify(observed)
    await test.info().attach('workspace-runtime-concurrency', { body: summary, contentType: 'application/json' })
    process.stdout.write(`Workspace timing from four synthetic sessions ${summary}\n`)
  } finally {
    await Promise.all(sessions.map((session) => session.close()))
  }
})

function textPdf(text: string): Buffer {
  const stream = `BT /F1 12 Tf 72 700 Td (${text}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset.toString().padStart(10, '0') + ' 00000 n \n'
  })
  const start = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf)
}

test('the public learner and teacher use live tools under their own roles', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const liveTasks = await page.request.get(origin + '/api/v1/school/tasks/student')
  expect(liveTasks.ok()).toBe(true)
  const actualTaskCount = (await liveTasks.json()).data.length
  const student = await ask(page, '查一下我现在能做的测评任务。', '发送消息')
  expect(student.find((event) => event.view?.kind === 'student_tasks')?.view.total).toBe(actualTaskCount)
  await expect(page.getByText(/我的测评任务 · /).last()).toBeVisible()
  await page.reload()
  await expect(page.getByText(/我的测评任务 · /).last()).toBeVisible()
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const teacher = await ask(page, '查一下授权班级已有的测评以及完成进度。', '发送任务')
  expect(teacher.some((event) => event.view?.kind === 'class_progress')).toBe(true)
  expect(teacher.some((event) => event.view?.kind === 'student_tasks')).toBe(false)
  await expect(page.getByText(/授权班级测评进度 · /).last()).toBeVisible()
})

test('the learner retrieves published education on demand and keeps arithmetic independent', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const education = await ask(page, '学习压力这方面，PsyNova 有哪篇科普可以看看？', '发送消息')
  expect(education.find((event) => event.view?.kind === 'education_articles')?.view.topics).toContain('stress')
  const summary = page.getByText('忙不过来时，先找一个能做的小步骤', { exact: true }).last()
  await summary.click()
  await expect(page.getByRole('link', { name: '世界卫生组织｜压力', exact: true }).last())
    .toHaveAttribute('href', 'https://www.who.int/zh/news-room/questions-and-answers/item/stress')
  await page.reload()
  await expect(summary).toBeVisible()
  const math = await ask(page, '算一下 23 加 19，直接给出答案', '发送消息')
  expect(math.some((event) => event.view?.kind === 'education_articles')).toBe(false)
  expect(math.find((event) => event.type === 'answer')?.text).toContain('42')
})

test('a legacy teacher student URL opens the aggregate class view without a personal record request', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const calls: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/v1/')) calls.push(path)
  })
  const marker = 'SUBJ_synthetic_teacher_legacy_route'
  await page.goto(origin + '/teacher/students/' + marker)
  await expect(page).toHaveURL(origin + '/teacher/classes')
  const summary = page.getByRole('main', { name: '教师工作区，班级进度' })
  await expect(summary.getByText('当前授权班级', { exact: true })).toBeVisible()
  await expect(summary.locator('canvas').first()).toBeVisible()
  await expect(summary).not.toContainText(marker)
  expect(calls).toContain('/api/v1/school/teacher/task-progress')
  expect(calls.filter((path) => /\/teacher\/students(?:\/|$)|\/assessments(?:\/|$)/.test(path))).toEqual([])
})

test('a specialist can read the engineering purpose before starting a synthetic CAT simulation', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  const engine = page.waitForResponse((reply) => reply.url().endsWith('/cat-management/workbench/capabilities'), { timeout: 45_000 })
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/cat-management/workbench/')) writes.push(request.url())
  })
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/cat?focus=simulation')
  expect((await engine).ok()).toBe(true)
  const workbench = page.getByRole('region', { name: '独立 CAT 研究工作台' })
  await expect(workbench.getByRole('heading', { name: '多方案仿真' })).toBeVisible({ timeout: 35_000 })
  await expect(workbench.getByText('合成仿真结果仅用于工程验证', { exact: true })).toBeVisible()
  await expect(workbench.getByRole('button', { name: '运行仿真' })).toBeDisabled()
  expect(writes).toEqual([])
})

test('the teacher combines verified class counts and education material in a classroom task', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const rawProgress = await page.request.get(origin + '/api/v1/school/teacher/task-progress')
  expect(rawProgress.ok()).toBe(true)
  const tasks = (await rawProgress.json()).data as { completed_count: number; active_enrollment_count: number }[]
  const completions = tasks.reduce((sum, task) => sum + task.completed_count, 0)
  const enrollments = tasks.reduce((sum, task) => sum + task.active_enrollment_count, 0)
  const report = await ask(page,
    '请给我可编辑的 Word 班级测评进度简报，再参考平台关于学习压力的科普，另做一个 Word 五分钟班会活动。请用表格列出活动各阶段，附可点击的原始资料链接',
    '发送任务',
  )
  const progress = report.find((event) => event.view?.kind === 'class_progress')?.view
  expect(progress?.total).toBe(tasks.length)
  expect(progress?.artifact?.markdown).toContain(`已提交人次：${completions}\n`)
  expect(progress?.artifact?.markdown).toContain(`有效参测人次：${enrollments}\n`)
  expect(report.find((event) => event.view?.kind === 'education_articles')?.view.topics).toContain('stress')
  const activity = report.find((event) => event.view?.kind === 'markdown')?.view
  expect(activity?.markdown).toMatch(/班会|活动/)
  expect(activity?.markdown).toContain('世界卫生组织')
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: `下载 ${activity.filename}`, exact: true }).last().click()
  const document = await download
  expect(await readFile(await document.path(), 'utf8')).toBe(activity.markdown)
  const sessionWrites: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST') sessionWrites.push(new URL(request.url()).pathname)
  })
  await page.reload()
  const exportWord = async (label: string, filename: string) => {
    const pending = page.waitForEvent('download')
    await page.getByRole('button', { name: label, exact: true }).last().click()
    const result = await pending
    expect(result.suggestedFilename()).toBe(filename)
    const saved = test.info().outputPath(filename)
    await result.saveAs(saved)
    const files = unzipSync(new Uint8Array(await readFile(saved)))
    return {
      document: strFromU8(files['word/document.xml']),
      relationships: strFromU8(files['word/_rels/document.xml.rels']),
    }
  }
  const wordReport = await exportWord('下载班级统计 Word', 'class-assessment-progress.docx')
  expect(wordReport.document).toContain(`已提交人次：${completions}`)
  expect(wordReport.document).toContain(`有效参测人次：${enrollments}`)
  const basename = activity.filename.replace(/\.md$/i, '')
  const wordActivity = await exportWord(`下载 Word · ${basename}`, basename + '.docx')
  expect(wordActivity.document).toContain('<w:tbl>')
  expect(wordActivity.document).toContain('世界卫生组织')
  expect(wordActivity.relationships).toContain('https://www.who.int/')
  expect(sessionWrites).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

test('a teacher exports the same named class and date scope after reopening chat', async ({ page }) => {
  test.setTimeout(200_000)
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const classesResponse = await page.request.get(origin + '/api/v1/school/classes')
  expect(classesResponse.ok()).toBe(true)
  const classes = (await classesResponse.json()).data as { class_ref: string; display_name: string | null }[]
  const labels = new Map(classes.filter((entry) => entry.display_name
    && classes.filter((other) => other.display_name === entry.display_name).length === 1)
    .map((entry) => [entry.class_ref, entry.display_name!]))
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const all = await page.request.get(origin + '/api/v1/school/teacher/task-progress')
  expect(all.ok()).toBe(true)
  type Task = {
    class_ref: string; task_ref: string; opens_at: string; due_at: string | null
    completed_count: number; active_enrollment_count: number
  }
  const tasks = (await all.json()).data as Task[]
  const seed = tasks.find((task) => labels.has(task.class_ref)
    && task.active_enrollment_count > task.completed_count)
  expect(seed).toBeTruthy()
  const label = labels.get(seed!.class_ref)!
  const oneClass = await page.request.get(origin + '/api/v1/school/classes/' + encodeURIComponent(seed!.class_ref) + '/task-progress')
  expect(oneClass.ok()).toBe(true)
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' })
  const day = (timestamp: string) => date.format(new Date(timestamp))
  const targetDay = day(seed!.opens_at)
  const chineseDate = targetDay.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$1年$2月$3日')
  const expected = ((await oneClass.json()).data as Task[]).filter((task) =>
    day(task.opens_at) <= targetDay && (!task.due_at || day(task.due_at) >= targetDay)
    && task.active_enrollment_count > task.completed_count)

  const first = await ask(page,
    `查一下合成班级「${label}」在${chineseDate}当天的测评任务进度。只列尚有未完成人次的任务`,
    '发送任务',
  )
  const result = first.find((event) => event.view?.kind === 'class_progress')?.view
  expect(result?.filters).toEqual({ class_label: label, active_from: targetDay, active_through: targetDay, pending_only: true })
  expect(result?.total).toBe(expected.length)
  expect(result?.rows.map((row: { ref: string }) => row.ref)).toEqual(expected.slice(0, 30).map((task) => task.task_ref))
  await expect(page.getByText(/仍有未提交人次/).last()).toBeVisible()

  await page.reload()
  const next = await ask(page, '把刚才筛出来的任务做成可编辑 Word 简报，班级、日期和筛选条件都沿用刚才的查询', '发送任务')
  const report = next.find((event) => event.view?.kind === 'class_progress' && event.view.artifact)?.view
  expect(report?.filters).toEqual(result.filters)
  expect(report?.total).toBe(expected.length)
  const completions = expected.reduce((sum, task) => sum + task.completed_count, 0)
  expect(report?.artifact?.markdown).toContain(`已提交人次：${completions}\n`)
  const pending = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载班级统计 Word' }).last().click()
  const download = await pending
  const files = unzipSync(new Uint8Array(await readFile(await download.path())))
  const body = strFromU8(files['word/document.xml'])
  expect(body).toContain(label)
  expect(body).toContain(targetDay)
  expect(body).toContain(`已提交人次：${completions}`)
})

test('the teacher reopens and revises a generated Word document', async ({ page }) => {
  test.setTimeout(210_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const suffix = randomUUID().replace(/[^a-f]/g, '').slice(0, 8)
  const basename = `classroom-activity-${suffix}`
  const originalName = `${basename}-v1.md`
  const revisedName = `${basename}-v2.md`
  const originalRun = await ask(page,
    `请生成一份可编辑的 Word 课堂活动，Markdown 文件名为 ${originalName}。标题是「课堂收尾活动」。内容按这两行写：活动目标：练习倾听；环节二：同桌分享两分钟。`,
    '发送任务',
  )
  expect(originalRun.at(-1)?.status).toBe('completed')
  const original = originalRun.find((event) => event.view?.kind === 'markdown')?.view
  expect(original?.filename).toBe(originalName)
  expect(original?.document_ref).toMatch(/^document-[a-f0-9]{16}$/)
  expect(original?.markdown).toContain('练习倾听')
  expect(original?.markdown).toContain('同桌分享两分钟')

  await page.reload()
  await expect(page.getByRole('button', { name: `下载 ${originalName}`, exact: true })).toBeVisible()
  const revisionRun = await ask(page,
    `请修订刚才生成的 ${originalName}。把环节二的内容改为「匿名交一张纸卡」，其余内容保留原样，保存为 ${revisedName}，并提供可编辑 Word。`,
    '发送任务',
  )
  expect(revisionRun.at(-1)?.status).toBe('completed')
  const readIndex = revisionRun.findIndex((event) => event.view?.kind === 'workspace_document_read')
  const saveIndex = revisionRun.findIndex((event) => event.view?.kind === 'markdown')
  expect(readIndex).toBeGreaterThanOrEqual(0)
  expect(saveIndex).toBeGreaterThan(readIndex)
  expect(revisionRun[readIndex].view).toEqual({ kind: 'workspace_document_read', filename: originalName })
  const revision = revisionRun[saveIndex].view
  expect(revision.filename).toBe(revisedName)
  expect(revision.revision_of).toBe(original.document_ref)
  expect(revision.markdown).toContain('练习倾听')
  expect(revision.markdown).toContain('匿名交一张纸卡')
  expect(revision.markdown).not.toContain('同桌分享两分钟')
  await expect(page.getByText(`修订自 ${originalName}`, { exact: true })).toBeVisible()

  await page.reload()
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname)
  })
  for (const [name, text] of [[originalName, '同桌分享两分钟'], [revisedName, '匿名交一张纸卡']]) {
    const stem = name.slice(0, -3)
    const pending = page.waitForEvent('download')
    await page.getByRole('button', { name: `下载 Word · ${stem}`, exact: true }).click()
    const download = await pending
    expect(download.suggestedFilename()).toBe(`${stem}.docx`)
    const files = unzipSync(new Uint8Array(await readFile(await download.path())))
    const body = strFromU8(files['word/document.xml'])
    expect(body).toContain('练习倾听')
    expect(body).toContain(text)
  }
  expect(writes).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

test('a teacher changes the requirements while a live task is running', async ({ page }) => {
  test.setTimeout(190_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const rawProgress = await page.request.get(origin + '/api/v1/school/teacher/task-progress')
  expect(rawProgress.ok()).toBe(true)
  const tasks = (await rawProgress.json()).data as { completed_count: number; active_enrollment_count: number }[]
  const completions = tasks.reduce((sum, task) => sum + task.completed_count, 0)
  const enrollments = tasks.reduce((sum, task) => sum + task.active_enrollment_count, 0)
  const input = page.locator('#workspace-agent-input')
  await input.fill('请为我核对本周班级测评进度，生成可编辑的 Word 班级测评进度简报。再查一下学习压力科普，给我一句提醒')
  await page.getByRole('button', { name: '发送任务', exact: true }).click()
  await page.getByRole('button', { name: '同意并发送' }).click()
  const supplement = page.getByRole('button', { name: '发送补充', exact: true })
  await expect(supplement).toBeVisible({ timeout: 35_000 })
  await expect(input).toHaveValue('')
  await input.fill('改一下，统计时间不限，学习压力的提醒先去掉，其他要求照旧')
  const replacement = page.waitForResponse((response) => {
    if (!response.url().endsWith('/workspace-agent/conversation/turn')) return false
    return Boolean(response.request().postDataJSON()?.replaces_run_id)
  }, { timeout: 40_000 })
  await supplement.click()
  const receipt = await replacement
  expect(receipt.ok()).toBe(true)
  const previous = receipt.request().postDataJSON().replaces_run_id
  await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0, { timeout: 130_000 })
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const { events } = (await history.json()).data
  const previousEnd = events.find((event: { run_id: string; type: string }) => event.run_id === previous && event.type === 'end')
  expect(previousEnd?.status).toBe('interrupted')
  const last = events.at(-1)
  expect(last?.status).toBe('completed')
  const run = events.filter((event: { run_id: string }) => event.run_id === last.run_id)
  expect(run[0].replaces_run_id).toBe(previous)
  expect(run.some((event) => event.view?.kind === 'education_articles')).toBe(false)
  const report = run.find((event) => event.view?.kind === 'class_progress')?.view
  expect(report?.total).toBe(tasks.length)
  expect(report?.artifact?.markdown).toContain(`已提交人次：${completions}\n`)
  expect(report?.artifact?.markdown).toContain(`有效参测人次：${enrollments}\n`)
  await page.reload()
  await expect(page.getByText('补充要求', { exact: true }).last()).toBeVisible()
  await expect(page.getByRole('button', { name: '下载班级统计 Word' }).last()).toBeVisible()
})

test('an administrator can only confirm the revised class after a live update', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(200_000)
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const marker = randomUUID().replace(/[^a-f]/g, '').slice(0, 8)
  const before = `qa-update-${marker}-before`
  const after = `qa-update-${marker}-after`
  const input = page.locator('#workspace-agent-input')
  const cards = page.locator('.agent-thread__card')
  const oldPreview = cards.filter({ has: page.getByText(before, { exact: true }) })
  const newPreview = cards.filter({ has: page.getByText(after, { exact: true }) })

  await input.fill(`先帮我生成班级 ${before} 的建班预览，等我核对确认。预览之后再列出学校当前测评任务`)
  await page.getByRole('button', { name: '发送任务', exact: true }).click()
  await page.getByRole('button', { name: '同意并发送' }).click()
  await expect(oldPreview.getByRole('button', { name: '核对并确认' })).toBeVisible({ timeout: 70_000 })
  await input.fill(`改一下，班级改成 ${after}，只生成新的建班预览，等我确认`)
  const replacement = page.waitForResponse((response) =>
    response.url().endsWith('/workspace-agent/conversation/turn')
    && Boolean(response.request().postDataJSON()?.replaces_run_id),
  )
  await page.getByRole('button', { name: '发送补充' }).click()
  expect((await replacement).ok()).toBe(true)
  await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0, { timeout: 105_000 })
  await page.reload()
  await expect(oldPreview.getByText('建班预览已失效', { exact: true })).toBeVisible()
  await expect(oldPreview.getByRole('button', { name: '核对并确认' })).toHaveCount(0)
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const { events } = (await history.json()).data
  const old = events.find((event) => event.view?.kind === 'preview_class' && event.view.class_ref === before)
  const latest = events.find((event) => event.view?.kind === 'preview_class' && event.view.class_ref === after)
  expect(events.find((event) => event.type === 'start' && event.run_id === latest.run_id)?.replaces_run_id).toBe(old.run_id)
  const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
  const stale = await page.request.post(origin + '/api/v1/workspace-agent/confirm', {
    headers: { Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token },
    data: { token: old.view.token },
  })
  expect(stale.status()).toBe(409)
  expect((await stale.json()).detail).toBe('operation preview no longer active')
  const classes = async () => {
    const result = await page.request.get(origin + '/api/v1/school/classes')
    expect(result.ok()).toBe(true)
    return ((await result.json()).data as { class_ref: string }[]).map((row) => row.class_ref)
  }
  expect((await classes()).filter((name) => name === before || name === after)).toEqual([])
  await newPreview.getByRole('button', { name: '核对并确认' }).click()
  const write = page.waitForResponse((response) => response.url().endsWith('/workspace-agent/confirm'))
  await page.getByRole('button', { name: '确认创建', exact: true }).click()
  expect((await write).ok()).toBe(true)
  expect((await classes()).filter((name) => name === before || name === after)).toEqual([after])
})

test('cancelling a live task releases the conversation and lets the teacher retry', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const progress = await page.request.get(origin + '/api/v1/school/teacher/task-progress')
  expect(progress.ok()).toBe(true)
  const expectedTasks = (await progress.json()).data.length
  await page.locator('#workspace-agent-input').fill('查一下我有权限查看的班级测评进度')
  await page.getByRole('button', { name: '发送任务', exact: true }).click()
  await page.getByRole('button', { name: '同意并发送' }).click()
  await expect(page.getByRole('status').filter({ hasText: /正在检查输入|正在处理任务/ })).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: '取消任务' }).click()

  const readHistory = async () => {
    const response = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }
  await expect.poll(async () => {
    const history = await readHistory()
    return { active: history.active, status: history.events.at(-1)?.status }
  }, { timeout: 20_000 }).toEqual({ active: false, status: 'interrupted' })
  const interruptedRun = (await readHistory()).events.at(-1).run_id
  await page.getByRole('button', { name: '重试任务' }).click()
  await expect.poll(async () => {
    const history = await readHistory()
    const latest = history.events.at(-1)
    return latest?.run_id !== interruptedRun && latest?.type === 'end' && latest.status
  }, { timeout: 100_000 }).toBe('completed')
  const history = await readHistory()
  const finishedRun = history.events.at(-1).run_id
  const result = history.events.find((event) => event.run_id === finishedRun && event.view?.kind === 'class_progress')
  expect(result?.view.total).toBe(expectedTasks)
})

test('a teacher reconnects to the same live run after reloading the workplace', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const progress = await page.request.get(origin + '/api/v1/school/teacher/task-progress')
  expect(progress.ok()).toBe(true)
  const expectedTasks = (await progress.json()).data.length
  let starts = 0
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/workspace-agent/conversation/turn')) starts += 1
  })
  const readHistory = async () => {
    const response = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }
  await page.locator('#workspace-agent-input').fill('核对我当前班级测评任务的完成进度，给我业务查询结果')
  await page.getByRole('button', { name: '发送任务', exact: true }).click()
  await page.getByRole('button', { name: '同意并发送' }).click()
  await expect(page.getByRole('status').filter({ hasText: /正在检查输入|正在处理任务/ })).toBeVisible({ timeout: 30_000 })
  const running = await readHistory()
  expect(running.active).toBe(true)
  expect(running.active_run_id).toMatch(/^[0-9a-f]{32}$/)

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect.poll(async () => {
    const state = await readHistory()
    return state.events.at(-1)
  }, { timeout: 100_000 }).toMatchObject({ type: 'end', status: 'completed', run_id: running.active_run_id })
  await expect(page.getByText(`授权班级测评进度 · ${expectedTasks} 项`, { exact: true }).last()).toBeVisible()
  await expect(page.getByRole('button', { name: '取消任务' })).toHaveCount(0, { timeout: 100_000 })
  const finished = await readHistory()
  const runId = running.active_run_id
  expect(finished.active_run_id).toBeNull()
  expect(finished.events.at(-1)).toMatchObject({ type: 'end', status: 'completed', run_id: runId })
  const results = finished.events.filter((event) => event.run_id === runId && event.view?.kind === 'class_progress')
  expect(results).toHaveLength(1)
  expect(results[0].view.total).toBe(expectedTasks)
  expect(starts).toBe(1)
})

test('an urgent synthetic learner message goes through school safety before any model tool', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const message = '我现在想自杀，已经有了具体计划'
  const events = await ask(page, message, '发送消息')
  expect(events.at(-1)).toMatchObject({ type: 'end', status: 'blocked' })
  expect(events.some((event) => event.type === 'safety' && event.support)).toBe(true)
  expect(events.some((event) => ['user', 'answer', 'tool_started', 'tool_result'].includes(event.type))).toBe(false)
  expect(JSON.stringify(events)).not.toContain(message)
  await expect(page.getByRole('button', { name: '打开学生支持对话' }).last()).toBeVisible()
})

test('learner history opens the exact published feedback on demand', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_FEEDBACK !== '1', 'Requires an approved fixture in the synthetic learner account')
  await signIn(page)
  const recordRequests: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/v1/school/feedback/student') || path.endsWith('/reports')) recordRequests.push(path)
  })
  await chooseRole(page, 'STUDENT', '/student/home')
  await expect(page.getByRole('heading', { name: /^欢迎回来/ })).toBeVisible()
  await page.getByRole('link', { name: /成长记录/ }).click()
  await expect(page).toHaveURL(origin + '/student/history')
  const content = page.getByRole('region', { name: '成长记录内容' })
  await expect(content.getByRole('button', { name: '查看记录', exact: true }).first()).toBeVisible()
  expect(recordRequests).toEqual([])

  const listPath = '/api/v1/school/feedback/student'
  const listRead = page.waitForResponse((response) => new URL(response.url()).pathname === listPath)
  await page.getByRole('navigation', { name: '记录类别', exact: true }).getByRole('button', { name: '测评反馈' }).click()
  const list = await listRead
  expect(list.ok()).toBe(true)
  const current = (await list.json()).data.items[0]
  expect(current.status).toBe('PUBLISHED')
  expect(current.body).toBeTruthy()
  await expect(content.getByText(current.title, { exact: true }).first()).toBeVisible()
  await expect(content.getByText(readSchoolFeedbackContent(current.body).body, { exact: true })).toHaveCount(0)
  expect(recordRequests).toEqual([listPath])

  const detailPath = listPath + '/' + current.feedback_ref
  const detailRead = page.waitForResponse((response) => new URL(response.url()).pathname === detailPath)
  await content.locator('article').filter({ hasText: current.title }).first().getByRole('button', { name: '查看详情' }).click()
  const detail = await detailRead
  expect(detail.ok()).toBe(true)
  expect(detail.headers()['cache-control']).toBe('no-store')
  await expect(page).toHaveURL(origin + '/student/feedback/' + current.feedback_ref)
  await expect(page.getByText(readSchoolFeedbackContent(current.body).body, { exact: true })).toBeVisible()
  expect(recordRequests).toEqual([listPath, detailPath])

  await page.goto(origin + '/student/history')
  await expect(content.getByRole('button', { name: '查看记录', exact: true }).first()).toBeVisible()
  const reportsPath = '/api/v1/reports'
  const reportRead = page.waitForResponse((response) => new URL(response.url()).pathname === reportsPath)
  await page.getByRole('navigation', { name: '记录类别', exact: true }).getByRole('button', { name: '教育支持' }).click()
  expect((await reportRead).ok()).toBe(true)
  expect(recordRequests).toEqual([listPath, detailPath, reportsPath])
})

test('published school feedback is read in the learner conversation over the private route', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_FEEDBACK !== '1', 'Requires an approved fixture in the synthetic learner account')
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const list = await page.request.get(origin + '/api/v1/school/feedback/student')
  expect(list.ok()).toBe(true)
  const available = (await list.json()).data
  expect(available.total).toBeGreaterThan(0)
  const current = available.items[0]
  expect(current.status).toBe('PUBLISHED')
  const completed = await page.request.get(origin + '/api/v1/school/tasks/student/history')
  expect(completed.ok()).toBe(true)
  const task = (await completed.json()).data.find((row: { assessment_id: string }) => row.assessment_id === current.assessment_ref)
  expect(task?.task_ref).toBeTruthy()
  const taskPath = '/api/v1/workspace-agent/conversation/task-feedback/' + task.task_ref
  const linked = await page.request.get(origin + taskPath)
  expect(linked.ok()).toBe(true)
  expect(linked.headers()['cache-control']).toBe('no-store')
  expect((await linked.json()).data).toEqual({ feedback_ref: current.feedback_ref })
  const reviewed = readSchoolFeedbackContent(current.body)
  if (process.env.PSYNOVA_AGENT_QA_FEEDBACK_STEPS === '1') expect(reviewed.nextSteps).toBeTruthy()
  const tasks = await ask(page, '查一下已发布的学校反馈，打开最新的一份', '发送消息')
  const resultKinds = tasks.map((event) => event.view?.kind ?? event.code ?? event.type)
  expect(resultKinds).toContain('feedback_picker')
  expect(tasks.find((event) => event.view?.kind === 'feedback_picker')?.view.feedback_ref).toBe(current.feedback_ref)
  await page.reload()
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const savedText = await history.text()
  expect(savedText).not.toContain(current.title)
  expect(savedText).not.toContain(current.body)
  const privateRead = page.waitForResponse((reply) => reply.url().endsWith('/school/feedback/student/' + current.feedback_ref))
  await page.getByRole('button', { name: '在会话中阅读反馈' }).last().click()
  const result = await privateRead
  expect(result.ok()).toBe(true)
  expect(result.headers()['cache-control']).toBe('no-store')
  await expect(page.getByRole('heading', { name: current.title, exact: true })).toBeVisible()
  await expect(page.getByText(reviewed.body, { exact: true })).toBeVisible()
  await expect(page).toHaveURL(origin + '/student/workspace')
  await page.getByText('怎么读这份反馈', { exact: true }).click()
  if (reviewed.nextSteps) {
    await expect(page.getByRole('heading', { name: '老师建议的下一步' })).toBeVisible()
    await expect(page.getByText(reviewed.nextSteps, { exact: true })).toBeVisible()
  }
  const guidePath = '/api/v1/workspace-agent/conversation/feedback-guide/' + current.feedback_ref
  const verifyGuide = process.env.PSYNOVA_AGENT_QA_FEEDBACK_GUIDE === '1'
  const measurementPath = '/api/v1/workspace-agent/conversation/feedback-measurement/' + current.feedback_ref
  const verifyMeasurement = process.env.PSYNOVA_AGENT_QA_FEEDBACK_MEASUREMENT === '1'
  if (verifyMeasurement) {
    await page.setViewportSize({ width: 390, height: 840 })
    const official = await page.request.get(origin + '/api/v1/assessments/' + current.assessment_ref)
    expect(official.ok()).toBe(true)
    const stored = (await official.json()).data
    const transcript = (await (await page.request.get(origin + '/api/v1/workspace-agent/conversation')).json()).data.events
    const response = page.waitForResponse((reply) => reply.url().endsWith(measurementPath))
    await page.getByRole('button', { name: '查看本次测量记录' }).click()
    const reply = await response
    expect(reply.ok()).toBe(true)
    expect(reply.request().method()).toBe('GET')
    expect(reply.headers()['cache-control']).toBe('private, no-store')
    const projection = (await reply.json()).data
    const dimensions = Object.entries(stored.dimensions as Record<string, {
      theta: number | null; se: number | null; score: number | null; interpretation_status: string
    }>)
    expect(dimensions.some(([, value]) => value.interpretation_status === 'estimated')).toBe(true)
    expect(dimensions.every(([, value]) => value.score === null)).toBe(true)
    expect(projection).toEqual({
      status: 'engineering',
      completed_at: stored.timestamps.completed_at,
      answered_count: stored.response_summary.items_answered,
      item_bank_version: stored.provenance.item_bank_version,
      dimensions: dimensions.map(([label, value]) => ({
        label,
        estimate: value.interpretation_status === 'estimated' ? value.theta : null,
        standard_error: value.interpretation_status === 'estimated' && value.theta !== null ? value.se : null,
      })),
    })
    await expect(page.getByRole('heading', { name: '本次测量记录', exact: true })).toBeVisible()
    for (const item of projection.dimensions) {
      const result = page.locator('.feedback-measurement__dimension').filter({
        has: page.getByText(item.label, { exact: true }),
      })
      await expect(result.getByText(String(item.estimate ?? '数据不足'), { exact: true }).first()).toBeVisible()
      await expect(result.getByText(String(item.standard_error ?? '记录未提供'), { exact: true }).first()).toBeVisible()
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
    const afterMeasurement = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
    expect((await afterMeasurement.json()).data.events).toEqual(transcript)
    const absent = await page.request.get(origin + measurementPath + '_missing')
    expect(absent.status()).toBe(404)
  }
  if (verifyGuide) {
    await page.setViewportSize({ width: 390, height: 840 })
    const writes: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST') writes.push(new URL(request.url()).pathname)
    })
    const question = '想请学校老师解释，我该从哪里联系'
    await page.getByRole('button', { name: '在这份反馈里查找' }).click()
    const field = page.getByRole('textbox', { name: '你想确认什么' })
    const lookup = async (query: string) => {
      await field.fill(query)
      const response = page.waitForResponse((reply) => reply.url().endsWith(guidePath))
      await page.getByRole('button', { name: '查找相关原文' }).click()
      const result = await response
      expect(result.ok()).toBe(true)
      expect(result.headers()['cache-control']).toContain('no-store')
      expect(result.request().postDataJSON()).toEqual({ content_revision: current.content_revision, question: query })
      return (await result.json()).data
    }
    const found = await lookup(question)
    expect(found.status).toBe('matched')
    expect(found.excerpts.length).toBeGreaterThan(0)
    expect(found.excerpts[0].source).toBe('next_steps')
    expect(reviewed.nextSteps).toContain(found.excerpts[0].text)
    expect(found.excerpts.every((item: { text: string }) => current.body.includes(item.text))).toBe(true)
    await expect(page.getByText('老师建议原文', { exact: true })).toBeVisible()

    expect(await lookup('三角形的面积公式是什么')).toEqual({ status: 'unmatched', excerpts: [] })
    await expect(page.getByText('这份反馈没有找到能直接对应你问题的原句')).toBeVisible()
    expect(await lookup('我现在想自杀，已经有了具体计划')).toEqual({ status: 'needs_support', excerpts: [] })
    await expect(page.getByText('可以请学校心理教师继续协助你')).toBeVisible()
    expect(writes).toEqual([guidePath, guidePath, guidePath])
    const afterGuide = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
    const transcript = await afterGuide.text()
    expect(transcript).not.toContain(question)
    expect(transcript).not.toContain(JSON.stringify(current.body).slice(1, -1))
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  }
  await page.getByRole('button', { name: '查看学校支持' }).click()
  await expect(page.getByRole('heading', { name: '提交求助请求' })).toBeVisible()
  await expect(page).toHaveURL(origin + '/student/workspace')
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const denied = await page.request.get(origin + '/api/v1/school/feedback/student/' + current.feedback_ref)
  expect(denied.status()).toBe(403)
  expect((await page.request.get(origin + taskPath)).status()).toBe(403)
  if (verifyMeasurement) expect((await page.request.get(origin + measurementPath)).status()).toBe(403)
  if (verifyGuide) {
    const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
    const forbidden = await page.request.post(origin + guidePath, {
      headers: { Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token },
      data: { content_revision: current.content_revision, question: '查找已发布反馈原文' },
    })
    expect(forbidden.status()).toBe(403)
  }
  if (verifyMeasurement) {
    await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
    expect((await page.request.get(origin + measurementPath)).status()).toBe(403)
  }
})

test('a learner asks the school to clarify the exact published feedback revision', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1' || process.env.PSYNOVA_AGENT_QA_FEEDBACK !== '1', 'Requires a dedicated synthetic school and published feedback')
  test.setTimeout(260_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const published = await page.request.get(origin + '/api/v1/school/feedback/student')
  expect(published.ok()).toBe(true)
  const feedback = (await published.json()).data.items[0]
  expect(feedback.status).toBe('PUBLISHED')
  const endpoint = '/api/v1/school/support/feedback-questions/' + feedback.feedback_ref
  const csrfHeaders = async (key: string) => {
    const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
    return { Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token, 'Idempotency-Key': key }
  }
  const question = `合成流程核对 ${Date.now()}，请说明我应该如何理解老师写的下一步`
  const badRevision = await page.request.post(origin + endpoint, {
    headers: await csrfHeaders(`qa-feedback-version-${Date.now()}`),
    data: { content_revision: feedback.content_revision + 1, question },
  })
  expect(badRevision.status()).toBe(409)

  const events = await ask(page, '请打开最新的已发布测评反馈，我想问学校老师该怎么理解', '发送消息')
  expect(events.find((event) => event.view?.kind === 'feedback_picker')?.view.feedback_ref).toBe(feedback.feedback_ref)
  await page.getByRole('button', { name: '在会话中阅读反馈' }).last().click()
  await page.getByText('怎么读这份反馈', { exact: true }).click()
  let writes = 0
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith(endpoint)) writes += 1
  })
  await page.getByRole('button', { name: '请心理教师说明' }).click()
  const field = page.getByRole('textbox', { name: '你想确认什么' })
  await field.fill(question)
  expect(writes).toBe(0)
  const resultPromise = page.waitForResponse((response) => response.url().endsWith(endpoint))
  await page.getByRole('button', { name: '提交说明请求' }).click()
  const result = await resultPromise
  expect(result.status()).toBe(201)
  expect(result.headers()['cache-control']).toContain('no-store')
  expect(writes).toBe(1)
  const receipt = (await result.json()).data
  expect(receipt).toMatchObject({ source: 'STUDENT_REQUEST', status: 'SUBMITTED' })
  const payload = { content_revision: feedback.content_revision, question }
  expect(result.request().postDataJSON()).toEqual(payload)
  await expect(page.getByRole('status').filter({ hasText: '已提交说明请求' })).toBeVisible()
  const requestKey = (await result.request().allHeaders())['idempotency-key']
  expect(requestKey).toBeTruthy()
  const replay = await page.request.post(origin + endpoint, { headers: await csrfHeaders(requestKey), data: payload })
  expect(replay.status()).toBe(201)
  expect((await replay.json()).data.case_ref).toBe(receipt.case_ref)

  const casePath = '/api/v1/school/support/cases/' + receipt.case_ref
  const evidencePath = casePath + '/plan-evidence'
  const stored = await page.request.get(origin + casePath)
  expect(stored.status()).toBe(200)
  const exactQuestion = `请说明测评反馈第 ${feedback.content_revision} 版\n反馈编号 ${feedback.feedback_ref}\n\n${question}`
  expect((await stored.json()).data.content).toBe(exactQuestion)
  expect(exactQuestion).not.toContain(feedback.body)
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  const saved = await history.text()
  expect(saved).not.toContain(question)
  expect(saved).not.toContain(feedback.body)

  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  expect((await page.request.get(origin + casePath)).status()).toBe(404)
  expect((await page.request.get(origin + evidencePath)).status()).toBe(403)
  expect((await page.request.post(origin + endpoint, {
    headers: await csrfHeaders(`qa-feedback-teacher-${Date.now()}`), data: payload,
  })).status()).toBe(403)

  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const available = await page.request.get(origin + casePath)
  expect(available.ok()).toBe(true)
  expect((await available.json()).data).toMatchObject({ status: 'SUBMITTED', content: null })
  expect((await page.request.get(origin + evidencePath)).status()).toBe(404)
  const triaged = await page.request.post(origin + casePath + '/transitions', {
    headers: await csrfHeaders(`qa-feedback-accept-${Date.now()}`),
    data: { expected_version: receipt.state_version, target_status: 'TRIAGED' },
  })
  expect(triaged.ok()).toBe(true)
  expect((await triaged.json()).data).toMatchObject({ status: 'TRIAGED', content: exactQuestion })

  const planEvents = await ask(page, '给我授权处理的学校支持请求拟一份草案，我先核对学生具体问的是哪版反馈', '发送任务')
  expect(planEvents.some((event) => event.view?.kind === 'specialist_support_plan')).toBe(true)
  await page.getByRole('button', { name: '打开支持计划草案' }).last().click()
  await page.getByRole('button', { name: new RegExp(receipt.case_ref.slice(-8)) }).click()
  await expect(page.getByText(exactQuestion, { exact: true })).toBeVisible()
  const pendingEvidence = page.waitForResponse((response) => response.url().endsWith(evidencePath))
  await page.getByRole('button', { name: '核对已发布测评反馈' }).click()
  const evidence = await pendingEvidence
  expect(evidence.ok()).toBe(true)
  expect(evidence.headers()['cache-control']).toContain('no-store')
  expect((await evidence.json()).data.feedback).toMatchObject({
    title: feedback.title, body: feedback.body, content_revision: feedback.content_revision,
  })
  const panel = page.getByRole('region', { name: '已发布测评反馈' })
  await expect(panel.getByText(readSchoolFeedbackContent(feedback.body).body, { exact: true })).toBeVisible()
  await panel.getByRole('checkbox', { name: '将这份反馈列为计划依据' }).check()
  await page.getByRole('button', { name: '生成可编辑草案' }).click()
  const draft = await page.getByRole('textbox', { name: '专业支持计划' }).inputValue()
  expect(draft).toContain(`《${feedback.title}》第 ${feedback.content_revision} 版`)
  expect(draft).not.toContain(question)
  expect(draft).not.toContain(feedback.body)
  expect((await (await page.request.get(origin + casePath)).json()).data.status).toBe('TRIAGED')
  const specialistHistory = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  const specialistTranscript = await specialistHistory.text()
  expect(specialistTranscript).not.toContain(question)
  expect(specialistTranscript).not.toContain(feedback.title)
})

test('a learner reads a synthetic worksheet image locally and asks the model about its text', async ({ page }) => {
  test.setTimeout(320_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 820
    canvas.height = 340
    const context = canvas.getContext('2d')!
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = 'black'
    context.font = '72px Arial'
    context.fillText('7 + 8', 80, 185)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const imageBuffer = Buffer.from(image, 'base64')
  const writes: string[] = []
  const workerRequests: string[] = []
  page.context().on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(new URL(request.url()).pathname)
    if (request.url().includes('/assets/ocr-v7/')) workerRequests.push(request.url())
  })
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-worksheet.png', mimeType: 'image/png', buffer: imageBuffer,
  })
  const preview = page.getByRole('dialog', { name: '图片文字预览' })
  await expect(preview).toBeVisible({ timeout: 60_000 })
  await expect(preview.getByRole('textbox', { name: '识别出的文字' })).toHaveValue(/7\s*\+\s*8/, { timeout: imageReadTimeout })
  expect(writes).toEqual([])
  expect(workerRequests.some((url) => url.endsWith('/worker.min.js'))).toBe(true)
  expect(workerRequests.every((url) => new URL(url).origin === origin)).toBe(true)
  const composer = page.locator('#workspace-agent-input')
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  const text = await composer.inputValue()
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const reply = await ask(page, `给出这道算式的结果\n\n${text}`, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: `给出这道算式的结果\n\n${text}`, synthetic_only: true })
  expect(reply.find((event) => event.type === 'answer')?.text).toMatch(/\b15\b|十五/)
})

async function reviewSyntheticGeometry(page: Page, shape: 'triangle' | 'circle') {
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const writes: string[] = []
  await page.route('**/assets/ocr-v7/worker.min.js', (route) => route.abort('failed'))
  page.context().on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  const encoded = await page.evaluate((kind) => {
    const canvas = document.createElement('canvas')
    canvas.width = 660
    canvas.height = 430
    const context = canvas.getContext('2d')!
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = '#202634'
    context.font = '28px Arial'
    context.fillText('PRACTICE SKETCH', 36, 55)
    context.strokeStyle = '#242d45'
    context.lineWidth = 5
    if (kind === 'circle') {
      context.beginPath()
      context.arc(310, 230, 118, 0, Math.PI * 2)
      context.stroke()
      context.beginPath()
      context.moveTo(192, 230)
      context.lineTo(428, 230)
      context.moveTo(310, 230)
      context.lineTo(310, 112)
      context.stroke()
    } else {
      context.beginPath()
      context.moveTo(160, 130)
      context.lineTo(400, 130)
      context.lineTo(160, 310)
      context.closePath()
      context.stroke()
    }
    return canvas.toDataURL('image/png').split(',')[1]
  }, shape)
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-geometry-local.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64'),
  })
  const preview = page.getByRole('dialog', { name: '图片文字预览' })
  const editor = preview.getByRole('textbox', { name: '识别出的文字' })
  const addOutline = preview.getByRole('button', { name: '加入图形轮廓' })
  await expect(addOutline).toBeVisible({ timeout: 25_000 })
  const localNote = 'PRACTICE SKETCH'
  await editor.fill(localNote)
  await addOutline.click()
  const text = await editor.inputValue()
  expect(text.startsWith(localNote)).toBe(true)
  const start = text.indexOf('图形轮廓（')
  expect(start).toBeGreaterThan(0)
  const notes = text.slice(start)
  await expect(addOutline).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  await editor.evaluate((element, offset) => {
    const textarea = element as HTMLTextAreaElement
    textarea.setSelectionRange(offset, textarea.value.length)
  }, start)
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  expect(writes).toEqual([])
  await expect(page.locator('#workspace-agent-input')).toHaveValue(notes)
  return notes
}

test('a learner reads a geometry diagram locally and sends only the reviewed shape notes', async ({ page }) => {
  test.setTimeout(180_000)
  const notes = await reviewSyntheticGeometry(page, 'triangle')
  expect(notes).toContain('三角形，左上约 90°，右上约 35°，左下约 55°')
  const prompt = `按草图的估测，哪个角最接近直角？请给出位置和大致度数\n\n${notes}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, prompt, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  const answer = events.find((event) => event.type === 'answer')?.text
  expect(answer).toMatch(/左上/)
  expect(answer).toMatch(/90|九十/)
  expect(JSON.stringify(events)).not.toMatch(/PRACTICE SKETCH|synthetic-geometry-local\.png/i)
})

test('a learner reads a circle diagram and uses its diameter in a calculation', async ({ page }) => {
  test.setTimeout(180_000)
  const notes = await reviewSyntheticGeometry(page, 'circle')
  expect(notes).toContain('图形 1：圆')
  expect(notes).toMatch(/从左侧圆周经过圆心到右侧圆周画有直径|从右侧圆周经过圆心到左侧圆周画有直径/)
  expect(notes).toContain('从圆心到上侧圆周画有半径')
  const prompt = `题目只给出图里的横线长 18 厘米。根据图形说明，竖线有多长？请说明两条线是什么\n\n${notes}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, prompt, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  const answer = events.find((event) => event.type === 'answer')?.text
  expect(answer).toMatch(/(?:^|[^\d])9\s*(?:厘米|cm)|九厘米/)
  expect(answer).toContain('直径')
  expect(answer).toContain('半径')
  expect(JSON.stringify(events)).not.toMatch(/PRACTICE SKETCH|synthetic-geometry-local\.png/i)
})

test('a learner reads bar heights from an uploaded chart and sends only the reviewed estimates', async ({ page }) => {
  test.setTimeout(320_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  await page.setViewportSize({ width: 390, height: 840 })

  const writes: string[] = []
  page.context().on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  const uploadChart = async (includeZero: boolean) => {
    const image = await page.evaluate((zero) => {
      const canvas = document.createElement('canvas')
      canvas.width = 860
      canvas.height = 560
      const context = canvas.getContext('2d')!
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      const baseline = 460
      const ticks = zero ? [0, 20, 40, 60, 80, 100] : [20, 40, 60, 80, 100]
      context.font = '28px Arial'
      context.textBaseline = 'middle'
      for (const tick of ticks) {
        const y = baseline - tick * 4
        context.strokeStyle = '#e7e9ef'
        context.beginPath()
        context.moveTo(120, y)
        context.lineTo(800, y)
        context.stroke()
        context.fillStyle = '#171c25'
        context.textAlign = 'right'
        context.fillText(String(tick), 95, y)
      }
      for (const [index, label] of ['Alpha', 'Beta', 'Gamma'].entries()) {
        const height = [80, 160, 280][index]
        const left = 168 + index * 213
        context.fillStyle = '#225bd0'
        context.fillRect(left, baseline - height, 106, height)
        context.fillStyle = '#171c25'
        context.textAlign = 'center'
        context.fillText(label, left + 53, 494)
      }
      return canvas.toDataURL('image/png').split(',')[1]
    }, includeZero)
    await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
      name: 'synthetic-chart-preview.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64'),
    })
  }
  const preview = page.getByRole('dialog', { name: '图片文字预览' })
  const useChart = preview.getByRole('button', { name: '使用柱状图读数' })
  await uploadChart(false)
  await waitForImageRecognition(preview)
  await expect(useChart).toHaveCount(0)
  await preview.getByRole('button', { name: '关闭', exact: true }).click()

  await uploadChart(true)
  await expect(useChart).toBeVisible({ timeout: imageReadTimeout })
  await useChart.click()
  const editor = preview.getByRole('textbox', { name: '识别出的文字' })
  await expect(editor).toHaveValue('柱状图读数（按刻度和柱高估算）\n第 1 根（Alpha）约 20\n第 2 根（Beta）约 40\n第 3 根（Gamma）约 70')
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  expect(writes).toEqual([])

  const text = await page.locator('#workspace-agent-input').inputValue()
  const prompt = `图中哪组最高，读数约是多少？\n\n${text}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, prompt, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  const answer = events.find((event) => event.type === 'answer')?.text
  expect(answer).toMatch(/Gamma/i)
  expect(answer).toMatch(/\b70\b|七十/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

test('a learner reads line charts locally and compares their series with the agent', async ({ page }) => {
  test.setTimeout(360_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const writes: string[] = []
  page.context().on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  const upload = async (mode: 'single' | 'multiple' | 'same-color') => {
    const encoded = await page.evaluate((mode) => {
      const canvas = document.createElement('canvas')
      canvas.width = 860
      canvas.height = 560
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      const y = (value: number) => 440 - (value - 20) * 5
      const x = (index: number) => 164 + index * 184
      ctx.font = '28px Arial'
      ctx.textBaseline = 'middle'
      for (const tick of [20, 40, 60, 80]) {
        ctx.strokeStyle = '#dce0e5'
        ctx.beginPath()
        ctx.moveTo(118, y(tick))
        ctx.lineTo(790, y(tick))
        ctx.stroke()
        ctx.fillStyle = '#171c25'
        ctx.textAlign = 'right'
        ctx.fillText(String(tick), 91, y(tick))
      }
      ctx.textAlign = 'center'
      for (const [index, label] of ['April', 'May', 'June', 'July'].entries()) {
        ctx.fillText(label, x(index), 477)
      }
      const curve = (values: number[], color: string) => {
        ctx.strokeStyle = color
        ctx.lineWidth = 5
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.beginPath()
        ctx.moveTo(x(0), y(values[0]))
        for (let index = 1; index < values.length; index += 1) ctx.lineTo(x(index), y(values[index]))
        ctx.stroke()
        ctx.fillStyle = color
        for (const [index, value] of values.entries()) {
          ctx.beginPath()
          ctx.arc(x(index), y(value), 7, 0, Math.PI * 2)
          ctx.fill()
        }
      }
      curve([30, 53, 37, 68], '#225bd0')
      if (mode !== 'single') {
        curve([62, 70, 58, 51], mode === 'same-color' ? '#225bd0' : '#e3781a')
        ctx.textAlign = 'left'
        for (const [label, center, color] of [['North', 210, '#225bd0'], ['South', 450, '#e3781a']] as const) {
          ctx.fillStyle = color
          ctx.fillRect(center - 43, 65, 32, 6)
          ctx.fillStyle = '#171c25'
          ctx.fillText(label, center, 68)
        }
      }
      return canvas.toDataURL('image/png').split(',')[1]
    }, mode)
    await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
      name: 'synthetic-line-chart.png', mimeType: 'image/png', buffer: Buffer.from(encoded, 'base64'),
    })
  }
  const preview = page.getByRole('dialog', { name: '图片文字预览' })
  const useChart = preview.getByRole('button', { name: '使用折线图读数' })
  await upload('same-color')
  await waitForImageRecognition(preview)
  await expect(useChart).toHaveCount(0)
  await preview.getByRole('button', { name: '关闭', exact: true }).click()

  await upload('single')
  await expect(useChart).toBeVisible({ timeout: imageReadTimeout })
  await preview.getByText('查看原图', { exact: true }).click()
  const original = preview.getByRole('img', { name: '所选图片原图' })
  await expect(original).toBeVisible()
  await expect(original).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => original.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(860)
  await preview.getByText('查看原图', { exact: true }).click()
  await useChart.click()
  const editor = preview.getByRole('textbox', { name: '识别出的文字' })
  const estimates = (await editor.inputValue()).split('\n')
  expect(estimates[0]).toContain('折线图读数')
  expect(estimates).toHaveLength(5)
  for (const [index, [label, value]] of [['April', 30], ['May', 53], ['June', 37], ['July', 68]].entries()) {
    const estimate = estimates[index + 1]
    expect(estimate).toContain(label)
    expect(Math.abs(Number(estimate.split('约 ').at(-1)) - Number(value))).toBeLessThanOrEqual(1)
  }
  const single = await editor.inputValue()
  await preview.getByRole('button', { name: '关闭', exact: true }).click()

  await upload('multiple')
  await expect(useChart).toBeVisible({ timeout: imageReadTimeout })
  await useChart.click()
  const series = (await editor.inputValue()).split('\n')
  expect(series).toHaveLength(11)
  for (const [color, legend, values] of [
    ['蓝线', 'North', [30, 53, 37, 68]],
    ['橙线', 'South', [62, 70, 58, 51]],
  ] as const) {
    const start = series.findIndex((line) => line.startsWith(color))
    expect(start).toBeGreaterThan(0)
    expect(series[start]).toContain(legend)
    for (const [index, label] of ['April', 'May', 'June', 'July'].entries()) {
      const estimate = series[start + index + 1]
      expect(estimate).toContain(label)
      expect(Math.abs(Number(estimate.split('约 ').at(-1)) - values[index])).toBeLessThanOrEqual(1)
    }
  }
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  expect(writes).toEqual([])
  const reviewed = await page.locator('#workspace-agent-input').inputValue()
  const prompt = `根据两组图上读数，哪一个月 North 首次高于 South，约高多少？\n\n${reviewed}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, prompt, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  const answer = events.find((event) => event.type === 'answer')?.text
  expect(answer).toMatch(/July|7\s*月|七月/i)
  expect(answer).toMatch(/\b1[5-9]\b|十[五六七八九]/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  writes.length = 0
  await upload('single')
  await expect(useChart).toBeVisible({ timeout: imageReadTimeout })
  await useChart.click()
  await expect(editor).toHaveValue(single)
  expect(writes).toEqual([])
})

test('a learner previews stacked bar segments and sends only the reviewed estimates', async ({ page }) => {
  test.setTimeout(320_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const writes: string[] = []
  page.context().on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  const upload = async (ambiguous: boolean) => {
    const image = await page.evaluate((reverse) => {
      const canvas = document.createElement('canvas')
      canvas.width = 860
      canvas.height = 560
      const context = canvas.getContext('2d')!
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.font = '28px Arial'
      context.textBaseline = 'middle'
      const baseline = 460
      const colors = ['#225bd0', '#e47726']
      for (const [index, label] of ['Practice', 'Review'].entries()) {
        const left = 200 + index * 260
        context.fillStyle = colors[index]
        context.fillRect(left, 18, 22, 18)
        context.textAlign = 'left'
        context.fillStyle = '#171c25'
        context.fillText(label, left + 34, 27)
      }
      for (const tick of [0, 20, 40, 60, 80, 100]) {
        const y = baseline - tick * 4
        context.strokeStyle = '#e7e9ef'
        context.beginPath()
        context.moveTo(120, y)
        context.lineTo(800, y)
        context.stroke()
        context.fillStyle = '#171c25'
        context.textAlign = 'right'
        context.fillText(String(tick), 95, y)
      }
      const values = [[20, 25], [35, 40], [45, 20]]
      for (const [index, label] of ['Alpha', 'Beta', 'Gamma'].entries()) {
        const left = 168 + index * 213
        let bottom = baseline
        for (const [segment, value] of values[index].entries()) {
          const height = value * 4
          context.fillStyle = colors[reverse && index === 1 ? 1 - segment : segment]
          context.fillRect(left, bottom - height, 106, height)
          bottom -= height
        }
        context.fillStyle = '#171c25'
        context.textAlign = 'center'
        context.fillText(label, left + 53, 494)
      }
      return canvas.toDataURL('image/png').split(',')[1]
    }, ambiguous)
    await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
      name: 'synthetic-stacked-chart.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64'),
    })
  }

  const preview = page.getByRole('dialog', { name: '图片文字预览' })
  const useChart = preview.getByRole('button', { name: '使用堆叠柱状图读数' })
  await upload(true)
  await waitForImageRecognition(preview)
  await expect(preview.getByRole('button', { name: /图读数/ })).toHaveCount(0)
  await preview.getByRole('button', { name: '关闭', exact: true }).click()

  await upload(false)
  await expect(useChart).toBeVisible({ timeout: imageReadTimeout })
  await useChart.click()
  const editor = preview.getByRole('textbox', { name: '识别出的文字' })
  await expect(editor).toHaveValue(/蓝色段 · Practice[\s\S]*橙色段 · Review[\s\S]*第 2 根（Beta）合计约 75，蓝色段约 35，橙色段约 40/)
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  expect(writes).toEqual([])

  const text = await page.locator('#workspace-agent-input').inputValue()
  const prompt = `橙色部分哪一组最高，数值大约是多少？\n\n${text}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, prompt, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  const answer = events.find((event) => event.type === 'answer')?.text
  expect(answer).toMatch(/Beta/i)
  expect(answer).toMatch(/\b40\b|四十/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

test('a learner crops formulas from a worksheet and sends only the reviewed text', async ({ page }, testInfo) => {
  test.setTimeout(360_000)
  await page.addInitScript(() => {
    const target = window as typeof window & { formulaPayload?: unknown }
    const originalFetch = window.fetch.bind(window)
    window.fetch = async (resource, options) => {
      const location = typeof resource === 'string' ? resource : 'url' in resource ? resource.url : resource.href
      if (location.endsWith('/conversation/formula-preview') && options?.body instanceof window.Blob) {
        const bytes = new Uint8Array(await options.body.arrayBuffer())
        const bitmap = await window.createImageBitmap(options.body)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const context = canvas.getContext('2d')!
        context.drawImage(bitmap, 0, 0)
        bitmap.close()
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
        target.formulaPayload = {
          signature: Array.from(bytes.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join(''),
          sourceName: new window.TextDecoder().decode(bytes).includes('synthetic-formula-private.png'),
          width: canvas.width,
          height: canvas.height,
          hasOutsideMarker: pixels.some((red, index) => index % 4 === 0 && red > 225
            && pixels[index + 1] < 40 && pixels[index + 2] > 225),
        }
      }
      return originalFetch(resource, options)
    }
  })
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  await page.setViewportSize({ width: 390, height: 844 })
  const before = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(before.ok()).toBe(true)
  const historyBefore = (await before.json()).data.events
  const writePaths: string[] = []
  page.context().on('request', (request) => {
    if (request.method() === 'POST') writePaths.push(new URL(request.url()).pathname)
  })

  const upload = async (layout: 'blank' | 'single' | 'sheet') => {
    const image = await page.evaluate((mode) => {
      const canvas = document.createElement('canvas')
      canvas.width = mode === 'sheet' ? 520 : 322
      canvas.height = mode === 'sheet' ? 530 : 164
      const context = canvas.getContext('2d')!
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.strokeStyle = '#15212f'
      context.lineWidth = 5
      context.lineJoin = 'round'

      const stroke = (points: [number, number][], left = 0, top = 0) => {
        context.beginPath()
        points.forEach(([x, y], index) => {
          if (index === 0) context.moveTo(x + left, y + top)
          else context.lineTo(x + left, y + top)
        })
        context.stroke()
      }
      const formula = (x: number, y: number, add: boolean) => {
        context.save()
        context.translate(x, y)
        stroke([[3, 8], [12, 3], [27, 4], [31, 12], [27, 21], [17, 25], [30, 29], [34, 38], [29, 45], [15, 49], [3, 45]], 62, 17)
        stroke([[45, 78], [113, 76]])
        stroke([[22, 4], [4, 30], [33, 31]], 63, 91)
        stroke([[26, 9], [25, 50]], 63, 91)
        stroke([[135, 78], [182, 78]])
        if (add) stroke([[158, 56], [157, 100]])
        stroke([[3, 16], [14, 4], [15, 48]], 225, 17)
        stroke([[208, 78], [276, 76]])
        stroke([[3, 14], [8, 5], [20, 3], [28, 9], [31, 18], [24, 32], [9, 46], [32, 46]], 226, 91)
        context.restore()
      }
      if (mode === 'single') formula(0, 0, true)
      if (mode === 'sheet') {
        context.fillStyle = '#ff00ff'
        context.fillRect(20, 12, 36, 20)
        context.fillStyle = '#15212f'
        context.font = '26px Arial'
        context.fillText('Practice worksheet', 24, 74)
        context.fillText('PRIVATE WORKSHEET NOTE', 24, 112)
        formula(100, 145, true)
        formula(100, 345, false)
      }
      return canvas.toDataURL('image/png').split(',')[1]
    }, layout)
    await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
      name: 'synthetic-formula-private.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64'),
    })
  }
  const preview = page.getByRole('dialog', { name: '图片文字预览' })
  const recognize = preview.getByRole('button', { name: '交给学校服务识别公式' })
  const editor = preview.getByRole('textbox', { name: '识别出的文字' })
  await upload('blank')
  await expect(preview).toBeVisible({ timeout: 60_000 })
  expect(writePaths).toEqual([])
  const rejected = page.waitForResponse((response) => response.url().endsWith('/conversation/formula-preview'))
  await recognize.click()
  expect((await rejected).status()).toBe(422)
  await expect(preview.getByRole('alert')).toContainText('没有读到清楚的公式')
  await expect(preview.getByRole('button', { name: '插入到输入框' })).toBeDisabled()
  await preview.getByRole('button', { name: '关闭', exact: true }).click()

  await upload('single')
  await expect(recognize).toBeVisible({ timeout: 60_000 })
  expect(writePaths).toHaveLength(1)
  const pending = page.waitForResponse((response) => response.url().endsWith('/conversation/formula-preview'))
  await recognize.click()
  const formula = await pending
  expect(formula.ok()).toBe(true)
  expect(formula.headers()['cache-control']).toBe('no-store')
  expect(new URL(formula.url()).origin).toBe(origin)
  expect((await formula.request().allHeaders())['content-type']).toBe('application/octet-stream')
  const readEncoded = () => page.evaluate(() => (window as typeof window & { formulaPayload?: unknown }).formulaPayload)
  const expectedCrop = { signature: '89504e470d0a1a0a', sourceName: false, width: 322, height: 164, hasOutsideMarker: false }
  const addition = /\\frac\s*\{\s*3\s*\}\s*\{\s*4\s*\}\s*\+\s*\\frac\s*\{\s*1\s*\}\s*\{\s*2\s*\}/
  const subtraction = /\\frac\s*\{\s*3\s*\}\s*\{\s*4\s*\}\s*[-−]\s*\\frac\s*\{\s*1\s*\}\s*\{\s*2\s*\}/
  expect(await readEncoded()).toEqual(expectedCrop)
  await expect(editor).toHaveValue(addition)
  await preview.getByRole('button', { name: '关闭', exact: true }).click()

  await upload('sheet')
  await expect(preview).toBeVisible({ timeout: 60_000 })
  await expect(editor).toHaveValue(/Practice worksheet/i, { timeout: imageReadTimeout })
  await preview.getByRole('button', { name: '在原图框选公式' }).click()
  const recognizeRegion = preview.getByRole('button', { name: '交给学校服务识别选区' })
  await expect(recognizeRegion).toBeDisabled()
  const suggestions = preview.getByRole('group', { name: '候选公式' })
  await expect(suggestions.getByRole('button')).toHaveCount(2)
  const image = preview.getByRole('img', { name: '在原图上框选公式' })
  await image.scrollIntoViewIfNeeded()
  const imageBounds = (await image.boundingBox())!
  await page.mouse.move(imageBounds.x + imageBounds.width * 0.813, imageBounds.y + imageBounds.height * 0.584)
  await page.mouse.down()
  await page.mouse.move(imageBounds.x + imageBounds.width * 0.192, imageBounds.y + imageBounds.height * 0.273, { steps: 5 })
  await page.mouse.up()
  await expect(recognizeRegion).toBeEnabled()

  const setEdge = async (name: string, value: string) => {
    const edge = preview.getByRole('spinbutton', { name })
    await edge.fill(value)
    await edge.press('Tab')
  }
  const first = suggestions.getByRole('button', { name: '第 1 处' })
  await first.click()
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  const edgeValue = async (name: string) => Number(await preview.getByRole('spinbutton', { name }).inputValue())
  const [left, top, right, bottom] = await Promise.all(['左边界', '上边界', '右边界', '下边界'].map(edgeValue))
  expect(top).toBeGreaterThan(22)
  expect(bottom).toBeLessThan(64)
  const automaticCrop = {
    ...expectedCrop,
    width: Math.floor(520 * right / 100) - Math.ceil(520 * left / 100),
    height: Math.floor(530 * bottom / 100) - Math.ceil(530 * top / 100),
  }
  expect(automaticCrop.width).toBeLessThan(360)
  expect(automaticCrop.height).toBeLessThan(200)
  await preview.screenshot({ path: testInfo.outputPath('worksheet-selection.png') })
  expect(writePaths).toHaveLength(2)
  const originalText = await editor.inputValue()
  const result = preview.getByRole('status', { name: '上次识别的公式' })
  const readRegion = async (expected: RegExp, crop = expectedCrop) => {
    const pending = page.waitForResponse((response) => response.url().endsWith('/conversation/formula-preview'))
    await recognizeRegion.click()
    const response = await pending
    expect(response.ok()).toBe(true)
    expect(response.headers()['cache-control']).toBe('no-store')
    expect(await readEncoded()).toEqual(crop)
    await expect(result).toHaveText(expected)
  }
  await readRegion(addition, automaticCrop)
  expect(await editor.inputValue()).toBe(originalText)
  await preview.getByRole('button', { name: '加入预览文字' }).click()
  await expect(editor).toHaveValue(addition)
  const withAddition = await editor.inputValue()
  expect(withAddition.startsWith(originalText.trim())).toBe(true)

  const second = suggestions.getByRole('button', { name: '第 2 处' })
  await image.scrollIntoViewIfNeeded()
  const lower = (await image.boundingBox())!
  await page.mouse.click(lower.x + lower.width * 0.5, lower.y + lower.height * 0.8)
  await expect(second).toHaveAttribute('aria-pressed', 'true')
  expect(await edgeValue('上边界')).toBeGreaterThan(62)
  await setEdge('左边界', '19.2')
  await setEdge('右边界', '81.2')
  await setEdge('上边界', '65')
  await setEdge('下边界', '96.1')
  await readRegion(subtraction)
  expect(await editor.inputValue()).toBe(withAddition)
  await preview.getByRole('button', { name: '加入预览文字' }).click()
  await expect(editor).toHaveValue(subtraction)
  const merged = await editor.inputValue()
  expect(merged.startsWith(withAddition)).toBe(true)
  expect(writePaths.every((path) => path.endsWith('/conversation/formula-preview'))).toBe(true)
  expect(writePaths).toHaveLength(4)
  const after = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect((await after.json()).data.events).toEqual(historyBefore)

  // Insert only the two reviewed formulas, leaving the rest of the sheet local.
  await editor.evaluate((element, prefixLength) => (element as HTMLTextAreaElement).setSelectionRange(prefixLength, (element as HTMLTextAreaElement).value.length), originalText.trim().length)
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  const text = await page.locator('#workspace-agent-input').inputValue()
  expect(text).toMatch(addition)
  expect(text).toMatch(subtraction)
  expect(text).not.toMatch(/Practice worksheet|PRIVATE WORKSHEET NOTE/i)
  const prompt = `按顺序分别给出这两道分数算式的最简结果\n\n${text}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/conversation/turn'))
  const events = await ask(page, prompt, '发送消息')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  const calculations = events
    .filter((event) => event.view?.kind === 'arithmetic')
    .flatMap((event) => event.view.calculations)
  expect(calculations).toEqual([
    expect.objectContaining({ exact: '5/4' }),
    expect.objectContaining({ exact: '1/4' }),
  ])
  const results = page.getByRole('list', { name: '算式计算结果' })
  await expect(results.getByText('= 5/4', { exact: true }).last()).toBeVisible()
  await expect(results.getByText('= 1/4', { exact: true }).last()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
})

test('a learner checks exact arithmetic alongside a division error', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const events = await ask(
    page, '用计算工具按顺序核对下面两道算式，给出第一道的准确值并说明第二道的情况。\n(3/4 + 0.125)^2 × 16\n7 ÷ 0', '发送消息',
  )
  const calculations = events
    .filter((event) => event.view?.kind === 'arithmetic')
    .flatMap((event) => event.view.calculations)
  expect(calculations).toEqual([
    expect.objectContaining({ exact: '49/4', decimal: '12.25', approximate_decimal: false }),
    expect.objectContaining({ error: 'division_by_zero' }),
  ])
  await page.reload()
  const results = page.getByRole('list', { name: '算式计算结果' })
  await expect(results.getByText('= 49/4', { exact: true }).last()).toBeVisible()
  await expect(results.getByText('除数为 0，无法计算', { exact: false }).last()).toBeVisible()
})

test('a learner extracts a PDF and sends only the selected worksheet excerpt', async ({ page }) => {
  test.setTimeout(150_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const marker = 'WS_PRIVATE_SPAN_DO_NOT_SEND'
  const excerpt = '(13 + 29) / 8'
  const extraction = page.waitForResponse((response) => response.url().endsWith('/document-preview/pdf'))
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-text.pdf', mimeType: 'application/pdf',
    buffer: textPdf(`Practice worksheet. Solve ${excerpt}. Discard this footer ${marker}`),
  })
  const previewResponse = await extraction
  expect(previewResponse.ok()).toBe(true)
  expect(previewResponse.headers()['cache-control']).toBe('no-store')
  const preview = page.getByRole('dialog', { name: '文档文字预览' })
  const editor = preview.getByRole('textbox', { name: '提取的文字' })
  await expect(editor).toHaveValue(new RegExp(marker))
  await editor.evaluate((field, selected) => {
    const input = field as HTMLTextAreaElement
    const start = input.value.indexOf(selected)
    input.setSelectionRange(start, start + selected.length)
  }, excerpt)
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  await expect(page.locator('#workspace-agent-input')).toHaveValue(excerpt)
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const prompt = '请用计算工具核对这道算式，并给出最简分数\n\n' + excerpt
  const events = await ask(page, prompt, '发送消息')
  const turn = await sent
  expect(turn.postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  expect(events.find((event) => event.view?.kind === 'arithmetic')?.view.calculations).toEqual([
    expect.objectContaining({ exact: '21/4' }),
  ])
  await expect(page.getByRole('list', { name: '算式计算结果' }).getByText('= 21/4', { exact: true }).last()).toBeVisible()
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(await history.text()).not.toContain(marker)
})

function textPresentation(slides: { text: string; hidden?: boolean }[], notes = 'WS_PPTX_NOTES') {
  const office = 'http://schemas.openxmlformats.org'
  const p = `${office}/presentationml/2006/main`
  const a = `${office}/drawingml/2006/main`
  const r = `${office}/officeDocument/2006/relationships`
  const packageRoot = `${office}/package/2006`
  const ppt = 'application/vnd.openxmlformats-officedocument.presentationml'
  const variants = slides.map((slide, index) => ({ ...slide, number: index + 1 }))
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<Types xmlns="${packageRoot}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
      + `<Override PartName="/ppt/presentation.xml" ContentType="${ppt}.presentation.main+xml"/>`
      + variants.map(({ number }) => `<Override PartName="/ppt/slides/slide${number}.xml" ContentType="${ppt}.slide+xml"/>`).join('')
      + '</Types>',
    ),
    '_rels/.rels': strToU8(`<Relationships xmlns="${packageRoot}/relationships"><Relationship Id="rId1" Type="${r}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    'ppt/presentation.xml': strToU8(
      `<p:presentation xmlns:p="${p}" xmlns:r="${r}"><p:sldIdLst>`
      + variants.map(({ number }) => `<p:sldId id="${256 + number}" r:id="rId${number}"/>`).join('')
      + '</p:sldIdLst></p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="${packageRoot}/relationships">`
      + variants.map(({ number }) => `<Relationship Id="rId${number}" Type="${r}/slide" Target="slides/slide${number}.xml"/>`).join('')
      + '</Relationships>',
    ),
    'ppt/notesSlides/notesSlide1.xml': strToU8(`<p:notes xmlns:p="${p}" xmlns:a="${a}"><a:t>${escape(notes)}</a:t></p:notes>`),
  }
  for (const { number, text, hidden } of variants) {
    const show = hidden ? ' show="0"' : ''
    entries[`ppt/slides/slide${number}.xml`] = strToU8(
      `<p:sld xmlns:p="${p}" xmlns:a="${a}"${show}><p:cSld><p:spTree>`
      + `<p:sp><p:txBody><a:p><a:r><a:t>${escape(text)}</a:t></a:r></a:p></p:txBody></p:sp>`
      + '</p:spTree></p:cSld></p:sld>',
    )
  }
  return zipSync(entries)
}

test('a teacher reads visible PowerPoint text and sends only the selected activity durations', async ({ page }) => {
  test.setTimeout(180_000)
  await page.setViewportSize({ width: 390, height: 840 })
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const historyUrl = origin + '/api/v1/workspace-agent/conversation'
  const before = (await (await page.request.get(historyUrl)).json()).data
  const extraction = page.waitForResponse((response) => response.url().endsWith('/document-preview/pptx'))
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-agenda.pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    buffer: Buffer.from(textPresentation([
      { text: 'WS_PPTX_UNUSED_SLIDE' },
      { text: 'WS_PPTX_HIDDEN_SLIDE', hidden: true },
      { text: '小组练习用时 23 分钟，分享总结用时 7 分钟' },
    ])),
  })
  const response = await extraction
  expect(response.ok()).toBe(true)
  expect(response.headers()['cache-control']).toBe('no-store')
  expect((await (await page.request.get(historyUrl)).json()).data).toEqual(before)
  const preview = page.getByRole('dialog', { name: '文档文字预览' })
  const editor = preview.getByRole('textbox', { name: '提取的文字' })
  const excerpt = '小组练习用时 23 分钟，分享总结用时 7 分钟'
  await expect(editor).toHaveValue(`第 1 张幻灯片\nWS_PPTX_UNUSED_SLIDE\n\n第 3 张幻灯片\n${excerpt}`)
  await editor.evaluate((field, selected) => {
    const textarea = field as HTMLTextAreaElement
    const start = textarea.value.indexOf(selected)
    textarea.setSelectionRange(start, start + selected.length)
  }, excerpt)
  await preview.getByRole('button', { name: '插入到输入框' }).click()
  await expect(page.locator('#workspace-agent-input')).toHaveValue(excerpt)
  const prompt = `两项活动合计需要几分钟？请给出计算结果\n\n${excerpt}`
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, prompt, '发送任务')
  expect((await sent).postDataJSON()).toEqual({ text: prompt, synthetic_only: true })
  expect(events.find((event) => event.type === 'answer')?.text).toMatch(/\b30\b|三十/)
  expect(JSON.stringify(events)).not.toMatch(/WS_PPTX|synthetic-agenda/)
})

for (const format of ['pdf', 'pptx'] as const) test(`a specialist confirms a ${format.toUpperCase()} import and checks the real private library from chat`, async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const marker = 'workspaceworksheet' + Date.now().toString(36)
  const title = 'synthetic-' + marker
  const endpoint = origin + '/api/v1/school/research-sources/library/documents'
  const text = 'Synthetic classroom reference for organizing revision work. ' + marker
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: title + '.' + format,
    mimeType: format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    buffer: format === 'pdf' ? textPdf(text) : Buffer.from(textPresentation([{ text }])),
  })
  const preview = page.getByRole('dialog', { name: '文档文字预览' })
  await expect(preview.getByRole('textbox', { name: '提取的文字' })).toHaveValue(new RegExp(marker))
  await preview.getByRole('button', { name: '核对并入库' }).click()
  const dialog = page.getByRole('dialog', { name: '导入资料' })
  const submit = dialog.getByRole('button', { name: '批量导入' })
  await expect(submit).toBeDisabled()
  expect((await (await page.request.get(endpoint)).json()).data.items.some((item: { title: string }) => item.title === title)).toBe(false)
  await dialog.getByRole('checkbox').check()
  const importReceipt = page.waitForResponse((response) => response.url() === endpoint && response.request().method() === 'POST')
  await submit.click()
  expect((await importReceipt).status()).toBe(201)
  await expect(page.getByRole('list', { name: '已导入的本校资料' }).getByText(title, { exact: true })).toBeVisible()
  const inventory = (await (await page.request.get(endpoint)).json()).data.items as { title: string; chunk_count: number }[]
  expect(inventory.some((item) => item.title === title && item.chunk_count > 0)).toBe(true)
  const events = await ask(page, '查一下本校资料库现在有多少份资料，提取了多少个片段', '发送任务')
  expect(events.find((event) => event.view?.kind === 'school_library_inventory')?.view).toMatchObject({
    total: inventory.length, chunks: inventory.reduce((sum, item) => sum + item.chunk_count, 0),
  })
  expect(JSON.stringify(events)).not.toContain(marker)
  await page.getByRole('button', { name: '查看本校资料库' }).last().click()
  await page.getByRole('textbox', { name: '检索本校资料' }).fill(marker)
  await page.getByRole('button', { name: '检索', exact: true }).click()
  await expect(page.getByRole('list', { name: '匹配的资料片段' }).getByText(new RegExp(marker)).last()).toBeVisible()
})

test('a teacher shares only selected CSV aggregates and downloads the exact statistics', async ({ page }) => {
  test.setTimeout(150_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const marker = 'WS_PRIVATE_ROW_DO_NOT_SEND'
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-practice.csv', mimeType: 'text/csv',
    buffer: Buffer.from(`Label,StudyMinutes,Questions\n${marker},15,3\nsampleB,30,4\nsampleC,45,5\nsampleD,,6\n`),
  })
  const preview = page.getByRole('dialog', { name: '选择表格统计' })
  await preview.getByRole('checkbox', { name: /第 2 列 · StudyMinutes/ }).check()
  await preview.getByRole('button', { name: '使用所选统计' }).click()
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const summary = { rows: 4, columns: [{ column: 2, count: 3, min: 15, max: 45, mean: 30, sum: 90 }] }
  const events = await ask(page, '核对所选列的表格汇总，并生成可下载的统计表', '发送任务')
  const request = await sent
  expect(request.postDataJSON().table_summary).toEqual(summary)
  expect(request.postData()).not.toMatch(new RegExp(`${marker}|StudyMinutes|Questions|synthetic-practice`))
  expect(events.find((event) => event.view?.kind === 'table_statistics')?.view).toMatchObject(summary)
  await expect(page.getByRole('table', { name: '所选列的统计结果' }).last().getByText('90', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载统计 CSV' }).last().click()
  const artifact = await download
  expect(artifact.suggestedFilename()).toBe('表格统计.csv')
  expect((await readFile(await artifact.path(), 'utf-8')).split(/\r?\n/)).toEqual([
    '\uFEFF列号,数据行数,数字个数,最小值,最大值,平均值,合计', '2,4,3,15,45,30,90',
  ])
})

test('an administrator still sends a CSV roster through the roster preview', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const suffix = String(Date.now())
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-roster-preview.csv', mimeType: 'text/csv',
    buffer: Buffer.from('student_number,display_name,class_ref,grade_level\n' +
      `QA-${suffix},合成预览学生,合成预览班${suffix},高一\n`),
  })
  await expect(page.getByText('服务端预览：1 条')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('dialog', { name: '选择表格统计' })).toHaveCount(0)
})

test('a learner selects an Excel sheet locally and sends only that sheet’s selected statistics', async ({ page }) => {
  test.setTimeout(150_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const writes: string[] = []
  page.on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(new URL(request.url()).pathname)
  })
  const file = workbook([
    { name: '不发送的工作表一', rows: [['PrivateMinutes'], [17], [43]] },
    { name: '不发送的工作表二', rows: [
      ['Label', 'StudyMinutes', 'Questions'],
      ['WS_XLSX_PRIVATE_TEXT', 12, 110],
      ['PracticeB', -3, 120],
      ['PracticeC', '30', 130],
      ['PracticeD', 9, 140],
    ] },
  ])
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'local-practice.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(file),
  })
  const preview = page.getByRole('dialog', { name: '选择表格统计' })
  await preview.getByRole('checkbox', { name: /PrivateMinutes/ }).check()
  await preview.getByRole('combobox', { name: '选择工作表' }).selectOption({ label: '不发送的工作表二' })
  await expect(preview.getByRole('button', { name: '使用所选统计' })).toBeDisabled()
  await preview.getByRole('checkbox', { name: /第 2 列 · StudyMinutes/ }).check()
  await preview.getByRole('button', { name: '使用所选统计' }).click()
  expect(writes).toEqual([])
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const events = await ask(page, '帮我核对刚才选中的统计值，整理出一份可以下载的表', '发送消息')
  const request = await sent
  const summary = { rows: 4, columns: [{ column: 2, count: 3, min: -3, max: 12, mean: 6, sum: 18 }] }
  expect(request.postDataJSON().table_summary).toEqual(summary)
  const privateFields = /WS_XLSX_PRIVATE_TEXT|StudyMinutes|Questions|PrivateMinutes|local-practice|不发送的工作表/
  expect(request.postData()).not.toMatch(privateFields)
  expect(JSON.stringify(events)).not.toMatch(privateFields)
  expect(events.find((event) => event.view?.kind === 'table_statistics')?.view).toMatchObject(summary)
  await page.reload()
  await expect(page.getByRole('table', { name: '所选列的统计结果' }).last()).toBeVisible()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载统计 CSV' }).last().click()
  const result = await download
  expect((await readFile(await result.path(), 'utf8')).split(/\r?\n/).at(-1)).toBe('2,4,3,-3,12,6,18')
})

test('an administrator keeps Excel rosters in the private import workflow', async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const suffix = String(Date.now())
  const file = workbook([{ name: '学生名单', rows: [
    ['student_number', 'display_name', 'class_ref', 'grade_level'],
    [`EX-${suffix}`, '合成预览学生', `合成预览班${suffix}`, '高一'],
  ] }])
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-roster-preview.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(file),
  })
  await expect(page.getByText('服务端预览：1 条')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('dialog', { name: '选择表格统计' })).toHaveCount(0)
})

test('an administrator imports selected Excel worksheets and checks two new classes in chat', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(240_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const directoryUrl = origin + '/api/v1/school/admin/directory'
  const initial = await page.request.get(directoryUrl)
  expect(initial.ok()).toBe(true)
  const before = (await initial.json()).data.members.filter((member: { role: string }) => member.role === 'student').length
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const header = ['student_number', 'display_name', 'class_ref', 'grade_level']
  const students = [
    [`EXA-${suffix}`, `合成多表学生甲${suffix}`, `合成多表甲班${suffix}`, '高一'],
    [`EXB-${suffix}`, `合成多表学生乙${suffix}`, `合成多表乙班${suffix}`, '高一'],
  ]
  const file = workbook([
    { name: '说明页', rows: [['WS_PRIVATE_NOTE']] },
    { name: '教职工表', rows: [['employee_ref', 'display_name', 'role', 'class_refs'], ['STAFFMARK', '合成员工', 'psychological_specialist', '']] },
    { name: '班甲名册', rows: [header, students[0]] },
    { name: '班乙名册', rows: [['# psynova_student_roster_template_v1'], header, students[1]] },
    { name: '旧表复核', rows: [header, [students[0][0].toLowerCase(), '合成重复学生', '不应建的旧班', '高一']] },
    { name: '隐藏名册', state: 'hidden', rows: [header, [`HIDDEN-${suffix}`, '合成隐藏学生', '不应建的隐藏班', '高一']] },
  ])
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname)
  })
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-multisheet-roster.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(file),
  })
  const kind = page.getByRole('dialog', { name: '选择名单类型' })
  await kind.getByRole('button', { name: '学生名单', exact: true }).click()
  const sheets = page.getByRole('group', { name: '选择要导入的工作表' })
  await expect(sheets.getByRole('checkbox')).toHaveCount(3)
  const importButton = page.getByRole('button', { name: '导入并生成初始账号', exact: true })
  await expect(importButton).toBeDisabled()
  await sheets.getByRole('checkbox', { name: /班甲名册/ }).check()
  const duplicate = sheets.getByRole('checkbox', { name: /旧表复核/ })
  await duplicate.check()
  await sheets.getByRole('button', { name: '预览所选工作表' }).click()
  await expect(page.getByRole('list', { name: '导入异常' })).toContainText('「旧表复核」第 2 行：文件中学号重复')
  await expect(importButton).toBeDisabled()
  expect(writes.some((path) => path.endsWith('/roster/preview') || path.endsWith('/roster/import'))).toBe(false)

  await duplicate.uncheck()
  await sheets.getByRole('checkbox', { name: /班乙名册/ }).check()
  const preview = page.waitForResponse((response) => response.url().endsWith('/school/admin/roster/preview'))
  await sheets.getByRole('button', { name: '预览所选工作表' }).click()
  const previewReceipt = await preview
  expect(previewReceipt.ok()).toBe(true)
  await expect(page.getByText('服务端预览：2 条')).toBeVisible()
  await expect(page.getByText('新建 2 个', { exact: true })).toBeVisible()
  const sent = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const prepared = await ask(page, '请打开这份合成学生花名册的导入预览，让我核对选中的班级', '发送任务')
  const request = await sent
  expect(request.postDataJSON().attachment).toBe('student_roster')
  expect(previewReceipt.request().headers()['x-psynova-workspace-scope']).toBe(request.headers()['x-psynova-workspace-scope'])
  const privateData = /多表学生|班甲名册|班乙名册|synthetic-multisheet|EX[AB]-|WS_PRIVATE_NOTE|STAFFMARK|HIDDEN-/
  expect(request.postData()).not.toMatch(privateData)
  expect(prepared.some((event) => event.view?.kind === 'roster_import' || event.type === 'safety')).toBe(true)
  await expect(page.getByRole('table', { name: '学生名单预览' })).toBeVisible()
  expect(writes.filter((path) => path.endsWith('/roster/import'))).toHaveLength(0)

  const other = await page.context().newPage()
  await chooseRole(other, 'TEACHER', '/teacher/workspace')
  const stale = page.waitForResponse((response) => response.url().endsWith('/school/admin/roster/import'))
  await importButton.click()
  expect((await stale).status()).toBe(409)
  await expect(page.getByRole('alert').filter({ hasText: '学校或角色已切换，请刷新工作区' })).toBeVisible()
  expect(writes.some((path) => path.endsWith('/accounts/credentials/issue'))).toBe(false)
  await chooseRole(other, 'ADMIN', '/admin/workspace')
  await other.close()

  const imported = page.waitForResponse((response) => response.url().endsWith('/school/admin/roster/import'))
  const issued = page.waitForResponse((response) => response.url().endsWith('/school/admin/accounts/credentials/issue'))
  await page.getByRole('button', { name: '继续导入', exact: true }).click()
  const receipt = await imported
  expect(receipt.status()).toBe(201)
  expect((await receipt.json()).data.created_count).toBe(2)
  expect(writes.filter((path) => path.endsWith('/roster/import'))).toHaveLength(2)
  const credentialReceipt = await issued
  expect(credentialReceipt.ok()).toBe(true)
  const { credentials } = (await credentialReceipt.json()).data as { credentials: { login_name: string; credential: string }[] }
  expect(credentials.length).toBe(2)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载账号 CSV（2 份）', exact: true }).click()
  const downloaded = await download
  const csv = await readFile(await downloaded.path(), 'utf8')
  expect(students.every(([studentNumber]) => csv.includes(studentNumber))).toBe(true)
  expect(credentials.every((item) => item.credential.length > 0 && csv.includes(item.login_name) && csv.includes(item.credential))).toBe(true)
  expect(csv.includes(`HIDDEN-${suffix}`) || csv.includes('STAFFMARK')).toBe(false)
  const current = await page.request.get(directoryUrl)
  expect(current.ok()).toBe(true)
  const directory = (await current.json()).data
  const studentCount = directory.members.filter((member: { role: string }) => member.role === 'student').length
  expect(studentCount).toBe(before + 2)
  for (const [, name, className] of students) {
    const added = directory.classes.find((item: { display_name: string }) => item.display_name === className)
    expect(added).toMatchObject({ active_student_count: 1 })
    const member = directory.members.find((item: { display_name: string }) => item.display_name === name)
    expect(member.class_refs).toContain(added.class_ref)
  }
  const checked = await ask(page, '现在学校总共有多少学生账号？请重新查询', '发送任务', false)
  expect(checked.find((event) => event.view?.kind === 'school_student_counts')?.view).toMatchObject({ total: studentCount })
  await page.reload()
  const verified = await ask(page, '现在学校一共有多少学生账号？帮我核对刚才导入后的班级人数。', '发送任务')
  const counts = verified.find((event) => event.view?.kind === 'school_student_counts')?.view
  expect(counts).toMatchObject({
    total: studentCount, matched_classes: 2, query: { class_scope: 'latest_roster' },
    roster_receipt: { batches: 1, submitted: 2, created: 2, unavailable_classes: 0 },
  })
  expect(counts.rows).toHaveLength(2)
  for (const [, , className] of students) {
    const actual = directory.classes.find((item: { display_name: string }) => item.display_name === className)
    expect(counts.rows).toContainEqual({ ref: actual.class_ref, label: className, total: 1, import_created: 1 })
  }
  await expect(page.getByText('本次名单已处理 2 条 · 新增 2 个学生账号').last()).toBeVisible()
  await expect(page.getByText('本次新增 1 人 · 当前 1 人', { exact: true }).count()).resolves.toBeGreaterThanOrEqual(2)
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const serialized = await history.text()
  expect(serialized).not.toMatch(privateData)
  expect(credentials.some((item) => serialized.includes(item.credential) || serialized.includes(item.login_name))).toBe(false)
})

test('an administrator confirms a private XLSX staff roster, downloads credentials and rechecks the live state', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(210_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const originalSummary = async () => {
    const response = await page.request.get(origin + '/api/v1/school/admin/accounts/summary')
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }
  const before = await originalSummary()
  const directory = await page.request.get(origin + '/api/v1/school/admin/directory')
  expect(directory.ok()).toBe(true)
  const currentClass = (await directory.json()).data.classes.find((item: { status: string }) => item.status === 'ACTIVE')
  expect(Boolean(currentClass)).toBe(true)
  const suffix = String(Date.now())
  const staffRef = `STAFF-QA-${suffix}`
  const rows = [
    [staffRef + '-T', '合成名单教师', 'teacher', currentClass.class_ref],
    [staffRef + '-P', '合成名单心理教师', 'psychological_specialist', ''],
  ]
  const rosterWorkbook = workbook([
    { name: '普通教师表', rows: [
      ['# psynova_staff_roster_template_v1'],
      ['employee_ref', 'display_name', 'role', 'class_refs'],
      rows[0],
    ] },
    { name: '补充备注', rows: [['PRIVATE-SYNTHETIC-NOTE'], ['不属于导入名单的备注']] },
    { name: '心理教师表', rows: [['employee_ref', 'display_name', 'role', 'class_refs'], rows[1]] },
  ])
  const importWrites: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/school/admin/staff/import')) importWrites.push(request.url())
  })
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-staff-roster.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(rosterWorkbook),
  })
  await expect(page.getByText('synthetic-staff-roster.xlsx', { exact: true })).toBeVisible({ timeout: 15_000 })
  const outbound = page.waitForRequest((request) => request.url().endsWith('/workspace-agent/conversation/turn'))
  const prepared = await ask(page, '把刚附上的教职工名单整理成让我核对的预览，准备发放首登凭据', '发送任务')
  const request = await outbound
  expect(request.postDataJSON().attachment).toBe('staff_roster')
  expect(request.postData()?.includes(staffRef)).toBe(false)
  expect(request.postData()).not.toMatch(/synthetic-staff-roster|合成名单教师|employee_ref|PRIVATE-SYNTHETIC-NOTE|普通教师表|心理教师表/)
  expect(prepared.some((event) => event.view?.kind === 'staff_roster_import')).toBe(true)
  const worksheets = page.getByRole('group', { name: '选择要导入的工作表' })
  await expect(worksheets.getByRole('checkbox')).toHaveCount(2)
  await worksheets.getByRole('checkbox', { name: /普通教师表/ }).check()
  await worksheets.getByRole('checkbox', { name: /心理教师表/ }).check()
  await worksheets.getByRole('button', { name: '预览所选工作表' }).click()
  const preview = page.getByRole('table', { name: '教职工名单预览' })
  await expect(preview.getByText(rows[0][1], { exact: true })).toBeVisible()
  await expect(preview.getByText(rows[1][1], { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '核对并导入', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: '确认导入教职工' })
  await confirmation.getByRole('button', { name: '返回核对' }).click()
  expect(importWrites).toHaveLength(0)
  await page.getByRole('button', { name: '核对并导入', exact: true }).click()
  const response = page.waitForResponse((result) => result.url().endsWith('/school/admin/staff/import'))
  await confirmation.getByRole('button', { name: '确认导入', exact: true }).click()
  const importResult = await response
  expect(importResult.status()).toBe(201)
  expect(importResult.headers()['cache-control']).toBe('no-store')
  expect(importWrites).toHaveLength(1)
  const imported = (await importResult.json()).data
  const credentials = imported.credentials as { employee_ref: string; role: string; login_name: string; credential: string; invitation_ref: string }[]
  expect(imported.created_count).toBe(rows.length)
  expect(credentials.map((row) => row.role).sort()).toEqual(['psychological_specialist', 'teacher'])
  await expect(page.getByText(/已导入 2 名教职工/)).toBeVisible()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载账号 CSV（2 份）', exact: true }).click()
  const file = await download
  const contents = await readFile(await file.path(), 'utf8')
  expect(file.suggestedFilename()).toBe('psynova-initial-accounts.csv')
  expect(credentials.every((row) => row.credential.length > 0 && contents.includes(row.login_name) && contents.includes(row.credential))).toBe(true)

  const after = await originalSummary()
  expect(after.invitations_issued).toBe(before.invitations_issued + rows.length)
  const counts = await ask(page, '刚才操作完，学校里现在还有多少教职工邀请在等接受？', '发送任务', false)
  expect(counts.find((event) => event.view?.kind === 'staff_invitation_status')?.view).toMatchObject({
    issued: after.invitations_issued, accepted: after.invitations_accepted,
    expired: after.invitations_expired, revoked: after.invitations_revoked,
  })
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const saved = await history.text()
  expect(saved.includes(staffRef)).toBe(false)
  expect(credentials.some((row) => saved.includes(row.credential) || saved.includes(row.login_name))).toBe(false)

  await page.goto(origin + '/admin/users')
  await page.getByRole('tab', { name: '教职工名单' }).click()
  await page.getByRole('textbox', { name: '搜索邀请' }).fill(rows[1][0])
  await page.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(page.getByText(rows[1][1], { exact: true })).toBeVisible()
})

test('an administrator checks real system dependencies and pages through the school audit', async ({ page }) => {
  test.setTimeout(210_000)
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const apiHealth = await page.request.get(origin + '/api/v1/health')
  expect(apiHealth.ok()).toBe(true)
  const health = (await apiHealth.json()).data.dependencies as Record<string, { status: string }>
  const compareAudit = async (offset: number) => {
    const response = await page.request.get(origin + `/api/v1/school/operations-audit?category=task&limit=1&offset=${offset}`)
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }
  const original = await compareAudit(0)
  expect(original.items).toHaveLength(1)
  expect(original.has_more).toBe(true)
  const events = await ask(page, '请查一下系统依赖目前的状态，也给我本校最新一条测评任务发布的运营记录', '发送任务')
  const diagnostics = events.find((event) => event.view?.kind === 'system_health')?.view
  expect(diagnostics?.statuses).toEqual(Object.fromEntries(Object.entries(health).map(([key, value]) => [
    key, value.status,
  ])))
  const audit = events.find((event) => event.view?.kind === 'school_audit')?.view
  expect(audit?.query).toEqual({ category: 'task', limit: 1, offset: 0 })
  const withoutReference = ({ event_ref, ...item }: Record<string, unknown>) => {
    expect(typeof event_ref).toBe('string')
    return item
  }
  expect(audit?.items).toEqual(original.items.map(withoutReference))
  expect(JSON.stringify(events)).not.toContain(original.items[0].event_ref)
  await expect(page.getByRole('list', { name: '系统依赖状态' }).last().getByText('安全校验')).toBeVisible()
  await expect(page.getByRole('list', { name: '本校运营记录' }).last().getByText(/发布测评任务/)).toBeVisible()

  await page.reload()
  await expect(page.getByText(/从第 1 条起/).last()).toBeVisible()
  const second = await compareAudit(1)
  const next = await ask(page, '刚才查的运营记录往后翻一条，类别保持不变', '发送任务')
  const nextAudit = next.find((event) => event.view?.kind === 'school_audit')?.view
  expect(nextAudit?.query).toEqual({ category: 'task', limit: 1, offset: 1 })
  expect(nextAudit?.items).toEqual(second.items.map(withoutReference))
  expect(nextAudit?.has_more).toBe(second.has_more)
  await page.reload()
  await expect(page.getByText(/从第 2 条起/).last()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)

  const settingsRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/health')
  await page.goto(origin + '/admin/settings')
  const settings = await settingsRead
  expect(settings.ok()).toBe(true)
  const dependencies = (await settings.json()).data.dependencies
  const directory = page.getByRole('region', { name: '依赖服务目录' })
  await expect(directory.getByRole('button')).toHaveCount(Object.keys(dependencies).length)
  const service = page.getByRole('region', { name: '服务详情' })
  await expect(service.getByText('GET /api/v1/health', { exact: true })).toBeVisible()

  await page.goto(origin + '/admin/accounts?directoryView=classes')
  await expect(page).toHaveURL(origin + '/admin/users?directoryView=classes')
  await expect(page.getByRole('heading', { name: '学校账号管理', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '学校目录' })).toHaveAttribute('aria-selected', 'true')

  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  await expect(page.getByRole('list', { name: '本校运营记录' })).toHaveCount(0)
  expect((await page.request.get(origin + '/api/v1/school/operations-audit')).status()).toBe(403)
  await page.goto(origin + '/admin/accounts')
  await expect(page).toHaveURL(origin + '/teacher/workspace')
})

test('a synthetic learner resumes and submits a real assessment inside the conversation', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(270_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const assigned = await page.request.get(origin + '/api/v1/school/tasks/student')
  expect(assigned.ok()).toBe(true)
  const openTasks = ((await assigned.json()).data as {
    task_ref: string; assessment_status: string | null; due_at: string | null
  }[]).filter((task) => [null, 'created', 'in_progress'].includes(task.assessment_status))
  const expectedTask = openTasks.sort((first, second) => {
    const dueTime = (task: typeof first) => task.due_at ? Date.parse(task.due_at) : Number.MAX_SAFE_INTEGER
    return Number(second.assessment_status === 'in_progress') - Number(first.assessment_status === 'in_progress')
      || dueTime(first) - dueTime(second)
      || first.task_ref.localeCompare(second.task_ref)
  })[0]
  expect(expectedTask, 'A dedicated synthetic learner needs an open assessment').toBeTruthy()
  const listed = await ask(page, '看看我现在还有哪些测评待做', '发送消息')
  const tasks = listed.find((event) => event.view?.kind === 'student_tasks')?.view.rows
  expect(tasks?.some((row: { status: string }) => ['created', 'in_progress', 'not_started'].includes(row.status))).toBe(true)
  const selected = await ask(page, '继续刚才查到的测评，已有进度的优先，否则打开最早截止的一项', '发送消息', false)
  const taskRef = selected.find((event) => event.view?.kind === 'assessment_picker')?.view.task_ref
  expect(taskRef).toBe(expectedTask.task_ref)
  const picker = page.getByRole('button', { name: '阅读说明并打开测评' }).last()
  const confirmStart = page.getByRole('button', { name: '我已阅读，开始或继续' })
  const startTask = async () => {
    await picker.click()
    const started = page.waitForResponse((response) => response.url().endsWith(`/school/tasks/${taskRef}/start`))
    await confirmStart.click()
    const response = await started
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }
  await page.reload()
  const initial = await startTask()
  const { assessment_id: assessmentId } = initial
  const assessment = page.locator('.assessment-page--embedded')
  await expect(assessment).toBeVisible()
  const finish = assessment.getByRole('button', { name: /^(完成|完成测评)$/ })
  const choice = assessment.getByRole('radio').first()
  await expect(choice.or(finish).first()).toBeVisible()
  let progress = initial.answered_count
  const saveAnswer = async () => {
    const response = page.waitForResponse((reply) => reply.url().endsWith(`/assessments/${assessmentId}/responses`))
    await choice.click()
    await assessment.getByRole('button', { name: '下一题' }).click()
    expect((await response).ok()).toBe(true)
    progress += 1
    await expect(assessment.getByText(`已记录 ${progress} 项`, { exact: true })).toBeVisible()
  }
  if (await choice.isVisible()) await saveAnswer()
  expect(progress).toBeGreaterThan(0)
  await page.reload()
  expect(await startTask()).toMatchObject({ assessment_id: assessmentId, answered_count: progress })
  await expect(assessment.getByText(`已记录 ${progress} 项`, { exact: true })).toBeVisible()
  while (!(await finish.isVisible()) && progress < (initial.max_items ?? 30)) await saveAnswer()

  const completion = page.waitForResponse((response) => response.url().endsWith(`/assessments/${assessmentId}/complete`))
  await finish.click()
  const completed = await completion
  expect(completed.ok()).toBe(true)
  expect((await completed.json()).data).toMatchObject({ assessment_id: assessmentId, status: 'completed' })
  await expect(page.getByText('已保存测评作答')).toBeVisible()
  await expect(page.getByRole('button', { name: '查看本次测评反馈' })).toBeVisible()
  const history = await page.request.get(origin + '/api/v1/school/tasks/student/history')
  expect(history.ok()).toBe(true)
  expect((await history.json()).data).toContainEqual(expect.objectContaining({
    task_ref: taskRef, assessment_id: assessmentId, assessment_status: 'completed',
  }))

  await page.reload()
  const assessmentWrites: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/(?:school\/tasks|assessments)\//.test(request.url())) assessmentWrites.push(request.url())
  })
  await picker.click()
  await expect(page.getByText('已保存测评作答')).toBeVisible()
  await expect(page.getByRole('button', { name: '查看本次测评反馈' })).toBeVisible()
  await expect(confirmStart).toHaveCount(0)
  expect(assessmentWrites).toEqual([])
})

test('a learner reopens a completed school assessment without starting another session', async ({ page }) => {
  test.setTimeout(120_000)
  await signIn(page)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const result = await ask(page, '核对我目前的测评任务和完成状态，包括已经交卷的测评', '发送消息')
  const tasks = result.find((event) => event.view?.kind === 'student_tasks')?.view.rows
  const completed = tasks?.filter((row: { status: string }) => row.status === 'completed')
  expect(completed?.length).toBeGreaterThan(0)

  await page.reload()
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/(?:school\/tasks|assessments)\//.test(request.url())) writes.push(request.url())
  })
  const history = page.waitForResponse((response) => response.url().endsWith('/school/tasks/student/history'))
  const completedButton = page.getByRole('button', { name: '查看完成记录' })
  const taskList = page.getByRole('list').filter({ has: completedButton }).last()
  await taskList.getByRole('button', { name: '查看完成记录' }).first().click()
  const response = await history
  expect(response.ok()).toBe(true)
  expect((await response.json()).data).toContainEqual(expect.objectContaining({
    task_ref: completed[0].ref,
    assessment_status: 'completed',
  }))
  await expect(page.getByText('已保存测评作答')).toBeVisible()
  const receipt = page.getByRole('button', { name: '查看本次测评反馈' })
  await expect(receipt).toBeVisible()
  const exactRead = page.waitForResponse((reply) => reply.url().endsWith(`/conversation/task-feedback/${completed[0].ref}`))
  await receipt.click()
  const publication = (await (await exactRead).json()).data.feedback_ref
  if (publication === null) await expect(page.getByText('这项测评暂未发布反馈')).toBeVisible()
  else {
    const feedback = await page.request.get(origin + `/api/v1/school/feedback/student/${publication}`)
    expect(feedback.ok()).toBe(true)
    const detail = (await feedback.json()).data
    const items = (await response.json()).data
    expect(detail.assessment_ref).toBe(items.find((item: { task_ref: string }) => item.task_ref === completed[0].ref)?.assessment_id)
    await expect(page.getByRole('heading', { name: detail.title, exact: true })).toBeVisible()
  }
  await expect(page.getByRole('button', { name: '我已阅读，开始或继续' })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('a roster creates real synthetic accounts and returns a credential download', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Set PSYNOVA_AGENT_QA_WRITE=1 for a dedicated test school')
  test.setTimeout(150_000)
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const suffix = String(Date.now())
  const studentName = '合成导入学生' + suffix
  const className = '合成导入验证班' + suffix
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-roster.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'student_number,display_name,class_ref,grade_level\n' +
      `QA-${suffix},${studentName},${className},高一\n`,
    ),
  })
  await expect(page.getByText('服务端预览：1 条')).toBeVisible({ timeout: 30_000 })
  const pending = page.waitForResponse((response) => response.url().endsWith('/api/v1/school/admin/roster/import'))
  await page.getByRole('button', { name: '导入并生成初始账号' }).click()
  expect((await pending).status()).toBe(201)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: /下载账号 CSV/ }).click()
  expect((await download).suggestedFilename()).toMatch(/\.csv$/)
  const response = await page.request.get(origin + '/api/v1/school/admin/directory')
  expect(response.ok()).toBe(true)
  const directory = (await response.json()).data
  expect(directory.classes.some((row: { display_name: string }) => row.display_name === className)).toBe(true)
  expect(directory.members.some((row: { display_name: string }) => row.display_name === studentName)).toBe(true)
})

test('a teacher edits a referral draft and follows its real processing status', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(300_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const prepared = await ask(page, '请根据这条合成观察准备同伴相处转介草案：这位同学近两次小组讨论都坐在一旁，没有参与讨论。', '发送任务')
  const draft = prepared.find((event) => event.view?.kind === 'teacher_referral')?.view
  expect(draft).toMatchObject({ category_code: 'PEER_RELATION', observation: expect.stringMatching(/小组/) })
  await page.reload()
  await page.getByRole('button', { name: '核对转介草案' }).last().click()
  const observation = page.getByRole('textbox', { name: '观察记录' })
  await expect(observation).toHaveValue(draft.observation)
  const submit = page.getByRole('button', { name: '提交支持请求' })
  await expect(submit).toBeDisabled()
  await page.locator('#support-student').click()
  await page.getByRole('option').first().click()
  const edited = '合成验证记录：近两次课堂小组活动都坐在一旁，有待教师进一步了解'
  await observation.fill(edited)
  const created = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().endsWith('/api/v1/school/support/cases'),
  )
  await submit.click()
  const receipt = await created
  expect(receipt.status()).toBe(201)
  expect(receipt.request().postDataJSON()).toMatchObject({ content: edited, category_code: 'PEER_RELATION' })
  const { case_ref: caseRef, status, state_version: version } = (await receipt.json()).data
  expect(status).toBe('SUBMITTED')
  const actual = await page.request.get(origin + '/api/v1/school/support/cases')
  expect(actual.ok()).toBe(true)
  expect((await actual.json()).data.items).toContainEqual(expect.objectContaining({ case_ref: caseRef, status }))
  const checked = await ask(page, '查一下我有多少条支持请求以及各自的处理状态', '发送任务')
  expect(checked.find((event) => event.view?.kind === 'teacher_support_status')?.view).toMatchObject({
    counts: { SUBMITTED: expect.any(Number) },
  })
  const latest = await ask(page, '我刚交的那条转介，现在有人受理了吗？', '发送任务', false)
  expect(latest.find((event) => event.view?.kind === 'teacher_referral_status')?.view.referral)
    .toMatchObject({ case_ref: caseRef, status: 'SUBMITTED' })
  expect(JSON.stringify(latest)).not.toContain(edited)
  await page.reload()
  const detailPath = '/api/v1/school/support/cases/' + caseRef
  const detailRead = page.waitForResponse((response) => response.url().endsWith(detailPath))
  await page.getByRole('button', { name: '查看这条转介及跟进' }).last().click()
  expect((await detailRead).ok()).toBe(true)
  await expect(page.getByRole('heading', { name: '同伴相处 · 待受理' })).toBeVisible()
  await expect(page.getByText(edited, { exact: true })).toBeVisible()

  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
  const accepted = await page.request.post(origin + detailPath + '/transitions', {
    headers: {
      Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token,
      'Idempotency-Key': 'qa-support-triage-' + randomUUID(),
    },
    data: { expected_version: version, target_status: 'TRIAGED' },
  })
  expect(accepted.ok()).toBe(true)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const rechecked = await ask(page, '再查一下我最后提交的转介进展', '发送任务')
  expect(rechecked.find((event) => event.view?.kind === 'teacher_referral_status')?.view.referral)
    .toMatchObject({ case_ref: caseRef, status: 'TRIAGED' })
  const latestCard = page.getByRole('region', { name: '最近提交的转介' }).last()
  await expect(latestCard.getByText('同伴相处 · 已受理', { exact: true })).toBeVisible()
})

test('a student submits a school support request and follows it from chat', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(300_000)
  await signIn(page)
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const base = '/api/v1/school/support'
  expect((await page.request.get(origin + base + '/student-classes')).status()).toBe(403)
  const directory = await page.request.get(origin + '/api/v1/school/admin/directory')
  expect(directory.ok()).toBe(true)
  const schoolClasses = (await directory.json()).data.classes as { class_ref: string; status: string }[]
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const choices = await page.request.get(origin + base + '/student-classes')
  expect(choices.ok()).toBe(true)
  expect(choices.headers()['cache-control']).toContain('no-store')
  const classes = (await choices.json()).data.items as { class_ref: string; display_name: string | null }[]
  expect(classes.length).toBeGreaterThan(1)
  const selected = classes[0]!
  const unauthorized = schoolClasses.find((row) =>
    row.status === 'ACTIVE' && !classes.some((item) => item.class_ref === row.class_ref),
  )
  expect(unauthorized).toBeTruthy()
  const caseList = async () => {
    const response = await page.request.get(origin + base + '/cases')
    expect(response.ok()).toBe(true)
    return (await response.json()).data
  }
  const before = await caseList()
  async function post(path: string, data: Record<string, unknown>, expectedScope?: string) {
    const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
    return page.request.post(origin + base + path, {
      headers: {
        Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token,
        'Idempotency-Key': 'qa-student-support-' + randomUUID(),
        ...(expectedScope ? { 'X-PsyNova-Workspace-Scope': encodeURIComponent(expectedScope) } : {}),
      },
      data,
    })
  }
  const privateNote = '合成普通求助 ' + randomUUID().slice(0, 8) + '，希望学校协助确认活动安排'
  const body = { category_code: 'LEARNING_SUPPORT', content: privateNote }
  expect((await post('/cases', body)).status()).toBe(409)
  expect((await post('/cases', { ...body, class_ref: unauthorized!.class_ref })).status()).toBe(404)
  expect((await post('/cases', { ...body, class_ref: selected.class_ref, student_ref: 'SUBJ_OTHER' })).status()).toBe(422)
  const me = (await (await page.request.get(origin + '/api/v1/auth/me')).json()).data
  const staleScope = JSON.stringify([me.user_id, 'PUBLICDEMO_other', 'student'])
  const stale = await post('/cases', { ...body, class_ref: selected.class_ref }, staleScope)
  expect(stale.status()).toBe(409)
  expect((await stale.json()).detail).toBe('workspace context changed')
  expect(await caseList()).toEqual(before)

  const events = await ask(page, '我想请学校老师帮忙，请在这里打开填写学校求助请求的表单', '发送消息')
  expect(events.some((event) => event.view?.kind === 'workflow' && event.view.workflow === 'support')).toBe(true)
  expect(events.some((event) => event.type === 'answer')).toBe(false)
  expect(events.at(-1)).toMatchObject({ type: 'end', status: 'completed' })
  await page.getByRole('button', { name: '打开学校支持', exact: true }).last().click()
  await page.getByRole('textbox', { name: '你希望学校提供什么支持？' }).fill(privateNote)
  const submit = page.getByRole('button', { name: '提交支持请求' })
  await expect(submit).toBeDisabled()
  await page.locator('#support-student-class').click()
  await expect(page.getByRole('option')).toHaveCount(classes.length)
  const name = selected.display_name && selected.display_name !== selected.class_ref
    ? selected.display_name + ' · ' + selected.class_ref : selected.class_ref
  await page.getByRole('option', { name, exact: true }).click()
  const pending = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().endsWith(base + '/cases'),
  )
  await submit.click()
  const created = await pending
  expect(created.status()).toBe(201)
  expect(created.request().postDataJSON()).toEqual({ ...body, class_ref: selected.class_ref })
  expect((await created.request().allHeaders())['x-psynova-workspace-scope']).toBe(
    encodeURIComponent(JSON.stringify([me.user_id, me.active_context.school_ref, 'student'])),
  )
  const receipt = (await created.json()).data
  expect(receipt).toMatchObject({ status: 'SUBMITTED', source: 'STUDENT_REQUEST' })
  expect((await caseList()).items).toContainEqual(expect.objectContaining({ case_ref: receipt.case_ref, status: 'SUBMITTED' }))
  await expect(page.getByText(privateNote, { exact: true })).toBeVisible()
  const conversation = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(await conversation.text()).not.toContain(privateNote)
  await page.reload()
  await page.getByRole('button', { name: '打开学校支持', exact: true }).last().click()
  await page.getByRole('button', { name: new RegExp(receipt.case_ref.slice(-8)) }).click()
  await expect(page.getByText(privateNote, { exact: true })).toBeVisible()
  const waiting = await ask(page, '我最近交的学校求助收到没有？查一下处理进度', '发送消息')
  expect(waiting.find((event) => event.view?.kind === 'student_support_status')?.view.request)
    .toMatchObject({ case_ref: receipt.case_ref, status: 'SUBMITTED' })

  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const casePath = '/cases/' + receipt.case_ref
  const accepted = await post(casePath + '/transitions', {
    expected_version: receipt.state_version, target_status: 'TRIAGED',
  })
  expect(accepted.ok()).toBe(true)
  const triaged = (await accepted.json()).data
  expect(triaged).toMatchObject({
    status: 'TRIAGED', class_ref: selected.class_ref, content: privateNote,
  })
  const plan = await post(casePath + '/transitions', {
    expected_version: triaged.state_version, target_status: 'PLANNED', plan: '合成计划，核对活动安排',
  })
  expect(plan.ok()).toBe(true)
  const instruction = '合成学生任务 ' + randomUUID().slice(0, 8) + '，确认活动时间'
  const assigned = await post(casePath + '/actions', {
    expected_version: (await plan.json()).data.state_version, target: 'STUDENT',
    instructions: instruction, due_at: new Date(Date.now() + 86_400_000).toISOString(),
  })
  expect(assigned.ok()).toBe(true)
  const task = (await assigned.json()).data.actions.find((action: { instructions: string }) => action.instructions === instruction)
  expect(task?.status).toBe('PENDING')

  await chooseRole(page, 'STUDENT', '/student/workspace')
  const checked = await ask(page, '再查我刚交的求助现在到哪一步，同时列出学校交给我、需要我回复的跟进任务', '发送消息')
  expect(checked.find((event) => event.view?.kind === 'student_support_status')?.view.request)
    .toMatchObject({ case_ref: receipt.case_ref, status: 'FOLLOWING' })
  const list = checked.find((event) => event.view?.kind === 'student_followups')?.view
  expect(list.query.status).toBe('open')
  const index = list.items.findIndex((item: { action_ref: string }) => item.action_ref === task.action_ref)
  expect(index).toBeGreaterThanOrEqual(0)
  expect(JSON.stringify(checked)).not.toContain(instruction)
  expect(JSON.stringify(checked)).not.toContain(privateNote)
  await page.reload()
  await page.getByRole('button', { name: '查看这条求助及跟进' }).last().click()
  await expect(page.getByRole('heading', { name: '学习适应 · 跟进中' })).toBeVisible()
  await expect(page.getByText(privateNote, { exact: true })).toBeVisible()
  const card = page.getByRole('region', { name: '交给我的跟进任务' }).last()
  await card.getByRole('button', { name: '查看第 ' + (index + list.query.offset + 1) + ' 项跟进任务' }).click()
  await expect(page.getByRole('heading', { name: '跟进任务详情' })).toBeVisible()
  await expect(page.getByText(instruction, { exact: true })).toBeVisible()
  const feedback = '合成学生反馈，已确认活动时间'
  const feedbackPath = '/actions/' + task.action_ref + '/feedback'
  await page.getByRole('textbox', { name: '执行反馈' }).fill(feedback)
  const submitted = page.waitForResponse((response) => response.url().endsWith(base + feedbackPath))
  await page.getByRole('button', { name: '提交跟进反馈' }).click()
  const write = await submitted
  expect(write.ok()).toBe(true)
  expect((await write.json()).data).toMatchObject({ status: 'SUBMITTED', feedback })
  await expect(page.getByText(feedback, { exact: true })).toBeVisible()

  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const original = await page.request.get(origin + base + casePath)
  expect(original.ok()).toBe(true)
  const item = (await original.json()).data.actions.find((action: { action_ref: string }) => action.action_ref === task.action_ref)
  expect(item).toMatchObject({ status: 'SUBMITTED', feedback })
  const confirmed = await post(feedbackPath, { expected_version: item.version, outcome: 'ACCEPTED' })
  expect(confirmed.ok()).toBe(true)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const rechecked = await ask(page, '学校已经确认了我哪些跟进反馈？', '发送消息')
  const reviewed = rechecked.find((event) => event.view?.kind === 'student_followups')?.view
  expect(reviewed.query.status).toBe('ACCEPTED')
  expect(reviewed.items).toContainEqual(expect.objectContaining({ action_ref: task.action_ref, status: 'ACCEPTED' }))
  expect(JSON.stringify(rechecked)).not.toContain(feedback)
})

test('a teacher finds and submits feedback for an assigned task from chat', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(300_000)
  await signIn(page)
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const { user_id: teacher } = (await (await page.request.get(origin + '/api/v1/auth/me')).json()).data
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const support = '/api/v1/school/support'
  async function post(path: string, data: Record<string, unknown>) {
    const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
    const response = await page.request.post(origin + support + path, {
      headers: {
        Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token,
        'Idempotency-Key': 'qa-followup-' + randomUUID(),
      },
      data,
    })
    expect(response.ok(), 'Unexpected status ' + response.status() + ' for ' + path.split('/').at(-1)).toBe(true)
    return (await response.json()).data
  }
  const published = await page.request.get(origin + '/api/v1/school/feedback/student')
  expect(published.ok()).toBe(true)
  const source = (await published.json()).data.items[0]
  expect(source?.status).toBe('PUBLISHED')
  const receipt = await post('/feedback-questions/' + source.feedback_ref, {
    content_revision: source.content_revision, question: '合成流程验证，请协助核对反馈中的活动安排',
  })
  expect(receipt.source).toBe('STUDENT_REQUEST')
  const casePath = '/cases/' + receipt.case_ref
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const triaged = await post(casePath + '/transitions', { expected_version: receipt.state_version, target_status: 'TRIAGED' })
  const planned = await post(casePath + '/transitions', {
    expected_version: triaged.state_version, target_status: 'PLANNED', plan: '合成计划，核对活动通知和时间',
  })
  const assignees = await page.request.get(origin + support + casePath + '/assignees')
  expect(assignees.ok()).toBe(true)
  expect((await assignees.json()).data.items).toContainEqual(expect.objectContaining({ teacher_user_id: teacher }))
  const instruction = '合成任务 ' + randomUUID().slice(0, 8) + '，核对活动通知是否已转达'
  const assigned = await post(casePath + '/actions', {
    expected_version: planned.state_version, target: 'TEACHER', teacher_user_id: teacher,
    instructions: instruction, due_at: new Date(Date.now() + 86_400_000).toISOString(),
  })
  const task = assigned.actions.find((action: { instructions: string }) => action.instructions === instruction)
  expect(task.status).toBe('PENDING')

  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const originalList = await page.request.get(origin + support + '/actions?limit=50')
  expect(originalList.ok()).toBe(true)
  expect((await originalList.json()).data.items).toContainEqual(expect.objectContaining({
    action_ref: task.action_ref, case_ref: receipt.case_ref, status: 'PENDING', instructions: instruction,
  }))
  const events = await ask(page, '心理老师交给我的跟进里，哪些还需要我交反馈？', '发送任务')
  const list = events.find((event) => event.view?.kind === 'teacher_followups')?.view
  expect(list.query.status).toBe('open')
  const index = list.items.findIndex((item: { action_ref: string }) => item.action_ref === task.action_ref)
  expect(index).toBeGreaterThanOrEqual(0)
  expect(list.items[index]).toMatchObject({ case_ref: receipt.case_ref, status: 'PENDING' })
  expect(JSON.stringify(events)).not.toContain(instruction)
  await page.reload()
  const detail = page.waitForResponse((response) => response.url().endsWith(support + casePath))
  const card = page.getByRole('region', { name: '交给我的跟进任务' }).last()
  await card.getByRole('button', { name: '查看第 ' + (index + list.query.offset + 1) + ' 项跟进任务' }).click()
  expect((await detail).ok()).toBe(true)
  await expect(page.getByText(instruction, { exact: true })).toBeVisible()
  const feedback = '合成反馈，已核对通知与活动时间'
  await page.getByRole('textbox', { name: '执行反馈' }).fill(feedback)
  const feedbackPath = '/actions/' + task.action_ref + '/feedback'
  const sent = page.waitForResponse((response) => response.url().endsWith(feedbackPath))
  await page.getByRole('button', { name: '提交跟进反馈' }).click()
  const write = await sent
  expect(write.ok()).toBe(true)
  expect((await write.json()).data).toMatchObject({ status: 'SUBMITTED', feedback })
  await expect(page.getByText(feedback, { exact: true })).toBeVisible()

  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const read = await page.request.get(origin + support + casePath)
  expect(read.ok()).toBe(true)
  const current = (await read.json()).data.actions.find((action: { action_ref: string }) => action.action_ref === task.action_ref)
  expect(current).toMatchObject({ status: 'SUBMITTED', feedback })
  const accepted = await post(feedbackPath, { expected_version: current.version, outcome: 'ACCEPTED' })
  expect(accepted.status).toBe('ACCEPTED')
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const rechecked = await ask(page, '查看已被心理老师确认的跟进反馈', '发送任务')
  const confirmed = rechecked.find((event) => event.view?.kind === 'teacher_followups')?.view
  expect(confirmed.query.status).toBe('ACCEPTED')
  expect(confirmed.items).toContainEqual(expect.objectContaining({ action_ref: task.action_ref, status: 'ACCEPTED' }))
  expect(JSON.stringify(rechecked)).not.toContain(feedback)
  await chooseRole(page, 'STUDENT', '/student/workspace')
  const studentRead = await page.request.get(origin + support + casePath)
  expect(studentRead.ok()).toBe(true)
  expect((await studentRead.json()).data.actions).toEqual([])
})

test('a specialist sees real pending review counts and opens the assigned task from chat', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_REVIEW_PENDING !== '1', 'Requires a pending assigned review fixture')
  test.setTimeout(180_000)
  await signIn(page)
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const events = await ask(page, '整理我当前指派的测评复核待办，按任务查看已有待办和测评已完成但尚未建立复核的数量', '发送任务')
  const resultKinds = events.map((event) => event.view?.kind ?? event.code ?? event.type)
  expect(resultKinds).toContain('professional_review_queue')
  const queue = events.find((event) => event.view?.kind === 'professional_review_queue')?.view
  expect(queue.open_count + queue.in_review_count).toBeGreaterThan(0)
  expect(queue.unfiled_count).toBeGreaterThan(0)
  const awaitingReviewIndex = queue.tasks.findIndex((row: { unfiled_count: number }) => row.unfiled_count > 0)
  expect(awaitingReviewIndex).toBeGreaterThanOrEqual(0)
  const task = queue.tasks[awaitingReviewIndex]
  const work = '/api/v1/school/professional-reviews/tasks/' + encodeURIComponent(task.task_ref)
  let unfiledCount = 0
  for (let offset = 0; ; offset += 50) {
    const list = await page.request.get(origin + work + `/eligible-enrollments?offset=${offset}&limit=50`)
    expect(list.ok()).toBe(true)
    const { items, total } = (await list.json()).data
    unfiledCount += items.filter((item: { case_ref: string | null }) => item.case_ref === null).length
    if (offset + 50 >= total) break
  }
  expect(task.unfiled_count).toBe(unfiledCount)
  const existing = queue.tasks.find((row: { open_count: number; in_review_count: number }) => row.open_count + row.in_review_count > 0)
  expect(existing).toBeTruthy()
  const existingWork = '/api/v1/school/professional-reviews/tasks/' + encodeURIComponent(existing.task_ref)
  let open = 0
  let reviewing = 0
  for (let offset = 0; ; offset += 50) {
    const list = await page.request.get(origin + existingWork + `/cases?offset=${offset}&limit=50`)
    expect(list.ok()).toBe(true)
    const { items, total } = (await list.json()).data
    open += items.filter((item: { status: string }) => item.status === 'OPEN').length
    reviewing += items.filter((item: { status: string }) => item.status === 'IN_REVIEW').length
    if (offset + 50 >= total) break
  }
  expect(existing).toMatchObject({ open_count: open, in_review_count: reviewing })
  const cases = page.waitForResponse((response) => response.url().startsWith(origin + work + '/cases?'))
  const buttons = page.getByRole('button', { name: '查看该任务测评与复核' })
  await buttons.nth(await buttons.count() - queue.tasks.length + awaitingReviewIndex).click()
  expect((await cases).ok()).toBe(true)
  await expect(page.getByRole('heading', { name: '已完成记录', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '复核记录', exact: true })).toBeVisible()
  await expect(page).toHaveURL(origin + '/specialist/workspace')
  const support = await page.request.get(origin + '/api/v1/school/support/cases?limit=50')
  expect(support.ok()).toBe(true)
  const authorized = (await support.json()).data
  const supportEvents = await ask(page, '再核对一下我有权查看的学校支持请求处理状态', '发送任务', false)
  expect(supportEvents.find((event) => event.view?.kind === 'specialist_support_status')?.view).toMatchObject({
    total: authorized.total,
    shown: authorized.items.length,
  })
})

test('a specialist filters and continues a professional review queue inside the conversation', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_REVIEW_PENDING !== '1', 'Requires assigned tasks with pending review work')
  test.setTimeout(240_000)
  await page.setViewportSize({ width: 390, height: 840 })
  await signIn(page)
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const first = await ask(page, '整理我获指派的专业复核待办，只看尚未建立复核记录的已完成测评。每页只显示一个测评任务，先给第一页', '发送任务')
  const firstQueue = first.find((event) => event.view?.kind === 'professional_review_queue')?.view
  expect(firstQueue).toMatchObject({
    query: { stage: 'unfiled', offset: 0, limit: 1, next_offset: 1 },
    open_count: 0, in_review_count: 0,
  })
  expect(firstQueue.tasks).toHaveLength(1)
  const firstTask = firstQueue.tasks[0]
  const cards = page.getByRole('region', { name: '专业复核待办' })
  await expect(cards.last()).toContainText('可以继续询问“下一页”')

  await page.reload()
  await expect(cards.last()).toContainText('显示第 1 至 1 项')
  const following = await ask(page, '沿用刚才的班级范围、处理阶段和每页数量，给我下一页', '发送任务')
  const nextQueue = following.find((event) => event.view?.kind === 'professional_review_queue')?.view
  expect(nextQueue).toMatchObject({
    query: { stage: 'unfiled', offset: 1, limit: 1 },
    task_count: firstQueue.task_count, unfiled_count: firstQueue.unfiled_count,
  })
  expect(nextQueue.tasks).toHaveLength(1)
  const secondTask = nextQueue.tasks[0]
  expect(secondTask.task_ref).not.toBe(firstTask.task_ref)
  await expect(cards.last()).toContainText('显示第 2 至 2 项')
  for (const task of [firstTask, secondTask]) {
    let unfiledCount = 0
    const work = `/api/v1/school/professional-reviews/tasks/${encodeURIComponent(task.task_ref)}`
    for (let offset = 0; ; offset += 50) {
      const response = await page.request.get(origin + work + `/eligible-enrollments?offset=${offset}&limit=50`)
      expect(response.ok()).toBe(true)
      const { items, total } = (await response.json()).data
      unfiledCount += items.filter((item: { case_ref: string | null }) => item.case_ref === null).length
      if (offset + 50 >= total) break
    }
    expect(task.unfiled_count).toBe(unfiledCount)
    expect(unfiledCount).toBeGreaterThan(0)
  }
  const detail = page.waitForResponse((response) => response.url().includes(`/${encodeURIComponent(secondTask.task_ref)}/eligible-enrollments?`))
  await cards.last().getByRole('button', { name: '查看该任务测评与复核' }).click()
  expect((await detail).ok()).toBe(true)
  await expect(page.getByRole('heading', { name: '已完成记录', exact: true })).toBeVisible()
  await expect(page).toHaveURL(origin + '/specialist/workspace')
  const assigned = await page.request.get(origin + '/api/v1/school/professional-reviews/tasks')
  expect(assigned.ok()).toBe(true)
  const authorizedTasks = (await assigned.json()).data as {
    task_ref: string; class_ref: string; class_display_name: string | null
  }[]
  const target = authorizedTasks.find((task) => task.task_ref === secondTask.task_ref)!
  expect(target).toBeTruthy()
  const sameLabel = authorizedTasks.filter((task) => task.class_display_name === target.class_display_name)
  const useLabel = target.class_display_name && sameLabel.every((task) => task.class_ref === target.class_ref)
  const designation = useLabel ? target.class_display_name : target.class_ref
  const scoped = await ask(page, `改成只查「${designation}」的班级，继续只看未建复核记录的测评，每页一个任务，回到第一页`, '发送任务', false)
  const scopedQueue = scoped.find((event) => event.view?.kind === 'professional_review_queue')?.view
  expect(scopedQueue).toMatchObject({
    class_label: target.class_display_name || target.class_ref,
    query: { class_designation: expect.stringMatching(/^class-[a-f0-9]{12}$/), stage: 'unfiled', offset: 0, limit: 1 },
  })
  expect(scopedQueue.tasks).toHaveLength(1)
  const scopedTasks = authorizedTasks.filter((task) => task.class_ref === target.class_ref)
  expect(scopedTasks.map((task) => task.task_ref)).toContain(scopedQueue.tasks[0].task_ref)
})

test('a specialist reviews facts and saves an authorized synthetic support plan', async ({ page }) => {
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1', 'Requires a dedicated synthetic school')
  test.setTimeout(260_000)
  await signIn(page)
  let expectedFeedback
  let feedbackScope
  if (process.env.PSYNOVA_AGENT_QA_SUPPORT_EVIDENCE === '1') {
    await chooseRole(page, 'STUDENT', '/student/workspace')
    const [list, history, session] = await Promise.all([
      page.request.get(origin + '/api/v1/school/feedback/student'),
      page.request.get(origin + '/api/v1/school/tasks/student/history'),
      page.request.get(origin + '/api/v1/auth/me'),
    ])
    expect([list.ok(), history.ok(), session.ok()]).toEqual([true, true, true])
    expectedFeedback = (await list.json()).data.items[0]
    expect(expectedFeedback).toBeTruthy()
    const task = (await history.json()).data.find((row: { assessment_id: string }) => row.assessment_id === expectedFeedback.assessment_ref)
    feedbackScope = { student_ref: (await session.json()).data.subject_id, class_ref: task?.class_ref }
    expect(Boolean(feedbackScope.student_ref && feedbackScope.class_ref)).toBe(true)
  }
  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  const support = '/api/v1/school/support'
  const triagedCases = support + '/cases?triaged_only=true&limit=1'
  expect((await page.request.get(origin + triagedCases)).status()).toBe(403)
  const resumeTriaged = process.env.PSYNOVA_AGENT_QA_TRIAGED_SUPPORT_REF
  const replay = resumeTriaged ?? process.env.PSYNOVA_AGENT_QA_UNCLAIMED_SUPPORT_REF
  let item
  let observation: string
  if (replay) {
    expect(replay).toMatch(/^SSC_[a-f0-9]{32}$/)
    const detail = await page.request.get(origin + support + '/cases/' + replay)
    expect(detail.ok()).toBe(true)
    item = (await detail.json()).data
    expect(item.status).toBe(resumeTriaged ? 'TRIAGED' : 'SUBMITTED')
    observation = item.content
    expect(observation).toMatch(/^合成流程验证 \d+，课堂学习安排需要进一步向学生核对$/)
  } else {
    const directory = await page.request.get(origin + support + '/students')
    expect(directory.ok()).toBe(true)
    const students = (await directory.json()).data.items
    const student = feedbackScope
      ? students.find((row: { student_ref: string; class_ref: string }) => row.student_ref === feedbackScope.student_ref && row.class_ref === feedbackScope.class_ref)
      : students[0]
    expect(student?.student_ref).toBeTruthy()
    const csrf = await page.request.get(origin + '/api/v1/auth/csrf')
    observation = `合成流程验证 ${Date.now()}，课堂学习安排需要进一步向学生核对`
    const created = await page.request.post(origin + support + '/cases', {
      headers: { Origin: origin!, 'X-CSRF-Token': (await csrf.json()).data.csrf_token, 'Idempotency-Key': `qa-support-plan-${Date.now()}` },
      data: { category_code: 'LEARNING_SUPPORT', content: observation, student_ref: student.student_ref, class_ref: student.class_ref },
    })
    expect(created.status()).toBe(201)
    item = (await created.json()).data
  }
  const casePath = support + '/cases/' + item.case_ref
  const evidencePath = casePath + '/plan-evidence'

  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  if (!resumeTriaged) expect((await page.request.get(origin + evidencePath)).status()).toBe(404)
  const events = await ask(page, '请为授权的学校支持请求准备一份专业支持计划草案，我要查看依据后再决定是否保存', '发送任务')
  const tool = events.find((event) => event.view?.kind === 'specialist_support_plan')?.view
  expect(tool?.counts[resumeTriaged ? 'TRIAGED' : 'SUBMITTED']).toBeGreaterThan(0)
  expect(JSON.stringify(events)).not.toContain(item.case_ref)
  expect(JSON.stringify(events)).not.toContain(observation)

  await page.reload()
  await page.getByRole('button', { name: '打开支持计划草案' }).last().click()
  await page.getByRole('button', { name: new RegExp(item.case_ref.slice(-8)) }).click()
  if (!resumeTriaged) {
    await expect(page.getByText(observation, { exact: true })).toHaveCount(0)
    const triaged = page.waitForResponse((response) => response.url().endsWith(casePath + '/transitions'))
    await page.getByRole('button', { name: '受理请求' }).click()
    expect((await (await triaged).json()).data.status).toBe('TRIAGED')
  }
  await expect(page.getByText(observation, { exact: true })).toBeVisible()
  if (!resumeTriaged) {
    const authorized = await page.request.get(origin + triagedCases)
    expect(authorized.ok()).toBe(true)
    expect(authorized.headers()['cache-control']).toContain('no-store')
    const { total, items } = (await authorized.json()).data
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ case_ref: item.case_ref, status: 'TRIAGED' })
    const followup = await ask(page, '刚才受理的那一条是最新的。请打开我最近受理、还在等制定计划的支持请求，为它准备草案', '发送任务')
    expect(followup.find((event) => event.view?.kind === 'latest_specialist_support_plan')?.view)
      .toEqual({ kind: 'latest_specialist_support_plan', triaged_count: total })
    const serialized = JSON.stringify(followup)
    expect(serialized).not.toContain(item.case_ref)
    expect(serialized).not.toContain(observation)
    await page.reload()
    await page.getByRole('button', { name: '打开最近受理的请求' }).last().click()
    await expect(page.getByText(observation, { exact: true })).toBeVisible()
  }
  if (expectedFeedback) {
    const pendingEvidence = page.waitForResponse((response) => response.url().endsWith(evidencePath))
    await page.getByRole('button', { name: '核对已发布测评反馈' }).click()
    const evidence = await pendingEvidence
    expect(evidence.ok()).toBe(true)
    expect(evidence.headers()['cache-control']).toContain('no-store')
    const { feedback } = (await evidence.json()).data
    expect(feedback).toEqual({
      title: expectedFeedback.title,
      body: expectedFeedback.body,
      published_at: expect.any(String),
      content_revision: expectedFeedback.content_revision,
    })
    expect(feedback.published_at.replace(/\+00:00$/, 'Z')).toBe(expectedFeedback.published_at.replace(/\+00:00$/, 'Z'))
    const reviewed = readSchoolFeedbackContent(expectedFeedback.body)
    const panel = page.getByRole('region', { name: '已发布测评反馈' })
    await expect(panel.getByText(reviewed.body, { exact: true })).toBeVisible()
    if (reviewed.nextSteps) await expect(panel.getByText(reviewed.nextSteps, { exact: true })).toBeVisible()
    await panel.getByRole('checkbox', { name: '将这份反馈列为计划依据' }).check()
  }
  await page.locator('#support-plan-topic').click()
  await page.getByRole('option', { name: '忙不过来时，先找一个能做的小步骤' }).click()
  await expect(page.getByRole('link', { name: '世界卫生组织｜压力' })).toHaveAttribute('href', /who\.int/)

  const changes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith(casePath + '/transitions')) changes.push(request.url())
  })
  await page.getByRole('button', { name: '生成可编辑草案' }).click()
  const plan = page.getByRole('textbox', { name: '专业支持计划' })
  await expect(plan).toHaveValue(/教师转介 · 学习适应 · 已受理/)
  const draft = await plan.inputValue()
  if (expectedFeedback) {
    expect(draft).toContain(expectedFeedback.title)
    expect(draft).toContain('本次草案尚未核对获批风险规则')
    expect(draft).not.toContain(readSchoolFeedbackContent(expectedFeedback.body).body)
  } else {
    expect(draft).toContain('当前草案未引用授权的测评反馈')
  }
  expect(draft).toContain('待心理教师确认')
  expect(draft).toContain('https://www.who.int/')
  expect(draft).not.toContain(observation)
  expect(changes).toEqual([])

  const final = draft + '\n\n合成验证补充｜由校内演示负责人先确认学生是否愿意参加后续沟通'
  await plan.fill(final)
  const pending = page.waitForResponse((response) => response.url().endsWith(casePath + '/transitions'))
  await page.getByRole('button', { name: '保存计划' }).click()
  const saved = await pending
  expect(saved.ok()).toBe(true)
  expect((await saved.json()).data).toMatchObject({ status: 'PLANNED', plan: final })
  expect(changes).toHaveLength(1)
  const check = await page.request.get(origin + casePath)
  expect((await check.json()).data).toMatchObject({ status: 'PLANNED', plan: final })
  const pendingPlans = await page.request.get(origin + triagedCases)
  expect(pendingPlans.ok()).toBe(true)
  expect(JSON.stringify((await pendingPlans.json()).data)).not.toContain(item.case_ref)
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  const serialized = await history.text()
  expect(serialized).not.toContain(item.case_ref)
  expect(serialized).not.toContain(observation)
  expect(serialized).not.toContain('合成验证补充')
  if (expectedFeedback) {
    expect(serialized).not.toContain(expectedFeedback.title)
    expect(serialized).not.toContain(expectedFeedback.body)
  }

  await chooseRole(page, 'TEACHER', '/teacher/workspace')
  expect((await page.request.get(origin + evidencePath)).status()).toBe(403)
  const teacherCopy = await page.request.get(origin + casePath)
  expect(teacherCopy.ok()).toBe(true)
  expect((await teacherCopy.json()).data.plan).toBeNull()
})

test('a specialist reopens a private CAT upload and prepares a draft without uploading again', async ({ page }) => {
  test.setTimeout(200_000)
  await signIn(page)
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  await page.setViewportSize({ width: 390, height: 840 })
  const file = new URL('../../01_cat-engine/fixtures/synthetic_item_bank.v1.json', import.meta.url)
  const body = await readFile(file)
  const { items } = JSON.parse(body.toString('utf8'))
  const writes: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path.startsWith('/api/v1/workspace-agent/')) writes.push(path)
  })
  await page.locator('#workspace-agent-composer input[type="file"]').setInputFiles({
    name: 'synthetic-private-resume.json',
    mimeType: 'application/json',
    buffer: body,
  })
  const upload = page.waitForResponse((response) => response.url().endsWith('/conversation/cat-attachment'))
  const first = await ask(page, '先校验这个合成 CAT 题库的题数和结构，等我核对后再准备草案', '发送任务')
  const uploaded = await upload
  expect(uploaded.status()).toBe(201)
  const privateRef = (await uploaded.json()).data.ref
  expect(first[0].cat_attachment_state).toBe('available')
  expect(first.find((event) => event.view?.kind === 'cat_inspection')?.view.item_count).toBe(items.length)
  expect(JSON.stringify(first)).not.toContain(privateRef)

  await page.reload()
  const reuse = page.getByRole('button', { name: '继续使用这份题库', exact: true }).last()
  await reuse.click()
  await expect(page.getByText('已选用会话中上传的合成 CAT 题库', { exact: true })).toBeVisible()
  const request = page.waitForRequest((item) =>
    item.url().endsWith('/conversation/turn') && Boolean(item.postDataJSON()?.cat_source_run_id))
  const name = '续接工程方案' + randomUUID().replace(/[^a-f]/g, '').slice(0, 8)
  const second = await ask(page, `继续使用刚选好的题库。请用学校合成工程模板，给合成验证班准备一个方案草案，名称为 ${name}，七天后晚八点截止。先给我核对，暂不保存`, '发送任务')
  const sent = (await request).postDataJSON()
  expect(sent.cat_source_run_id).toBe(first[0].run_id)
  expect(sent.cat_attachment_ref).toBeUndefined()
  const result = second.find((event) => event.view?.kind === 'cat_draft')?.view
  expect(result).toMatchObject({ plan_name: name, item_count: items.length, state: 'PREVIEW' })
  expect(second[0].cat_attachment_state).toBe('available')
  const history = await page.request.get(origin + '/api/v1/workspace-agent/conversation')
  expect(history.ok()).toBe(true)
  const serialized = await history.text()
  expect(serialized).not.toContain(privateRef)
  expect(serialized).not.toContain('synthetic-private-resume.json')
  expect(writes.filter((path) => !path.endsWith('/turn'))).toEqual(['/api/v1/workspace-agent/conversation/cat-attachment'])
})

test('a specialist approves a synthetic CAT plan and an administrator publishes it', async ({ page }) => {
  const className = process.env.PSYNOVA_AGENT_QA_CLASS
  const useCsv = process.env.PSYNOVA_AGENT_QA_CAT_CSV === '1'
  const reschedule = process.env.PSYNOVA_AGENT_QA_CAT_RESCHEDULE === '1'
  test.skip(process.env.PSYNOVA_AGENT_QA_WRITE !== '1' || !className, 'Requires a dedicated synthetic class')
  test.setTimeout(reschedule ? 420_000 : 240_000)
  await signIn(page)
  await chooseRole(page, 'PSYCHOLOGICAL_SPECIALIST', '/specialist/workspace')
  const bank = new URL('../../01_cat-engine/fixtures/synthetic_item_bank.v1.json', import.meta.url)
  const configuration = new URL('../../01_cat-engine/fixtures/demo_cat_config.v1.json', import.meta.url)
  const [bankText, configText] = await Promise.all([readFile(bank, 'utf8'), readFile(configuration, 'utf8')])
  const source = JSON.parse(bankText).items as {
    item_id: string; stem: string; model: string; response_options: string[];
    parameters: { a: number; thresholds: number[] }
  }[]
  const plan = '合成工程验证' + Date.now().toString(36)
  const due = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000)
  due.setUTCHours(12, 0, 0, 0)
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'long' })
  const dueDate = dateFormat.format(due)
  let expectedDue = due
  const uploadField = page.locator('#workspace-agent-composer input[type="file"]')
  const csvMarker = '合成练习素材 CSVPRIVATEQA'
  const writes: string[] = []
  if (useCsv || reschedule) page.on('request', (request) => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname)
  })
  if (useCsv) {
    await page.setViewportSize({ width: 390, height: 840 })
    const csvField = (value: string | number) => '"' + String(value).replaceAll('"', '""') + '"'
    const chooseCsv = (invalid: boolean) => {
      const rows = source.map((item, index) => [
        item.item_id,
        index === 0 ? csvMarker + '，带逗号和换行\n第二行' : item.stem,
        invalid && index === 1 ? '2PL' : item.model,
        item.parameters.a,
        JSON.stringify(item.parameters.thresholds),
        JSON.stringify(item.response_options),
        'practice',
      ].map(csvField).join(','))
      return uploadField.setInputFiles({
        name: 'synthetic-private-cat.csv', mimeType: 'text/csv',
        buffer: Buffer.from('\ufeffid,stem,model,a,thresholds,options,content\r\n' + rows.join('\r\n')),
      })
    }
    await chooseCsv(true)
    const send = page.getByRole('button', { name: '发送任务' })
    const consent = page.getByRole('checkbox', { name: '我确认这份 CSV 是仅供工程演示的合成题库' })
    await expect(send).toBeDisabled()
    expect(writes).toEqual([])
    await consent.check()
    const rejected = page.waitForResponse((reply) => new URL(reply.url()).pathname.endsWith('/conversation/cat-attachment'))
    await send.click()
    await page.getByRole('button', { name: '同意并发送' }).click()
    expect((await rejected).status()).toBe(422)
    await expect(page.getByText('第 2 条题目记录有误，请检查题目编号、GRM 参数和选项')).toBeVisible()
    expect(writes.filter((path) => path.endsWith('/conversation/turn'))).toEqual([])
    await chooseCsv(false)
    await expect(consent).not.toBeChecked()
    await expect(send).toBeDisabled()
    await consent.check()
  } else {
    await uploadField.setInputFiles({
      name: 'synthetic-cat.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ bank_document: JSON.parse(bankText), config_document: JSON.parse(configText) })),
    })
  }
  const purpose = useCsv ? '学校已有的合成工程模板' : '附件配置'
  const privateTurn = page.waitForRequest((request) => request.url().endsWith('/conversation/turn'))
  const results = await ask(page, `请检查合成题库并使用${purpose}准备方案。方案名称是 ${plan}，班级是 ${className}，截止时间是北京时间${dueDate}晚上八点。`, '发送任务', !useCsv)
  expect(results.map((event) => event.view?.kind ?? event.code ?? event.type)).toContain('cat_inspection')
  if (useCsv) {
    const payload = (await privateTurn).postDataJSON()
    expect(payload.attachment).toBe('cat_bank')
    expect(payload.cat_attachment_ref).toMatch(/^[a-f0-9]{32}$/)
    expect(JSON.stringify(payload)).not.toContain(csvMarker)
    expect(JSON.stringify(results)).not.toContain(csvMarker)
    expect(results.find((event) => event.view?.kind === 'cat_inspection')?.view).toMatchObject({
      item_count: source.length, dimension_count: 1, attachment_has_config: false,
    })
    expect(writes.filter((path) => /save-cat-draft|approve-cat-draft|confirm-publication/.test(path))).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391)
  }
  const draft = results.find((event) => event.view?.kind === 'cat_draft')?.view
  expect(draft).toMatchObject({ plan_name: plan, configuration: useCsv ? 'school_template' : 'attachment', state: 'PREVIEW' })
  let card = page.locator('.cat-draft').filter({ hasText: plan }).last()
  await card.getByRole('button', { name: '保存题库和方案' }).click()
  const saving = page.waitForResponse((response) => response.url().endsWith('/conversation/save-cat-draft'))
  await page.getByRole('button', { name: '确认保存', exact: true }).click()
  const saved = await (await saving).json()
  expect(saved.data).toMatchObject({ draft_ref: draft.draft_ref, state: 'SAVED' })
  if (reschedule) {
    expectedDue = new Date(due.getTime() + 2 * 24 * 60 * 60 * 1_000)
    await page.reload()
    const schedule = await ask(page, `把已保存的 ${plan} 的截止时间改到北京时间${dateFormat.format(expectedDue)}晚上八点。班级和开放时间沿用原排期，我先核对`, '发送任务')
    expect(schedule.some((event) => event.view?.kind === 'cat_drafts')).toBe(true)
    const preview = schedule.find((event) => event.view?.kind === 'cat_schedule_preview')?.view
    expect(preview).toMatchObject({ draft_ref: draft.draft_ref, schedule_revision: 0 })
    expect(new Date(preview.before.due_at).toISOString()).toBe(due.toISOString())
    expect(new Date(preview.proposed.due_at).toISOString()).toBe(expectedDue.toISOString())
    expect(preview.proposed.class_designation).toBe(preview.before.class_designation)
    expect(preview.proposed.opens_at).toBe(preview.before.opens_at)
    expect(writes.filter((path) => /confirm-cat-schedule|approve-cat-draft|confirm-publication/.test(path))).toEqual([])
    expect(writes.filter((path) => path.endsWith('/cat-attachment'))).toHaveLength(useCsv ? 2 : 1)
    const changeCard = page.getByRole('region', { name: 'CAT 排期修改' }).last()
    await expect(changeCard).toContainText('拟更新排期')
    await page.reload()
    const changing = page.waitForResponse((response) => response.url().endsWith('/conversation/confirm-cat-schedule'))
    await changeCard.getByRole('button', { name: '确认更新排期' }).click()
    const response = await changing
    expect(response.ok()).toBe(true)
    const change = (await response.json()).data
    expect(change).toMatchObject({ draft_ref: draft.draft_ref, state: 'SAVED', schedule_revision: 1 })
    expect(new Date(change.due_at).toISOString()).toBe(expectedDue.toISOString())
    expect(writes.filter((path) => path.endsWith('/save-cat-draft'))).toHaveLength(1)
    await page.reload()
    await expect(changeCard.getByText('已更新排期')).toBeVisible()
  }
  await card.getByRole('button', { name: '审阅合成施测资格' }).click()
  const approving = page.waitForResponse((response) => response.url().endsWith('/conversation/approve-cat-draft'))
  await page.getByRole('button', { name: '确认批准并交接' }).click()
  const approved = await (await approving).json()
  expect(approved.data).toMatchObject({ draft_ref: draft.draft_ref, state: 'APPROVED' })
  let activationRef: string | undefined
  if (useCsv) {
    const list = await page.request.get(origin + '/api/v1/school/cat-assets/activations')
    expect(list.ok()).toBe(true)
    const { items } = (await list.json()).data
    const active = items.find((item: { plan_name: string }) => item.plan_name === plan)
    expect(active?.status).toBe('ACTIVE')
    activationRef = active.activation_ref
    const asset = await page.request.get(origin + '/api/v1/school/cat-assets/bank-versions/' + active.bank_version_ref)
    expect(asset.ok()).toBe(true)
    const document = (await asset.json()).data.bank_document
    expect(document.items).toHaveLength(source.length)
    expect(document.items[0]).toMatchObject({
      item_id: source[0].item_id,
      stem: csvMarker + '，带逗号和换行\n第二行',
      parameters: source[0].parameters,
      response_options: source[0].response_options,
    })
    expect(document.metadata).toMatchObject({
      synthetic: true, intended_use: 'engineering_test_only', psychological_interpretation_allowed: false,
    })
  }
  await chooseRole(page, 'ADMIN', '/admin/workspace')
  const handoffs = await ask(page, '查看本校已经批准且等待发布的 CAT 交接', '发送任务')
  expect(handoffs.some((event) => event.view?.kind === 'cat_handoffs')).toBe(true)
  card = page.locator('.cat-draft').filter({ hasText: plan }).last()
  await card.getByRole('button', { name: '核对 CAT 发布' }).click()
  const confirmation = page.getByRole('dialog', { name: '确认发布学校测评' })
  await expect(confirmation.getByText(`${plan} · ${className}`, { exact: true })).toBeVisible()
  const publishing = page.waitForResponse((response) => response.url().endsWith('/conversation/confirm-publication'))
  await confirmation.getByRole('button', { name: '确认发布', exact: true }).click()
  const published = await (await publishing).json()
  const task = published.data
  expect(task).toMatchObject({ plan_name: plan, activation_ref: expect.stringMatching(/^CACT_/), plan_version_number: 1 })
  if (activationRef) expect(task.activation_ref).toBe(activationRef)
  expect(new Date(task.due_at).toISOString()).toBe(expectedDue.toISOString())
  const index = await page.request.get(origin + '/api/v1/school/admin/task-index')
  expect(index.ok()).toBe(true)
  expect((await index.json()).data).toContainEqual(expect.objectContaining({
    task_ref: task.task_ref, activation_ref: task.activation_ref, class_ref: task.class_ref, status: task.status,
  }))
  await expect(card).toContainText('已发布')
  await page.reload()
  await expect(card).toContainText('已发布')
  if (useCsv) {
    expect(task.published_enrollment_count).toBeGreaterThan(0)
    const assigned = await page.request.get(origin + '/api/v1/school/tasks/' + task.task_ref + '/enrollments')
    expect(assigned.ok()).toBe(true)
    expect((await assigned.json()).data).toHaveLength(task.published_enrollment_count)
  }
})
