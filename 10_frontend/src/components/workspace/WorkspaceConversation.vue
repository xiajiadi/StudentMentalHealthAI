<script setup lang="ts">
/* global AbortController, Blob, URL, File */
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { Check, RotateCcw } from '@lucide/vue'
import AppButton from '@/components/app/AppButton.vue'
import AppCard from '@/components/app/AppCard.vue'
import AppDialog from '@/components/app/AppDialog.vue'
import AppStatusCallout from '@/components/app/AppStatusCallout.vue'
import WorkspaceAnswer from './WorkspaceAnswer.vue'
import WorkspaceCatDraft from './WorkspaceCatDraft.vue'
import { frontendApi } from '@/services/mock-api'
import { RealApiError } from '@/services/real-api'
import { supportActionStates, supportCaseStates, supportCategories, type TeacherReferral } from '@/services/school-support'
import { articlesForTopics } from '@/services/student-education'
import type { RosterAttachment } from '@/services/school-roster-file'
import {
  auditActionLabel, auditCategoryLabel, auditResultLabel, dependencyNames, dependencyStatusLabels,
} from '@/services/school-operations-display'
import type { WorkspaceTableSummary } from '@/services/workspace-table'
import {
  cancelWorkspaceTurn, confirmWorkspaceCatSchedule, confirmWorkspacePublication, loadWorkspaceConversation, resetWorkspaceConversation,
  previewWorkspaceCatHandoff, runWorkspaceAgent, sendWorkspaceTurn, updateWorkspaceCat,
  uploadWorkspaceCat, type CatDraft, type CatSchedulePreview, type TaskPublicationPreview, type WorkflowPanel, type WorkspaceEvent,
} from '@/services/workspace-agent'

const props = defineProps<{
  roster?: RosterAttachment
  catFile?: File
  catCsvConfirmed?: boolean
  tableSummary?: WorkspaceTableSummary
  role: 'student' | 'teacher' | 'psychological_specialist' | 'school_admin'
  scope: string
}>()
const emit = defineEmits<{ busy: [value: boolean]; accepted: [text: string]; support: []; changed: [] }>()
const Assessment = defineAsyncComponent(() => import('@/views/student/AssessmentView.vue'))
const Roster = defineAsyncComponent(() => import('@/views/admin/AccountLifecycleWorkspace.vue'))
type RosterPanel = 'roster' | 'staff'
const panels = {
  review: defineAsyncComponent(() => import('@/components/school/SpecialistTaskReviews.vue')),
  cat: defineAsyncComponent(() => import('@/components/school/SpecialistCatWorkspace.vue')),
  resources: defineAsyncComponent(() => import('@/components/school/SchoolResearchSourceCatalog.vue')),
  library: defineAsyncComponent(() => import('@/components/school/SchoolResearchLibrary.vue')),
  support: defineAsyncComponent(() => import('@/views/school/SchoolSupportView.vue')),
  knowledge: defineAsyncComponent(() => import('@/views/student/StudentKnowledgeView.vue')),
  feedback: defineAsyncComponent(() => import('@/views/student/StudentFeedbackView.vue')),
  publish: defineAsyncComponent(() => import('@/components/school/AdminTaskDispatch.vue')),
  system: defineAsyncComponent(() => import('@/components/admin/AdminSystemHealth.vue')),
}
const panelLabels = {
  review: '专业复核', cat: 'CAT 题库与方案', resources: '专业资料', library: '本校资料库', support: '学校支持',
  knowledge: '心理知识', feedback: '测评反馈', roster: '学生名单导入', staff: '教职工名单导入',
  publish: '测评发布', system: '系统状态',
}
const headings = {
  student_tasks: '我的测评任务', class_progress: '授权班级测评进度',
  review_tasks: '可复核测评', school_tasks: '学校测评任务', school_student_counts: '学生账号和分班人数',
}
const operationsTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai', hour12: false,
})
const reviewStageLabels = {
  all: '全部待办', unfiled: '未建复核记录', filed: '已有待处理记录', open: '待开始', in_review: '处理中',
}
const statuses: Record<string, string> = {
  not_started: '待开始', created: '待继续', in_progress: '进行中', completed: '已完成',
  abandoned: '已结束', invalid: '已失效', PUBLISHED: '已发布', CLOSED: '已关闭', REVOKED: '已撤回',
}
const progressLabels = { screening: '正在检查输入', model: '正在处理任务', checking_response: '正在核对回复' }
const followupLabels = { open: '待反馈或待补充', all: '全部状态', ...supportActionStates }
const arithmeticErrors: Record<string, string> = {
  unsupported_expression: '请检查算式，乘法需要写出乘号',
  division_by_zero: '除数为 0，无法计算',
  calculation_limit: '算式超出计算范围',
  non_integer_exponent: '乘方目前只支持整数指数',
  undefined_power: '0 的 0 次方未定义',
  invalid_root: '负数在实数范围内没有平方根',
  inexact_root: '目前只支持可写成分数的平方根',
}
const finishLabels = {
  failed: '处理遇到故障，你可以重试',
  interrupted: '本次运行已中断，可继续发送需求',
  step_limit: '本次运行已达到步骤上限，可继续补充需求',
}
const events = ref<WorkspaceEvent[]>([])
const taskStarts = computed(() => new Map(events.value.flatMap((event) =>
  event.type === 'start' ? [[event.run_id, event] as const] : [])))
const selectedCatRun = ref<string>()
const selectedCat = computed(() => selectedCatRun.value
  ? taskStarts.value.get(selectedCatRun.value)
  : undefined)
const replacedRuns = computed(() => new Set(events.value.flatMap((event) =>
  event.type === 'start' && event.replaces_run_id ? [event.replaces_run_id] : [])))
const inactivePreviewRuns = computed(() => new Set([
  ...replacedRuns.value,
  ...events.value.flatMap((event) => event.type === 'end' && event.status !== 'completed' ? [event.run_id] : []),
]))
const revisions = computed(() => new Set(events.value.flatMap((event) =>
  event.type === 'start' && event.replaces_run_id ? [event.run_id] : [])))
const timeline = computed(() => events.value.filter((event) => !['start', 'status', 'tool_started'].includes(event.type)
  && (event.type !== 'end' || (event.status in finishLabels && !replacedRuns.value.has(event.run_id)))))
const sending = ref(false)
const activeRun = ref<string>()
const stopping = ref(false)
const replacing = ref(false)
const scopeBlocked = ref(false)
const running = computed(() => sending.value || Boolean(activeRun.value))
const activeStart = computed(() => activeRun.value ? taskStarts.value.get(activeRun.value) : undefined)
const missingActiveAttachment = computed(() => activeStart.value?.requires_attachment
  && activeStart.value.cat_attachment_state !== 'available'
  && !(props.roster || props.catFile || props.tableSummary))
const revisionRunId = computed(() => !stopping.value && !replacing.value
  && !missingActiveAttachment.value && activeRun.value
  && events.value.some((event) => event.run_id === activeRun.value && event.type === 'user')
  ? activeRun.value : undefined)
