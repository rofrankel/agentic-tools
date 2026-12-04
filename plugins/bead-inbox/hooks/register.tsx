import { atom, read, update } from 'claude-code'
import type { CommandRunResult, EngineInterface, PluginOptions, Register, RenderChildren } from 'claude-code'

import type { AttnItem, AttnKind, BeadView } from '../types'
import {
  CHIP_TEXT,
  COLOR,
  DOLT_JOURNAL,
  HELP,
  KINDS,
  TAG,
  TIMED_OUT,
  age,
  applyFilter,
  beadText,
  chipText,
  filterItems,
  filterText,
  isFiltered,
  jsonFrom,
  listText,
  matchId,
  parseInboxArgs,
  parseSnapshot,
  recentDuplicate,
  searchItems,
  cleanProject,
  folderName,
  isFeedbackKind,
  isKind,
  isMixed,
  isRepeat,
  lookupItem,
  labelledProject,
  mightHoldQuestions,
  parseExtracted,
  parseGates,
  projectColors,
  projectLabel,
  projectOf,
  shouldRetry,
  splitCommandLine,
  splitIdAndText,
  splitLinks,
  statusText,
  storeSignature,
  truncate,
  createdId,
  gateTarget,
  quickId,
  idPrefix,
  isAlreadyExists,
  typeableSuffix,
  paneIdFor,
  parseBead,
} from './lib'
import type { InboxFilter, RawComment, RunResult, StorePart } from './lib'

const PLUGIN = 'bead-inbox'
const PANE = 'bead-inbox'
const HELP_PANE = 'bead-inbox-help'
const TOOL = 'ask_human'
const TOOL_ID = 'mcp__bead-inbox__ask_human'
const CREATE_TOOL = 'create_bead'
const CREATE_TOOL_ID = 'mcp__bead-inbox__create_bead'
const CREATE_GUIDANCE = `Create beads with the ${CREATE_TOOL_ID} tool instead of \`bd create\` or \`bd q\`: it makes the same bead with an id that is quick for the human to type.`
const FEEDBACK_LABEL = 'human-feedback'
const BAND_ROWS = 3
const DISMISSED = 'Dismissed by the human without an answer; use your judgment.'
const BD_TIMEOUT_MS = 120_000
const SNAPSHOT_TIMEOUT_MS = 120_000
const ON_ANSWERED_TIMEOUT_MS = 30_000
const BD_MISSING_RETRY_MS = 60_000
// The defaults of the two poll settings, in seconds.
const CHECK_SECONDS = 10
const REFRESH_SECONDS = 60
const EXTRACTOR_MODELS = ['haiku', 'sonnet', 'opus'] as const

const items = atom({ plugin: 'bead-inbox', key: 'items' } as const, [])
const error = atom({ plugin: 'bead-inbox', key: 'error' } as const, null)
const now = atom({ plugin: 'bead-inbox', key: 'now' } as const, 0)
const views = atom({ plugin: 'bead-inbox', key: 'views' } as const, {})
const loading = atom({ plugin: 'bead-inbox', key: 'loading' } as const, [])
const filter = atom({ plugin: 'bead-inbox', key: 'filter' } as const, {})
const notSaved = atom({ plugin: 'bead-inbox', key: 'notSaved' } as const, {})

const GUIDANCE = `Human attention inbox (bead-inbox plugin): whenever you need a decision, approval, answer, review or feedback from the human, call the ${TOOL_ID} tool instead of only writing the question in prose. Prose questions scroll out of sight during long autonomous runs; the tool puts them in a persistent inbox the human sees. Call it once per distinct question and never retry a call that returned a result. Pass \`blocks\` with the bead the question concerns when there is one, and \`project\` when the work belongs to a project other than the session's folder. Decisions, approvals and questions become a beads human gate blocking that bead: do not wait, carry on with other ready work; the answer arrives as the gate's close reason and as a comment on the blocked bead. Review and feedback block nothing: they label the bead attn:review or attn:feedback. When the human responds, their notes are a comment on the bead and it carries the ${FEEDBACK_LABEL} label (reopened if it was closed): address the notes, then remove that label (\`bd label remove <id> ${FEEDBACK_LABEL}\`). Check \`bd list --label ${FEEDBACK_LABEL}\` for feedback still to address. When relaying a subagent's questions, file each one with the tool unless the subagent already did. ${CREATE_GUIDANCE}`

const SUBAGENT_GUIDANCE = `

---
If you need a decision, approval, answer, review or feedback from the human, call the ${TOOL_ID} tool (one call per question, never retried, with your options and recommendation in \`details\`, and \`blocks\` set to the bead your task is on if you know it), then finish whatever work does not depend on the answer. A bead labelled ${FEEDBACK_LABEL} has human notes in its comments: address them, then remove that label. ${CREATE_GUIDANCE}`

const EXTRACT_SYSTEM = `You read a report a coding subagent handed back to its manager and list every point where it needs a HUMAN to act: a decision, an approval, a question only the human can answer, a review, or feedback. Ignore rhetorical questions, questions the report answers itself, and routine next steps the manager can decide alone. Reply with a JSON array only, no prose: [{"kind":"decision|approval|question|review|feedback","question":"one line","details":"the context, options and any recommendation, in the report's words"}]. Reply [] when there is nothing.`

type Engine = EngineInterface
type CreateInput = {
  title?: string
  description?: string
  type?: string
  priority?: string | number
  labels?: string[]
  deps?: string[]
  parent?: string
  assignee?: string
  args?: string[]
}
type AskInput = { kind?: string; question?: string; details?: string; blocks?: string; project?: string }

type Settings = {
  extractorModel: (typeof EXTRACTOR_MODELS)[number]
  autoExtract: boolean
  // How often an interactive session looks for a change (cheap), and how
  // often it reads bd whatever that look found.
  checkMs: number
  refreshMs: number
  storeSignature: boolean
  snapshot: string[]
  snapshotForce: string[]
  onAnswered: string[]
  typeableIds: boolean
}

const readSettings = (options: PluginOptions | undefined): Settings => {
  const text = (key: string) => (typeof options?.[key] === 'string' ? (options[key] as string) : '')
  const model = text('extractorModel')
  // A missing or unusable number is its default.
  const seconds = (key: string, fallback: number) => {
    const value = options?.[key]
    return (typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : fallback) * 1000
  }

  return {
    extractorModel: (EXTRACTOR_MODELS as readonly string[]).includes(model)
      ? (model as Settings['extractorModel'])
      : 'sonnet',
    autoExtract: options?.autoExtract !== false,
    checkMs: seconds('checkSeconds', CHECK_SECONDS),
    refreshMs: seconds('refreshSeconds', REFRESH_SECONDS),
    storeSignature: options?.storeSignature !== false,
    snapshot: splitCommandLine(text('snapshotCommand')),
    snapshotForce: splitCommandLine(text('snapshotForceArgs')),
    onAnswered: splitCommandLine(text('onAnsweredCommand')),
    typeableIds: options?.typeableIds !== false,
  }
}

let settings = readSettings(undefined)
let bdArgv: string[] | null = null
let bdMissing: { at: number; error: string } | undefined
let bdProbe: Promise<{ argv: string[] } | { error: string }> | null = null
let seen: Set<string> | null = null
let sessionFolder: string | undefined
let isInteractive = false
const askedBy = new Map<string, string>()
const filedBy = new Set<string>()

// Answers in flight or just made, by item id: `pending` while the writes run,
// then the time they finished. A refresh drops the item until one whose bd
// reads began after that time, so a poll that read before the answer cannot
// bring it back.
// The item and its place are kept, so answering it again (a quick retry)
// takes the same path, and a failed write puts it back where it was.
const hidden = new Map<string, { pending: boolean; at: number; item: AttnItem; position: number }>()
// A comment that saved while the label removal after it failed, by bead: the
// same answer again only retries the label.
const labelStuck = new Map<string, string>()
// The answer the on-answered command last ran for, by item, while the item
// stays in the inbox after it (partly saved).
const kicked = new Map<string, string>()

const errorText = (err: unknown): string =>
  err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown error'

