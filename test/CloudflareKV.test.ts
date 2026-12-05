/* Copyright © 2024 Seneca Project Contributors, MIT License. */

import Path from 'node:path'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import {
  describe,
  test,
  before,
  after,
  beforeEach,
  afterEach,
  mock,
} from 'node:test'
import type { Mock } from 'node:test'
import assert from 'node:assert/strict'

import Seneca from 'seneca'
import type {} from '@seneca/entity'
import { Miniflare } from 'miniflare'
import { build } from 'esbuild'

import CloudflareKVStoreDoc from '../src/CloudflareKVStoreDoc'
import CloudflareKVStore from '../src/CloudflareKVStore'

// npm test runs this file compiled, from dist-test/test. The Worker bundle
// resolves its imports from test/, so it bundles the store from src/.
const TEST_DIR = Path.join(__dirname, '..', '..', 'test')

const REST = {
  accountId: 'acct-local',
  apiToken: 'token-local',
  namespaceId: 'ns-local',
}

let mf: Miniflare
let standIn: { server: Server; baseUrl: string }

before(async () => {
  mf = await makeMiniflare()
  standIn = await startKVRestStandIn(await mf.getKVNamespace('REST_KV'))
})

after(async () => {
  await new Promise((resolve) => standIn.server.close(resolve))
  await mf.dispose()
})

describe('CloudflareKVStore', () => {
  test('load-plugin', async () => {
    assert.notEqual(CloudflareKVStore, undefined)
    assert.notEqual(CloudflareKVStoreDoc, undefined)

    const seneca = await makeSeneca('binding')

    assert.notEqual(seneca.export('CloudflareKVStore/native'), undefined)
    assert.notEqual(
      seneca.export('CloudflareKVStore/native')().client,
      undefined,
    )
    await seneca.close()
  })

  test('utils.resolveKeyPrefix', async () => {
    const utils = (CloudflareKVStore as any).utils
    const resolveKeyPrefix = utils.resolveKeyPrefix
    const resolveKey = utils.resolveKey

    const seneca = Seneca({ legacy: false }).test().use('@seneca/entity')
    await seneca.ready()
    const ent0 = seneca.make('foo')
    const ent1 = seneca.make('foo/bar')

    assert.equal(resolveKeyPrefix(ent0, { prefix: '', suffix: '' }), 'foo')
    assert.equal(resolveKeyPrefix(ent1, { prefix: '', suffix: '' }), 'foo/bar')

    assert.equal(
      resolveKeyPrefix(ent1, { prefix: 'p0', suffix: 's0' }),
      'p0/foo/bar/s0',
    )

    assert.equal(
      resolveKeyPrefix(ent1, {
        map: { '-/foo/bar': 'FOOBAR' },
        prefix: 'p0',
        suffix: 's0',
      }),
      'FOOBAR',
    )

    assert.equal(resolveKey(ent0, 'i0', { prefix: '', suffix: '' }), 'foo/i0')
  })

  test('prefix and suffix options', async () => {
    const seneca = await makeSeneca('binding', { prefix: 'p1', suffix: 's1' })
    const kv = await mf.getKVNamespace('TEST_KV')

    const a = await seneca.entity('foo/plain').data$({ x: 1 }).save$()
    assert.equal(
      await kv.get('p1/foo/plain/s1/' + a.id),
      JSON.stringify({ x: 1, id: a.id }),
    )

    const loaded = await seneca.entity('foo/plain').load$(a.id)
    assert.partialDeepStrictEqual(loaded, { id: a.id, x: 1 })
    await seneca.close()
  })

  test('generate_id option', async () => {
    let n = 0
    const seneca = await makeSeneca('binding', {
      generate_id: (ent: any) =>
        'item' === ent.canon$({ object: true }).name ? 'gen-' + ++n : undefined,
    })

    const a = await seneca.entity('gen/item').data$({ x: 1 }).save$()
    assert.equal(a.id, 'gen-1')

    // undefined from the option: the entity plugin generates the id.
    const b = await seneca.entity('gen/other').data$({ x: 2 }).save$()
    assert.equal(typeof b.id, 'string')
    assert.ok(b.id.length > 0)
    assert.doesNotMatch(b.id, /^gen-/)
    await seneca.close()
  })

  test('invalid options are rejected', async () => {
    for (const bad of [{ generate_id: 'not-a-function' }, { bad: 1 }]) {
      const errs: any[] = []
      const seneca = Seneca({ legacy: false, debug: { undead: true } })
        .test((err: any) => errs.push(err), 'silent')
        .use('@seneca/entity')
        .use(CloudflareKVStore, bad)
      await seneca.ready()
      assert.deepEqual(
        errs.map((err: any) => err.code),
        ['invalid_plugin_option'],
      )
      await seneca.close()
    }
  })
})