const progress = ref('')
const message = ref('')
const consent = ref(false)
const consentOpen = ref(false)
const panel = ref<WorkflowPanel | RosterPanel>()
const rosterWorkbench = ref<{ busy: boolean }>()
const feedbackRef = ref<string>()
const feedbackTaskRef = ref<string>()
const prepareSupportPlan = ref(false)
const latestSupportPlanKey = ref<string>()
const reviewTaskRef = ref<string>()
const libraryFile = ref<File>()
const libraryImport = ref(false)
const libraryQuery = ref('')
const schoolLibrary = ref<{ search: (query: string) => Promise<void> }>()
const referral = ref<{ key: string; draft: TeacherReferral }>()
const supportCase = ref<{ key: string; caseRef: string; actionRef?: string }>()
const assessmentTask = ref('')
const assessmentId = ref('')
const assessmentChecking = ref(false)
const assessmentStarting = ref(false)
const assessmentComplete = ref(false)
const pendingClass = ref<{ class_ref: string; token: string; runId: string }>()
const submittedClasses = ref(new Set<string>())
const classBusy = ref(false)
const pendingPublication = ref<TaskPublicationPreview & { runId: string; catDraft?: CatDraft }>()
const publicationBusy = ref(false)
const publishedTokens = ref(new Set<string>())
const catReceipts = ref(new Map<string, CatDraft>())
const catScheduleReceipts = ref(new Set<string>())
const pendingCat = ref<{ draft: CatDraft; action: 'save' | 'approve' }>()
const catBusy = ref(false)
const lastText = ref('')
const lastSentRun = ref('')
const failedRun = computed(() => {
  const event = events.value.at(-1)
  return event?.type === 'end' && ['failed', 'interrupted'].includes(event.status) ? event.run_id : undefined
})
const failedStart = computed(() => failedRun.value ? taskStarts.value.get(failedRun.value) : undefined)
const retryNeedsAttachment = computed(() => failedStart.value?.requires_attachment
  && failedStart.value.cat_attachment_state !== 'available')
const retryRevisionId = computed(() => failedRun.value && (
  revisions.value.has(failedRun.value) || failedStart.value?.cat_attachment_state === 'available'
)
  ? failedRun.value : undefined)
const retryText = computed(() => {
  if (!failedRun.value || retryNeedsAttachment.value) return ''
  if (failedRun.value === lastSentRun.value) return lastText.value
  const user = events.value.findLast((event) => event.run_id === failedRun.value && event.type === 'user')
  return user?.type === 'user' ? user.text : ''
})
const viewport = ref<HTMLElement>()
let runRequest: AbortController | undefined
const historyRequest = new AbortController()
let pollTimer: number | undefined
let refreshSequence = 0
let historyVersion: string | undefined
let awaitingStart = false
let disposed = false
let consentDecision: ((accepted: boolean) => void) | undefined
let initialHistory: Promise<void> | undefined
let uploadedCat: { file: File; ref: string } | undefined

const audience = computed(() => props.role === 'psychological_specialist' ? 'specialist' : props.role)
const latestPanel = computed(() => panel.value && panel.value !== 'roster' && panel.value !== 'staff'
  ? panels[panel.value] : undefined)
watch(() => props.roster, (roster) => {
  if (roster?.kind === 'student_roster') openPanel('roster')
})
watch(() => props.catFile, (file) => {
  uploadedCat = undefined
  if (file) selectedCatRun.value = undefined
  if (file && /\.csv$/i.test(file.name)) panel.value = 'cat'
})

function selectCatSource(runId: string) {
  if (running.value || props.catFile || taskStarts.value.get(runId)?.cat_attachment_state !== 'available') return
  selectedCatRun.value = runId
  message.value = ''
}

function showProgress(event: WorkspaceEvent) {
  if (event.type === 'status') progress.value = progressLabels[event.status]
  if (event.type === 'tool_started') progress.value = event.label
}

function historyFailure(cause: unknown, fallback: string, scopeOnly = false) {
  if (disposed) return
  const code = cause instanceof RealApiError ? cause.code.toLowerCase() : ''
  if (code === 'workspace_scope_changed'
    || (!scopeOnly && ['auth_session_expired', 'auth_session_revoked', 'forbidden'].includes(code))) {
    refreshSequence++
    runRequest?.abort()
    scopeBlocked.value = true
    events.value = []
    selectedCatRun.value = undefined
    uploadedCat = undefined
    pendingClass.value = pendingPublication.value = pendingCat.value = undefined
    catReceipts.value.clear()
    catScheduleReceipts.value.clear()
    activeRun.value = undefined
    stopping.value = false
    lastText.value = lastSentRun.value = ''
    panel.value = undefined
    assessmentTask.value = assessmentId.value = ''
    message.value = code === 'workspace_scope_changed'
      ? '学校或角色已切换，请刷新工作区'
      : '工作区访问已变化，请重新登录或切换到当前角色'
    return
  }
  message.value = fallback
}

async function refresh(incremental = false) {
  const sequence = ++refreshSequence
  const previous = await loadWorkspaceConversation(
    historyRequest.signal, incremental ? historyVersion : undefined, props.scope,
  )
  if (disposed || sequence !== refreshSequence) return
  const { user_id, school_ref, role } = previous.scope
  if (JSON.stringify([user_id, school_ref, role === 'ADMIN' ? 'school_admin' : role.toLowerCase()]) !== props.scope) {
    throw new RealApiError('forbidden', '当前会话与工作区不一致')
  }
  scopeBlocked.value = false
  historyVersion = previous.revision
  if (previous.events) {
    events.value = previous.events
    if (!incremental) catReceipts.value.clear()
  }
  activeRun.value = previous.active_run_id ?? undefined
  if (!activeRun.value) {
    stopping.value = false
    return
  }
  const step = events.value.findLast((event) => event.run_id === activeRun.value
    && (event.type === 'status' || event.type === 'tool_started'))
  progress.value = '正在恢复任务进度'
  if (step) showProgress(step)
}

function scheduleProgressRead() {
  window.clearTimeout(pollTimer)
  if (disposed || !activeRun.value || sending.value) return
  pollTimer = window.setTimeout(async () => {
    try {
      await refresh(true)
      if (!disposed) message.value = ''
    } catch (cause) {
      historyFailure(cause, '连接暂时中断，恢复后会继续读取任务进度')
    } finally {
      scheduleProgressRead()
    }
  }, 1500)
}

watch([activeRun, sending], scheduleProgressRead)
watch(running, (value) => emit('busy', value))

onMounted(() => {
  initialHistory = refresh().catch((cause) => {
    historyFailure(cause, '暂时无法读取智能体会话')
  })
})
onUnmounted(() => {
  disposed = true
  window.clearTimeout(pollTimer)
  historyRequest.abort()
  runRequest?.abort()
  consentDecision?.(false)
})

function decideConsent(accepted: boolean) {
  consent.value = accepted
  consentOpen.value = false
  consentDecision?.(accepted)
  consentDecision = undefined
}

