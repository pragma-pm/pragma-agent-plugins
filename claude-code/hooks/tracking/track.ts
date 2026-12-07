// Following the Pragma calls the agent makes: which items it touched and their titles, the pin
// (a transition to in_progress), the closes, the time entries. Each call may leave a line for
// the model to read after the tool's result.

import type { Mapping, TrackingState } from '../../types'
import {
  ACTIVITY_TYPES, CLOSING_CATEGORIES, NEED_TYPES, actOn, countedFrom, countingStart, describePin, entryById, isClosed, isRecord,
  latestEntryOf, manageableType, projectTitle, recordAssignment, recordOf, titleOf,
} from './state'
import { itemUrl, markdownLink, projectUrl } from './texts'
import { hm } from './time'

export const TOOL_PREFIX = 'mcp__pragma__'

/** A field of a tool's arguments or answer, as a string; null when absent or not one. */
export function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' ? value : null
}

function numberField(record: Record<string, unknown> | null, key: string): number | null {
  const value = record?.[key]
  return typeof value === 'number' ? value : typeof value === 'string' && value !== '' && !Number.isNaN(Number(value)) ? Number(value) : null
}

function recordField(record: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  const value = record?.[key]
  return isRecord(value) ? value : null
}

function listField(record: Record<string, unknown> | null, key: string): unknown[] {
  const value = record?.[key]
  return Array.isArray(value) ? value : []
}