// The same entity tests run through the Workers KV binding and through the
// REST client. The REST client talks to a local stand-in for the Workers
// KV REST API, backed by a Miniflare KV namespace.
for (const mode of ['binding', 'rest'] as const)
  describe(`crud (${mode})`, () => {
    let seneca: any

    before(async () => {
      seneca = await makeSeneca(mode)
    })

    after(async () => {
      await seneca.close()
    })

    test('save and load by id', async () => {
      const foo = await seneca.entity('foo/bar').data$({ x: 1, y: 'a' }).save$()

      assert.notEqual(foo.id, undefined)
      assert.partialDeepStrictEqual(foo, { x: 1, y: 'a' })

      const loaded = await seneca.entity('foo/bar').load$(foo.id)
      assert.partialDeepStrictEqual(loaded, { id: foo.id, x: 1, y: 'a' })
    })

    test('load missing returns null', async () => {
      const loaded = await seneca.entity('foo/bar').load$('not-an-id')
      assert.equal(loaded, null)
    })

    test('load by query', async () => {
      await seneca.entity('foo/query').data$({ test: 'query01', n: 7 }).save$()

      const loaded = await seneca.entity('foo/query').load$({ n: 7 })
      assert.partialDeepStrictEqual(loaded, { test: 'query01', n: 7 })

      const missing = await seneca.entity('foo/query').load$({ n: -1 })
      assert.equal(missing, null)
    })

    test('update existing entity', async () => {
      const ent = await seneca.entity('foo/upd').data$({ x: 1 }).save$()

      ent.x = 2
      const updated = await ent.save$()
      assert.partialDeepStrictEqual(updated, { id: ent.id, x: 2 })

      const loaded = await seneca.entity('foo/upd').load$(ent.id)
      assert.equal(loaded.x, 2)
    })

    test('list, sort, skip and limit', async () => {
      for (let i = 0; i < 5; i++) {
        await seneca.entity('foo/chunk').data$({ test: 'list01', n: i }).save$()
      }

      const all = await seneca.entity('foo/chunk').list$({ test: 'list01' })

      assert.equal(all.length, 5)

      const sorted = await seneca.entity('foo/chunk').list$({
        test: 'list01',
        sort$: { n: 1 },
      })
      assert.deepEqual(
        sorted.map((n: any) => n.n),
        [0, 1, 2, 3, 4],
      )

      const sortedDesc = await seneca.entity('foo/chunk').list$({
        test: 'list01',
        sort$: { n: -1 },
      })
      assert.deepEqual(
        sortedDesc.map((n: any) => n.n),
        [4, 3, 2, 1, 0],
      )

      const page = await seneca.entity('foo/chunk').list$({
        test: 'list01',
        sort$: { n: 1 },
        skip$: 1,
        limit$: 2,
      })
      assert.deepEqual(
        page.map((n: any) => n.n),
        [1, 2],
      )
    })

    test('list with fields$', async () => {
      const ent = await seneca
        .entity('foo/field')
        .data$({ test: 'fields01', a: 1, b: 2 })
        .save$()

      const list = await seneca.entity('foo/field').list$({
        test: 'fields01',
        fields$: ['a'],
      })

      assert.equal(list.length, 1)
      assert.partialDeepStrictEqual(list[0], { id: ent.id, a: 1 })
      assert.equal(list[0].b, undefined)
    })

    test('remove by id', async () => {
      const ent = await seneca.entity('foo/bar').data$({ x: 9 }).save$()

      await seneca.entity('foo/bar').remove$(ent.id)

      const loaded = await seneca.entity('foo/bar').load$(ent.id)
      assert.equal(loaded, null)
    })

    test('remove first match', async () => {
      for (let i = 0; i < 2; i++) {
        await seneca.entity('foo/rmone').data$({ test: 'rmone01' }).save$()
      }

      await seneca.entity('foo/rmone').remove$({ test: 'rmone01' })

      const list = await seneca.entity('foo/rmone').list$({ test: 'rmone01' })
      assert.equal(list.length, 1)
    })

    test('remove with all$', async () => {
      for (let i = 0; i < 3; i++) {
        await seneca
          .entity('foo/rmall')
          .data$({ test: 'rmall01', n: i })
          .save$()
      }

      await seneca.entity('foo/rmall').remove$({ test: 'rmall01', all$: true })

      const list = await seneca.entity('foo/rmall').list$({ test: 'rmall01' })
      assert.deepEqual(list, [])
    })
  })