async function submit(text: string, replacesRunId?: string) {
  await initialHistory
  const canSubmit = () => {
    if (!replacesRunId) return !running.value
    return replacesRunId === revisionRunId.value || (!running.value && replacesRunId === retryRevisionId.value)
  }
  if (disposed || scopeBlocked.value || rosterWorkbench.value?.busy || consentOpen.value || !text.trim()) return false
  if (!canSubmit()) return false
  const file = props.catFile
  const source = !file && !replacesRunId ? selectedCat.value : undefined
  if (!file && !replacesRunId && selectedCatRun.value && source?.cat_attachment_state !== 'available') {
    message.value = '这份题库已过期或当前无法读取，请重新上传'
    selectedCatRun.value = undefined
    return false
  }
  const csv = Boolean(file && /\.csv$/i.test(file.name))
  if (csv && !props.catCsvConfirmed) return false
  if (!consent.value) {
    consentOpen.value = true
    if (!await new Promise<boolean>((resolve) => { consentDecision = resolve })) return false
  }
  if (disposed || scopeBlocked.value || props.catFile !== file || (csv && !props.catCsvConfirmed)) return false
  if (!canSubmit()) return false
  const request = new AbortController()
  if (replacesRunId) {
    replacing.value = true
    // The server stops the original task when it accepts the updated request.
    runRequest?.abort()
  }
  runRequest = request
  lastText.value = text
  lastSentRun.value = ''
  message.value = ''
  progress.value = replacesRunId ? '正在提交补充要求' : '正在连接'
  sending.value = true
  try {
    let catRef: string | undefined
    if (file) {
      progress.value = '正在上传合成题库'
      try {
        if (uploadedCat?.file !== file) {
          const submitted = await uploadWorkspaceCat(
            csv ? file.slice(0, file.size, 'text/csv') : file, request.signal, props.scope,
          )
          uploadedCat = { file, ref: submitted.ref }
        }
        catRef = uploadedCat.ref
      } catch (cause) {
        if (!disposed && !request.signal.aborted) {
          historyFailure(cause, cause instanceof RealApiError && cause.message !== '工作区请求暂时不可用'
            ? cause.message
            : '题库上传失败，请检查合成 GRM JSON 或 UTF-8 CSV 的格式和大小（最多 240 KiB），也可稍后重试', true)
        }
        return false
      }
    }
    const attachment = props.roster?.kind ?? (catRef ? 'cat_bank' : undefined)
    awaitingStart = true
    await sendWorkspaceTurn(text, attachment, (event) => {
      if (disposed || runRequest !== request || request.signal.aborted) return
      events.value.push(event)
      if (event.type === 'start') {
        awaitingStart = false
        replacing.value = false
        activeRun.value = lastSentRun.value = event.run_id
        if (stopping.value) void requestStop(event.run_id)
      }
      if (event.type === 'user') emit('accepted', text)
      if (event.type === 'end' && activeRun.value === event.run_id) {
        activeRun.value = undefined
        stopping.value = false
      }
      showProgress(event)
      if (event.type === 'tool_result' && event.view.kind === 'roster_import') openPanel('roster')
      if (event.type === 'tool_result' && event.view.kind === 'staff_roster_import') openPanel('staff')
      if (event.type === 'tool_result' && props.catFile && event.view.kind === 'workflow' && event.view.workflow === 'cat') panel.value = 'cat'
      void nextTick(() => { if (viewport.value) viewport.value.scrollTop = viewport.value.scrollHeight })
    }, request.signal, props.scope, catRef, props.tableSummary, replacesRunId, source?.run_id)
    if (replacesRunId) await refresh().catch((cause) => historyFailure(cause, '暂时无法核对更新后的任务记录'))
    return true
  } catch (cause) {
    if (!disposed && runRequest === request) {
      if (cause instanceof RealApiError && cause.code === 'WORKSPACE_SCOPE_CHANGED') {
        historyFailure(cause, '')
        return false
      }
      const changed = replacesRunId && cause instanceof RealApiError && cause.code.toLowerCase() === 'workflow_conflict'
      const catUnavailable = (file || source || (replacesRunId && taskStarts.value.get(replacesRunId)?.cat_attachment_state))
        && cause instanceof RealApiError && cause.code.toLowerCase() === 'resource_not_found'
      if (catUnavailable) {
        selectedCatRun.value = undefined
        uploadedCat = undefined
      }
      message.value = catUnavailable ? '这份题库已过期或当前无法读取，请重新上传'
        : changed ? '任务状态已变化，请核对后再次发送补充要求'
        : request.signal.aborted ? '已取消附件上传' : '连接中断，正在核对已提交的任务'
      await refresh().catch((cause) => historyFailure(cause, '连接中断，可刷新对话后继续'))
      if (!catUnavailable && !changed && !disposed && !activeRun.value && !failedRun.value && !scopeBlocked.value) message.value = '连接中断，可刷新对话后继续'
    }
    return false
  } finally {
    if (!disposed && runRequest === request) {
      awaitingStart = false
      replacing.value = false
      sending.value = false
    }
  }
}

async function reload() {
  message.value = ''
  try { await refresh() } catch (cause) { historyFailure(cause, '暂时无法读取智能体会话') }
}

async function reset() {
  try {
    await resetWorkspaceConversation(props.scope)
    events.value = []
    selectedCatRun.value = undefined
    message.value = ''
    lastText.value = ''
    lastSentRun.value = ''
  } catch (cause) {
    historyFailure(cause, '暂时无法清空会话，请稍后重试', true)
  }
}

async function selectAssessment(taskRef: string) {
  if (assessmentChecking.value || assessmentStarting.value || assessmentTask.value === taskRef) return
  assessmentId.value = ''
  assessmentComplete.value = false
  assessmentTask.value = taskRef
  message.value = ''
  if (!frontendApi.listStudentSchoolTaskHistory) return

  assessmentChecking.value = true
  try {
    const history = await frontendApi.listStudentSchoolTaskHistory()
    assessmentComplete.value = history.data.some((entry) => entry.task_ref === taskRef && entry.assessment_status === 'completed')
  } catch {
    // The original start endpoint still checks permission and current task status.
  } finally {
    assessmentChecking.value = false
  }
}

function openPanel(workflow?: WorkflowPanel | RosterPanel) {
  if (rosterWorkbench.value?.busy) return
  referral.value = undefined
  supportCase.value = undefined
  feedbackRef.value = undefined
  feedbackTaskRef.value = undefined
  prepareSupportPlan.value = false
  latestSupportPlanKey.value = undefined
  reviewTaskRef.value = undefined
  libraryFile.value = undefined
  libraryImport.value = false
  libraryQuery.value = ''
  panel.value = workflow
}

function openSchoolLibrary(file?: File) {
  if (props.role !== 'psychological_specialist') return
  openPanel('library')
  libraryFile.value = file
  libraryImport.value = Boolean(file)
}

function openFeedback(ref?: string) {
  openPanel('feedback')
  feedbackRef.value = ref
}

function openTaskFeedback() {
  openPanel('feedback')
  feedbackTaskRef.value = assessmentTask.value
}

function openSupportPlan(latestKey?: string) {
  openPanel('support')
  prepareSupportPlan.value = true
  latestSupportPlanKey.value = latestKey
}

function openReviewTask(taskRef: string) {
  openPanel('review')
  reviewTaskRef.value = taskRef
}

function openTeacherReferral(draft: TeacherReferral, key: string) {
  openPanel('support')
  referral.value = { draft, key }
}

function openSupportCase(caseRef: string, key: string, actionRef?: string) {
  openPanel('support')
  supportCase.value = { caseRef, key, actionRef }
}

async function startAssessment() {
  if (!assessmentTask.value || assessmentChecking.value || assessmentStarting.value || assessmentComplete.value || !frontendApi.startStudentSchoolTask) return
  assessmentStarting.value = true
  message.value = ''
  try {
    const result = await frontendApi.startStudentSchoolTask(assessmentTask.value)
    if (result.data.status === 'completed') assessmentComplete.value = true
    else assessmentId.value = result.data.assessment_id
  } catch {
    message.value = '无法打开该测评，可能已截止或已完成，请重新查询'
  } finally {
    assessmentStarting.value = false
  }
}

async function confirmClass() {
  const preview = pendingClass.value
  if (classBusy.value || !preview) return
  if (inactivePreviewRuns.value.has(preview.runId)) {
    pendingClass.value = undefined
    message.value = '此建班预览已失效，请重新生成'
    return
  }
  classBusy.value = true
  message.value = ''
  try {
    const receipt = await runWorkspaceAgent({ operation: 'confirm', token: preview.token }, undefined, props.scope)
    if (receipt.kind !== 'class_created') throw new Error()
    submittedClasses.value.add(preview.token)
    pendingClass.value = undefined
    emit('changed')
  } catch (cause) {
    if (cause instanceof RealApiError && cause.code.toLowerCase() === 'workflow_conflict') {
      await refresh().catch((cause) => historyFailure(cause, '暂时无法核对当前预览'))
    }
    if (!scopeBlocked.value) historyFailure(cause, '无法确认班级已创建，请重新查询班级或生成新预览', true)
    pendingClass.value = undefined
  } finally {
    classBusy.value = false
  }
}