const cut = (stderr: string): string => truncate(stderr.trim() || 'no error text', 120)

// The engine's clock (a test's mock clock), else the wall clock.
const clockNow = async ($: Engine): Promise<number> => {
  try {
    return await $.clock.now()
  } catch {
    return Date.now()
  }
}

// bd itself, never a shell shim. On Windows plain "bd" resolves to npm's
// bd.cmd, and through cmd.exe every argument is cut at its first newline
// without an error, so a multi-line answer or a gate's details would be
// saved half. A real executable gets every argument exactly as given.
const findBd = async ($: Engine): Promise<{ argv: string[] } | { error: string }> => {
  const tryRun = async (argv: string[]) => {
    try {
      const r = await $.process.run([...argv, 'version'], { timeoutMs: 10_000 })
      return r.exitCode === 0
    } catch {
      return false
    }
  }
  if (await tryRun(['bd.exe'])) {
    return { argv: ['bd.exe'] }
  }
  let where: { stdout: string } | undefined
  try {
    where = await $.process.run(['where.exe', 'bd'], { timeoutMs: 10_000 })
  } catch {
    where = undefined
  }
  // No where.exe: not Windows, where "bd" on PATH runs without a shell.
  if (where === undefined) {
    return (await tryRun(['bd'])) ? { argv: ['bd'] } : { error: 'bd not found on PATH' }
  }
  const found = where.stdout.split(/\r?\n/).map(one => one.trim()).filter(Boolean)
  for (const line of found) {
    const dir = line.replace(/[\\/][^\\/]+$/, '')
    for (const exe of [
      line.toLowerCase().endsWith('.exe') ? line : `${line.replace(/\.(cmd|bat|ps1)$/i, '')}.exe`,
      `${dir}\\node_modules\\@beads\\bd\\bin\\bd.exe`,
    ]) {
      if (await tryRun([exe])) {
        return { argv: [exe] }
      }
    }
  }

  return {
    error:
      found.length === 0
        ? 'bd not found on PATH'
        : `found no bd.exe, only ${found.join(', ')}. The plugin won't run bd through a shell shim, where cmd.exe cuts every argument at its first newline; put bd.exe on PATH (the npm package bundles one)`,
  }
}

const runOnce = async ($: Engine, argv: string[], stdin: string | undefined, timeoutMs: number, what: string): Promise<RunResult> => {
  try {
    const r = await $.process.run(argv, stdin === undefined ? { timeoutMs } : { timeoutMs, stdin })

    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
  } catch (err) {
    return { exitCode: TIMED_OUT, stdout: '', stderr: `${what} timed out or could not start: ${errorText(err)}` }
  }
}

// Never throws: a timeout or a failed start reads as exit 124. One retry on a
// lock error, or on a timeout of a command that creates nothing.
const bd = async ($: Engine, args: string[], stdin?: string): Promise<RunResult> => {
  // A found bd is kept. A miss is kept for a minute, so a machine with only a
  // shim doesn't probe (up to a minute of version calls) on every bd call,
  // and one installed later is still found. Calls at once share one probe.
  if (bdArgv === null) {
    if (bdMissing && (await clockNow($)) - bdMissing.at < BD_MISSING_RETRY_MS) {
      return { exitCode: 127, stdout: '', stderr: bdMissing.error }
    }
    bdProbe ??= findBd($).finally(() => {
      bdProbe = null
    })
    const found = await bdProbe
    if ('error' in found) {
      bdMissing = { at: await clockNow($), error: found.error }

      return { exitCode: 127, stdout: '', stderr: found.error }
    }
    bdMissing = undefined
    bdArgv = found.argv
  }
  const argv = [...bdArgv, ...args]
  const first = await runOnce($, argv, stdin, BD_TIMEOUT_MS, 'bd')

  return shouldRetry(args, first) ? runOnce($, argv, stdin, BD_TIMEOUT_MS, 'bd') : first
}

// Closes a gate with its reason on stdin: bd close takes the text whole, of
// any length, where gate resolve only takes an argument. A gate already
// closed stays closed with its first reason, so a retry is harmless.
const closeGate = ($: Engine, id: string, reason: string) => bd($, ['close', id, '--reason-file', '-'], reason)

// ---- the beads store signature ----

let beadsDir: string | null | undefined

const parentOf = (path: string): string | undefined => {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cutAt = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))

  return cutAt <= 0 || /^[A-Za-z]:$/.test(trimmed) ? undefined : trimmed.slice(0, cutAt)
}

// Where bd finds the database: BEADS_DIR, else the nearest .beads above the
// session's folder.
const findBeadsDir = async ($: Engine): Promise<string | null> => {
  const set = await $.env.get('BEADS_DIR').catch(() => undefined)
  if (set) {
    return set
  }
  let dir: string | undefined = await $.session.cwd()
  while (dir) {
    const candidate = `${dir}/.beads`
    if (await $.fs.exists(candidate).catch(() => false)) {
      return candidate
    }
    dir = parentOf(dir)
  }

  return null
}

// File metadata and one small read per database, no bd process: Dolt's
// journal grows on every write and the manifest changes on every commit,
// while reads touch neither (modification times are not usable: reads touch
// them). Undefined for a store it does not recognise.
const readSignature = async ($: Engine): Promise<string | undefined> => {
  if (!settings.storeSignature || settings.snapshot.length > 0) {
    return undefined
  }
  try {
    beadsDir ??= await findBeadsDir($)
    if (!beadsDir) {
      return undefined
    }
    const parts: StorePart[] = []
    for (const backend of ['embeddeddolt', 'dolt']) {
      const root = `${beadsDir}/${backend}`
      const entries = await $.fs.list(root).catch(() => [])
      for (const entry of entries) {
        if (entry.kind !== 'dir') {
          continue
        }
        const noms = `${root}/${entry.name}/.dolt/noms`
        const manifest = await $.fs.read(`${noms}/manifest`).catch(() => undefined)
        if (typeof manifest !== 'string') {
          continue
        }
        const journal = await $.fs.stat(`${noms}/${DOLT_JOURNAL}`).catch(() => undefined)
        parts.push({ database: `${backend}/${entry.name}`, journalSize: journal?.size ?? -1, manifest })
      }
    }

    return storeSignature(parts)
  } catch {
    return undefined
  }
}

// ---- refresh ----

type Reads = { gates: string; attn: string; started: number } | { error: string; isNoDb?: boolean }

const readDirect = async ($: Engine): Promise<Reads> => {
  const started = await clockNow($)
  const gates = await bd($, ['list', '--type', 'gate', '--status', 'open', '--json', '--limit', '0'])
  const labelled = await bd($, [
    'list', '--status', 'open,in_progress,blocked,closed', '--label-pattern', 'attn:*', '--json', '--limit', '0',
  ])
  const broken = [gates, labelled].find(r => r.exitCode !== 0)
  if (broken) {
    const isNoDb = /no beads database/i.test(broken.stderr)

    return {
      isNoDb,
      error: isNoDb
        ? `No beads database found from ${await $.session.cwd()}. Start Claude Code in the project repo (or set BEADS_DIR).`
        : `bd failed: ${truncate(broken.stderr.trim(), 300)}`,
    }
  }

  return { gates: gates.stdout, attn: labelled.stdout, started }
}

const readSnapshot = async ($: Engine, force: boolean): Promise<Reads> => {
  const argv = [...settings.snapshot, ...(force ? settings.snapshotForce : [])]
  const r = await runOnce($, argv, undefined, SNAPSHOT_TIMEOUT_MS, 'snapshot command')
  if (r.exitCode !== 0) {
    return { error: truncate(r.stderr.trim() || `snapshot command exited ${r.exitCode}`, 300) }
  }

  return parseSnapshot(r.stdout)
}

let lastSignature: string | undefined
// When the poll reads bd whatever the signature says: a full refresh
// interval after a success, sooner (backing off) after failures.
let retryAt = Number.NEGATIVE_INFINITY
let failures = 0