describe('makeRestClient', () => {
  const makeRestClient = (CloudflareKVStore as any).utils.makeRestClient

  const cf = {
    accountId: 'acc01',
    apiToken: 'tok01',
    namespaceId: 'ns01',
    baseUrl: 'https://example.test/client/v4',
  }

  describe('request shape (fetch mock)', () => {
    const realFetch = global.fetch
    let fetchMock: Mock<(...args: any[]) => any>

    beforeEach(() => {
      fetchMock = mock.fn()
      ;(global as any).fetch = fetchMock
    })

    afterEach(() => {
      global.fetch = realFetch
    })

    test('get found', async () => {
      fetchMock.mock.mockImplementation(async () => ({
        ok: true,
        status: 200,
        text: async () => '{"id":"i0"}',
      }))

      const client = makeRestClient(cf)
      const value = await client.get('foo/bar/i0')

      assert.equal(value, '{"id":"i0"}')
      // One call, with these arguments (jest: toHaveBeenCalledWith).
      assert.deepEqual(
        fetchMock.mock.calls.map((call) => call.arguments),
        [
          [
            'https://example.test/client/v4/accounts/acc01/storage/kv/' +
              'namespaces/ns01/values/foo%2Fbar%2Fi0',
            { headers: { Authorization: 'Bearer tok01' } },
          ],
        ],
      )
    })

    test('get not found', async () => {
      fetchMock.mock.mockImplementation(async () => ({
        ok: false,
        status: 404,
      }))

      const client = makeRestClient(cf)
      const value = await client.get('foo/bar/missing')

      assert.equal(value, null)
    })

    test('list', async () => {
      fetchMock.mock.mockImplementation(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          result: [{ name: 'foo/bar/i0' }, { name: 'foo/bar/i1' }],
          result_info: { cursor: '' },
        }),
      }))

      const client = makeRestClient(cf)
      const res = await client.list({ prefix: 'foo/bar/' })

      assert.deepEqual(res.keys, [
        { name: 'foo/bar/i0' },
        { name: 'foo/bar/i1' },
      ])
      assert.equal(res.list_complete, true)
    })
  })

  describe('local REST stand-in', () => {
    test('list pages with a cursor', async () => {
      const client = makeRestClient({ ...REST, baseUrl: standIn.baseUrl })

      for (let i = 0; i < 12; i++) {
        await client.put('page/item/i' + String(i).padStart(2, '0'), '{}')
      }

      const first = await client.list({ prefix: 'page/item/', limit: 10 })
      assert.equal(first.keys.length, 10)
      assert.equal(first.list_complete, false)
      assert.equal(typeof first.cursor, 'string')

      const second = await client.list({
        prefix: 'page/item/',
        limit: 10,
        cursor: first.cursor,
      })
      assert.deepEqual(
        second.keys.map((k: any) => k.name),
        ['page/item/i10', 'page/item/i11'],
      )
      assert.equal(second.list_complete, true)
      assert.equal(second.cursor, undefined)
    })

    test('HTTP errors', async () => {
      const client = makeRestClient({
        ...REST,
        apiToken: 'wrong-token',
        baseUrl: standIn.baseUrl,
      })

      await assert.rejects(client.get('k'), {
        message: /CloudflareKVStore: get failed: 403/,
      })
      await assert.rejects(client.put('k', 'v'), {
        message: /CloudflareKVStore: put failed: 403/,
      })
      await assert.rejects(client.delete('k'), {
        message: /CloudflareKVStore: delete failed: 403/,
      })
      await assert.rejects(client.list({ prefix: 'k' }), {
        message: /CloudflareKVStore: list failed: 403/,
      })
    })

    test('entity action error', async () => {
      const seneca = await makeSeneca(
        'rest',
        {
          cloudflare: {
            ...REST,
            apiToken: 'wrong-token',
            baseUrl: standIn.baseUrl,
          },
        },
        'silent',
      )

      await assert.rejects(seneca.entity('foo/bar').data$({ x: 1 }).save$(), {
        message: /put failed: 403/,
      })
      await assert.rejects(seneca.entity('foo/bar').load$('i0'), {
        message: /get failed: 403/,
      })
      await assert.rejects(seneca.entity('foo/bar').list$({}), {
        message: /list failed: 403/,
      })
      await assert.rejects(seneca.entity('foo/bar').remove$('i0'), {
        message: /delete failed: 403/,
      })
      await seneca.close()
    })
  })
})