async function publishTask() {
  const preview = pendingPublication.value
  if (!preview || publicationBusy.value) return
  if (inactivePreviewRuns.value.has(preview.runId)) {
    pendingPublication.value = undefined
    message.value = '此发布预览已失效，请重新生成'
    return
  }
  publicationBusy.value = true
  message.value = ''
  try {
    const receipt = await confirmWorkspacePublication(preview.token, props.scope)
    if (receipt.status !== 'PUBLISHED' || !receipt.task_ref) throw new Error()
    publishedTokens.value.add(preview.token)
    if (preview.catDraft) {
      const draft = preview.catDraft
      catReceipts.value.set(draft.draft_ref, { ...draft, state: 'PUBLISHED' })
    }
    pendingPublication.value = undefined
    emit('changed')
  } catch (cause) {
    if (cause instanceof RealApiError && cause.code.toLowerCase() === 'workflow_conflict') {
      await refresh().catch((cause) => historyFailure(cause, '暂时无法核对当前预览'))
    }
    if (!scopeBlocked.value) historyFailure(cause, '暂时无法核实发布结果，请查询学校任务后重新生成预览', true)
    pendingPublication.value = undefined
  } finally {
    publicationBusy.value = false
  }
}

async function handleCat(draft: CatDraft, action: 'save' | 'approve' | 'publish', runId: string) {
  if (catBusy.value) return
  if (action !== 'publish') {
    pendingCat.value = { draft, action }
    return
  }
  catBusy.value = true
  message.value = ''
  try {
    const preview = await previewWorkspaceCatHandoff(draft.draft_ref, runId, props.scope)
    pendingPublication.value = { ...preview, catDraft: draft, runId }
  } catch (cause) {
    historyFailure(cause, '无法准备发布。请核对班级、截止时间和方案批准状态', true)
  } finally {
    catBusy.value = false
  }
}

async function confirmCat() {
  const pending = pendingCat.value
  if (!pending || catBusy.value) return
  catBusy.value = true
  message.value = ''
  try {
    const receipt = await updateWorkspaceCat(pending.draft, pending.action, props.scope)
    catReceipts.value.set(receipt.draft_ref, receipt)
    pendingCat.value = undefined
  } catch (cause) {
    if (cause instanceof RealApiError && cause.code.toLowerCase() === 'workflow_conflict') {
      pendingCat.value = undefined
      await refresh().catch(() => undefined)
    }
    historyFailure(cause, '暂时无法确认操作结果。可重试或重新查询草案状态', true)
  } finally {
    catBusy.value = false
  }
}

function catScheduleStale(preview: CatSchedulePreview) {
  const receipt = catReceipts.value.get(preview.draft_ref)
  return preview.status === 'stale' || Boolean(receipt && (
    receipt.state !== 'SAVED' || (receipt.schedule_revision ?? 0) !== preview.schedule_revision
  ))
}

async function confirmCatSchedule(runId: string, previewRef: string) {
  if (catBusy.value || scopeBlocked.value || inactivePreviewRuns.value.has(runId)) return
  catBusy.value = true
  message.value = ''
  try {
    const receipt = await confirmWorkspaceCatSchedule(runId, previewRef, props.scope)
    catReceipts.value.set(receipt.draft_ref, receipt)
    catScheduleReceipts.value.add(previewRef)
  } catch (cause) {
    if (cause instanceof RealApiError && cause.code.toLowerCase() === 'workflow_conflict') {
      await refresh().catch(() => undefined)
    }
    historyFailure(cause, '暂时无法更新排期，请核对草案当前状态', true)
  } finally {
    catBusy.value = false
  }
}

function download(filename: string, content: string | Blob, type = 'text/markdown;charset=utf-8') {
  const blob = typeof content === 'string' ? new Blob([content], { type }) : content
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(href), 2000)
}

const wordExporting = ref(false)
async function downloadWord(filename: string, markdown: string) {
  if (wordExporting.value || scopeBlocked.value) return
  wordExporting.value = true
  message.value = ''
  try {
    const { workspaceWordDocument } = await import('@/services/workspace-word')
    const document = await workspaceWordDocument(markdown)
    if (!disposed && !scopeBlocked.value) download(filename.replace(/\.md$/i, '') + '.docx', document)
  } catch {
    if (!disposed) message.value = '暂时无法下载 Word 文档，可以重试或下载 Markdown'
  } finally {
    if (!disposed) wordExporting.value = false
  }
}

function downloadTable(summary: WorkspaceTableSummary) {
  const lines = ['列号,数据行数,数字个数,最小值,最大值,平均值,合计']
  for (const { column, count, min, max, mean, sum } of summary.columns) {
    lines.push([column, summary.rows, count, min, max, mean, sum].join(','))
  }
  download('表格统计.csv', '\uFEFF' + lines.join('\r\n'), 'text/csv;charset=utf-8')
}

async function requestStop(runId: string) {
  try {
    await cancelWorkspaceTurn(runId, historyRequest.signal, props.scope)
    if (!disposed && !sending.value) await refresh()
  } catch (cause) {
    if (!disposed) {
      stopping.value = false
      historyFailure(cause, '暂时无法确认任务是否停止，请稍后重试', true)
    }
  }
}

function cancel() {
  if (stopping.value || replacing.value) return
  if (activeRun.value) {
    stopping.value = true
    void requestStop(activeRun.value)
  } else if (awaitingStart) {
    stopping.value = true
  } else {
    runRequest?.abort()
  }
}
function openIndependentCat() { panel.value = 'cat' }
defineExpose({ submit, cancel, openIndependentCat, openSchoolLibrary, revisionRunId, replacing })
</script>