const doRefresh = async ($: Engine, force: boolean, known?: string): Promise<void> => {
  const started = await clockNow($)
  // Taken before the reads, so a write landing during them shows next poll.
  const signature = known ?? (await readSignature($))
  const reads = settings.snapshot.length > 0 ? await readSnapshot($, force) : await readDirect($)
  await update($, now, () => started)
  // A failure keeps the last list on show (with no database there is none)
  // and waits before the next try: the check interval, doubling up to the
  // full refresh interval, or sooner if the store changes.
  const fail = async (text: string, isNoDb = false) => {
    if (isNoDb) {
      await update($, items, () => [])
    }
    await update($, error, () => text)
    $.ui.status(isNoDb ? undefined : '⚑ inbox: bd failed (see /inbox)')
    failures += 1
    lastSignature = signature
    retryAt = started + Math.min(settings.refreshMs, settings.checkMs * 2 ** (failures - 1))
  }
  if ('error' in reads) {
    return fail(reads.error, reads.isNoDb)
  }
  let all: AttnItem[]
  try {
    all = parseGates(reads.gates, reads.attn)
  } catch {
    return fail('could not parse bd output')
  }
  failures = 0
  lastSignature = signature
  retryAt = started + settings.refreshMs

  // An answer in flight stays hidden whatever these reads saw; a finished one
  // until reads that began after it. Then bd is trusted again.
  for (const [id, record] of hidden) {
    if (!record.pending && reads.started > record.at) {
      hidden.delete(id)
    }
  }
  const list = all.filter(one => !hidden.has(one.id))
  const present = new Set(all.map(one => one.id))
  await update($, notSaved, reasons =>
    Object.fromEntries(Object.entries(reasons).filter(([id]) => present.has(id) && !hidden.has(id))),
  )
  await update($, items, () => list)
  await update($, error, () => null)
  $.ui.status(statusText(list))

  const fresh = seen === null ? [] : list.filter(one => !seen?.has(one.id))
  seen = new Set([...(seen ?? []), ...list.map(one => one.id)].filter(id => present.has(id)))
  const [first] = fresh
  if (fresh.length === 1 && first) {
    const where = isMixed(list) ? ` in ${first.project}` : ''
    $.ui.toast(`⚑ New ${first.kind}${where}: ${truncate(first.title, 70)} (${first.id})`, {
      timeoutMs: 8000,
    })
  } else if (fresh.length > 1) {
    $.ui.toast(`⚑ ${fresh.length} new items need you · /inbox`, { timeoutMs: 8000 })
  }
}

let running: Promise<void> | null = null
let queued: Promise<void> | null = null

// One refresh at a time: a request while one runs shares it. A forced one
// (after our own write) must not, since the running one may have read before
// the write: it runs once more after it, however many ask.
const refresh = ($: Engine, options: { force?: boolean; signature?: string } = {}): Promise<void> => {
  if (!running) {
    running = doRefresh($, options.force === true, options.signature)
      .catch(async (err: unknown) => {
        await update($, error, () => `refresh failed: ${errorText(err)}`)
      })
      .catch(() => undefined)
      .finally(() => {
        running = null
      })

    return running
  }
  if (!options.force) {
    return running
  }
  queued ??= running.then(() => {
    queued = null

    return refresh($, { force: true })
  })

  return queued
}

// Background refreshes (after writes, bd commands, subagents) belong to a
// session with a person at it; others read bd only when asked.
const refreshSoon = ($: Engine, force = false) => {
  if (isInteractive) {
    void refresh($, { force })
  }
}

// The timer's tick, every check interval. A snapshot command is the cheap
// look itself, so it runs every tick. Otherwise bd is read when the store's
// signature changed, and whatever it says once the list is a full refresh
// interval old (the only reads when there is no signature).
const poll = async ($: Engine) => {
  const isOld = (await clockNow($)) >= retryAt
  if (settings.snapshot.length > 0) {
    // Every tick, except while backing off from a failure.
    return failures === 0 || isOld ? refresh($) : undefined
  }
  const signature = await readSignature($)
  if (signature !== undefined && signature !== lastSignature) {
    return refresh($, { signature })
  }

  return isOld ? refresh($, { signature }) : undefined
}

const showStatus = async ($: Engine) => {
  if (!(await read($, error))) {
    $.ui.status(statusText(await read($, items)))
  }
}

// The bead's own tag wins, so filing never gives a bead a second project.
const projectFor = async ($: Engine, blocks: string | undefined, asked: string | undefined) => {
  if (blocks) {
    const show = await bd($, ['show', blocks, '--json'])
    try {
      const tagged = show.exitCode === 0 ? labelledProject(parseBead(show.stdout, blocks)?.labels ?? []) : undefined
      if (tagged) {
        return tagged
      }
    } catch {
      // unreadable bd output: fall back to the name
    }
  }

  return cleanProject(asked) ?? cleanProject(sessionFolder)
}

// Swaps bd's id for one that is easy to type (letters, alternating hands),
// trying a few in case one is taken. Any other failure keeps bd's id, unless
// the rename landed after all (a timeout).
const retype = async ($: Engine, id: string): Promise<string> => {
  const prefix = settings.typeableIds ? idPrefix(id) : undefined
  if (!prefix) {
    return id
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidate = `${prefix}${typeableSuffix(Math.random)}`
    const renamed = await bd($, ['rename', id, candidate])
    if (renamed.exitCode === 0) {
      return candidate
    }
    if (!isAlreadyExists(renamed.stderr)) {
      const landed = await bd($, ['show', candidate, '--json'])

      return landed.exitCode === 0 ? candidate : id
    }
  }

  return id
}

// The database's id prefix ("ait-"), read once; unknown when bd can't say.
let prefixCache: string | undefined
const issuePrefix = async ($: Engine): Promise<string | undefined> => {
  if (prefixCache === undefined) {
    const got = await bd($, ['config', 'get', 'issue_prefix'])
    const line = got.stdout.split(/\r?\n/).map(one => one.trim()).filter(Boolean).pop()
    if (got.exitCode === 0 && line && /^[A-Za-z0-9][\w-]*$/.test(line)) {
      prefixCache = `${line.replace(/-+$/, '')}-`
    }
  }

  return prefixCache
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string' && one.trim() !== '') : []

// bd create, with a typeable id when it can choose one: not for a child
// (bd numbers those), nor when the caller passed its own --id. A taken id
// is tried again with another; bd writes nothing when it refuses one.
const createBead = async ($: Engine, input: CreateInput): Promise<{ id: string } | { error: string }> => {
  const title = input.title?.replace(/\s+/g, ' ').trim()
  if (!title) {
    return { error: 'a bead needs a title' }
  }
  const description = input.description?.trim() ?? ''
  const extra = strings(input.args)
  const labels = strings(input.labels)
  const deps = strings(input.deps)
  const flag = (name: string, value: string | number | undefined) =>
    value === undefined || String(value).trim() === '' ? [] : [name, String(value).trim()]
  const args = [
    'create', title,
    ...flag('--type', input.type),
    ...flag('--priority', input.priority),
    ...flag('--parent', input.parent),
    ...flag('--assignee', input.assignee),
    ...(labels.length > 0 ? ['--labels', labels.join(',')] : []),
    ...(deps.length > 0 ? ['--deps', deps.join(',')] : []),
    ...(description ? ['--body-file', '-'] : []),
    ...extra,
    '--silent',
  ]
  const run = (more: string[]) => bd($, [...args, ...more], description || undefined)
  const failed = (result: RunResult) => ({ error: result.stderr.trim() || 'bd create failed' })

  const prefix = settings.typeableIds && !input.parent?.trim() && !extra.some(one => one === '--id' || one.startsWith('--id='))
    ? await issuePrefix($)
    : undefined
  if (prefix) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const candidate = `${prefix}${typeableSuffix(Math.random)}`
      const made = await run(['--id', candidate])
      if (made.exitCode === 0) {
        return { id: quickId(made.stdout) ?? candidate }
      }
      if (!isAlreadyExists(made.stderr)) {
        // A timeout may have created it all the same.
        const landed = await bd($, ['show', candidate, '--json'])

        return landed.exitCode === 0 ? { id: candidate } : failed(made)
      }
    }
  }
  const made = await run([])
  if (made.exitCode !== 0) {
    return failed(made)
  }
  const id = quickId(made.stdout)

  return id ? { id } : { error: `bd create printed no id: ${truncate(made.stdout.trim(), 200)}` }
}