// Seneca, @seneca/entity and this store run inside workerd, in a Worker
// that Miniflare starts, with the KVNamespace binding of the Worker's env
// passed as the kv.binding option.
describe('inside workerd', () => {
  test('crud through env binding', async () => {
    const script = await bundleWorker(`
      import Seneca from 'seneca'
      import Entity from '@seneca/entity'
      import CloudflareKVStore from '../src/CloudflareKVStore'

      export default {
        async fetch(request, env) {
          const seneca = Seneca({ legacy: false, log: 'silent' })
            .use(Entity)
            .use(CloudflareKVStore, { kv: { binding: env.KV } })
          await seneca.ready()

          const saved = await seneca.entity('w/item').data$({ n: 1 }).save$()
          await seneca.entity('w/item').data$({ n: 2 }).save$()
          const loaded = await seneca.entity('w/item').load$(saved.id)
          const list = await seneca.entity('w/item').list$({ sort$: { n: -1 } })
          await seneca.entity('w/item').remove$(saved.id)
          const gone = await seneca.entity('w/item').load$(saved.id)
          const same =
            env.KV === seneca.export('CloudflareKVStore/native')().client
          await seneca.close()

          return Response.json({
            loaded: loaded.data$(false),
            list: list.map((e) => e.n),
            gone,
            same,
          })
        },
      }
    `)

    const worker = new Miniflare({
      modules: true,
      script,
      compatibilityDate: '2026-01-01',
      compatibilityFlags: ['nodejs_compat'],
      kvNamespaces: ['KV'],
    })

    try {
      const res = await worker.dispatchFetch('http://localhost/')
      const out: any = await res.json()
      assert.partialDeepStrictEqual(out.loaded, { n: 1 })
      assert.deepEqual(out.list, [2, 1])
      assert.equal(out.gone, null)
      assert.equal(out.same, true)
    } finally {
      await worker.dispose()
    }
  })
})

