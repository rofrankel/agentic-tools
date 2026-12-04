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

const fakeBd = (on: never, rename: (args: string[], tries: number) => Reply, known = (_id: string) => true) => {
  const calls: string[][] = []
  let tries = 0
  ;(on as (event: string, hook: unknown) => void)('process.run', async (_$: unknown, e: { argv: string[] }) => {
    const args = e.argv.slice(1)
    calls.push(args)
    const reply = (r: Reply) => ({ value: { ...r, isStdoutTruncated: false, isStderrTruncated: false } })
    const ok = (stdout: string) => reply({ exitCode: 0, stdout, stderr: '' })
    if (args[0] === 'list') {
      return ok('[]')
    }
    if (args[0] === 'show') {
      if (!known(args[1] ?? '')) {
        return reply({ exitCode: 1, stdout: '', stderr: 'not found' })
      }
      return ok(JSON.stringify([{ id: args[1], title: 'Work', labels: [] }]))
    }
    if (args[0] === 'gate') {
      return ok('{"id":"proj-g1"}')
    }
    if (args[0] === 'q') {
      return ok('proj-q1\n')
    }
    if (args[0] === 'rename') {
      tries += 1
      return reply(rename(args, tries))
    }

    return ok('')
  })

  return calls
}

const ask = (fields: Record<string, string>) => ({ tool: 'mcp__bead-inbox__ask_human', kind: 'decision', ...fields }) as never
const { setTimeout: wait } = globalThis as unknown as { setTimeout: (fn: unknown, ms: number) => void }
const settled = () => new Promise(done => wait(done, 20))
const renames = (calls: string[][]) => calls.filter(one => one[0] === 'rename')
const suffixOf = (id: string | undefined) => id?.slice('proj-'.length) ?? ''

test('a filed gate and its follow-up bead get typeable ids', async ($, on) => {
  const calls = fakeBd(on as never, () => ({ exitCode: 0, stdout: '', stderr: '' }))
  const result = JSON.stringify(await $.tool.call(ask({ question: 'Which port?' })))

  const [bead, gate] = renames(calls)
  expect(bead?.[1]).toBe('proj-q1')
  expect(gate?.[1]).toBe('proj-g1')
  expect(isTypeable(suffixOf(bead?.[2]))).toBe(true)
  expect(isTypeable(suffixOf(gate?.[2]))).toBe(true)
  // The gate blocks the renamed bead, and the label and result use the new ids.
  const created = calls.find(one => one[0] === 'gate')
  expect(created?.[created.indexOf('--blocks') + 1]).toBe(bead?.[2])
  expect(calls.find(one => one[0] === 'label')?.[2]).toBe(gate?.[2])
  expect(result).toContain(`Filed human gate ${gate?.[2]} blocking ${bead?.[2]}`)
  await settled()
})

test('a taken id is tried again with another', async ($, on) => {
  const calls = fakeBd(on as never, (_args, tries) =>
    tries === 1 ? { exitCode: 1, stdout: '', stderr: 'Error: issue proj-hdlwm already exists' } : { exitCode: 0, stdout: '', stderr: '' })
  await $.tool.call(ask({ question: 'Which port?', blocks: 'proj-w1' }))

  const tried = renames(calls)
  expect(tried.length).toBe(2)
  expect(calls.find(one => one[0] === 'label')?.[2]).toBe(tried[1]?.[2])
  await settled()
})

test("a rename that fails for another reason keeps bd's id", async ($, on) => {
  // The candidate is not there either: show fails for it.
  const calls = fakeBd(on as never, () => ({ exitCode: 1, stdout: '', stderr: 'Error: something broke' }), id => id === 'proj-w1')
  await $.tool.call(ask({ question: 'Which port?', blocks: 'proj-w1' }))

  expect(renames(calls).length).toBe(1)
  expect(calls.find(one => one[0] === 'label')?.[2]).toBe('proj-g1')
  await settled()
})

test("with the setting off, bd's ids are kept", { options: { typeableIds: false } }, async ($, on) => {
  const calls = fakeBd(on as never, () => ({ exitCode: 0, stdout: '', stderr: '' }))
  await $.tool.call(ask({ question: 'Which port?' }))

  expect(renames(calls)).toEqual([])
  expect(calls.find(one => one[0] === 'label')?.[2]).toBe('proj-g1')
  await settled()
})