const fileGate = async (
  $: Engine,
  kind: AttnKind,
  question: string,
  details: string,
  blocks: string | undefined,
  source: string | undefined,
  project: string | undefined,
): Promise<{ id: string; blocks: string; isGate: boolean } | { error: string }> => {
  const tag = project ? [projectLabel(project)] : []
  const labels = [`attn:${kind}`, ...tag].join(',')
  let target = blocks?.trim()
  if (!target) {
    const made = await createBead($, { title: `Follow up: ${truncate(question, 100)}`, labels: tag })
    if ('error' in made) {
      return made
    }
    target = made.id
  }
  const reason = [details.trim(), source ? `Asked by: ${source}` : ''].filter(Boolean).join('\n\n')

  // Review and feedback hold nothing up: they go on the work bead itself, so
  // the human's notes land where the agent will act on them.
  if (isFeedbackKind(kind)) {
    const c = await bd(
      $,
      ['comments', 'add', target, '-f', '-'],
      `Human ${kind} requested: ${question}${reason ? `\n\n${reason}` : ''}`,
    )
    if (c.exitCode !== 0) {
      return { error: c.stderr.trim() || 'bd comments add failed' }
    }
    await bd($, ['label', 'add', target, labels])

    return { id: target, blocks: target, isGate: false }
  }

  const created = await bd($, [
    'gate', 'create',
    '--type', 'human',
    '--blocks', target,
    '--title', truncate(question.replace(/\s+/g, ' '), 160),
    '--reason', reason || question,
    '--json',
  ])
  if (created.exitCode !== 0) {
    return { error: created.stderr.trim() || 'bd gate create failed' }
  }
  const madeId = createdId(created.stdout)
  if (!madeId) {
    return { error: `the gate may have been created, but bd printed no id (check /inbox before retrying): ${truncate(created.stdout.trim(), 200)}` }
  }
  const id = await retype($, madeId)
  await bd($, ['label', 'add', id, labels])

  return { id, blocks: target, isGate: true }
}

// ---- answering ----

type Saved = { isSaved: true; note: string } | { isSaved: false; stderr: string }

const savedNote = (createdAt: string | undefined, at: number) =>
  createdAt === undefined
    ? ' (this answer was already saved, so it wasn\'t added again)'
    : ` (this answer was already saved ${age(createdAt, at)} ago, so it wasn't added again)`

// Every human comment goes through here: the text on stdin (cmd.exe would cut
// an argument at its first newline), never twice for one answer.
const addComment = async ($: Engine, beadId: string, text: string): Promise<Saved> => {
  if (labelStuck.get(beadId) === text.trim()) {
    return { isSaved: true, note: savedNote(undefined, 0) }
  }
  const alreadySaved = async () => {
    const list = await bd($, ['comments', beadId, '--json'])
    if (list.exitCode !== 0) {
      return undefined
    }
    try {
      const parsed = jsonFrom(list.stdout, [])

      return Array.isArray(parsed) ? recentDuplicate(parsed as RawComment[], text, await clockNow($)) : undefined
    } catch {
      return undefined
    }
  }
  let last: RunResult | undefined
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const earlier = await alreadySaved()
    if (earlier !== undefined) {
      return { isSaved: true, note: savedNote(earlier, await clockNow($)) }
    }
    last = await bd($, ['comments', 'add', beadId, '-f', '-'], text)
    if (last.exitCode === 0) {
      return { isSaved: true, note: '' }
    }
    // A timed-out add may have landed: look again before a second one.
    if (last.exitCode !== TIMED_OUT) {
      break
    }
  }

  return { isSaved: false, stderr: last?.stderr ?? '' }
}

// Removes the attn label after the comment saved; remembers a failure so the
// same answer again retries only the label.
const removeLabel = async ($: Engine, beadId: string, label: string, comment: string) => {
  const r = await bd($, ['label', 'remove', beadId, label])
  if (r.exitCode === 0) {
    labelStuck.delete(beadId)

    return undefined
  }
  labelStuck.set(beadId, comment.trim())

  return `couldn't remove ${label}, so it stays in the inbox and answering again will retry (${cut(r.stderr)})`
}

// What one answer's writes came to. `stays`: the item goes back in the inbox.
// `recorded`: the answer is saved somewhere, partial or not.
type Outcome = { text: string; context?: string[]; stays: boolean; recorded: boolean }

const withProblems = (text: string, problems: string[]) =>
  problems.length === 0 ? `${text}.` : `${text}; but ${problems.join('; ')}.`

// Leaves the human's review or feedback on the work bead for the agent to
// address: a comment, the human-feedback label in place of the attn: one, and
// the bead reopened when it was closed so it shows in bd ready again.
const leaveFeedback = async (
  $: Engine,
  beadId: string,
  kind: AttnKind,
  notes: string,
  attnLabel: string | undefined,
): Promise<{ saved: Saved; problems: string[]; isLabelStuck: boolean }> => {
  const comment = `Human ${kind}: ${notes}`
  const saved = await addComment($, beadId, comment)
  if (!saved.isSaved) {
    return { saved, problems: [], isLabelStuck: false }
  }
  const problems: string[] = []
  const stuck = attnLabel ? await removeLabel($, beadId, attnLabel, comment) : undefined
  if (stuck) {
    problems.push(stuck)
  }
  const added = await bd($, ['label', 'add', beadId, FEEDBACK_LABEL])
  if (added.exitCode !== 0) {
    problems.push(`couldn't add ${FEEDBACK_LABEL} (${cut(added.stderr)})`)
  }
  const show = await bd($, ['show', beadId, '--json'])
  if (show.exitCode === 0 && /"status":\s*"closed"/.test(show.stdout)) {
    const reopened = await bd($, ['reopen', beadId])
    if (reopened.exitCode !== 0) {
      problems.push(`couldn't reopen ${beadId} (${cut(reopened.stderr)})`)
    }
  }

  return { saved, problems, isLabelStuck: stuck !== undefined }
}

const feedbackContext = (beadId: string, kind: AttnKind, title: string, notes: string) =>
  `[bead-inbox] The human left ${kind} on ${beadId}${title}: ${notes}. It is a comment on ${beadId}, which is labelled ${FEEDBACK_LABEL} (and reopened if it was closed). Address it, then remove the ${FEEDBACK_LABEL} label.`

const writeAnswer = async ($: Engine, item: AttnItem, answer: string): Promise<Outcome> => {
  const id = item.id
  const title = ` ("${truncate(item.title, 80)}")`

  if (isFeedbackKind(item.kind)) {
    // An older review/feedback gate still has to close to unblock its bead;
    // the notes go on that bead either way.
    const target = item.isGate ? item.blocks : item.id
    if (item.isGate) {
      const r = await closeGate($, id, `Human ${item.kind} left on ${target ?? 'the gate'}`)
      if (r.exitCode !== 0) {
        return { text: `Could not resolve ${id}: ${r.stderr.trim()}`, stays: true, recorded: false }
      }
    }
    if (!target) {
      return { text: `Resolved ${id}.`, stays: false, recorded: true }
    }
    const left = await leaveFeedback($, target, item.kind, answer, item.isGate ? undefined : item.label)
    if (!left.saved.isSaved) {
      return item.isGate
        ? { text: `Resolved ${id}; but couldn't comment on ${target} (${cut(left.saved.stderr)}).`, stays: false, recorded: true }
        : { text: `Could not comment on ${target}: ${left.saved.stderr.trim()}`, stays: true, recorded: false }
    }

    return {
      text: withProblems(`Left ${item.kind} on ${target}${left.saved.note}`, left.problems),
      context: [feedbackContext(target, item.kind, title, answer)],
      stays: left.isLabelStuck,
      recorded: true,
    }
  }

  // A labelled ordinary issue is work, not a gate: record the answer on it and
  // take the label off, leaving it open for the agent to carry on.
  if (!item.isGate) {
    const comment = `Human answer: ${answer}`
    const saved = await addComment($, id, comment)
    if (!saved.isSaved) {
      return { text: `Could not comment on ${id}: ${saved.stderr.trim()}`, stays: true, recorded: false }
    }
    const stuck = item.label ? await removeLabel($, id, item.label, comment) : undefined

    return {
      text: withProblems(`Answered ${id}${saved.note}`, stuck ? [stuck] : []),
      context: [`[bead-inbox] The human answered ${id}${title}: ${answer}. The answer is a comment on ${id}.`],
      stays: stuck !== undefined,
      recorded: true,
    }
  }

  const r = await closeGate($, id, answer)
  if (r.exitCode !== 0) {
    return { text: `Could not resolve ${id}: ${r.stderr.trim()}`, stays: true, recorded: false }
  }
  const problems: string[] = []
  let note = ''
  if (item.blocks) {
    const saved = await addComment($, item.blocks, `Human answer to ${id} (${item.title}): ${answer}`)
    if (saved.isSaved) {
      note = saved.note
    } else {
      problems.push(`couldn't comment on ${item.blocks} (${cut(saved.stderr)})`)
    }
  }
  const unblocked = item.blocks ? ` ${item.blocks} is unblocked.` : ''

  return {
    text: withProblems(`Resolved ${id}${note}`, problems),
    context: [`[bead-inbox] The human answered gate ${id}${title}: ${answer}.${unblocked}`],
    stays: false,
    recorded: true,
  }
}

