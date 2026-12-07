// The time-tracking hooks on the module runtime: the protocol in the system prompt, the pin line
// beside each prompt, the gates on tool calls, the tracking of the Pragma calls, the ledger of
// unlogged time across sessions. The state lives in `$.store`, so a restarted or resumed session
// finds it again, and is mirrored into `$.state`, which the menu reads live.

import { atom, update } from 'claude-code'
import type { CommandRunResult, EngineInterface, On, PromptComposeSection, ToolCallArgs } from 'claude-code'

import type { Identity, Mapping, TimeEntry, TrackingState } from '../../types'
import { pendingSections, settleQueuedAction } from '../menu/queued'
import { WRITE_TOOLS, gateClose, gateLog, gateWork } from './gates'
import { REFRESH_COMMAND, applyReadings, readingOf, unknownWorkflows, type CallOutcome, type ItemReading } from './refresh'
import { addMoment, describePin, initialState, isRecord, isTrackingState, loggedMinutes, menuItemIds, needFigure, taskFigure, titleOf, unnamedProjects } from './state'
import { ambiguitySentence, fillProtocol } from './texts'
import { hhmm, hm, isoDay } from './time'
import { TOOL_PREFIX, parseAnswer, rememberProject, stringField, track } from './track'

const INTERIM_NUDGE_MINUTES = 30
const LEDGER_THRESHOLD_MINUTES = 5
const RETENTION_DAYS = 14
const LEDGER_KEY = 'ledger'

const noSession: TrackingState | null = null
/** The session's tracking state; null while the directory is not registered. The menu declares the same reference to read it. */
const sessionAtom = atom({ plugin: 'pragma', key: 'session' } as const, noSession)

// The directory's registration and the person, read from ~/.claude/pragma at the session's
// start and at each prompt: the setup skill writes them mid-session.
let mapping: Mapping | null = null
let identity: Identity = { actorId: null, taskForShortWork: false }

export function currentMapping(): Mapping | null {
  return mapping
}

function sessionKey(sessionId: string): string {
  return `session:${sessionId}`
}

async function nowSeconds($: EngineInterface): Promise<number> {
  return (await $.clock.now()) / 1000
}

async function readJson($: EngineInterface, path: string): Promise<unknown> {
  try {
    return JSON.parse(await $.fs.read(path))
  } catch {
    return null
  }
}

function parseIdentity(value: unknown): Identity {
  const record = isRecord(value) ? value : null
  const actorId = record?.['actorId']
  const preferences = record?.['preferences']
  return {
    actorId: typeof actorId === 'string' && actorId !== '' ? actorId : null,
    taskForShortWork: isRecord(preferences) && preferences['taskForShortWork'] === true,
  }
}

function parseMapping(directory: string, entry: Record<string, unknown>): Mapping {
  const organizationId = entry['organizationId']
  const organizationName = entry['organizationName']
  const defaultProjects: Mapping['defaultProjects'] = {}
  const declared = entry['defaultProjects']
  if (isRecord(declared)) {
    for (const [kind, project] of Object.entries(declared)) {
      if (!isRecord(project)) continue
      const id = project['id']
      const title = project['title']
      if (typeof id === 'string' && typeof title === 'string') defaultProjects[kind] = { id, title }
    }
  }
  return {
    directory,
    organizationId: typeof organizationId === 'string' ? organizationId : null,
    organizationName: typeof organizationName === 'string' ? organizationName : null,
    defaultProjects,
  }
}

/** A directory and every parent of it, up to the root. */
function ancestorsOf(path: string): string[] {
  const paths = [path]
  let current = path
  while (current !== '/' && current !== '') {
    current = current.replace(/\/[^/]*$/, '')
    paths.push(current === '' ? '/' : current)
  }
  return paths
}

/** The session's working directory as the file system has it: symbolic links followed, as the registration was written. */
async function realCwd($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  const stat = await $.fs.stat(cwd, { resolve: true }).catch(() => null)
  return stat?.realPath ?? cwd
}

