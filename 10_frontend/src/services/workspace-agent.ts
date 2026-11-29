/* global AbortSignal, Blob, TextDecoder */

import { realApiProvider } from './real-api'
import type { SchoolOperationsAuditCategory, SchoolOperationsAuditEvent } from '@/api/client'
import type { RosterKind } from './school-roster-file'
import type { WorkspaceTableSummary } from './workspace-table'
import type { ActionStatus, CaseStatus, TeacherReferral } from './school-support'

export type EducationTopic = 'weekly_plan' | 'small_steps' | 'study_stress'

export const educationTopics: Record<EducationTopic, string> = {
  weekly_plan: '帮我制定复习计划',
  small_steps: '怎样把学习目标拆成小步骤？',
  study_stress: '学习压力大时该怎么办？',
}

export interface WorkspaceAgentRow {
  ref: string
  label: string | null
  status: string | null
  due_at: string | null
  opens_at?: string
  completed: number | null
  total: number | null
  import_created?: number
}

export interface WorkspaceAgentResult {
  schema_version: 'workspace_agent.v1'
  kind: 'student_tasks' | 'class_progress' | 'review_tasks' | 'school_tasks'
    | 'preview_class' | 'class_created' | 'education_topic' | 'unknown'
  rows: WorkspaceAgentRow[]
  total: number
  class_ref: string | null
  token: string | null
  topic: EducationTopic | null
}

export async function runWorkspaceAgent(
  request: { operation: 'snapshot' } | { operation: 'run'; text: string } | { operation: 'confirm'; token: string },
  signal?: AbortSignal,
  expectedScope?: string,
) {
  return (await realApiProvider.requestWorkspaceAgent<WorkspaceAgentResult>(request, signal, expectedScope)).data
}

export type WorkflowPanel = 'review' | 'cat' | 'resources' | 'library' | 'support' | 'knowledge' | 'feedback' | 'publish' | 'system'
export type WorkspaceAttachment = RosterKind | 'cat_bank'
export type TaskPublicationPreview = {
  kind: 'preview_task'
  class_ref: string
  class_label: string
  opens_at: string
  due_at: string
  enrolled: number
  token: string
  plan_label?: string | null
}
export type CatDraft = {
  kind: 'cat_draft'
  draft_ref: string
  state: 'PREVIEW' | 'SAVED' | 'APPROVED' | 'PUBLISHED'
  schedule_revision?: number
  plan_name: string
  class_designation: string
  opens_at: string
  due_at: string
  configuration: 'attachment' | 'school_template'
  item_count: number
  min_items: number
  max_items: number
}
type CatSchedule = Pick<CatDraft, 'class_designation' | 'opens_at' | 'due_at'>
export type CatSchedulePreview = {
  kind: 'cat_schedule_preview'
  preview_ref: string
  draft_ref: string
  plan_name: string
  schedule_revision: number
  before: CatSchedule
  proposed: CatSchedule
  status?: 'pending' | 'confirmed' | 'stale'
}
type SupportCaseStatus = {
  case_ref: string
  category_code: TeacherReferral['category_code']
  status: CaseStatus
  created_at: string
  updated_at: string
}

