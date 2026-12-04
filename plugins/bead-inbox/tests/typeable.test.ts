import { expect, test } from 'claude-code/testing'
import { idPrefix, isTypeable, LEFT_HAND, RIGHT_HAND, typeableSuffix } from '../hooks/lib'

test('a typeable suffix is letters only, alternating hands', () => {
  for (let i = 0; i < 200; i += 1) {
    const suffix = typeableSuffix(Math.random)
    expect(suffix).toMatch(/^[a-z]{5}$/)
    expect(isTypeable(suffix)).toBe(true)
  }
  expect(typeableSuffix(() => 0)).toBe(`${LEFT_HAND[0]}${RIGHT_HAND[0]}${LEFT_HAND[0]}${RIGHT_HAND[0]}${LEFT_HAND[0]}`)
  expect(typeableSuffix(() => 0.999999)).toMatch(/^[yuiophjklnm][qwertasdfgzxcvb]/)
})

test('which ids count as typeable', () => {
  expect(isTypeable('hdlwm')).toBe(true)
  expect(isTypeable('oiuln')).toBe(false)
  expect(isTypeable('a7j')).toBe(false)
  expect(isTypeable('')).toBe(false)
})

test("an id's prefix, or none for a child id", () => {
  expect(idPrefix('proj-a7j')).toBe('proj-')
  expect(idPrefix('agentic-tools-a7j')).toBe('agentic-tools-')
  expect(idPrefix('proj-a7j.1')).toBeUndefined()
  expect(idPrefix('nodash')).toBeUndefined()
})

type Reply = { exitCode: number; stdout: string; stderr: string }
type Fake = {
  rename?: (args: string[], tries: number) => Reply
  create?: (args: string[], tries: number) => Reply
  known?: (id: string) => boolean
}

const OK: Reply = { exitCode: 0, stdout: '', stderr: '' }
const TAKEN: Reply = { exitCode: 1, stdout: '', stderr: 'Error: proj-hdlwm already exists; use bd update' }
const idArg = (args: string[]) => args[args.indexOf('--id') + 1]
// bd create --silent prints the id it was given, or one of its own.
const created = (args: string[]): Reply => ({ ...OK, stdout: `${args.includes('--id') ? idArg(args) : 'proj-q1'}\n` })

const fakeBd = (on: never, fake: Fake = {}) => {
  const calls: string[][] = []
  let renames = 0
  let creates = 0
  ;(on as (event: string, hook: unknown) => void)('process.run', async (_$: unknown, e: { argv: string[] }) => {
    const args = e.argv.slice(1)
    calls.push(args)
    const reply = (r: Reply) => ({ value: { ...r, isStdoutTruncated: false, isStderrTruncated: false } })
    if (args[0] === 'list') {
      return reply({ ...OK, stdout: '[]' })
    }
    if (args[0] === 'config') {
      return reply({ ...OK, stdout: 'proj\n' })
    }
    if (args[0] === 'show') {
      return (fake.known ?? (() => true))(args[1] ?? '')
        ? reply({ ...OK, stdout: JSON.stringify([{ id: args[1], title: 'Work', labels: [] }]) })
        : reply({ exitCode: 1, stdout: '', stderr: 'not found' })
    }
    if (args[0] === 'gate') {
      return reply({ ...OK, stdout: '{"id":"proj-g1"}' })
    }
    if (args[0] === 'create') {
      creates += 1
      return reply((fake.create ?? created)(args, creates))
    }
    if (args[0] === 'rename') {
      renames += 1
      return reply((fake.rename ?? (() => OK))(args, renames))
    }

    return reply(OK)
  })

  return calls
}

const ask = (fields: Record<string, string>) => ({ tool: 'mcp__bead-inbox__ask_human', kind: 'decision', ...fields }) as never
const make = (fields: Record<string, unknown>) => ({ tool: 'mcp__bead-inbox__create_bead', ...fields }) as never
const { setTimeout: wait } = globalThis as unknown as { setTimeout: (fn: unknown, ms: number) => void }
const settled = () => new Promise(done => wait(done, 20))
const named = (calls: string[][], command: string) => calls.filter(one => one[0] === command)
const suffixOf = (id: string | undefined) => id?.slice('proj-'.length) ?? ''