// Bundles a Worker module from source that imports seneca, @seneca/entity
// and the store. workerd provides the Node.js built-in modules that Seneca
// needs through the nodejs_compat flag.
async function bundleWorker(contents: string) {
  const out = await build({
    stdin: { contents, resolveDir: TEST_DIR, loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'error',
    banner: {
      js:
        "import { createRequire } from 'node:module';" +
        "const require = createRequire('/');",
    },
  })
  return out.outputFiles[0].text
}

async function makeSeneca(
  mode: 'binding' | 'rest',
  options: any = {},
  log?: string,
) {
  const conn =
    'binding' === mode
      ? { kv: { binding: await mf.getKVNamespace('TEST_KV') } }
      : { cloudflare: { ...REST, baseUrl: standIn.baseUrl } }

  const seneca = Seneca({ legacy: false })
    .test(log)
    .use('@seneca/entity')
    .use(CloudflareKVStore, { ...conn, ...options })
  await seneca.ready()
  return seneca
}

async function makeMiniflare() {
  return new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok") } }',
    kvNamespaces: ['TEST_KV', 'REST_KV'],
  })
}

// A local stand-in for the Workers KV REST API, for the endpoints that the
// REST client calls, under /accounts/{account_id}/storage/kv/namespaces/
// {namespace_id}: GET, PUT and DELETE values/{key_name}, and GET keys with
// prefix, cursor and limit. Values are the raw body; the other responses
// have the documented envelope {success, errors, messages, result}, and
// keys adds result_info {count, cursor}, with an empty cursor on the last
// page. Each call runs on a Miniflare KV namespace. Port 0: the system
// picks a free port.
async function startKVRestStandIn(kv: any) {
  const route =
    /^\/client\/v4\/accounts\/([^/]+)\/storage\/kv\/namespaces\/([^/]+)\/(?:values\/(.+)|(keys))$/

  const server = createServer(async (req, res) => {
    const send = (status: number, body: any) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const ok = (result: any, extra: any = {}) =>
      send(200, { success: true, errors: [], messages: [], result, ...extra })
    const fail = (status: number, code: number, message: string) =>
      send(status, {
        success: false,
        errors: [{ code, message }],
        messages: [],
        result: null,
      })

    const url = new URL(req.url || '', 'http://localhost')
    const m = route.exec(url.pathname)
    if (null == m) {
      return fail(404, 7003, 'No route for that URI')
    }
    if ('Bearer ' + REST.apiToken !== req.headers.authorization) {
      return fail(403, 10000, 'Authentication error')
    }
    if (REST.accountId !== m[1] || REST.namespaceId !== m[2]) {
      return fail(404, 10013, 'namespace not found')
    }

    try {
      if (m[4]) {
        if ('GET' !== req.method) return fail(405, 10000, 'Method not allowed')
        const limit = url.searchParams.get('limit')
        const out = await kv.list({
          prefix: url.searchParams.get('prefix') || undefined,
          cursor: url.searchParams.get('cursor') || undefined,
          limit: null == limit ? 1000 : Number(limit),
        })
        return ok(
          out.keys.map((k: any) => ({ name: k.name })),
          {
            result_info: {
              count: out.keys.length,
              cursor: out.list_complete ? '' : out.cursor,
            },
          },
        )
      }

      const key = decodeURIComponent(m[3])

      if ('GET' === req.method) {
        const value = await kv.get(key)
        if (null == value) return fail(404, 10009, "get: 'key not found'")
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        return res.end(value)
      }

      if ('PUT' === req.method) {
        let body = ''
        for await (const chunk of req) body += chunk
        await kv.put(key, body)
        return ok({})
      }

      if ('DELETE' === req.method) {
        await kv.delete(key)
        return ok({})
      }

      fail(405, 10000, 'Method not allowed')
    } catch (err: any) {
      fail(500, 10001, err.message)
    }
  })

  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  )
  const port = (server.address() as AddressInfo).port
  return { server, baseUrl: `http://127.0.0.1:${port}/client/v4` }
}