export type WorkspaceAgentView =
  | {
      kind: 'student_tasks' | 'class_progress' | 'review_tasks' | 'school_tasks' | 'school_student_counts'
      rows: WorkspaceAgentRow[]
      total: number
      class_count?: number
      active?: number
      matched_classes?: number
      query?: { class_scope: 'all' | 'latest_roster'; offset: number; limit: number; next_offset: number | null }
      roster_receipt?: { batches: number; submitted: number; created: number; unavailable_classes: number }
      artifact?: { filename: string; markdown: string }
      filters?: { class_label: string | null; active_from: string | null; active_through: string | null; pending_only: boolean }
    }
  | { kind: 'teacher_progress_class_choice'; reason: 'ambiguous' | 'unavailable'; total: number; classes: { ref: string; label: string }[] }
  | { kind: 'roster_receipt_missing' }
  | { kind: 'assessment_picker'; task_ref: string; due_at: string | null }
  | { kind: 'feedback_index'; total: number }
  | { kind: 'feedback_picker'; feedback_ref: string }
  | { kind: 'education_articles'; topics: string[] }
  | { kind: 'school_library_inventory'; total: number; chunks: number }
  | ({ kind: 'table_statistics' } & WorkspaceTableSummary)
  | {
    kind: 'arithmetic'
    calculations: (
      | { index: number; expression: string; exact: string; decimal?: string; approximate_decimal?: boolean }
      | { index: number; error: string }
    )[]
  }
  | { kind: 'preview_class'; class_ref: string; token: string }
  | TaskPublicationPreview
  | CatDraft
  | CatSchedulePreview
  | { kind: 'cat_inspection'; item_count: number; dimension_count: number; attachment_has_config: boolean }
  | { kind: 'cat_drafts' | 'cat_handoffs'; drafts: CatDraft[] }
  | ({ kind: 'teacher_referral' } & TeacherReferral)
  | { kind: 'teacher_referral_status'; referral: SupportCaseStatus | null }
  | { kind: 'student_support_status'; request: SupportCaseStatus | null }
  | {
    kind: 'teacher_followups' | 'student_followups'
    items: { action_ref: string; case_ref: string; status: ActionStatus; due_at: string | null }[]
    total: number
    query: { status: 'open' | 'all' | ActionStatus; offset: number; limit: number; next_offset: number | null }
  }
  | { kind: 'teacher_support_status' | 'specialist_support_status' | 'specialist_support_plan'; total: number; shown: number; counts: Partial<Record<CaseStatus, number>> }
  | { kind: 'latest_specialist_support_plan'; triaged_count: number }
  | {
    kind: 'professional_review_class_choice'
    reason: 'ambiguous' | 'unavailable'
    classes: { label: string; ref: string }[]
    total: number
  }
  | {
    kind: 'professional_review_queue'
    task_count: number
    unfiled_count?: number
    open_count: number
    in_review_count: number
    class_label?: string | null
    query?: {
      stage: 'all' | 'unfiled' | 'filed' | 'open' | 'in_review'
      offset: number
      limit: number
      next_offset: number | null
    }
    tasks: {
      task_ref: string
      class_label: string
      published_at?: string
      unfiled_count?: number
      open_count: number
      in_review_count: number
    }[]
  }
  | { kind: 'roster_import' }
  | { kind: 'staff_roster_import' }
  | { kind: 'staff_invitation_status'; issued: number; accepted: number; expired: number; revoked: number }
  | { kind: 'school_audit'; items: Omit<SchoolOperationsAuditEvent, 'event_ref'>[]; query: { offset: number; limit: number; category: SchoolOperationsAuditCategory | null }; visible_count: number; has_more: boolean }
  | { kind: 'system_health'; statuses: Record<string, string>; checked_at: string }
  | { kind: 'workflow'; workflow: WorkflowPanel }
  | { kind: 'markdown'; filename: string; markdown: string; document_ref?: string; revision_of?: string; previous_filename?: string }
  | { kind: 'workspace_document_read'; filename: string }
  | { kind: 'workspace_document_index'; filenames: string[] }

export type WorkspaceEvent = { run_id: string } & (
  | { type: 'start'; trace_id: string; requires_attachment?: boolean; replaces_run_id?: string; cat_attachment_state?: 'available' | 'expired'; cat_source_run_id?: string }
  | { type: 'status'; status: 'screening' | 'model' | 'checking_response' }
  | { type: 'user' | 'answer'; text: string }
  | { type: 'tool_started'; label: string; call_id: string }
  | { type: 'tool_result'; label: string; call_id: string; view: WorkspaceAgentView }
  | { type: 'tool_failed'; label: string; call_id: string; code: string }
  | { type: 'safety'; text?: string; support: boolean }
  | { type: 'end'; status: 'completed' | 'blocked' | 'failed' | 'interrupted' | 'step_limit'; code?: string }
)

export async function loadWorkspaceConversation(signal: AbortSignal, version: string | undefined, expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation('history', undefined, signal, {
    historyVersion: version, expectedScope,
  })
  return (await response.json()).data as {
    events: WorkspaceEvent[] | null
    active_run_id: string | null
    revision: string
    scope: { user_id: string; school_ref: string; role: string }
  }
}

export async function cancelWorkspaceTurn(runId: string, signal: AbortSignal, expectedScope: string) {
  await realApiProvider.requestWorkspaceConversation('cancel', { run_id: runId }, signal, { expectedScope })
}

export async function resetWorkspaceConversation(expectedScope: string) {
  await realApiProvider.requestWorkspaceConversation('reset', undefined, undefined, { expectedScope })
}

export async function confirmWorkspacePublication(token: string, expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation('confirm-publication', { token }, undefined, { expectedScope })
  return (await response.json()).data as { task_ref: string; status: string }
}

export async function uploadWorkspaceCat(file: Blob, signal: AbortSignal, expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation('cat-attachment', file, signal, { expectedScope })
  return (await response.json()).data as { ref: string }
}

export async function previewWorkspaceDocument(file: Blob, kind: 'pdf' | 'docx' | 'pptx', signal: AbortSignal, expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation(`document-preview/${kind}`, file, signal, { expectedScope })
  return (await response.json()).data as { text: string; characters: number }
}

export async function previewWorkspaceFormula(image: Blob, signal: AbortSignal, expectedScope: string): Promise<string> {
  const response = await realApiProvider.requestWorkspaceConversation('formula-preview', image, signal, { expectedScope })
  const data = (await response.json()).data
  if (typeof data?.text !== 'string' || !data.text.trim() || data.text.length > 700) throw new Error('公式识别结果无法读取')
  return data.text
}

export async function findWorkspaceTaskFeedback(taskRef: string): Promise<string | undefined> {
  const response = await realApiProvider.requestWorkspaceConversation(`task-feedback/${encodeURIComponent(taskRef)}`)
  const reference = (await response.json()).data?.feedback_ref
  if (reference === null) return undefined
  if (typeof reference !== 'string' || !/^FEED_[A-Za-z0-9][A-Za-z0-9_.-]{0,122}$/.test(reference)) {
    throw new Error('暂时无法核对本次测评的反馈')
  }
  return reference
}