/** The directories a registration may be keyed by: the git root when there is one, the working directory, their parents. */
async function directoryCandidates($: EngineInterface): Promise<string[]> {
  const candidates: string[] = []
  const repository = await $.session.repo().catch(() => null)
  if (repository !== null) candidates.push(repository.root)
  const cwd = await $.session.cwd()
  for (const base of [await realCwd($), cwd]) candidates.push(...ancestorsOf(base))
  return [...new Set(candidates)]
}

/**
 * The registration of the nearest registered directory (a key of directories.json that is the
 * working directory or one of its parents) and the person; null when none is registered, or
 * when PRAGMA_TIME_GATE is off.
 */
export async function refreshRegistration($: EngineInterface): Promise<Mapping | null> {
  mapping = null
  const gate = await $.env.get('PRAGMA_TIME_GATE')
  if (gate?.toLowerCase() === 'off') return null
  const home = (await $.env.get('HOME')) ?? ''
  identity = parseIdentity(await readJson($, `${home}/.claude/pragma/identity.json`))
  const registrations = await readJson($, `${home}/.claude/pragma/directories.json`)
  if (!isRecord(registrations)) return null
  for (const candidate of await directoryCandidates($)) {
    const entry = registrations[candidate]
    if (isRecord(entry)) {
      mapping = parseMapping(candidate, entry)
      break
    }
  }
  return mapping
}

/**
 * The session's state as last written, also after a restart; null while the directory is not
 * registered. Read from the store, never from `$.state`: every read of `$.state` in one dispatch
 * answers the moment the dispatch began, so a hook reading it again after a call (a subagent's
 * long command, a question to the person) would write back the state from before the call, and
 * lose the prompt the person sent meanwhile.
 */
export async function loadState($: EngineInterface): Promise<TrackingState | null> {
  if (mapping === null) return null
  const sessionId = await $.session.id()
  const stored = await $.store.get(sessionKey(sessionId))
  const state = isTrackingState(stored) && stored.sessionId === sessionId ? stored : initialState(sessionId, mapping, identity.actorId, await nowSeconds($))
  state.actorId = identity.actorId
  return state
}

export async function saveState($: EngineInterface, state: TrackingState): Promise<void> {
  state.updatedAt = await nowSeconds($)
  await update($, sessionAtom, () => state)
  await $.store.set(sessionKey(state.sessionId), state)
}

/** The states of sessions nobody has resumed for RETENTION_DAYS leave the store. */
async function pruneStore($: EngineInterface, now: number): Promise<void> {
  for (const key of await $.store.keys()) {
    if (!key.startsWith('session:')) continue
    const stored = await $.store.get(key)
    if (!isTrackingState(stored) || now - stored.updatedAt > RETENTION_DAYS * 86_400) await $.store.delete(key)
  }
}

// ---------------------------------------------------------------- ledger

type LedgerRow = {
  sessionId: string
  directory: string
  needId: string | null
  needTitle: string | null
  taskId: string | null
  taskTitle: string | null
  workingMinutes: number
  /** What the session logged for its own work. */
  loggedMinutes: number
  unloggedMinutes: number
  /** What later sessions' time entries settled of it: logged for it, or found owed nothing. Kept when the session writes its row again. */
  settledMinutes?: number
  date: string
  updatedAt: number
}

function isLedgerRow(value: unknown): value is LedgerRow {
  return isRecord(value) && typeof value['sessionId'] === 'string' && typeof value['directory'] === 'string' && typeof value['unloggedMinutes'] === 'number' && typeof value['updatedAt'] === 'number'
}

async function readLedger($: EngineInterface): Promise<LedgerRow[]> {
  const stored = await $.store.get(LEDGER_KEY)
  return Array.isArray(stored) ? stored.filter(isLedgerRow) : []
}

/**
 * The session's row of the ledger of unlogged time: what the need has been worked on, minus what
 * the session logged for it and what later sessions settled of it.
 */
