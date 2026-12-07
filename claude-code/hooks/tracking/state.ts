// The session's tracking state and the figures read off it: where a pin counts from, what a
// task has unlogged, what the need has been worked on.

import type { Mapping, Pin, Span, TaskRecord, TimeEntry, TrackingState } from '../../types'
import { spanMinutes, spansOf, withMoment, working, type Moment } from './time'

export const ACTIVITY_TYPES: ReadonlySet<string> = new Set(['task', 'meeting'])
export const NEED_TYPES: ReadonlySet<string> = new Set(['requirement', 'issue'])
export const CLOSING_CATEGORIES: ReadonlySet<string> = new Set(['in_review', 'done'])

export function initialState(sessionId: string, mapping: Mapping, actorId: string | null, now: number): TrackingState {
  return {
    sessionId,
    startedAt: now,
    directory: mapping.directory,
    organizationId: mapping.organizationId,
    actorId,
    need: null,
    task: null,
    titles: {},
    types: {},
    projects: {},
    projectOf: {},
    projectsAsked: [],
    needOf: {},
    lastNeedSeen: null,
    stateCategories: {},
    tasks: {},
    timeEntries: [],
    assigned: {},
    turns: [],
    settledAt: 0,
    warnedCalls: [],
    workGateOpen: false,
    updatedAt: now,
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A stored value is this session's state when it carries the fields every write keeps. */
export function isTrackingState(value: unknown): value is TrackingState {
  return (
    isRecord(value) &&
    typeof value['sessionId'] === 'string' &&
    typeof value['startedAt'] === 'number' &&
    Array.isArray(value['turns']) &&
    Array.isArray(value['timeEntries']) &&
    isRecord(value['tasks'])
  )
}

export function manageableType(id: string): string | null {
  return /^manageable_([a-z_]+)__/.exec(id)?.[1] ?? null
}

export function titleOf(state: TrackingState, id: string, fallback?: string): string {
  return state.titles[id] ?? fallback ?? (id === '' ? '?' : id)
}

/** The item's record, created on first sight: `seenAt` is where a close with no pin counts from. */
export function recordOf(state: TrackingState, id: string, now: number): TaskRecord {
  const record = (state.tasks[id] ??= {})
  record.seenAt ??= now
  return record
}

/** The item's record, marked as one the session acted on. */
export function actOn(state: TrackingState, id: string, now: number): TaskRecord {
  const record = recordOf(state, id, now)
  record.actedAt ??= now
  return record
}

/**
 * Whether the session acted on the item. A state stored before `actedAt` was kept falls back on
 * the session's own acts it recorded: a creation, a pin, a close, a time entry.
 */
function actedOn(state: TrackingState, id: string): boolean {
  const record = state.tasks[id]
  return (
    record?.actedAt !== undefined || record?.pinnedAt !== undefined || record?.closedAt !== undefined ||
    state.types[id] !== undefined || state.timeEntries.some(entry => entry.activityId === id)
  )
}

/**
 * The items the Pragma menu lists: those the session acted on, the needs its tasks answer, the
 * pinned need and task; the archived and deleted left out, and those whose title the session
 * never read. An item only read, a candidate weighed while looking for the need, is not listed.
 */
export function menuItemIds(state: TrackingState): string[] {
  const acted = Object.keys(state.titles).filter(id => actedOn(state, id))
  const ids = new Set([...acted, ...acted.map(id => state.needOf[id]), state.need?.id, state.task?.id])
  return [...ids].filter((id): id is string => id !== undefined && state.titles[id] !== undefined && state.tasks[id]?.archivedAt === undefined)
}

/** The projects of the items the Pragma menu lists. */
export function menuProjectIds(state: TrackingState): string[] {
  return [...new Set(menuItemIds(state).flatMap(id => state.projectOf[id] ?? []))]
}

/**
 * An item is closed when Pragma last said so (a transition of the session's, `/pragma:refresh`),
 * else, for a state stored before the status was kept, when the session closed it.
 */
export function isClosed(record: TaskRecord | undefined): boolean {
  return record?.status === undefined ? record?.closedAt !== undefined : record.status === 'closed'
}

/** Where a pinned need or task starts counting; pins older than `countedFrom` start at the pin. */
export function countedFrom(pin: Pin | TaskRecord | null | undefined): number | null {
  return pin?.countedFrom ?? pin?.pinnedAt ?? null
}

export function addMoment(state: TrackingState, moment: Moment): void {
  state.turns = withMoment(state.turns, moment)
}

/** An entry wholly for the time other sessions left unlogged: no part of this session's own work. */
function forOtherSessions(entry: TimeEntry): boolean {
  return entry.settled !== undefined && entry.settled >= entry.duration
}

/** The session's own time entries: those for other sessions' unlogged time left out. */
export function ownEntries(state: TrackingState): TimeEntry[] {
  return state.timeEntries.filter(entry => !forOtherSessions(entry))
}

/**
 * Where a task pinned now starts counting. A task still pinned owns the time until now. Otherwise
 * the new task takes the current turn and the gap before it — the person writing the prompt, from
 * the session opening for the first one — minus what a time entry or a closed task already
 * accounts for. Unpinned turns before that (answering a question) stay unlogged.
 */
export function countingStart(state: TrackingState, now: number): number {
  if (state.task !== null) return now
  const spans = spansOf(state.turns, { at: now, byPerson: false })
  const gapBefore = spans.length > 1 ? spans[spans.length - 2] : spans[0]
  const accounted = ownEntries(state).map(entry => entry.at)
  for (const task of Object.values(state.tasks)) if (task.closedAt !== undefined) accounted.push(task.closedAt)
  return Math.max(gapBefore?.start ?? now, ...accounted)
}

/**
 * The task's last time entry, else where its pin started counting; `logged` says which. An entry
 * for another session's time does not cover this session's work before it.
 */
export function unloggedSince(state: TrackingState, activityId: string): { since: number | null; logged: boolean } {
  const entries = ownEntries(state).filter(entry => entry.activityId === activityId).map(entry => entry.at)
  const pinStart = countedFrom(state.tasks[activityId]) ?? 0
  const since = Math.max(...entries, pinStart)
  return { since: since > 0 ? since : null, logged: entries.length > 0 }
}

export type MinutesSince = { minutes: number; ambiguous: Span[] }

/** The certain working minutes since `since`, and the ambiguous spans, the timeline closed by `closing`. */
export function minutesSince(state: TrackingState, since: number, closing: Moment): MinutesSince {
  const { seconds, ambiguous } = working(state.turns, since, closing)
  return { minutes: Math.round(seconds / 60), ambiguous }
}

export type TaskFigure = {
  id: string
  /** The minutes the next time entry will carry. */
  unloggedMinutes: number
  ambiguousMinutes: number
  ambiguous: Span[]
  since: number
  sinceLastEntry: boolean
}

/**
 * The pinned task's own figure: the minutes the next time entry will carry, counted from the
 * task's last time entry, else from where its pin started counting. Null while no task is pinned.
 */
export function taskFigure(state: TrackingState, closing: Moment): TaskFigure | null {
  if (state.task === null) return null
  const { since, logged } = unloggedSince(state, state.task.id)
  if (since === null) return null
  // A deleted entry settles what came before it: the user decided, nothing re-asks.
  const from = Math.max(since, state.settledAt)
  const { minutes, ambiguous } = minutesSince(state, from, closing)
  return { id: state.task.id, unloggedMinutes: minutes, ambiguousMinutes: spanMinutes(ambiguous), ambiguous, since: from, sinceLastEntry: logged }
}

export type NeedFigure = { minutes: number; ambiguousMinutes: number; ambiguous: Span[] }

/**
 * Where the session's earliest pin started counting; null before any pin. Time before it, a
 * housekeeping chore done unpinned, is no work owed to a task.
 */
function firstPinStart(state: TrackingState): number | null {
  const starts = Object.values(state.tasks).flatMap(record => (record.pinnedAt === undefined ? [] : [countedFrom(record) ?? record.pinnedAt]))
  return starts.length === 0 ? null : Math.min(...starts)
}

/** The working minutes since the need started counting, else since the session's first pin, else since the session started. */
export function needFigure(state: TrackingState, closing: Moment): NeedFigure {
  const since = countedFrom(state.need) ?? firstPinStart(state) ?? state.startedAt
  const { seconds, ambiguous } = working(state.turns, since, closing)
  // A time entry settles the spans before it: the protocol asks the user before logging.
  const settledBefore = Math.max(state.settledAt, ...ownEntries(state).map(entry => entry.at))
  const open = ambiguous.filter(span => span.end > settledBefore)
  return { minutes: Math.round(seconds / 60), ambiguousMinutes: spanMinutes(open), ambiguous: open }
}

/** The minutes the session logged for its own work: what its entries gave other sessions' unlogged time left out. */
export function loggedMinutes(state: TrackingState, activityId?: string): number {
  return state.timeEntries
    .filter(entry => activityId === undefined || entry.activityId === activityId)
    .reduce((sum, entry) => sum + Math.max(0, entry.duration - (entry.settled ?? 0)), 0)
}

export function isAssigned(state: TrackingState, activityId: string, actorId: string): boolean {
  return (state.assigned[activityId] ?? []).includes(actorId)
}

export function recordAssignment(state: TrackingState, activityId: string | null, actorId: string | null): void {
  if (activityId === null || activityId === '' || actorId === null || actorId === '') return
  const workers = (state.assigned[activityId] ??= [])
  if (!workers.includes(actorId)) workers.push(actorId)
}

export function entryById(state: TrackingState, entryId: string | null): TimeEntry | undefined {
  return entryId === null ? undefined : [...state.timeEntries].reverse().find(entry => entry.id === entryId)
}

export function latestEntryOf(state: TrackingState, activityId: string | null): TimeEntry | undefined {
  return activityId === null ? undefined : [...state.timeEntries].reverse().find(entry => entry.activityId === activityId)
}

/**
 * An entry deleted in Pragma leaves the session's record. The spans it covered stay settled: the
 * user decided about them, so nothing asks about them again.
 */
export function dropEntry(state: TrackingState, dropped: TimeEntry): void {
  state.timeEntries = state.timeEntries.filter(entry => entry !== dropped)
  state.settledAt = Math.max(state.settledAt, dropped.at)
}

/** A project's name, from a Pragma answer the session read, else from the directory's default projects; null while unknown. */
export function knownProjectTitle(state: TrackingState, mapping: Mapping | null, projectId: string): string | null {
  return state.projects[projectId] ?? Object.values(mapping?.defaultProjects ?? {}).find(project => project.id === projectId)?.title ?? null
}

/** The projects of the session's items whose names the session does not know, and has not asked Pragma for yet. */
export function unnamedProjects(state: TrackingState, mapping: Mapping | null): string[] {
  const asked = new Set(state.projectsAsked ?? [])
  return [...new Set(Object.values(state.projectOf))].filter(id => !asked.has(id) && knownProjectTitle(state, mapping, id) === null)
}

export function projectTitle(state: TrackingState, mapping: Mapping | null, manageableId: string): string {
  const projectId = state.projectOf[manageableId]
  return projectId === undefined ? '' : (knownProjectTitle(state, mapping, projectId) ?? '')
}

/** `task «T» under requirement «N» (Project)`, a task with no need `task «T» (Project)`, or the need alone; null while nothing is pinned. */
export function describePin(state: TrackingState, mapping: Mapping | null): string | null {
  const parts: string[] = []
  if (state.task !== null) {
    const project = state.need === null ? projectTitle(state, mapping, state.task.id) : ''
    parts.push(`task «${titleOf(state, state.task.id)}»${project === '' ? '' : ` (${project})`}`)
  }
  if (state.need !== null) {
    const project = projectTitle(state, mapping, state.need.id)
    parts.push(`${manageableType(state.need.id) ?? 'need'} «${titleOf(state, state.need.id)}»${project === '' ? '' : ` (${project})`}`)
  }
  return parts.length === 0 ? null : parts.join(' under ')
}