export type FeedbackGuide = {
  status: 'matched' | 'unmatched' | 'needs_support'
  excerpts: { source: 'feedback' | 'next_steps'; text: string }[]
}

export type FeedbackMeasurement = {
  status: 'engineering' | 'unscored' | 'not_displayable'
  completed_at: string
  answered_count: number
  item_bank_version: string
  dimensions: { label: string; estimate: number | null; standard_error: number | null }[]
}

export async function readWorkspaceFeedbackMeasurement(
  feedbackRef: string, signal: AbortSignal,
): Promise<FeedbackMeasurement> {
  if (!/^FEED_[A-Za-z0-9][A-Za-z0-9_.-]{0,122}$/.test(feedbackRef)) throw new Error('反馈编号不可用')
  const response = await realApiProvider.requestWorkspaceConversation(
    `feedback-measurement/${feedbackRef}`, undefined, signal,
  )
  const data = (await response.json()).data as FeedbackMeasurement
  if (!data || !['engineering', 'unscored', 'not_displayable'].includes(data.status)
    || typeof data.completed_at !== 'string' || !Number.isFinite(Date.parse(data.completed_at))
    || !Number.isSafeInteger(data.answered_count) || data.answered_count < 0
    || typeof data.item_bank_version !== 'string' || !Array.isArray(data.dimensions)
    || (data.status !== 'engineering' && data.dimensions.length > 0)
    || data.dimensions.some((item) => !item || typeof item.label !== 'string'
      || (item.estimate !== null && !Number.isFinite(item.estimate))
      || (item.standard_error !== null
        && (item.estimate === null || !Number.isFinite(item.standard_error) || item.standard_error < 0)))) {
    throw new Error('测量记录返回格式无效')
  }
  return data
}

export async function readWorkspaceFeedbackGuide(
  feedbackRef: string, revision: number, question: string, signal: AbortSignal,
): Promise<FeedbackGuide> {
  if (!/^FEED_[A-Za-z0-9][A-Za-z0-9_.-]{0,122}$/.test(feedbackRef)) throw new Error('反馈编号不可用')
  const response = await realApiProvider.requestWorkspaceConversation(
    `feedback-guide/${feedbackRef}`, { content_revision: revision, question }, signal,
  )
  const data = (await response.json()).data as FeedbackGuide
  if (!data || !['matched', 'unmatched', 'needs_support'].includes(data.status)
    || !Array.isArray(data.excerpts) || data.excerpts.length > 2
    || (data.status === 'matched') !== Boolean(data.excerpts.length)
    || data.excerpts.some((item) => !item || !['feedback', 'next_steps'].includes(item.source)
      || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 480)) {
    throw new Error('校内导读返回格式无效')
  }
  return data
}

export async function updateWorkspaceCat(draft: CatDraft, action: 'save' | 'approve', expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation(
    action === 'save' ? 'save-cat-draft' : 'approve-cat-draft',
    { draft_ref: draft.draft_ref, schedule_revision: draft.schedule_revision ?? 0 }, undefined, { expectedScope },
  )
  return (await response.json()).data as CatDraft
}

export async function confirmWorkspaceCatSchedule(runId: string, previewRef: string, expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation(
    'confirm-cat-schedule', { run_id: runId, preview_ref: previewRef }, undefined, { expectedScope },
  )
  return (await response.json()).data as CatDraft
}

export async function previewWorkspaceCatHandoff(ref: string, runId: string, expectedScope: string) {
  const response = await realApiProvider.requestWorkspaceConversation(
    'preview-cat-handoff', { handoff_ref: ref, run_id: runId }, undefined, { expectedScope },
  )
  return (await response.json()).data as TaskPublicationPreview
}

export async function sendWorkspaceTurn(
  text: string,
  attachment: WorkspaceAttachment | undefined,
  onEvent: (event: WorkspaceEvent) => void,
  signal: AbortSignal,
  expectedScope: string,
  catAttachmentRef?: string,
  tableSummary?: WorkspaceTableSummary,
  replacesRunId?: string,
  catSourceRunId?: string,
) {
  const response = await realApiProvider.requestWorkspaceConversation('turn', {
    text, synthetic_only: true, ...(attachment ? { attachment } : {}),
    ...(catAttachmentRef ? { cat_attachment_ref: catAttachmentRef } : {}),
    ...(tableSummary ? { table_summary: tableSummary } : {}),
    ...(replacesRunId ? { replaces_run_id: replacesRunId } : {}),
    ...(catSourceRunId ? { cat_source_run_id: catSourceRunId } : {}),
  }, signal, { expectedScope })
  if (!response.body) throw new Error('连接未返回会话数据')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let ended = false
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        const event = JSON.parse(line) as WorkspaceEvent
        onEvent(event)
        if (event.type === 'end') ended = true
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (!ended) throw new Error('连接中断，可重新读取会话后继续')
}