// Tells an outside dispatcher at once; never awaited, its failures ignored.
// What was answered goes as named arguments, the command's whole input.
const runOnAnswered = ($: Engine, id: string, blocks: string | undefined) => {
  if (settings.onAnswered.length === 0) {
    return
  }
  const argv = [...settings.onAnswered, '--id', id, ...(blocks ? ['--blocks', blocks] : [])]
  void $.process.run(argv, { timeoutMs: ON_ANSWERED_TIMEOUT_MS }).catch(() => undefined)
}

// The item leaves the inbox before the first bd write (which can wait minutes
// on the database lock); if the writes fail it comes back where it was, with
// the reason.
// The item an answer is for: listed, hidden by an answer moments ago, or
// looked up in bd (an id typed by hand, or one the poll hasn't seen yet).
const itemFor = async ($: Engine, typed: string): Promise<{ item: AttnItem; position: number } | { text: string }> => {
  const list = await read($, items)
  const index = list.findIndex(one => one.id === typed)
  const listed = list[index]
  if (listed) {
    return { item: listed, position: index }
  }
  const earlier = hidden.get(typed)
  if (earlier) {
    return { item: earlier.item, position: earlier.position }
  }
  const show = await bd($, ['show', typed, '--json'])
  if (show.exitCode !== 0) {
    return { text: `Could not look up ${typed}: ${show.stderr.trim()}` }
  }
  const found = lookupItem(show.stdout, typed)

  return 'reason' in found ? { text: `Nothing answered: ${found.reason}.` } : { item: found, position: list.length }
}

const resolve = async ($: Engine, typed: string, answer: string): Promise<CommandRunResult> => {
  const target = await itemFor($, typed)
  if ('text' in target) {
    return { text: target.text }
  }
  const { item, position } = target
  const id = item.id
  // One answer per item at a time: a second would overwrite the first's
  // record, and its failure would bring back an item the first answered.
  if (hidden.get(id)?.pending) {
    return { text: `An answer to ${id} is still saving; nothing else was sent. Try again once it finishes if it fails.` }
  }
  hidden.set(id, { pending: true, at: 0, item, position })
  await update($, notSaved, reasons => Object.fromEntries(Object.entries(reasons).filter(([one]) => one !== id)))
  await update($, items, all => all.filter(one => one.id !== id))
  await showStatus($)
  let outcome: Outcome
  try {
    outcome = await writeAnswer($, item, answer)
  } catch (err) {
    outcome = { text: `Could not answer ${id}: ${errorText(err)}`, stays: true, recorded: false }
  }
  if (outcome.stays) {
    hidden.delete(id)
    await update($, items, all =>
      all.some(one => one.id === id) ? all : [...all.slice(0, position), item, ...all.slice(position)],
    )
    await update($, notSaved, reasons => ({ ...reasons, [id]: outcome.text }))
  } else {
    hidden.set(id, { pending: false, at: await clockNow($), item, position })
  }
  await showStatus($)
  if (outcome.recorded) {
    refreshSoon($, true)
    // Once per answer: a partly saved one (its label stuck) has told the
    // dispatcher already, so its retry doesn't again.
    if (kicked.get(id) !== answer) {
      runOnAnswered($, id, item.blocks)
    }
    if (outcome.stays) {
      kicked.set(id, answer)
    } else {
      kicked.delete(id)
    }
  }

  return outcome.recorded && outcome.context ? { text: outcome.text, context: outcome.context } : { text: outcome.text }
}

// A pane button: say so at once, then the result, without holding the press.
const pressAnswer = ($: Engine, id: string, answer: string) => {
  $.ui.toast(`${id}: saving…`, { timeoutMs: 4000 })
  void resolve($, id, answer).then(
    r => $.ui.toast(r.text ?? `${id}: done`, { timeoutMs: 10_000 }),
    (err: unknown) => $.ui.toast(`${id}: failed: ${errorText(err)}`, { timeoutMs: 15_000 }),
  )
}

// Names the command and the cause, never a bare "see the debug log".
const failed = (_$: unknown, e: { command?: string }, next: { error?: { kind?: string; message?: string } }) => ({
  text: `bead-inbox: /${e.command ?? 'command'} failed: ${next.error?.message || next.error?.kind || 'unknown error'}`,
})

// The host may leave `args` out (a bare /inbox).
const argsOf = (e: { args?: string }): string => (e.args ?? '').trim()

// Runs `act` on the full id of what the person typed ("u1y" for "ait-u1y").
// Just after a reload the list is empty until the next poll, so a miss
// refreshes it once before the id goes to bd as typed.
const withId = async ($: Engine, typed: string, act: (id: string) => Promise<CommandRunResult>) => {
  const inList = (id: string) => read($, items).then(list => list.some(one => one.id === id))
  let match = matchId(await read($, items), typed)
  if ('id' in match && !(await inList(match.id)) && !hidden.has(match.id)) {
    await refresh($)
    match = matchId(await read($, items), typed)
  }
  if ('ambiguous' in match) {
    return { text: `"${typed}" could be ${match.ambiguous.join(' or ')}: give the full id.` }
  }

  return act(match.id)
}

// Opens the bead in a pane of its own (one per bead), then loads its full
// record, its comments and, for a gate, the bead it blocks.
const openBead = async ($: Engine, beadId: string) => {
  const paneId = paneIdFor(beadId)
  await update($, loading, ids => [...ids.filter(one => one !== paneId), paneId])
  // Draw what the inbox already knows at once; bd fills in the rest.
  const item = (await read($, items)).find(one => one.id === beadId)
  if (item) {
    await update($, views, all => (all[paneId] ? all : { ...all, [paneId]: previewOf(item) }))
  }
  void $.ui.open({ id: paneId, title: beadId }).catch(() => undefined)
  const shown = await loadBead($, beadId, item?.blocks)
  await update($, views, all => ({ ...all, [paneId]: shown }))
  await update($, loading, ids => ids.filter(one => one !== paneId))
}

// The bead's full record, its comments and, for a gate, the bead it blocks.
const loadBead = async ($: Engine, beadId: string, blocksId: string | undefined): Promise<BeadView> => {
  // One bd run for the bead, its comments and the bead it blocks: each run
  // costs about a second, more while the poll or an agent holds the database.
  const show = await bd($, ['show', beadId, ...(blocksId ? [blocksId] : []), '--include-comments', '--json'])
  let view: BeadView | undefined
  if (show.exitCode === 0) {
    try {
      view = parseBead(show.stdout, beadId, blocksId)
      // A gate the inbox doesn't list (opened from a link): fetch its target.
      const target = view && !view.blocks && !blocksId ? gateTarget(view.sections[0]?.text) : undefined
      if (target) {
        const both = await bd($, ['show', beadId, target, '--include-comments', '--json'])
        view = both.exitCode === 0 ? (parseBead(both.stdout, beadId, target) ?? view) : view
      }
    } catch {
      view = undefined
    }
  }
  return view ?? {
    id: beadId, title: '', status: '', type: '', priority: null, labels: [], createdAt: '', updatedAt: '',
    sections: [], deps: [], comments: [],
    error: show.exitCode === 0 ? 'could not read bd output' : truncate(show.stderr.trim() || `bd show ${beadId} failed`, 300),
  }
}

