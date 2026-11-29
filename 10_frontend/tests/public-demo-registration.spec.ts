/* global HTMLButtonElement, HTMLInputElement */

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import router from '@/router'
import {
  createPublicDemoAccount, loadPublicDemoOptions, loadTurnstile,
} from '@/services/public-demo-registration'
import type * as PublicDemoRegistration from '@/services/public-demo-registration'
import LoginView from '@/views/auth/LoginView.vue'

vi.mock('@/services/public-demo-registration', async (original) => ({
  ...await original<typeof PublicDemoRegistration>(),
  createPublicDemoAccount: vi.fn(),
  loadPublicDemoOptions: vi.fn(),
  loadTurnstile: vi.fn(),
}))

type Widget = Awaited<ReturnType<typeof loadTurnstile>>
type WidgetOptions = Parameters<Widget['render']>[1]

function widgetFixture() {
  const attempts: WidgetOptions[] = []
  const widget = {
    render: vi.fn<Widget['render']>((_container, options) => {
      attempts.push(options)
      return String(attempts.length)
    }),
    remove: vi.fn(),
  }
  return { attempts, widget }
}

async function registration() {
  const wrapper = mount(LoginView, { global: { plugins: [router] } })
  await flushPromises()
  try {
    const link = wrapper.findAll('button').find((button) => button.text() === '注册体验账号')
    expect(link).toBeDefined()
    await link!.trigger('click')
    await flushPromises()
    return wrapper
  } catch (cause) {
    wrapper.unmount()
    throw cause
  }
}

beforeEach(async () => {
  vi.stubEnv('MODE', 'development')
  vi.stubEnv('VITE_API_MODE', 'real')
  setActivePinia(createPinia())
  await router.push('/login')
  vi.mocked(loadPublicDemoOptions).mockResolvedValue({
    site_key: 'local-fixture', action: 'psynova_demo_signup',
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

it('keeps registration input on a slow challenge and ignores callbacks from the discarded widget', async () => {
  const { widget, attempts } = widgetFixture()
  vi.mocked(loadTurnstile).mockResolvedValue(widget)
  vi.mocked(createPublicDemoAccount).mockResolvedValue('practice-learner')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const wrapper = await registration()
  try {
    await wrapper.get('input[aria-label="账号"]').setValue('practice-learner')
    await wrapper.get('input[aria-label="密码"]').setValue('fixture-password')
    await wrapper.get('input[aria-label="确认密码"]').setValue('fixture-password')
    await wrapper.get('input[type="checkbox"]').setValue(true)
    const submit = () => wrapper.get('button[type="submit"]').element as HTMLButtonElement
    expect(submit().disabled).toBe(true)
    await wrapper.get('form').trigger('submit')
    expect(createPublicDemoAccount).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(wrapper.get('[role="status"]').text()).toContain('验证耗时较长')
    await wrapper.findAll('button').find((button) => button.text() === '重新加载验证')!.trigger('click')
    await flushPromises()
    expect(widget.remove).toHaveBeenCalledWith('1')
    expect(attempts).toHaveLength(2)
    expect((wrapper.get('input[aria-label="账号"]').element as HTMLInputElement).value).toBe('practice-learner')
    attempts[0]!.callback('discarded-fixture')
    await flushPromises()
    expect(submit().disabled).toBe(true)
    attempts[1]!.callback('active-fixture')
    await flushPromises()
    expect(submit().disabled).toBe(false)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(createPublicDemoAccount).toHaveBeenCalledExactlyOnceWith({
      username: 'practice-learner', password: 'fixture-password',
      turnstile_token: 'active-fixture', synthetic_only: true,
    })
    expect(wrapper.get('[role="status"]').text()).toContain('账号创建成功')
  } finally {
    wrapper.unmount()
  }
})

it('offers reloading after a script failure and withdraws expired or timed-out verification', async () => {
  const { widget, attempts } = widgetFixture()
  vi.mocked(loadTurnstile).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(widget)
  const wrapper = await registration()
  try {
    expect(wrapper.get('[role="alert"]').text()).toContain('暂时无法加载')
    await wrapper.findAll('button').find((button) => button.text() === '重新加载验证')!.trigger('click')
    await flushPromises()
    await wrapper.get('input[type="checkbox"]').setValue(true)
    const submit = wrapper.get('button[type="submit"]').element as HTMLButtonElement
    const attempt = attempts[0]!
    attempt.callback('active-fixture')
    await flushPromises()
    expect(submit.disabled).toBe(false)
    attempt['expired-callback']()
    await flushPromises()
    expect(submit.disabled).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toContain('验证已过期')
    attempt['timeout-callback']()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('人机验证超时')
  } finally {
    wrapper.unmount()
  }
})
