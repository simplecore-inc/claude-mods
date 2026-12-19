import { expect, test } from 'claude-code/testing'

import type { AccountsContext } from '../hooks/accounts'
import { messagesFor } from '../hooks/i18n'
import { adoptMeasured, pollLive, refreshLive } from '../hooks/lookups'
import { orcaClaude } from '../hooks/orcaClient'
import type { AccountView, UsageView } from '../types'
import { fakeMachine, response } from './machine'

const m = messagesFor('en')
const HOUR = 60 * 60 * 1000

let sessions = 0

/** One session on a machine: its config folder's login, and the store every session shares. */
function session(uuid: string, store?: Record<string, unknown>) {
  // A second apart: the modules tell one config file from another by its time and size.
  sessions += 1
  const machine = fakeMachine({ now: 1_000 * HOUR + sessions * 1000 })
  const login = JSON.stringify({ claudeAiOauth: { accessToken: `a-${uuid}`, refreshToken: `r-${uuid}`, expiresAt: machine.now() + 8 * HOUR, scopes: [], subscriptionType: 'max' } })
  const shared = store ?? machine.store
  machine.io.store = {
    get: async key => shared[key],
    set: async (key, value) => void (shared[key] = value),
    delete: async key => void delete shared[key],
    keys: async () => Object.keys(shared),
  }
  machine.write('/home/me/.claude.json', JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: `${uuid}@example.com` } }))
  machine.setRunner(argv => (argv[0] === 'security' && argv[1] === 'find-generic-password' ? ({ exitCode: 0, stdout: login, stderr: '' } as never) : undefined))
  let lookups = 0
  machine.setFetch(async () => {
    lookups += 1

    return response(200, { limits: [{ kind: 'weekly_all', percent: 40, resets_at: null }] })
  })
  const cell = <T>(value: T) => ({ get: async () => value, set: async (next: T) => void (value = next) })
  let usage: Record<string, UsageView> = {}
  const ctx = {
    io: machine.io,
    accounts: cell<AccountView[]>([]),
    live: cell<string | null>(uuid),
    usage: { get: async () => usage, update: async (change: (map: typeof usage) => typeof usage) => void (usage = change(usage)) },
    isRefreshing: cell(false),
    toast: () => {},
    messages: () => m,
    session: { id: () => uuid, cwd: async () => '/w', version: () => '0' },
  } as AccountsContext

  return { machine, ctx, store: shared, usage: () => usage, lookups: () => lookups }
}

test('a lookup of one live account does not hold back the lookup of another session\'s live account', async () => {
  // Orca runs sessions in config folders of their own, so two sessions can each have another live account.
  const one = session('u1')
  await refreshLive(one.ctx)
  expect(one.lookups()).toBe(1)
  const two = session('u2', one.store)
  await pollLive(two.ctx)
  expect(two.lookups()).toBe(1)
  // The same account is still looked up once between its sessions.
  const three = session('u2', one.store)
  await pollLive(three.ctx)
  expect(three.lookups()).toBe(0)
})

test('a response that reports neither the five-hour nor the weekly window leaves the reading and its time as they were', async () => {
  const one = session('u1')
  await refreshLive(one.ctx)
  const before = one.usage()
  await one.machine.advance(60_000)
  await adoptMeasured(one.ctx, [{ kind: 'spend_limit', percentUsed: 12 }], one.machine.now())
  expect(one.usage()).toEqual(before)
})

test('Orca is asked for its accounts without looking their usage up again', async () => {
  const machine = fakeMachine()
  machine.write('/home/me/Library/Application Support/orca/orca-runtime.json', JSON.stringify({ transports: [{ kind: 'unix', endpoint: '/run/orca.sock' }], authToken: 't' }))
  const requests: unknown[] = []
  machine.setRunner((argv, init) => {
    if (argv[0] !== 'perl') return undefined
    const request = JSON.parse(init?.stdin ?? '{}') as { id: string; method: string; params?: unknown }
    requests.push({ method: request.method, params: request.params })

    return { exitCode: 0, stdout: `${JSON.stringify({ id: request.id, ok: true, result: { claude: { accounts: [], systemDefaultHome: '/home/me/.claude' } } })}\n`, stderr: '' } as never
  })
  expect((await orcaClaude(machine.io, m)).kind).toBe('ok')
  expect(requests).toEqual([{ method: 'accounts.list', params: { refreshUsage: false } }])
})