// What the list commands reply: bd's error, an empty note, or the items.
const replyWith = async ($: Engine, list: AttnItem[] | undefined, empty: string, details: boolean) => {
  const failure = await read($, error)
  const all = await read($, items)
  if (failure && all.length === 0) {
    return { text: failure }
  }
  const stale = failure ? `${failure}\nThe last list read before that:\n\n` : ''
  if (!list || list.length === 0) {
    return { text: stale + empty }
  }

  return {
    text: stale + listText(list, await read($, now), { details, projects: isMixed(all) }),
  }
}

const previewOf = (item: AttnItem): BeadView => ({
  id: item.id,
  title: item.title,
  status: '',
  type: item.isGate ? 'gate' : '',
  priority: null,
  labels: item.label ? [item.label] : [],
  createdAt: item.createdAt,
  updatedAt: '',
  sections: item.details ? [{ heading: 'Details', text: item.details }] : [],
  deps: [],
  comments: [],
  blocks: item.blocks ? { id: item.blocks, title: '', status: '', type: '', description: '' } : undefined,
})

const fillPrompt = ($: Engine, text: string) => $.prompt.fill({ text, mode: 'replace' })

// Sets the pane's filter and brings its top (the filter bar) into view.
const setFilter = async ($: Engine, next: InboxFilter) => {
  await update($, filter, () => next)
  await $.ui.scroll({ to: 'start', in: PANE }).catch(() => undefined)
}