test('a filed gate and its follow-up bead get typeable ids', async ($, on) => {
  const calls = fakeBd(on as never)
  const result = JSON.stringify(await $.tool.call(ask({ question: 'Which port?' })))

  const bead = idArg(named(calls, 'create')[0] ?? [])
  const gate = named(calls, 'rename')[0]
  expect(isTypeable(suffixOf(bead))).toBe(true)
  expect(gate?.[1]).toBe('proj-g1')
  expect(isTypeable(suffixOf(gate?.[2]))).toBe(true)
  // The gate blocks the new bead, and the label and result use the new ids.
  const filed = named(calls, 'gate')[0] ?? []
  expect(filed[filed.indexOf('--blocks') + 1]).toBe(bead)
  expect(named(calls, 'label')[0]?.[2]).toBe(gate?.[2])
  expect(result).toContain(`Filed human gate ${gate?.[2]} blocking ${bead}`)
  await settled()
})

test('a taken gate id is tried again with another', async ($, on) => {
  const calls = fakeBd(on as never, { rename: (_args, tries) => (tries === 1 ? TAKEN : OK) })
  await $.tool.call(ask({ question: 'Which port?', blocks: 'proj-w1' }))

  const tried = named(calls, 'rename')
  expect(tried.length).toBe(2)
  expect(named(calls, 'label')[0]?.[2]).toBe(tried[1]?.[2])
  await settled()
})

test("a rename that fails for another reason keeps bd's id", async ($, on) => {
  // The candidate is not there either: show fails for it.
  const calls = fakeBd(on as never, {
    rename: () => ({ exitCode: 1, stdout: '', stderr: 'Error: something broke' }),
    known: id => id === 'proj-w1',
  })
  await $.tool.call(ask({ question: 'Which port?', blocks: 'proj-w1' }))

  expect(named(calls, 'rename').length).toBe(1)
  expect(named(calls, 'label')[0]?.[2]).toBe('proj-g1')
  await settled()
})

test("with the setting off, bd's ids are kept", { options: { typeableIds: false } }, async ($, on) => {
  const calls = fakeBd(on as never)
  await $.tool.call(ask({ question: 'Which port?' }))

  expect(named(calls, 'rename')).toEqual([])
  expect(named(calls, 'create')[0]).not.toContain('--id')
  expect(named(calls, 'label')[0]?.[2]).toBe('proj-g1')
  await settled()
})

test('create_bead passes the fields to bd create and returns a typeable id', async ($, on) => {
  const calls = fakeBd(on as never)
  const result = JSON.stringify(await $.tool.call(make({
    title: 'Fix  the\nlogin',
    description: 'Line one\nLine two',
    type: 'bug',
    priority: 1,
    labels: ['api', 'auth'],
    deps: ['discovered-from:proj-w1'],
    args: ['--acceptance', 'Tests pass'],
  })))

  const args = named(calls, 'create')[0] ?? []
  expect(args.slice(0, 2)).toEqual(['create', 'Fix the login'])
  for (const pair of [['--type', 'bug'], ['--priority', '1'], ['--labels', 'api,auth'], ['--deps', 'discovered-from:proj-w1'], ['--body-file', '-'], ['--acceptance', 'Tests pass']]) {
    expect(args[args.indexOf(pair[0] ?? '') + 1]).toBe(pair[1])
  }
  const id = idArg(args)
  expect(isTypeable(suffixOf(id))).toBe(true)
  expect(result).toContain(`Created ${id}.`)
})

test('create_bead tries another id when one is taken', async ($, on) => {
  const calls = fakeBd(on as never, { create: (args, tries) => (tries === 1 ? TAKEN : created(args)) })
  const result = JSON.stringify(await $.tool.call(make({ title: 'Work' })))

  const [first, second] = named(calls, 'create').map(idArg)
  expect(first).not.toBe(second)
  expect(result).toContain(`Created ${second}.`)
})

test("create_bead leaves a child's id, or a caller's own --id, to bd", async ($, on) => {
  const calls = fakeBd(on as never, { create: () => ({ ...OK, stdout: 'proj-w1.1\n' }) })
  const child = JSON.stringify(await $.tool.call(make({ title: 'Step', parent: 'proj-w1' })))
  await $.tool.call(make({ title: 'Mine', args: ['--id', 'proj-mine'] }))

  const [first, second] = named(calls, 'create')
  expect(first).not.toContain('--id')
  expect(second?.filter(one => one === '--id').length).toBe(1)
  expect(child).toContain('Created proj-w1.1.')
})

test('create_bead without a title is refused, and a bd error is passed on', async ($, on) => {
  fakeBd(on as never, { create: () => ({ exitCode: 1, stdout: '', stderr: 'Error: invalid type' }), known: () => false })
  expect(JSON.stringify(await $.tool.call(make({ title: '  ' })))).toContain('needs a title')
  expect(JSON.stringify(await $.tool.call(make({ title: 'Work' })))).toContain('invalid type')
})