async function upsertLedger($: EngineInterface, state: TrackingState, now: number, byPerson: boolean): Promise<void> {
  const stored = await readLedger($)
  const settled = stored.find(row => row.sessionId === state.sessionId)?.settledMinutes ?? 0
  const rows = stored.filter(row => now - row.updatedAt < RETENTION_DAYS * 86_400 && row.sessionId !== state.sessionId)
  if (state.need !== null || state.task !== null) {
    const working = needFigure(state, { at: now, byPerson }).minutes
    const logged = loggedMinutes(state)
    rows.push({
      sessionId: state.sessionId,
      directory: state.directory,
      needId: state.need?.id ?? null,
      needTitle: state.need === null ? null : titleOf(state, state.need.id),
      taskId: state.task?.id ?? null,
      taskTitle: state.task === null ? null : titleOf(state, state.task.id),
      workingMinutes: working,
      loggedMinutes: logged,
      unloggedMinutes: Math.max(0, working - logged - settled),
      ...(settled > 0 ? { settledMinutes: settled } : {}),
      date: isoDay(now),
      updatedAt: now,
    })
  }
  await $.store.set(LEDGER_KEY, rows)
}

/** A row the reminder names to the session: another session's, in its directory, with minutes owed. */
function isReminded(row: LedgerRow, state: Pick<TrackingState, 'directory' | 'sessionId'>): boolean {
  return row.directory === state.directory && row.sessionId !== state.sessionId && row.unloggedMinutes >= LEDGER_THRESHOLD_MINUTES
}

/**
 * A time entry answering the reminder: dated a day it names, on a line's task or a task of its
 * need. It settles those lines, oldest first, by its minutes; an entry of 0 minutes settles them
 * whole: nothing owed, its note says why. An entry without a `dateOfWork` is the session's own work
 * of today and settles nothing: an earlier session's line of the same day stays. The minutes the
 * entry gave those lines; null when it answered none.
 */
async function settleLedger($: EngineInterface, state: TrackingState, entry: TimeEntry, dateOfWork: string | null): Promise<number | null> {
  if (dateOfWork === null) return null
  const needId = state.needOf[entry.activityId]
  const rows = await readLedger($)
  const answered = rows
    .filter(row => isReminded(row, state) && row.date === dateOfWork && (row.taskId === entry.activityId || (needId !== undefined && row.needId === needId)))
    .sort((a, b) => a.updatedAt - b.updatedAt)
  if (answered.length === 0) return null
  let left = entry.duration
  for (const row of answered) {
    const taken = entry.duration === 0 ? row.unloggedMinutes : Math.min(left, row.unloggedMinutes)
    if (taken === 0) continue
    row.unloggedMinutes -= taken
    row.settledMinutes = (row.settledMinutes ?? 0) + taken
    if (entry.duration > 0) left -= taken
  }
  await $.store.set(LEDGER_KEY, rows)
  return entry.duration - left
}

function reminderLine(row: LedgerRow): string {
  const need = row.needId === null ? '«?»' : row.needTitle !== null && row.needTitle !== row.needId ? `«${row.needTitle}» (${row.needId})` : row.needId
  const task = row.taskId === null ? `a task of ${need}` : `«${row.taskTitle ?? '?'}» (${row.taskId}) under ${need}`
  return `- ${row.date}: ~${hm(row.unloggedMinutes)} unlogged on ${task} — dateOfWork "${row.date}".`
}

async function ledgerReminders($: EngineInterface, state: Pick<TrackingState, 'directory' | 'sessionId'>): Promise<string[]> {
  return (await readLedger($)).filter(row => isReminded(row, state)).map(reminderLine)
}

const LEDGER_HEADER =
  'Unlogged time from previous sessions in this directory. Log each line with add_time_entry on its task, else on a task of ' +
  'its need, as the task is (a closed task stays closed, no pin needed), with the line\'s day as dateOfWork: that entry settles ' +
  'the line, which then leaves this list. Nothing owed (already logged elsewhere, or the user says not to log it)? An entry of 0 ' +
  'minutes on that task and day, with a note saying why, settles it too.'

// ---------------------------------------------------------------- the lines for the model