export const register: Register = (on, options) => {
  settings = readSettings(options)

  on('session.start', async ($, e, next) => {
    sessionFolder = folderName(e.cwd)
    isInteractive = e.isInteractive === true
    await $.tool.register({
      name: TOOL,
      description:
        'File a question for the human as a beads human gate, shown in their persistent inbox. Use for decisions, approvals, questions only the human can answer, reviews and feedback. Returns at once with the gate id; do not wait for the answer.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...KINDS] },
          question: { type: 'string', description: 'The question in one line' },
          details: {
            type: 'string',
            description: 'Context, the options (A/B/C) and your recommendation',
          },
          blocks: {
            type: 'string',
            description: 'The bead id this question holds up, if any; otherwise a follow-up bead is made',
          },
          project: {
            type: 'string',
            description: "The project this concerns, shown as a tag in the inbox. Defaults to the session's folder name; a project already on the `blocks` bead takes precedence",
          },
        },
        required: ['kind', 'question'],
      },
    })
    await $.tool.register({
      name: CREATE_TOOL,
      description:
        'Create a beads issue, as `bd create` does, with an id that is quick for the human to type. Use it instead of `bd create` or `bd q`. Returns the new id.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'The title in one line' },
          description: { type: 'string', description: 'The description (any length, newlines kept)' },
          type: { type: 'string', description: 'bug, feature, task, epic, chore, decision, spike, story or milestone (bd defaults to task)' },
          priority: { type: 'string', description: '0-4 or P0-P4, 0 highest (bd defaults to 2)' },
          labels: { type: 'array', items: { type: 'string' } },
          deps: { type: 'array', items: { type: 'string' }, description: "As bd create --deps takes them: 'id', 'blocks:id', 'discovered-from:id', ..." },
          parent: { type: 'string', description: 'Parent bead id for a child (bd numbers child ids itself)' },
          assignee: { type: 'string' },
          args: { type: 'array', items: { type: 'string' }, description: 'Any other bd create flags, one argument per item, e.g. ["--acceptance", "Tests pass"]' },
        },
        required: ['title'],
      },
    })
    for (const command of [
      { name: 'inbox', description: 'Show beads that need your attention', argumentHint: '[kind] [project:<name>]' },
      { name: 'inbox-list', description: 'List the inbox as text, with details', argumentHint: '[kind|project]' },
      { name: 'inbox-search', description: 'Find inbox items holding every word', argumentHint: '<words>' },
      { name: 'inbox-show', description: 'Show a bead as text: details, comments, what it blocks', argumentHint: '<bead-id>' },
      { name: 'answer', description: 'Answer a human gate', argumentHint: '<gate-id> <answer>' },
      { name: 'approve', description: 'Approve a human gate', argumentHint: '<gate-id> [note]' },
      { name: 'reject', description: 'Reject a human gate', argumentHint: '<gate-id> <reason>' },
      { name: 'inbox-dismiss', description: 'Dismiss an item without an answer', argumentHint: '<id>' },
      { name: 'inbox-help', description: 'How to use the bead-inbox plugin' },
      { name: 'inbox-open', description: 'Open a bead in its own pane', argumentHint: '<bead-id>' },
    ]) {
      await $.command.register({ ...command, immediate: true })
    }
    // Only a session with a person at it keeps the band and the pane fresh:
    // background and -p sessions would only add to the lock contention.
    if (isInteractive) {
      $.clock.every(settings.checkMs, () => void poll($))
      void refresh($)
      void $.ui.open({ id: PANE, title: 'Needs you' }).catch(() => undefined)
    }

    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)

    return {
      sections: [...composed.sections, { id: `${PLUGIN}:guidance`, text: GUIDANCE, scope: 'session' }],
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const started = await next({ ...e, prompt: e.prompt + SUBAGENT_GUIDANCE })
    if (!started.deny && started.agentId) {
      askedBy.set(started.agentId, e.description || e.subagentType)
    }

    return started
  })

  on('tool.call', { tool: CREATE_TOOL_ID }, async ($, e) => {
    const made = await createBead($, e as unknown as CreateInput)

    return 'error' in made ? { deny: `Could not create the bead: ${made.error}` } : { result: `Created ${made.id}.` }
  }).catch(() => ({
    deny: 'create_bead hit an internal error. The bead may already exist: check `bd list` before trying again.',
  }))

  on('tool.call', { tool: 'mcp__bead-inbox__ask_human' }, async ($, e) => {
    const input = e as unknown as AskInput & { agentId?: string }
    const question = input.question?.trim()
    if (!question) {
      return { deny: 'ask_human needs a question.' }
    }
    if (input.agentId) {
      filedBy.add(input.agentId)
    }
    const source = input.agentId ? (askedBy.get(input.agentId) ?? 'a subagent') : 'manager'
    const kind = isKind(input.kind) ? input.kind : 'question'
    const blocks = input.blocks?.trim() || undefined
    const project = await projectFor($, blocks, input.project)

    // A retry of a call that filed but failed to answer must not file again,
    // so the check reads past a snapshot reader's cache.
    await refresh($, { force: true })
    const existing = (await read($, items)).find(
      one =>
        isRepeat(one, question, project) ||
        (isFeedbackKind(kind) && blocks !== undefined && one.id === blocks && one.kind === kind),
    )
    if (existing) {
      return {
        result: `Already in the human's inbox as ${existing.id}; nothing new was filed. Carry on with other work.`,
      }
    }

    const filed = await fileGate($, kind, question, input.details ?? '', blocks, source, project)
    if ('error' in filed) {
      return { deny: `Could not file the question: ${filed.error}` }
    }
    refreshSoon($, true)

    return {
      result: filed.isGate
        ? `Filed human gate ${filed.id} blocking ${filed.blocks}. The human sees it in their inbox. Carry on with other work; the answer will be the gate's close reason and a comment on ${filed.blocks}.`
        : `Asked the human for ${kind} on ${filed.id} (labelled attn:${kind}; nothing is blocked). Carry on. Their notes will arrive as a comment on ${filed.id}, which will then carry the ${FEEDBACK_LABEL} label until you address them.`,
    }
  }).catch(() => ({
    deny: 'ask_human hit an internal error. The question may already be filed: do not retry; tell the human to check /inbox.',
  }))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if ((e.tool === 'Bash' && /\bbd\b/.test(e.command)) || e.tool === 'Agent') {
      refreshSoon($)
    }

    return ran
  })

  // Backup for subagents that asked in prose: pull the questions out with a
  // model, outside the main context, and file them as gates. Off when the
  // agents file their own.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    const agentId = e.agentId
    if (
      settings.autoExtract &&
      agentId &&
      e.reason === 'answer' &&
      !filedBy.has(agentId) &&
      mightHoldQuestions(e.answer)
    ) {
      void (async () => {
        const r = await $.model.complete({
          model: settings.extractorModel,
          system: EXTRACT_SYSTEM,
          prompt: e.answer.slice(-16_000),
          maxTokens: 2000,
          effort: 'low',
          timeoutMs: 60_000,
        })
        if (!r.isAnswered) {
          return
        }
        const source = `${askedBy.get(agentId) ?? 'a subagent'} (auto-extracted)`
        const project = await projectFor($, undefined, undefined)
        for (const one of parseExtracted(r.text)) {
          await fileGate($, one.kind, one.question, one.details, undefined, source, project)
        }
        refreshSoon($, true)
      })().catch(() => undefined)
    }

    return done
  })

  on('command.run', { command: 'inbox-open' }, async ($, e) => {
    const beadId = argsOf(e).split(/\s+/)[0]
    if (!beadId) {
      return { text: 'Usage: /inbox-open <bead-id>' }
    }

    return withId($, beadId, async id => {
      await openBead($, id)

      return { text: `Opened ${id}.` }
    })
  }).catch(failed)

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    const paneId = e.requestId
    if (!paneId.startsWith('bead-') || paneId === HELP_PANE || paneId === PANE) {
      return next(e)
    }
    const { Box, Button, Link, Text } = $.ui.resolve(e)
    // Inline markdown links drawn as links; the rest stays plain, in order.
    const linked = (text: string) =>
      splitLinks(text).map(run => (run.href ? <Link href={run.href}>{run.text}</Link> : run.text))
    const view = (await read($, views))[paneId]
    const isLoading = (await read($, loading)).includes(paneId)
    if (!view) {
      return <Text dimColor>{isLoading ? 'Loading…' : 'Nothing loaded. Use /inbox-open <id>.'}</Text>
    }
    const close = <Button key="close" label="Close" dimColor onPress={() => $.ui.close({ id: paneId })} />
    if (view.error) {
      return (
        <Box flexDirection="column">
          <Text color="warning" wrap="wrap">
            {view.id}: {view.error}
          </Text>
          {close}
        </Box>
      )
    }
    const list = await read($, items)
    const item = list.find(one => one.id === view.id)
    const reason = (await read($, notSaved))[view.id]
    const project = isMixed(list) ? (item?.project ?? projectOf(view.id, view.labels)) : undefined
    const colorOf = projectColors(list.map(one => one.project))
    const meta = [
      view.type,
      view.status,
      view.priority === null ? '' : `P${view.priority}`,
      view.assignee ? `@${view.assignee}` : '',
      view.labels.length > 0 ? view.labels.join(', ') : '',
    ].filter(Boolean)

    return (
      <Box flexDirection="column">
        <Text bold wrap="wrap">
          {project ? (
            <Text color={CHIP_TEXT} backgroundColor={colorOf(project)}>
              {chipText(project)}
            </Text>
          ) : null}
          {project ? ' ' : ''}
          {view.title} <Text dimColor>{view.id}</Text>
        </Text>
        <Text dimColor wrap="wrap">
          {meta.join(' · ')}
          {isLoading ? ' · refreshing…' : ''}
        </Text>
        <Text dimColor>
          created {view.createdAt} · updated {view.updatedAt}
        </Text>
        {reason ? (
          <Text color="warning" wrap="wrap">
            Not saved: {reason}
          </Text>
        ) : null}
        <Box flexDirection="row" gap={1} marginTop={1}>
          {item?.kind === 'approval' ? (
            <Button key="approve" label="Approve" onPress={() => pressAnswer($, view.id, 'APPROVED')} />
          ) : null}
          {item ? (
            <Button
              key="answer"
              label={item.kind === 'approval' ? 'Reject…' : 'Answer…'}
              onPress={() => fillPrompt($, `/${item.kind === 'approval' ? 'reject' : 'answer'} ${view.id} `)}
            />
          ) : null}
          <Button key="reload" label="Refresh" dimColor onPress={() => openBead($, view.id)} />
          {close}
        </Box>
        {view.sections.map(section => (
          <Box key={section.heading} flexDirection="column" marginTop={1}>
            <Text bold color="claude">
              {section.heading}
            </Text>
            <Text wrap="wrap">{linked(section.text)}</Text>
          </Box>
        ))}
        {view.blocks ? (
          <Box key="blocks" flexDirection="column" marginTop={1}>
            <Text bold color="claude">
              Blocks
            </Text>
            <Box flexDirection="row" gap={1}>
              <Button key={`open:${view.blocks.id}`} label={view.blocks.id} plain onPress={() => openBead($, view.blocks?.id ?? '')} />
              <Text wrap="wrap">
                {view.blocks.title} <Text dimColor>({view.blocks.type}, {view.blocks.status})</Text>
              </Text>
            </Box>
            {view.blocks.description ? (
              <Text dimColor wrap="wrap">
                {linked(truncate(view.blocks.description, 1500))}
              </Text>
            ) : null}
          </Box>
        ) : null}
        {view.deps.length > 0 ? (
          <Box key="deps" flexDirection="column" marginTop={1}>
            <Text bold color="claude">
              Depends on ({view.deps.length})
            </Text>
            {view.deps.map(dep => (
              <Box key={`dep:${dep.id}`} flexDirection="row" gap={1}>
                <Button key={`open:${dep.id}`} label={dep.id} plain onPress={() => openBead($, dep.id)} />
                <Text wrap="truncate-end">
                  {dep.title} <Text dimColor>({dep.type}, {dep.status})</Text>
                </Text>
              </Box>
            ))}
          </Box>
        ) : null}
        <Box key="comments" flexDirection="column" marginTop={1}>
          <Text bold color="claude">
            Comments ({view.comments.length})
          </Text>
          {view.comments.map(comment => (
            <Box flexDirection="column" marginBottom={1}>
              <Text dimColor>
                {comment.author} · {comment.createdAt}
              </Text>
              <Text wrap="wrap">{linked(comment.text)}</Text>
            </Box>
          ))}
        </Box>
      </Box>
    )
  })

  // The commands section as text too: a remote client may not show the pane.
  on('command.run', { command: 'inbox-help' }, async $ => {
    await $.ui.open({ id: HELP_PANE, title: 'Inbox help' }).catch(() => undefined)
    const commands = HELP.find(([heading]) => heading === 'Commands')?.[1] ?? []

    return { text: ['Inbox help opened. Commands:', ...commands].join('\n') }
  }).catch(failed)

  on('ui.render', { component: 'Pane', requestId: HELP_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {HELP.map(([heading, lines]) => (
          <Box key={heading} flexDirection="column" marginBottom={1}>
            <Text bold color="claude">
              {heading}
            </Text>
            {lines.map(line => (
              <Text wrap="wrap">{line}</Text>
            ))}
          </Box>
        ))}
      </Box>
    )
  })

  // Each list command replies in text as well, so it reads the same over
  // Remote Control, where the band and the pane may not show.
  on('command.run', { command: 'inbox' }, async ($, e) => {
    await setFilter($, parseInboxArgs(argsOf(e)))
    await refresh($)
    // Where nothing draws a pane the reply below still answers.
    await $.ui.open({ id: PANE, title: 'Needs you' }).catch(() => undefined)
    const list = await read($, items)
    const chosen = await read($, filter)
    const shown = isFiltered(chosen) ? applyFilter(list, chosen) : list
    const reply = await replyWith($, shown, list.length === 0 ? 'Nothing needs you.' : 'Nothing matches the filter.', false)
    if (shown.length === 0) {
      return list.length === 0 || (await read($, error)) ? reply : { text: `0 of ${list.length} items need you: ${reply.text}` }
    }
    const count = isFiltered(chosen)
      ? `${shown.length} of ${list.length} item${list.length === 1 ? ' needs' : 's need'} you`
      : `${list.length} item${list.length === 1 ? ' needs' : 's need'} you`

    return { text: `${count}:\n\n${reply.text}` }
  }).catch(failed)

  on('command.run', { command: 'inbox-list' }, async ($, e) => {
    await refresh($)
    const list = await read($, items)
    const word = argsOf(e)
    const narrowed = filterItems(list, word)
    if (!narrowed && list.length > 0) {
      const projects = [...new Set(list.map(one => one.project))].join(', ')

      return { text: `"${word}" is neither a kind (${KINDS.map(kind => TAG[kind]).join(', ')}) nor a project in the inbox (${projects}).` }
    }

    return replyWith($, narrowed, word ? `Nothing in the inbox for "${word}".` : 'Nothing needs you.', true)
  }).catch(failed)

  on('command.run', { command: 'inbox-search' }, async ($, e) => {
    const query = argsOf(e)
    if (!query) {
      return { text: 'Usage: /inbox-search <words>' }
    }
    await refresh($)

    return replyWith($, searchItems(await read($, items), query), `No inbox item matches "${query}".`, true)
  }).catch(failed)

  on('command.run', { command: 'inbox-show' }, async ($, e) => {
    const beadId = argsOf(e).split(/\s+/)[0]
    if (!beadId) {
      return { text: 'Usage: /inbox-show <bead-id>' }
    }

    return withId($, beadId, async id => {
      const item = (await read($, items)).find(one => one.id === id)
      const view = await loadBead($, id, item?.blocks)
      const how = item?.kind === 'approval' ? `/approve ${id} [note] or /reject ${id} <reason>` : `/answer ${id} <text>`
      const reason = (await read($, notSaved))[id]
      const body = item && !view.error ? `${beadText(view)}\n\nReply: ${how}` : beadText(view)

      return { text: reason ? `Not saved: ${reason}\n\n${body}` : body }
    })
  }).catch(failed)

  on('command.run', { command: 'inbox-dismiss' }, async ($, e) => {
    const beadId = argsOf(e).split(/\s+/)[0]
    if (!beadId) {
      return { text: 'Usage: /inbox-dismiss <id>' }
    }

    return withId($, beadId, id => resolve($, id, DISMISSED))
  }).catch(failed)

  on('command.run', { command: 'answer' }, async ($, e) => {
    const parsed = splitIdAndText(argsOf(e))
    if (!parsed?.text) {
      return { text: 'Usage: /answer <gate-id> <answer>' }
    }

    return withId($, parsed.id, id => resolve($, id, parsed.text))
  }).catch(failed)

  on('command.run', { command: 'approve' }, async ($, e) => {
    const parsed = splitIdAndText(argsOf(e))
    if (!parsed) {
      return { text: 'Usage: /approve <gate-id> [note]' }
    }

    return withId($, parsed.id, id => resolve($, id, parsed.text ? `APPROVED. ${parsed.text}` : 'APPROVED'))
  }).catch(failed)

  on('command.run', { command: 'reject' }, async ($, e) => {
    const parsed = splitIdAndText(argsOf(e))
    if (!parsed?.text) {
      return { text: 'Usage: /reject <gate-id> <reason>' }
    }

    return withId($, parsed.id, id => resolve($, id, `REJECTED: ${parsed.text}`))
  }).catch(failed)

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await read($, items)
    if (e.props.hasSurvey || list.length === 0) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const at = await read($, now)
    const more = list.length - BAND_ROWS
    const mixed = isMixed(list)
    const colorOf = projectColors(list.map(one => one.project))

    return (
      <Box flexDirection="column">
        {list.slice(0, BAND_ROWS).map(item => (
          <Text wrap="truncate-end">
            <Text color={COLOR[item.kind]}>⚑ [{TAG[item.kind]}]</Text>{' '}
            {mixed ? (
              <Text color={CHIP_TEXT} backgroundColor={colorOf(item.project)}>
                {chipText(item.project)}
              </Text>
            ) : null}
            {mixed ? ' ' : ''}
            {item.title}{' '}
            <Text dimColor>
              {item.id} · {age(item.createdAt, at)}
            </Text>
          </Text>
        ))}
        <Text dimColor>
          {more > 0 ? `+${more} more · ` : ''}/inbox for details · /answer {'<id> <text>'}
        </Text>
      </Box>
    )
  })

  // Every item, grouped by kind; the pane scrolls.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const list = await read($, items)
    const failure = await read($, error)
    const at = await read($, now)
    const chosen = await read($, filter)
    const reasons = await read($, notSaved)

    if (failure && list.length === 0) {
      return <Text color="warning" wrap="wrap">{failure}</Text>
    }
    const filtered = isFiltered(chosen)
    if (list.length === 0 && !filtered) {
      return <Text dimColor>Nothing needs you. Gates filed by agents show here.</Text>
    }

    const shown = filtered ? applyFilter(list, chosen) : list
    const mixed = isMixed(list)
    const colorOf = projectColors(list.map(one => one.project))
    const rows: RenderChildren[] = []
    if (failure) {
      rows.push(
        <Box key="failure" marginBottom={1}>
          <Text color="warning" wrap="wrap">
            {failure} Showing the last list read.
          </Text>
        </Box>,
      )
    }
    if (filtered) {
      rows.push(
        <Box key="filter" flexDirection="row" gap={1} marginBottom={1}>
          <Text wrap="wrap">{filterText(chosen, shown.length, list.length)}</Text>
          <Button key="filter:clear" label="Clear" dimColor onPress={() => setFilter($, {})} />
        </Box>,
      )
    }
    if (shown.length === 0) {
      rows.push(<Text dimColor>Nothing matches the filter.</Text>)
    }
    for (const kind of KINDS) {
      const group = shown.filter(one => one.kind === kind)
      if (group.length === 0) {
        continue
      }
      rows.push(
        <Text bold color={COLOR[kind]}>
          {TAG[kind].toUpperCase()} ({group.length})
        </Text>,
      )
      for (const item of group) {
        const reason = reasons[item.id]
        rows.push(
          <Box key={item.id} flexDirection="column" marginBottom={1}>
            <Box flexDirection="row" gap={1}>
              {mixed ? (
                <Button
                  key={`${item.id}:tag`}
                  plain
                  onPress={() => setFilter($, { ...chosen, project: item.project })}
                >
                  <Text color={CHIP_TEXT} backgroundColor={colorOf(item.project)}>
                    {chipText(item.project)}
                  </Text>
                </Button>
              ) : null}
              <Text wrap="wrap">
                <Text bold>{item.title}</Text>{' '}
                <Text dimColor>
                  {item.id}
                  {item.blocks ? ` → ${item.blocks}` : ''} · {age(item.createdAt, at)}
                </Text>
              </Text>
            </Box>
            {reason ? (
              <Text color="warning" wrap="wrap">
                Not saved: {reason}
              </Text>
            ) : null}
            {item.details ? (
              <Text dimColor wrap="wrap">
                {truncate(item.details, 600)}
              </Text>
            ) : null}
            <Box flexDirection="row" gap={1}>
              <Button key={`${item.id}:open`} label="Open" onPress={() => openBead($, item.id)} />
              {item.kind === 'approval' ? (
                <Button key={`${item.id}:approve`} label="Approve" onPress={() => pressAnswer($, item.id, 'APPROVED')} />
              ) : null}
              {item.kind === 'approval' ? (
                <Button key={`${item.id}:reject`} label="Reject…" onPress={() => fillPrompt($, `/reject ${item.id} `)} />
              ) : (
                <Button key={`${item.id}:answer`} label="Answer…" onPress={() => fillPrompt($, `/answer ${item.id} `)} />
              )}
              <Button
                key={`${item.id}:dismiss`}
                label="Dismiss"
                dimColor
                onPress={() => pressAnswer($, item.id, DISMISSED)}
              />
            </Box>
          </Box>,
        )
      }
    }

    return <Box flexDirection="column">{rows}</Box>
  })
}