/** The JSON a tool answered, as the model reads it; null when it is not JSON. */
export function parseAnswer(text: string | undefined): unknown {
  if (text === undefined) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * The project names in a Pragma answer: `list_projects` answers rows of `{ id, title }`,
 * `get_project` one `{ metadata: { id }, body: { title } }`. `askedId` is the id the call named.
 */
export function rememberProject(state: TrackingState, data: unknown, askedId: string | null = null): void {
  if (Array.isArray(data)) {
    for (const item of data) rememberProject(state, item)
    return
  }
  if (!isRecord(data)) return
  const id = stringField(data, 'id') ?? stringField(recordField(data, 'metadata'), 'id') ?? askedId
  const title = stringField(data, 'title') ?? stringField(recordField(data, 'body'), 'title')
  if (id !== null && id.startsWith('project__') && title !== null) state.projects[id] = title
}

function rememberCategories(state: TrackingState, data: Record<string, unknown>): void {
  for (const transition of listField(data, 'transitions')) {
    if (!isRecord(transition)) continue
    const toStateId = stringField(transition, 'toStateId')
    const category = stringField(transition, 'toCategory')
    if (toStateId !== null && category !== null) state.stateCategories[toStateId] = category
  }
  for (const workflowState of listField(data, 'states')) {
    if (!isRecord(workflowState)) continue
    const id = stringField(workflowState, 'id')
    const category = stringField(workflowState, 'category')
    if (id !== null && category !== null) state.stateCategories[id] = category
  }
  const currentStateId = stringField(data, 'currentStateId')
  const currentCategory = stringField(data, 'currentCategory')
  if (currentStateId !== null && currentCategory !== null) state.stateCategories[currentStateId] = currentCategory
}

/** Whether `source --has_response--> target` is a need answered by a task or a meeting. */
function answersNeed(source: string, target: string): boolean {
  const sourceType = manageableType(source)
  const targetType = manageableType(target)
  return sourceType !== null && NEED_TYPES.has(sourceType) && targetType !== null && ACTIVITY_TYPES.has(targetType)
}

/**
 * A link the agent made, alone or in bulk: the session acted on both its ends. A need answered by
 * a task or a meeting is that task's need, and the need last seen.
 */
function rememberLink(state: TrackingState, link: Record<string, unknown> | null, now: number): void {
  const source = stringField(link, 'from') ?? ''
  const target = stringField(link, 'to') ?? ''
  for (const id of [source, target]) if (id !== '') actOn(state, id, now)
  if (stringField(link, 'type') !== 'has_response' || !answersNeed(source, target)) return
  state.needOf[target] = source
  state.lastNeedSeen = source
  // The pinned task linked after its pin: its need joins the pin, counted from the task's start.
  if (state.task?.id === target && state.need?.id !== source) state.need = { id: source, pinnedAt: now, countedFrom: countedFrom(state.task) ?? now }
}

/** The calls that change an item, by the argument naming it: the session acted on that item. */
const ITEM_CHANGES: Readonly<Record<string, string>> = {
  update_manageable: 'id',
  move_manageable: 'manageableId',
  add_comment: 'manageableId',
  attach_tag_to_manageable: 'manageableId',
}

/**
 * A task or a meeting read: the need its own links say it answers, with that need's title, unless
 * the session already knows its need. Without it, a task linked before the session (or in bulk)
 * would be pinned under the need seen last.
 */
function rememberOwnNeed(state: TrackingState, id: string, links: Record<string, unknown> | null): void {
  if (state.needOf[id] !== undefined) return
  for (const [other, link] of Object.entries(links ?? {})) {
    if (!isRecord(link) || link['type'] !== 'has_response' || link['reversed'] !== true || !answersNeed(other, id)) continue
    state.needOf[id] = other
    const title = stringField(link, 'title')
    if (title !== null && state.titles[other] === undefined) state.titles[other] = title
    return
  }
}

/**
 * The need a task pinned now answers: the one its links name, as the session saw them. A task
 * the session created, or read with its links, and saw no need link on stands alone: work with no
 * need, never the need read last, which may be a candidate weighed and left. Only a task the
 * session knows nothing of falls back on the need seen last: the agent found the task there.
 */
function pinnedNeed(state: TrackingState, taskId: string): string | null {
  const linked = state.needOf[taskId]
  if (linked !== undefined) return linked
  const linksKnown = state.types[taskId] !== undefined || state.tasks[taskId]?.linksRead === true
  return linksKnown ? null : state.lastNeedSeen
}

/** A transition of a task or a need: a pin, a close, or neither. The line for the model, if any. */
export function trackTransition(state: TrackingState, mapping: Mapping | null, manageableId: string, toStateId: string, now: number): string | null {
  const category = state.stateCategories[toStateId]
  const type = manageableType(manageableId)
  if (category === 'in_progress' && type !== null && ACTIVITY_TYPES.has(type)) {
    const previous = state.task
    const start = previous?.id === manageableId ? (countedFrom(previous) ?? now) : countingStart(state, now)
    state.task = { id: manageableId, pinnedAt: now, countedFrom: start }
    const record = recordOf(state, manageableId, now)
    record.pinnedAt = now
    record.countedFrom = start
    record.status = 'open'
    const needId = pinnedNeed(state, manageableId)
    // A task with no need leaves the previous task's need: the pin is the task alone.
    if (needId === null) state.need = null
    else if (state.need?.id !== needId) state.need = { id: needId, pinnedAt: now, countedFrom: start }
    // The project is the need's, else the task's own.
    const projectOwner = needId ?? manageableId
    const projectId = state.projectOf[projectOwner]
    const project = projectTitle(state, mapping, projectOwner)
    const needPart = needId === null ? '' : ` — ${markdownLink(titleOf(state, needId), itemUrl(needId))}`
    const projectPart = project !== '' && projectId !== undefined ? ` (${markdownLink(project, projectUrl(projectId))})` : ''
    return (
      `Pinned ${describePin(state, mapping) ?? ''}. Tell the user in one line, markdown links kept (the footer turns them into badges): ` +
      `"Pinned: ${markdownLink(titleOf(state, manageableId), itemUrl(manageableId))}${needPart}${projectPart}".`
    )
  }
  if (category !== undefined && CLOSING_CATEGORIES.has(category) && type !== null && ACTIVITY_TYPES.has(type)) {
    const record = recordOf(state, manageableId, now)
    record.closedAt = now
    record.status = 'closed'
    if (state.task?.id === manageableId) state.task = null
    return needFollowUp(state, manageableId)
  }
  if (category !== undefined && CLOSING_CATEGORIES.has(category) && type !== null && NEED_TYPES.has(type)) {
    const record = recordOf(state, manageableId, now)
    record.closedAt = now
    record.status = 'closed'
    if (state.need?.id === manageableId && state.task === null) state.need = null
    return null
  }
  // Any other move of an item the session has seen: a cancel closes it; back to todo, reopened, it is open.
  const seen = state.tasks[manageableId]
  if (category !== undefined && !CLOSING_CATEGORIES.has(category) && seen !== undefined) seen.status = category === 'cancelled' ? 'closed' : 'open'
  return null
}

/** A task closed: the need it answers may be complete. The agent offers, the user decides. */
export function needFollowUp(state: TrackingState, taskId: string): string | null {
  const needId = state.needOf[taskId]
  if (needId === undefined || isClosed(state.tasks[needId])) return null
  const others = Object.entries(state.needOf)
    .filter(([other, need]) => need === needId && other !== taskId && state.tasks[other]?.archivedAt === undefined)
    .map(([other]) => other)
  const stillOpen = others.filter(other => !isClosed(state.tasks[other])).map(other => titleOf(state, other))
  const seen =
    stillOpen.length > 0
      ? `${stillOpen.length} other task${stillOpen.length > 1 ? 's' : ''} of it seen this session still open: ${stillOpen.map(title => `«${title}»`).join(', ')}`
      : others.length > 0
        ? 'every other task of it seen this session is closed'
        : 'no other task of it seen this session'
  const kind = manageableType(needId) ?? 'need'
  const article = 'aeiou'.includes(kind.charAt(0)) ? 'an' : 'a'
  return (
    `Task «${titleOf(state, taskId)}» closed. The ${kind} it answers, «${titleOf(state, needId)}», may be complete (${seen}; its tasks ` +
    `outside this session: \`graph_get_neighbors\` on it). Offer to move it: \`available_transitions\` on the ${kind}, then ask the user ` +
    'with the AskUserQuestion tool, never in plain text: one option per allowed transition (Done, In review, …) plus «Leave it as is». ' +
    `Apply the answer with \`transition_manageable\`; the user decides, you never close ${article} ${kind} on your own. Time owed ` +
    'to the task later needs no reopen: add_time_entry on it as it is.'
  )
}

/**
 * One Pragma call answered without error: what the session learns from it, and the line the
 * model reads after the tool's result, if any. `fields` are the call's arguments, `data` the
 * answer parsed from its text.
 */
export function track(state: TrackingState, mapping: Mapping | null, tool: string, fields: Record<string, unknown>, data: unknown, now: number): string | null {
  const name = tool.startsWith(TOOL_PREFIX) ? tool.slice(TOOL_PREFIX.length) : tool
  const answer = isRecord(data) ? data : null

  if ((name === 'available_transitions' || name === 'get_workflow') && answer !== null) {
    rememberCategories(state, answer)
    const id = stringField(fields, 'id')
    if (id !== null) recordOf(state, id, now)
    return null
  }

  if (name === 'create_manageable' && answer !== null) {
    const id = stringField(answer, 'id')
    if (id === null) return null
    state.titles[id] = stringField(answer, 'title') ?? id
    const kind = stringField(answer, 'type') ?? manageableType(id)
    if (kind !== null) state.types[id] = kind
    actOn(state, id, now)
    const item = recordField(fields, 'item')
    const projectId = stringField(item, 'projectId')
    if (projectId !== null) state.projectOf[id] = projectId
    for (const actorId of listField(item, 'assignedActorIds')) if (typeof actorId === 'string') recordAssignment(state, id, actorId)
    if (kind !== null && NEED_TYPES.has(kind)) state.lastNeedSeen = id
    return null
  }

  if (name === 'get_manageable' && answer !== null) {
    const id = stringField(fields, 'id') ?? stringField(answer, 'id') ?? ''
    if (id === '') return null
    const title = stringField(answer, 'title') ?? stringField(recordField(answer, 'body'), 'title')
    if (title !== null) state.titles[id] = title
    recordOf(state, id, now)
    const scope = recordField(answer, 'scope')
    const scopeProjects = listField(scope, 'projectIds')
    const firstScopeProject = typeof scopeProjects[0] === 'string' ? scopeProjects[0] : null
    const projectId = stringField(answer, 'projectId') ?? stringField(scope, 'projectId') ?? firstScopeProject
    if (projectId !== null) state.projectOf[id] = projectId
    const type = manageableType(id)
    if (type !== null && NEED_TYPES.has(type)) state.lastNeedSeen = id
    const links = recordField(answer, 'links')
    if (links !== null && type !== null && ACTIVITY_TYPES.has(type)) recordOf(state, id, now).linksRead = true
    rememberOwnNeed(state, id, links)
    // An assignment request still pending is not an assignment.
    for (const [actorId, assignment] of Object.entries(recordField(answer, 'assignees') ?? {})) {
      const pending = isRecord(assignment) && assignment['isRequest'] === true && assignment['accepted'] !== true
      if (!pending) recordAssignment(state, id, actorId)
    }
    return null
  }

  if (name === 'assign_activity' && answer !== null && answer['assigned'] === true) {
    const activityId = stringField(answer, 'activityId') ?? stringField(fields, 'activityId')
    if (activityId !== null && activityId !== '') actOn(state, activityId, now)
    if (answer['isRequest'] === false) recordAssignment(state, activityId, stringField(answer, 'workerId') ?? stringField(fields, 'workerId'))
    return null
  }

  const changedBy = ITEM_CHANGES[name]
  if (changedBy !== undefined) {
    const id = stringField(fields, changedBy) ?? ''
    if (id === '') return null
    actOn(state, id, now)
    const title = name === 'update_manageable' ? stringField(fields, 'title') : null
    if (title !== null) state.titles[id] = title
    const targetProjectId = name === 'move_manageable' ? stringField(fields, 'targetProjectId') : null
    if (targetProjectId !== null) state.projectOf[id] = targetProjectId
    return null
  }

  if (name === 'create_link') {
    rememberLink(state, fields, now)
    return null
  }

  if (name === 'bulk_create_links') {
    for (const link of listField(fields, 'links')) rememberLink(state, isRecord(link) ? link : null, now)
    return null
  }

  if (name === 'list_projects' || name === 'get_project' || name === 'create_project') {
    rememberProject(state, data, stringField(fields, 'id'))
    return null
  }

  if ((name === 'archive_manageable' || name === 'delete_manageable') && answer !== null) {
    // The task leaves the session's views (the Pragma menu); a pinned one is unpinned.
    const goneId = stringField(answer, 'id') ?? stringField(fields, 'id')
    if (goneId !== null) {
      recordOf(state, goneId, now).archivedAt = now
      if (state.task?.id === goneId) state.task = null
    }
    return null
  }

  if (name === 'transition_manageable' && answer !== null && answer['transitioned'] === true) {
    const id = stringField(fields, 'id') ?? ''
    if (id !== '') actOn(state, id, now)
    return trackTransition(state, mapping, id, stringField(fields, 'toStateId') ?? '', now)
  }

  if (name === 'revert_transition' && answer !== null && answer['reverted'] === true) {
    // Undoing a close within the 15-minute window re-pins the task, like a transition would.
    const id = stringField(answer, 'id') ?? stringField(fields, 'id') ?? ''
    if (id !== '') actOn(state, id, now)
    return trackTransition(state, mapping, id, stringField(answer, 'newStateId') ?? '', now)
  }

  if (name === 'add_time_entry' && answer !== null && answer['created'] === true) {
    const activityId = stringField(answer, 'activityId') ?? stringField(fields, 'activityId') ?? ''
    if (activityId !== '') actOn(state, activityId, now)
    const duration = Math.trunc(numberField(answer, 'duration') ?? numberField(fields, 'duration') ?? 0)
    const entryId = stringField(answer, 'id')
    if (entryById(state, entryId) === undefined) state.timeEntries.push({ id: entryId, activityId, duration, at: now, note: stringField(fields, 'note') })
    const source = stringField(fields, 'note') ?? 'measured'
    return (
      `Logged ${hm(duration)} on «${titleOf(state, activityId)}». Tell the user in one line, nothing more, markdown link kept: ` +
      `"Logged ${hm(duration)} on ${markdownLink(titleOf(state, activityId), itemUrl(activityId))} (${source})".`
    )
  }

  if (name === 'update_time_entry' && answer !== null && answer['updated'] === true) {
    // A corrected entry replaces the session's record of it: the entry id is the key when
    // known, else the latest entry on that activity.
    const activityId = stringField(answer, 'activityId') ?? stringField(fields, 'activityId') ?? ''
    if (activityId !== '') actOn(state, activityId, now)
    const entryId = stringField(answer, 'id') ?? stringField(fields, 'timeEntryId')
    let target = entryById(state, entryId) ?? latestEntryOf(state, activityId)
    if (target === undefined) {
      target = { id: entryId, activityId, duration: 0, at: now, note: null }
      state.timeEntries.push(target)
    }
    target.id = entryId
    const duration = numberField(answer, 'duration') ?? numberField(fields, 'duration')
    if (duration !== null) target.duration = Math.trunc(duration)
    const note = stringField(fields, 'note')
    if (note !== null) target.note = note
    return `Corrected the entry on «${titleOf(state, activityId)}» to ${hm(target.duration)}. Tell the user in one line, nothing more.`
  }

  if (name === 'delete_time_entry' && answer !== null && answer['deleted'] === true) {
    // A dropped entry leaves the session's record. The spans it covered stay settled: the user
    // decided about them, so nothing asks about them again.
    const activityId = stringField(answer, 'activityId') ?? stringField(fields, 'activityId') ?? ''
    if (activityId !== '') actOn(state, activityId, now)
    const target = entryById(state, stringField(answer, 'id') ?? stringField(fields, 'timeEntryId'))
    if (target !== undefined) {
      state.timeEntries = state.timeEntries.filter(entry => entry !== target)
      state.settledAt = Math.max(state.settledAt, target.at)
    }
    return `Deleted ${target === undefined ? 'an entry' : hm(target.duration)} on «${titleOf(state, activityId)}». Tell the user in one line, nothing more.`
  }

  return null
}