/** The pin and its figures, read beside each prompt. */
function promptLine(state: TrackingState, now: number): string {
  const pin = describePin(state, mapping)
  if (pin === null) {
    return (
      'Pragma: no task pinned. Work worth tracking that changes files needs a pin first (task, under its need when the work has one, ' +
      'then transition to in_progress: see the protocol in the system prompt); housekeeping and answering a question need none.'
    )
  }
  const closing = { at: now, byPerson: true }
  const need = needFigure(state, closing)
  const task = taskFigure(state, closing)
  const taskPart =
    task === null
      ? ''
      : ` Task: ${hm(task.unloggedMinutes)} unlogged since ${task.sinceLastEntry ? 'its last time entry' : 'it started counting'} ` +
        `(${hhmm(task.since)})${task.ambiguousMinutes > 0 ? `, +${hm(task.ambiguousMinutes)} ambiguous` : ''}.`
  const nudge =
    task !== null && task.unloggedMinutes >= INTERIM_NUDGE_MINUTES
      ? ` Over ${INTERIM_NUDGE_MINUTES} minutes unlogged: log an interim entry first — add_time_entry({ activityId: "${task.id}", ` +
        `duration: ${task.unloggedMinutes}, remaining: <minutes left or 0>, note: "interim" }) — then one line to the user.` +
        ambiguitySentence(task.ambiguous)
      : ''
  const ambiguous = need.ambiguousMinutes > 0 ? ` (+${hm(need.ambiguousMinutes)} in ambiguous turns or gaps: ask before logging them)` : ''
  return (
    `Pragma pin: ${pin}.${taskPart} ${state.need === null ? 'Since the first pin' : 'Need, since it was first pinned'}: ${hm(need.minutes)} working${ambiguous}, ` +
    `${hm(loggedMinutes(state))} logged this session.${nudge} Different work than the pin? Log the current task, then re-pin.`
  )
}

/** The variables a command's paths may name. The engine reads variables by literal name only: any other is left unresolved. */
async function shellVariables($: EngineInterface, cwd: string): Promise<Record<string, string>> {
  const variables: Record<string, string> = { PWD: cwd }
  const home = await $.env.get('HOME')
  if (home !== undefined) variables['HOME'] = home
  const temporary = await $.env.get('TMPDIR')
  if (temporary !== undefined) variables['TMPDIR'] = temporary
  const user = await $.env.get('USER')
  if (user !== undefined) variables['USER'] = user
  return variables
}

/** The keys the engine carries on a tool.call event beside the tool's own arguments. */
const RESERVED_KEYS: ReadonlySet<string> = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])

/** The tool's own arguments: what a repeated call repeats, the id of the call left out. */
function argumentsOf(event: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(event).filter(([key]) => !RESERVED_KEYS.has(key)))
}

/**
 * A Pragma call the menu made on a press, answered without error: recorded in the session's state
 * as the `tool.call` hook records the agent's. The engine does not run that hook on the plugin's
 * own call; where it does, tracking the call twice changes nothing. The state is read after the
 * call, so what the agent did meanwhile is kept.
 */
export async function trackMenuCall($: EngineInterface, input: ToolCallArgs, text: string | undefined): Promise<void> {
  const state = await loadState($)
  if (state === null) return
  track(state, mapping, input.tool, argumentsOf(input), parseAnswer(text), await nowSeconds($))
  await saveState($, state)
}

/** The reason to refuse a call, or null when it goes through. */
async function gate($: EngineInterface, state: TrackingState, tool: string, fields: Record<string, unknown>, now: number): Promise<string | null> {
  if (WRITE_TOOLS.has(tool)) {
    if (state.task !== null || state.workGateOpen || mapping === null) return null
    const cwd = await realCwd($)
    return gateWork(state, { tool, fields, cwd, root: mapping.directory, variables: await shellVariables($, cwd) })
  }
  if (tool === `${TOOL_PREFIX}transition_manageable`) return gateClose(state, fields, now)
  if (tool === `${TOOL_PREFIX}add_time_entry`) return gateLog(state, fields)
  return null
}