<template>
  <section v-if="timeline.length || running || message || assessmentTask || panel" class="agent-thread" aria-label="智能体会话">
    <div v-if="events.length" class="agent-thread__head">
      <strong>当前对话</strong>
      <div>
        <AppButton variant="quiet" :disabled="running" @click="reload"><RotateCcw :size="15" /> 刷新对话</AppButton>
        <AppButton variant="quiet" :disabled="running || Boolean(panel) || Boolean(assessmentId)" @click="reset">清空对话</AppButton>
      </div>
    </div>
    <div v-if="timeline.length" ref="viewport" class="agent-thread__timeline">
      <template v-for="(event, index) in timeline" :key="event.run_id + ':' + index">
        <div v-if="event.type === 'user'" class="agent-thread__user">
          <small v-if="revisions.has(event.run_id)">补充要求<br /></small>{{ event.text }}
          <div v-if="taskStarts.get(event.run_id)?.cat_attachment_state" class="agent-thread__inline">
            <AppButton v-if="taskStarts.get(event.run_id)?.cat_attachment_state === 'available'" variant="quiet" :disabled="running || Boolean(catFile)" :aria-pressed="selectedCatRun === event.run_id" @click="selectCatSource(event.run_id)">继续使用这份题库</AppButton>
            <small v-else>题库附件已过期</small>
          </div>
        </div>
        <div v-else-if="event.type === 'answer'" class="agent-thread__answer">
          <strong>PsyNova</strong>
          <WorkspaceAnswer :text="event.text" />
        </div>
        <AppCard v-else-if="event.type === 'tool_result'" class="agent-thread__card">
          <p class="agent-thread__receipt"><Check :size="17" />{{ event.label }}</p>
          <template v-if="event.view.kind === 'table_statistics'">
            <strong>表格统计 · {{ event.view.rows }} 行数据</strong>
            <div class="agent-thread__table">
              <table aria-label="所选列的统计结果">
                <thead><tr><th>列号</th><th>数字个数</th><th>最小值</th><th>最大值</th><th>平均值</th><th>合计</th></tr></thead>
                <tbody>
                  <tr v-for="column in event.view.columns" :key="column.column">
                    <th scope="row">第 {{ column.column }} 列</th><td>{{ column.count }}</td><td>{{ column.min }}</td><td>{{ column.max }}</td><td>{{ column.mean }}</td><td>{{ column.sum }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <AppButton variant="secondary" @click="downloadTable(event.view)">下载统计 CSV</AppButton>
          </template>
          <ul v-else-if="event.view.kind === 'arithmetic'" class="agent-thread__rows agent-thread__arithmetic" aria-label="算式计算结果">
            <li v-for="calculation in event.view.calculations" :key="calculation.index">
              <span v-if="'error' in calculation">第 {{ calculation.index }} 道 · {{ arithmeticErrors[calculation.error] || '无法计算这道算式' }}</span>
              <template v-else>
                <code>{{ calculation.expression }}</code>
                <strong>= {{ calculation.exact }}</strong>
                <small v-if="calculation.decimal">小数 {{ calculation.approximate_decimal ? '≈' : '=' }} {{ calculation.decimal }}</small>
              </template>
            </li>
          </ul>
          <template v-else-if="'rows' in event.view">
            <strong>{{ headings[event.view.kind] }} · {{ event.view.total }}{{ event.view.kind === 'school_student_counts' ? ' 名学生' : ' 项' }}</strong>
            <template v-if="event.view.kind === 'school_student_counts'">
              <small>全校 {{ event.view.class_count }} 个班级 · {{ event.view.active }} 个在用学生账号</small>
              <small v-if="event.view.roster_receipt">本次名单已处理 {{ event.view.roster_receipt.submitted }} 条 · 新增 {{ event.view.roster_receipt.created }} 个学生账号</small>
              <small v-if="event.view.roster_receipt?.unavailable_classes">本次导入涉及的 {{ event.view.roster_receipt.unavailable_classes }} 个班级当前无法读取</small>
              <small v-if="event.view.query && event.view.matched_classes != null && event.view.rows.length && (event.view.query.offset || event.view.matched_classes > event.view.rows.length)">显示第 {{ event.view.query.offset + 1 }} 至 {{ event.view.query.offset + event.view.rows.length }} 个班级，共 {{ event.view.matched_classes }} 个</small>
              <small v-if="event.view.query?.next_offset != null">可以继续询问“下一页”</small>
              <p v-if="event.view.query?.class_scope === 'latest_roster' && !event.view.matched_classes">本次导入没有可核对的新增班级成员</p>
            </template>
            <template v-if="event.view.kind === 'class_progress'">
              <small v-if="event.view.filters">
                {{ event.view.filters.class_label || '全部授权班级' }}
                <template v-if="event.view.filters.active_from || event.view.filters.active_through"> · 开放时段 {{ event.view.filters.active_from || '不限' }} 至 {{ event.view.filters.active_through || '不限' }}（北京时间）</template>
                <template v-if="event.view.filters.pending_only"> · 仍有未提交人次</template>
              </small>
              <small v-if="event.view.total > event.view.rows.length">显示其中 {{ event.view.rows.length }} 项</small>
              <p v-if="!event.view.total">这个范围内没有匹配的测评任务</p>
            </template>
            <ul v-if="event.view.rows.length" class="agent-thread__rows">
              <li v-for="(row, rowIndex) in event.view.rows" :key="row.ref">
                <span>{{ row.label || `测评任务 ${rowIndex + 1}` }}</span>
                <small v-if="event.view.kind === 'class_progress' && row.opens_at">{{ new Date(row.opens_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) }} 开放</small>
                <small v-if="row.due_at">{{ new Date(row.due_at).toLocaleString('zh-CN', event.view.kind === 'class_progress' ? { timeZone: 'Asia/Shanghai' } : undefined) }} 截止</small>
                <template v-if="typeof row.completed === 'number' && typeof row.total === 'number'">
                  <small>已完成 {{ row.completed }} / {{ row.total }}</small>
                  <progress v-if="row.total > 0" :value="row.completed" :max="row.total" :aria-label="`${row.label || '班级'}完成比例`" />
                </template>
                <small v-else-if="typeof row.import_created === 'number'">本次新增 {{ row.import_created }} 人 · 当前 {{ row.total }} 人</small>
                <small v-else-if="typeof row.total === 'number'">{{ row.total }} 人</small>
                <small v-else-if="row.status">{{ statuses[row.status] || row.status }}</small>
                <AppButton v-if="event.view.kind === 'student_tasks' && ['not_started', 'created', 'in_progress', 'completed'].includes(row.status || '')" variant="secondary" :disabled="assessmentChecking || assessmentStarting" @click="selectAssessment(row.ref)">{{ row.status === 'completed' ? '查看完成记录' : '打开测评' }}</AppButton>
              </li>
            </ul>
            <div v-if="event.view.artifact" class="agent-thread__inline">
              <AppButton variant="secondary" @click="download(event.view.artifact.filename, event.view.artifact.markdown)">下载班级统计简报</AppButton>
              <AppButton variant="secondary" :disabled="wordExporting" @click="downloadWord(event.view.artifact.filename, event.view.artifact.markdown)">下载班级统计 Word</AppButton>
            </div>
          </template>
          <template v-else-if="event.view.kind === 'roster_receipt_missing'">
            <strong>当前会话没有可核对的名单导入回执</strong>
            <AppButton variant="secondary" @click="openPanel('roster')">打开学生名单工作台</AppButton>
          </template>
          <template v-else-if="event.view.kind === 'teacher_progress_class_choice'">
            <strong>{{ event.view.reason === 'ambiguous' ? '有多个同名班级' : '在授权范围内未找到该班级' }}</strong>
            <p v-if="event.view.classes.length">请用完整班名或班级编号补充要查询的班级</p>
            <p v-else>当前没有可查询的授权班级</p>
            <small v-if="event.view.total > event.view.classes.length">显示 {{ event.view.classes.length }} 个班级</small>
            <ul v-if="event.view.classes.length" class="agent-thread__rows" aria-label="可查询班级">
              <li v-for="item in event.view.classes" :key="item.ref">
                <span>{{ item.label }}</span><small v-if="item.ref !== item.label">{{ item.ref }}</small>
              </li>
            </ul>
          </template>
          <AppButton v-else-if="event.view.kind === 'assessment_picker'" variant="secondary" :disabled="assessmentChecking || assessmentStarting" @click="selectAssessment(event.view.task_ref)">阅读说明并打开测评</AppButton>
          <template v-else-if="event.view.kind === 'feedback_index'">
            <strong>{{ event.view.total ? `已发布反馈 · ${event.view.total} 份` : '暂时没有已发布的反馈' }}</strong>
            <AppButton v-if="event.view.total" variant="secondary" @click="openFeedback()">在会话中查看反馈</AppButton>
          </template>
          <AppButton v-else-if="event.view.kind === 'feedback_picker'" variant="secondary" @click="openFeedback(event.view.feedback_ref)">在会话中阅读反馈</AppButton>
          <div v-else-if="event.view.kind === 'education_articles'" class="agent-thread__sources">
            <details v-for="article in articlesForTopics(event.view.topics)" :key="article.id">
              <summary>{{ article.title }}</summary>
              <p v-for="paragraph in article.paragraphs" :key="paragraph">{{ paragraph }}</p>
              <a :href="article.url" target="_blank" rel="noopener noreferrer">{{ article.source }}</a>
            </details>
          </div>
          <template v-else-if="event.view.kind === 'school_library_inventory'">
            <strong>本校资料库 · {{ event.view.total }} 份资料</strong>
            <small>{{ event.view.chunks }} 个可检索片段</small>
            <AppButton variant="secondary" @click="openSchoolLibrary()">查看本校资料库</AppButton>
          </template>
          <div v-else-if="event.view.kind === 'preview_class'" class="agent-thread__inline">
            <span>{{ event.view.class_ref }}</span>
            <AppButton v-if="submittedClasses.has(event.view.token)" variant="secondary" disabled>已创建</AppButton>
            <small v-else-if="inactivePreviewRuns.has(event.run_id)">建班预览已失效</small>
            <AppButton v-else variant="secondary" @click="pendingClass = { ...event.view, runId: event.run_id }">核对并确认</AppButton>
          </div>
          <div v-else-if="event.view.kind === 'preview_task'" class="agent-thread__inline">
            <span>{{ event.view.class_label }} · {{ event.view.enrolled }} 名学生</span>
            <AppButton v-if="publishedTokens.has(event.view.token)" variant="secondary" disabled>已发布</AppButton>
            <small v-else-if="inactivePreviewRuns.has(event.run_id)">发布预览已失效</small>
            <AppButton v-else variant="secondary" @click="pendingPublication = { ...event.view, runId: event.run_id }">核对发布计划</AppButton>
          </div>
          <div v-else-if="event.view.kind === 'cat_inspection'">
            <strong>题库结构验证通过</strong>
            <p>{{ event.view.item_count }} 道题 · {{ event.view.dimension_count }} 个维度 · {{ event.view.attachment_has_config ? '包含方案配置' : '可选学校合成工程模板' }}</p>
          </div>
          <WorkspaceCatDraft v-else-if="event.view.kind === 'cat_draft'" :draft="catReceipts.get(event.view.draft_ref) || event.view" :administrator="false" :busy="catBusy" @action="(draft, action) => handleCat(draft, action, event.run_id)" />
          <section v-else-if="event.view.kind === 'cat_schedule_preview'" class="agent-thread__cat-schedule" aria-label="CAT 排期修改">
            <strong>{{ event.view.plan_name }}</strong>
            <div>
              <strong>原排期</strong>
              <span>{{ event.view.before.class_designation }}</span>
              <small>开放 {{ operationsTime.format(new Date(event.view.before.opens_at)) }} · 截止 {{ operationsTime.format(new Date(event.view.before.due_at)) }}</small>
            </div>
            <div>
              <strong>拟更新排期</strong>
              <span>{{ event.view.proposed.class_designation }}</span>
              <small>开放 {{ operationsTime.format(new Date(event.view.proposed.opens_at)) }} · 截止 {{ operationsTime.format(new Date(event.view.proposed.due_at)) }}</small>
            </div>
            <small v-if="event.view.status === 'confirmed' || catScheduleReceipts.has(event.view.preview_ref)">已更新排期</small>
            <small v-else-if="inactivePreviewRuns.has(event.run_id) || catScheduleStale(event.view)">排期预览已失效，请重新核对草案</small>
            <AppButton v-else variant="secondary" :loading="catBusy" @click="confirmCatSchedule(event.run_id, event.view.preview_ref)">确认更新排期</AppButton>
          </section>
          <div v-else-if="event.view.kind === 'cat_drafts' || event.view.kind === 'cat_handoffs'">
            <p v-if="!event.view.drafts.length">当前没有可查看的 CAT 草案</p>
            <WorkspaceCatDraft v-for="draft in event.view.drafts" :key="draft.draft_ref" :draft="catReceipts.get(draft.draft_ref) || draft" :administrator="event.view.kind === 'cat_handoffs'" :busy="catBusy || (event.view.kind === 'cat_handoffs' && inactivePreviewRuns.has(event.run_id))" @action="(draft, action) => handleCat(draft, action, event.run_id)" />
          </div>
          <template v-else-if="event.view.kind === 'teacher_referral'">
            <strong>{{ supportCategories[event.view.category_code] }} · 支持转介草案</strong>
            <p>{{ event.view.observation }}</p>
            <AppButton variant="secondary" @click="openTeacherReferral(event.view, event.run_id + ':' + event.call_id)">核对转介草案</AppButton>
          </template>
          <section v-else-if="event.view.kind === 'teacher_referral_status'" class="agent-thread__sources" aria-label="最近提交的转介">
            <template v-if="event.view.referral">
              <strong>{{ supportCategories[event.view.referral.category_code] }} · {{ supportCaseStates[event.view.referral.status] }}</strong>
              <small>提交于 {{ operationsTime.format(new Date(event.view.referral.created_at)) }} · 更新于 {{ operationsTime.format(new Date(event.view.referral.updated_at)) }}</small>
              <AppButton variant="secondary" @click="openSupportCase(event.view.referral.case_ref, event.run_id + ':' + event.call_id)">查看这条转介及跟进</AppButton>
            </template>
            <p v-else>你当前没有可查看的本人提交转介</p>
          </section>
          <section v-else-if="event.view.kind === 'student_support_status'" class="agent-thread__sources" aria-label="最近提交的求助">
            <template v-if="event.view.request">
              <strong>{{ supportCategories[event.view.request.category_code] }} · {{ supportCaseStates[event.view.request.status] }}</strong>
              <small>提交于 {{ operationsTime.format(new Date(event.view.request.created_at)) }} · 更新于 {{ operationsTime.format(new Date(event.view.request.updated_at)) }}</small>
              <AppButton variant="secondary" @click="openSupportCase(event.view.request.case_ref, event.run_id + ':' + event.call_id)">查看这条求助及跟进</AppButton>
            </template>
            <p v-else>你当前没有可查看的本人提交求助</p>
          </section>
          <section v-else-if="event.view.kind === 'teacher_followups' || event.view.kind === 'student_followups'" class="agent-thread__sources" aria-label="交给我的跟进任务">
            <strong>{{ followupLabels[event.view.query.status] }} · {{ event.view.total }} 项</strong>
            <ul v-if="event.view.items.length" class="agent-thread__rows">
              <li v-for="(item, index) in event.view.items" :key="item.action_ref">
                <span>{{ supportActionStates[item.status] }}</span>
                <small v-if="item.due_at">截止 {{ operationsTime.format(new Date(item.due_at)) }}</small>
                <AppButton variant="secondary" :aria-label="'查看第 ' + (event.view.query.offset + index + 1) + ' 项跟进任务'"
                  @click="openSupportCase(item.case_ref, event.run_id + ':' + event.call_id + ':' + item.action_ref, item.action_ref)">
                  查看跟进任务
                </AppButton>
              </li>
            </ul>
            <p v-else>当前页没有符合条件的跟进任务</p>
            <small v-if="event.view.query.next_offset !== null">可以继续询问“下一页”</small>
          </section>
          <template v-else-if="event.view.kind === 'teacher_support_status' || event.view.kind === 'specialist_support_status' || event.view.kind === 'specialist_support_plan'">
            <strong>授权支持请求 · {{ event.view.total }} 项</strong>
            <small v-if="event.view.shown < event.view.total">以下统计最近 {{ event.view.shown }} 项</small>
            <ul v-if="event.view.shown" class="agent-thread__rows">
              <li v-for="(count, status) in event.view.counts" :key="status">{{ supportCaseStates[status] }} · {{ count }} 项</li>
            </ul>
            <AppButton v-if="event.view.kind === 'specialist_support_plan'" variant="secondary" @click="openSupportPlan()">打开支持计划草案</AppButton>
            <AppButton v-else variant="secondary" @click="openPanel('support')">查看支持记录</AppButton>
          </template>
          <template v-else-if="event.view.kind === 'latest_specialist_support_plan'">
            <strong>已受理且待制定计划 · {{ event.view.triaged_count }} 项</strong>
            <AppButton v-if="event.view.triaged_count" variant="secondary" @click="openSupportPlan(event.run_id + ':' + event.call_id)">打开最近受理的请求</AppButton>
            <AppButton v-else variant="secondary" @click="openSupportPlan()">查看支持请求</AppButton>
          </template>
          <template v-else-if="event.view.kind === 'professional_review_class_choice'">
            <strong>{{ event.view.reason === 'ambiguous' ? '有多个班级使用这个名称' : '当前指派中没有匹配的班级' }}</strong>
            <small v-if="event.view.classes.length">可在下一条消息里提供以下班级编号</small>
            <ul v-if="event.view.classes.length" class="agent-thread__rows">
              <li v-for="item in event.view.classes" :key="item.ref">
                <span>{{ item.label }}</span><small>{{ item.ref }}</small>
              </li>
            </ul>
            <small v-if="event.view.total > event.view.classes.length">显示 {{ event.view.classes.length }} 个班级，共 {{ event.view.total }} 个</small>
          </template>
          <template v-else-if="event.view.kind === 'professional_review_queue'">
            <section class="agent-thread__review-result" aria-label="专业复核待办">
              <strong>{{ event.view.class_label || '全部已指派班级' }} · {{ reviewStageLabels[event.view.query?.stage ?? 'all'] }}</strong>
              <small v-if="event.view.unfiled_count !== undefined && (!event.view.query || ['all', 'unfiled'].includes(event.view.query.stage))">{{ event.view.unfiled_count }} 份已完成测评尚未建立复核记录</small>
              <small v-if="!event.view.query || ['all', 'filed', 'open'].includes(event.view.query.stage)">{{ event.view.open_count }} 项待开始</small>
              <small v-if="!event.view.query || ['all', 'filed', 'in_review'].includes(event.view.query.stage)">{{ event.view.in_review_count }} 项处理中</small>
              <small v-if="event.view.tasks.length">显示第 {{ (event.view.query?.offset ?? 0) + 1 }} 至 {{ (event.view.query?.offset ?? 0) + event.view.tasks.length }} 项，共 {{ event.view.task_count }} 项测评任务</small>
              <small v-else>{{ event.view.task_count ? '当前页没有任务，可以从第一页重新查看' : '当前筛选没有待办' }}</small>
              <ul v-if="event.view.tasks.length" class="agent-thread__rows">
                <li v-for="task in event.view.tasks" :key="task.task_ref">
                  <span>{{ task.class_label }}</span>
                  <small v-if="task.published_at">发布于 {{ operationsTime.format(new Date(task.published_at)) }}</small>
                  <small v-if="task.unfiled_count">{{ task.unfiled_count }} 份已完成测评尚未建立复核记录</small>
                  <small v-if="task.open_count">{{ task.open_count }} 项待开始</small>
                  <small v-if="task.in_review_count">{{ task.in_review_count }} 项处理中</small>
                  <AppButton variant="secondary" @click="openReviewTask(task.task_ref)">查看该任务测评与复核</AppButton>
                </li>
              </ul>
              <small v-if="event.view.query?.next_offset != null">可以继续询问“下一页”</small>
              <AppButton variant="secondary" @click="openPanel('review')">查看所有已指派任务</AppButton>
            </section>
          </template>
          <AppButton v-else-if="event.view.kind === 'roster_import'" variant="secondary" @click="openPanel('roster')">打开名单预览</AppButton>
          <AppButton v-else-if="event.view.kind === 'staff_roster_import'" variant="secondary" @click="openPanel('staff')">打开教职工名单预览</AppButton>
          <template v-else-if="event.view.kind === 'staff_invitation_status'">
            <strong>本校教职工邀请</strong>
            <p>待接受 {{ event.view.issued }} · 已接受 {{ event.view.accepted }} · 已过期 {{ event.view.expired }} · 已撤销 {{ event.view.revoked }}</p>
          </template>
          <template v-else-if="event.view.kind === 'school_audit'">
            <strong>本校运营记录 · {{ event.view.query.category ? auditCategoryLabel[event.view.query.category] : '全部类别' }}</strong>
            <small>从第 {{ event.view.query.offset + 1 }} 条起 · 本页 {{ event.view.visible_count }} 条<span v-if="event.view.has_more"> · 后面还有记录</span></small>
            <ul v-if="event.view.items.length" class="agent-thread__rows" aria-label="本校运营记录">
              <li v-for="(row, index) in event.view.items" :key="index">
                <span>{{ auditActionLabel[row.action] }} · {{ auditResultLabel[row.result] }}</span>
                <time :datetime="row.created_at">{{ operationsTime.format(new Date(row.created_at)) }}</time>
                <small v-if="row.record_count !== null">{{ row.record_count }} 个账号</small>
              </li>
            </ul>
            <p v-else>这个范围内没有记录</p>
          </template>
          <template v-else-if="event.view.kind === 'system_health'">
            <strong>系统依赖状态</strong>
            <small>检查时间 <time :datetime="event.view.checked_at">{{ operationsTime.format(new Date(event.view.checked_at)) }}</time></small>
            <ul class="agent-thread__rows" aria-label="系统依赖状态">
              <li v-for="(status, key) in event.view.statuses" :key="key">
                <span>{{ dependencyNames[key] }}</span>
                <small>{{ dependencyStatusLabels[status] }}</small>
              </li>
            </ul>
            <AppButton variant="secondary" @click="openPanel('system')">查看系统详情</AppButton>
          </template>
          <AppButton v-else-if="event.view.kind === 'workflow'" variant="secondary" @click="openPanel(event.view.workflow)">打开{{ panelLabels[event.view.workflow] }}</AppButton>
          <template v-else-if="event.view.kind === 'markdown'">
            <small v-if="event.view.previous_filename">修订自 {{ event.view.previous_filename }}</small>
            <div class="agent-thread__inline">
              <AppButton variant="secondary" @click="download(event.view.filename, event.view.markdown)">下载 {{ event.view.filename }}</AppButton>
              <AppButton variant="secondary" :disabled="wordExporting" @click="downloadWord(event.view.filename, event.view.markdown)">下载 Word · {{ event.view.filename.replace(/\.md$/i, '') }}</AppButton>
            </div>
          </template>
          <p v-else-if="event.view.kind === 'workspace_document_read'">已读取 {{ event.view.filename }}</p>
          <template v-else-if="event.view.kind === 'workspace_document_index'">
            <ul v-if="event.view.filenames.length" class="agent-thread__rows" aria-label="本会话生成的文档">
              <li v-for="(filename, versionIndex) in event.view.filenames" :key="versionIndex">{{ filename }}</li>
            </ul>
            <p v-else>当前会话暂无可继续编辑的文档</p>
          </template>
        </AppCard>
        <p v-else-if="event.type === 'tool_failed'" class="agent-thread__problem">{{ event.label }}未完成 · {{ event.code }}</p>
        <AppStatusCallout v-else-if="event.type === 'safety'" tone="attention" :title="event.text || '本条消息或回复需要额外的安全检查'">
          <AppButton v-if="event.support" variant="secondary" @click="emit('support')">打开学生支持对话</AppButton>
        </AppStatusCallout>
        <p v-else-if="event.type === 'end' && event.status in finishLabels" class="agent-thread__problem">{{ event.code === 'dependency_timeout' ? '服务响应超时，可重试任务' : finishLabels[event.status as keyof typeof finishLabels] }}</p>
      </template>
    </div>
    <p v-if="running" role="status">{{ stopping ? '正在停止任务' : progress }}…</p>
    <p v-if="missingActiveAttachment">此任务使用了附件。需要重新添加附件时，可先取消任务</p>
    <div v-if="message" class="agent-thread__inline">
      <p class="agent-thread__problem" role="alert">{{ message }}</p>
    </div>
    <p v-if="retryNeedsAttachment && !running">重新添加附件后可继续任务</p>
    <AppButton v-if="retryText && !running" variant="quiet" @click="submit(retryText, retryRevisionId)">重试任务</AppButton>
    <div v-if="selectedCat" class="agent-thread__inline">
      <span role="status">已选用会话中上传的合成 CAT 题库</span>
      <AppButton variant="quiet" :disabled="running" @click="selectedCatRun = undefined">移除已上传题库</AppButton>
    </div>
    <AppCard v-if="assessmentTask" class="agent-thread__card">
      <header class="agent-thread__inline"><strong>心理测评</strong><AppButton variant="quiet" :disabled="assessmentChecking || assessmentStarting" @click="assessmentTask = ''; assessmentId = ''">{{ assessmentComplete ? '收起测评' : '暂时退出' }}</AppButton></header>
      <p v-if="assessmentChecking" role="status">正在核对测评进度</p>
      <template v-else-if="assessmentComplete">
        <AppStatusCallout tone="support" title="已保存测评作答" body="反馈将按学校发布流程出现在测评反馈中" />
        <AppButton variant="secondary" @click="openTaskFeedback">查看本次测评反馈</AppButton>
      </template>
      <template v-else-if="!assessmentId">
        <p>请按自己的实际情况选答，已提交的题目会保存。你可以暂时退出并稍后继续</p>
        <AppButton :loading="assessmentStarting" @click="startAssessment">我已阅读，开始或继续</AppButton>
      </template>
      <Assessment v-else :key="assessmentId" :embedded-assessment-id="assessmentId" @completed="assessmentComplete = true; emit('changed')" />
    </AppCard>
    <AppCard v-if="panel" class="agent-thread__card">
      <header class="agent-thread__inline"><strong>{{ panelLabels[panel] }}</strong><AppButton variant="quiet" :disabled="rosterWorkbench?.busy" @click="openPanel()">收起工作台</AppButton></header>
      <Roster v-if="panel === 'roster' || panel === 'staff'" :key="panel" ref="rosterWorkbench" :embedded-section="panel" :expected-scope="scope" :initial-roster-attachment="roster?.kind === (panel === 'staff' ? 'staff_roster' : 'student_roster') ? roster : undefined" />
      <component :is="panels.feedback" v-else-if="panel === 'feedback'" :key="feedbackTaskRef || feedbackRef || 'feedback'" embedded :initial-feedback-ref="feedbackRef" :initial-task-ref="feedbackTaskRef" @support="openPanel('support')" />
      <component :is="panels.review" v-else-if="panel === 'review'" :key="reviewTaskRef || 'review'" :initial-task-ref="reviewTaskRef" />
      <template v-else-if="panel === 'library'">
        <form class="agent-thread__inline" @submit.prevent="schoolLibrary?.search(libraryQuery)">
          <input v-model="libraryQuery" aria-label="检索本校资料" maxlength="160" placeholder="输入检索词" />
          <AppButton type="submit" variant="secondary" :disabled="!libraryQuery.trim()">检索</AppButton>
          <AppButton variant="quiet" @click="libraryImport = true">导入资料</AppButton>
        </form>
        <component :is="panels.library" ref="schoolLibrary" v-model:show-import="libraryImport" :show-results="true" :show-empty="true" :initial-file="libraryFile" />
      </template>
      <component :is="latestPanel" v-else-if="latestPanel" :key="panel === 'support' ? referral?.key || supportCase?.key || latestSupportPlanKey || panel : panel" v-bind="panel === 'support' ? { audience, initialReferral: referral?.draft, initialCaseRef: supportCase?.caseRef, initialActionRef: supportCase?.actionRef, preparePlan: prepareSupportPlan, openLatestPlan: Boolean(latestSupportPlanKey) } : panel === 'cat' ? { initialBankFile: catFile } : {}" />
    </AppCard>
  </section>
  <AppDialog :open="consentOpen" title="合成学校智能体" description="通过安全检查的消息会用于 DeepSeek 推理。请使用虚构内容，名单请作为文件添加" @update:open="(open) => { if (!open) decideConsent(false) }">
    <div class="agent-thread__inline"><AppButton variant="secondary" @click="decideConsent(false)">返回</AppButton><AppButton @click="decideConsent(true)">同意并发送</AppButton></div>
  </AppDialog>
  <AppDialog :open="Boolean(pendingClass)" title="确认创建班级" :description="pendingClass?.class_ref" @update:open="(open) => { if (!open && !classBusy) pendingClass = undefined }">
    <div class="agent-thread__inline"><AppButton variant="secondary" :disabled="classBusy" @click="pendingClass = undefined">返回</AppButton><AppButton :loading="classBusy" @click="confirmClass">确认创建</AppButton></div>
  </AppDialog>
  <AppDialog :open="Boolean(pendingPublication)" title="确认发布学校测评" @update:open="(open) => { if (!open && !publicationBusy) pendingPublication = undefined }">
    <template v-if="pendingPublication">
      <p>{{ pendingPublication.plan_label || '学校默认合成测评' }} · {{ pendingPublication.class_label }}</p>
      <p>开放 {{ new Date(pendingPublication.opens_at).toLocaleString('zh-CN') }}</p>
      <p>截止 {{ new Date(pendingPublication.due_at).toLocaleString('zh-CN') }}</p>
      <p>当前班级 {{ pendingPublication.enrolled }} 名学生</p>
    </template>
    <div class="agent-thread__inline"><AppButton variant="secondary" :disabled="publicationBusy" @click="pendingPublication = undefined">返回</AppButton><AppButton :loading="publicationBusy" @click="publishTask">确认发布</AppButton></div>
  </AppDialog>
  <AppDialog :open="Boolean(pendingCat)" :title="pendingCat?.action === 'approve' ? '批准合成施测并交接' : '确认保存 CAT 草案'" @update:open="(open) => { if (!open && !catBusy) pendingCat = undefined }">
    <p v-if="pendingCat">{{ pendingCat.draft.plan_name }} · {{ pendingCat.draft.class_designation }}</p>
    <p v-if="pendingCat">开放 {{ operationsTime.format(new Date(pendingCat.draft.opens_at)) }} · 截止 {{ operationsTime.format(new Date(pendingCat.draft.due_at)) }}（北京时间）</p>
    <p v-if="pendingCat?.action === 'approve'">本次批准限合成工程施测。班级和时间由学校管理员核对并发布</p>
    <p v-else>将保存题库和方案的首版。保存后可以审阅合成施测资格</p>
    <div class="agent-thread__inline"><AppButton variant="secondary" :disabled="catBusy" @click="pendingCat = undefined">返回</AppButton><AppButton :loading="catBusy" @click="confirmCat">{{ pendingCat?.action === 'approve' ? '确认批准并交接' : '确认保存' }}</AppButton></div>
  </AppDialog>
</template>

<style scoped>
.agent-thread__table { min-width: 0; overflow-x: auto; }
.agent-thread__table table { width: 100%; border-collapse: collapse; text-align: start; font-variant-numeric: tabular-nums; }
.agent-thread__table th, .agent-thread__table td { padding: 6px 8px; border-bottom: 1px solid var(--color-border); white-space: nowrap; }
.agent-thread { display: grid; gap: 12px; margin-bottom: 14px; min-width: 0; }
.agent-thread__head, .agent-thread__inline { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
.agent-thread__timeline { display: grid; gap: 10px; max-height: min(64vh, 720px); overflow: auto; padding: 2px; }
.agent-thread__user { justify-self: end; max-width: 90%; background: var(--color-info-wash); border-radius: var(--radius-card); padding: 10px 14px; white-space: pre-wrap; overflow-wrap: anywhere; }
.agent-thread__answer, .agent-thread__card { display: grid; gap: 8px; padding: 14px; min-width: 0; }
.agent-thread__receipt { display: flex; align-items: center; gap: 6px; color: var(--color-primary-active); }
.agent-thread__card > button { justify-self: start; }
.agent-thread__cat-schedule { display: grid; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.agent-thread__cat-schedule > div { display: grid; gap: 4px; }
.agent-thread__cat-schedule > button { justify-self: start; }
.agent-thread__review-result { display: grid; gap: 8px; min-width: 0; }
.agent-thread__review-result > button { justify-self: start; }
.agent-thread__rows { display: grid; gap: 4px; list-style: none; padding: 0; margin: 0; }
.agent-thread__rows li { display: flex; gap: 8px 14px; align-items: center; flex-wrap: wrap; border-top: 1px solid var(--color-border); padding-top: 7px; }
.agent-thread__rows li small { color: var(--color-text-secondary); }
.agent-thread__arithmetic li > * { min-width: 0; overflow-wrap: anywhere; }
.agent-thread__sources { display: grid; gap: 8px; overflow-wrap: anywhere; }
.agent-thread__sources summary { font-weight: 600; cursor: pointer; }
.agent-thread__sources p { margin: 7px 0; }
.agent-thread__sources a { color: var(--color-primary-active); text-decoration: underline; }
.agent-thread__problem { color: var(--color-text-secondary); }
</style>