/**
 * A need found by `search` and `get_manageable` names its project by id alone: one
 * `list_projects` names every project the session met without a name, so the menu and the pin
 * line show names, not ids. It runs after each Pragma call and at each prompt: a session
 * resumed from before the hooks asked is named at its next prompt.
 *
 * A project is asked once when Pragma answers or the call is refused: a refusal does not come
 * back at every call. A call that failed (the server not connected yet) is asked again at the
 * next occasion. The state is saved before the call, since the call runs the `tool.call` hook
 * (skipped when that hook raised it), and read back after it: the state to carry on with.
 */
async function nameProjects($: EngineInterface, state: TrackingState): Promise<TrackingState> {
  const unnamed = unnamedProjects(state, mapping)
  if (unnamed.length === 0) return state
  state.projectsAsked = [...(state.projectsAsked ?? []), ...unnamed]
  await saveState($, state)
  const organization = state.organizationId === null ? {} : { organizationId: state.organizationId }
  const answer = await $.tool.call({ tool: `${TOOL_PREFIX}list_projects`, ...organization }).catch(() => null)
  const current = (await loadState($)) ?? state
  if (answer === null || answer.isError === true) {
    current.projectsAsked = (current.projectsAsked ?? []).filter(id => !unnamed.includes(id))
  } else if (answer.deny === undefined) {
    rememberProject(current, parseAnswer(answer.text))
  }
  return current
}

// ---------------------------------------------------------------- /pragma:refresh

/**
 * `/pragma:refresh`: each item of the menu read again with `get_manageable`, the categories of
 * states the session does not know read from their workflows, then the session's state brought
 * to what Pragma answered. The command tracks its own answers: a call it makes does not reach
 * this plugin's `tool.call` hook everywhere, and tracking one twice changes nothing. One call at
 * a time, the state saved once at the end.
 */
async function refreshItems($: EngineInterface): Promise<CommandRunResult> {
  await refreshRegistration($)
  const state = await loadState($)
  if (state === null) return { text: 'Pragma: this directory is not tracked. /pragma:setup registers it.' }
  const ids = menuItemIds(state)
  if (ids.length === 0) return { text: 'Pragma: no item in the menu yet, nothing to refresh.' }
  // The person's command is their moment, as a prompt is: the calls below are not the agent's turn.
  addMoment(state, { at: await nowSeconds($), byPerson: true })
  const titlesBefore = { ...state.titles }
  const lastNeedSeen = state.lastNeedSeen
  const consent = `The user ran /${REFRESH_COMMAND} to read the items of the Pragma menu again`
  void $.ui.toast(`Pragma: reading ${ids.length} item${ids.length === 1 ? '' : 's'} again…`)

  const ask = async (name: 'get_manageable' | 'get_workflow', id: string): Promise<CallOutcome> => {
    const tool = `${TOOL_PREFIX}${name}` as const
    const outcome: CallOutcome = await $.tool.call({ tool, id, consent }).catch(
      (error: unknown): CallOutcome => ({ isError: true, text: error instanceof Error ? error.message : String(error) }),
    )
    if (outcome.deny === undefined && outcome.isError !== true) track(state, mapping, tool, { id }, parseAnswer(outcome.text), await nowSeconds($))
    return outcome
  }
  const readings: ItemReading[] = []
  for (const id of ids) {
    const outcome = await ask('get_manageable', id)
    if (outcome.deny !== undefined) return { text: `Pragma: the refresh was refused: ${outcome.deny}` }
    readings.push(readingOf(id, outcome))
  }
  for (const workflowId of unknownWorkflows(state, readings)) await ask('get_workflow', workflowId)

  // Reading needs again is no sign of the one the next task answers.
  state.lastNeedSeen = lastNeedSeen
  const { text, context } = applyReadings(state, readings, titlesBefore, await nowSeconds($))
  await saveState($, state)
  return context === null ? { text } : { text, context: [context] }
}

// ---------------------------------------------------------------- the hooks

// One hook per event without a matcher is the engine's rule: the menu's parts (its queued
// actions, its redraw) ride on the tracking's hooks.
export function registerTracking(on: On): void {
  on('session.start', async ($, e, next) => {
    await refreshRegistration($)
    const state = await loadState($)
    if (state !== null) {
      // Opening or resuming a session is the person's moment: the first prompt is written from there.
      const now = await nowSeconds($)
      addMoment(state, { at: now, byPerson: true })
      await saveState($, state)
      void pruneStore($, now)
    }
    // the menu's figures move with the clock even while nothing is written
    $.clock.every(60_000, () => $.ui.invalidate('ui.render'))
    return next(e)
  })

  // The manifest declares `/pragma:refresh`; answered here without `next`, its markdown never reaches the model.
  on('command.run', { command: REFRESH_COMMAND }, $ => refreshItems($))

  // The protocol rides the system prompt: every request, compaction included.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const sections: PromptComposeSection[] = []
    if (mapping !== null) {
      sections.push({ id: 'pragma:protocol', scope: 'session', text: fillProtocol(mapping, identity) })
      const reminders = await ledgerReminders($, { directory: mapping.directory, sessionId: await $.session.id() })
      if (reminders.length > 0) sections.push({ id: 'pragma:unlogged', scope: 'session', text: `${LEDGER_HEADER}\n${reminders.join('\n')}` })
    }
    sections.push(...(await pendingSections($)))
    return sections.length === 0 ? composed : { sections: [...composed.sections, ...sections] }
  })

  // A prompt of the person's is their moment: it ends the gap, and the pin line rides beside it.
  on('prompt.submit', async ($, e, next) => {
    if (e.isMeta === true || (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge')) return next(e)
    await refreshRegistration($)
    const state = await loadState($)
    if (state === null) return next(e)
    const now = await nowSeconds($)
    addMoment(state, { at: now, byPerson: true })
    state.workGateOpen = false // an override of the work gate holds for one turn
    const named = await nameProjects($, state)
    await saveState($, named)
    return next({ ...e, context: [...(e.context ?? []), promptLine(named, now)] })
  })

  // The gates before a call; after it, the call is the agent's moment in the turn (an answered
  // question, the person's), and a Pragma call is tracked.
  on('tool.call', async ($, e, next) => {
    const state = await loadState($)
    if (state === null) return next(e)
    const fields = argumentsOf(e)
    if (WRITE_TOOLS.has(e.tool) || e.tool.startsWith(TOOL_PREFIX)) {
      const denial = await gate($, state, e.tool, fields, await nowSeconds($))
      await saveState($, state)
      if (denial !== null) return { deny: denial }
    }
    const result = await next(e)
    let settled = await loadState($)
    if (settled === null) return result
    const after = await nowSeconds($)
    const answered = result.deny === undefined && result.isError !== true
    addMoment(settled, { at: after, byPerson: answered && e.tool === 'AskUserQuestion' })
    let context: string | null = null
    if (answered && e.tool.startsWith(TOOL_PREFIX)) {
      const entries = settled.timeEntries.length
      context = track(settled, mapping, e.tool, fields, parseAnswer(result.text), after)
      const logged = e.tool === `${TOOL_PREFIX}add_time_entry` ? settled.timeEntries[entries] : undefined
      if (logged !== undefined) {
        const given = await settleLedger($, settled, logged, stringField(fields, 'dateOfWork'))
        if (given !== null) logged.settled = given
      }
      await settleQueuedAction($, e.tool, fields)
      settled = await nameProjects($, settled)
    }
    await saveState($, settled)
    if (context === null || result.deny !== undefined) return result
    return { ...result, context: [...(result.context ?? []), context] }
  })

  // The end of a turn is the agent's last moment in it, and closes it: the agent at work after it
  // (a background task's notification) is in the person's gap. The ledger takes a snapshot.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const state = await loadState($)
    if (state === null) return next(e)
    const now = await nowSeconds($)
    addMoment(state, { at: now, byPerson: false, ends: true })
    await saveState($, state)
    await upsertLedger($, state, now, false)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const state = await loadState($)
    if (state !== null) await upsertLedger($, state, await nowSeconds($), true) // the person ends the session
    return next(e)
  })
}
