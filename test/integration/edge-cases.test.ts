import { afterEach, expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import { setup } from '../utils'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})

it('validates onUpdate once, including transitions, with no factories for same-state transitions', async () => {
    let valid = true
    const onUpdate = vi.fn<() => number>(() => (valid ? 7 : Number.NaN))
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                states: { received: { default: true }, done: {} },
                fields: {
                    text: { type: 'string' },
                    optional: { type: 'string', required: false, validator: { input: z.string().min(2) } },
                    managed: { type: 'number', input: false, defaultValue: 0, onUpdate },
                },
                access: {
                    create: () => true,
                    transition: ({ changes }) => changes.managed === 7 || Object.keys(changes).length === 0,
                    update: () => true,
                },
            },
        },
    })
    cleanups.push(app.close)
    const initial = await app.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'hi' } } })
    const target = { model: 'feedback' as const, id: initial.id }
    await app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'received' } })
    expect(onUpdate).not.toHaveBeenCalled()
    const moved = await app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'done' } })
    expect(onUpdate).toHaveBeenCalledTimes(1)
    expect(moved.record).toMatchObject({ managed: 7, revision: 1 })
    valid = false
    await expect(
        app.auth.api.updateFeedback({ body: { ...target, revision: 1, data: { text: 'new' } } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    expect(app.database.prepare('SELECT text,revision FROM feedback_feedback').get()).toMatchObject({
        text: 'hi',
        revision: 1,
    })
})

it('keeps saved identity on output failures and isolates callback mutation from stored writes', async () => {
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                fields: { text: { type: 'string', validator: { output: z.never() } } },
                states: { received: { default: true } },
                access: {
                    create: (ctx) => {
                        ;(ctx.changes as Record<string, unknown>).text = 'spoof'
                        return true
                    },
                },
                hooks: {
                    create: {
                        before: (ctx) => {
                            ;(ctx.changes as Record<string, unknown>).state = 'injected'
                        },
                        after: () => {
                            throw new Error('notification')
                        },
                    },
                },
            },
        },
    })
    cleanups.push(app.close)
    const response = await app.request('create', { model: 'feedback', data: { text: 'accepted' } })
    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data).toMatchObject({
        id: expect.any(String),
        revision: 0,
        record: null,
        output: 'failed',
        hooks: { status: 'failed' },
    })
    expect(app.database.prepare('SELECT text,state FROM feedback_feedback').get()).toMatchObject({
        text: 'accepted',
        state: 'received',
    })
})

it('rejects non-native validator output and lossy JSON before writing; supports explicit native JSON/arrays/enums', async () => {
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                states: { received: { default: true } },
                fields: {
                    value: {
                        type: 'number',
                        validator: {
                            input: z
                                .string()
                                .transform((value) =>
                                    value === 'bad' ? ({ nested: true } as unknown as number) : Number(value),
                                ),
                        },
                    },
                    metadata: { type: 'json', required: false },
                    tags: { type: 'string[]', required: false },
                    kind: { type: ['bug', 'idea'] },
                },
                access: {
                    create: () => true,
                },
            },
        },
    })
    cleanups.push(app.close)
    const send = (data: unknown) => app.auth.api.createFeedback({ body: { model: 'feedback', data } as never })
    const base = { value: '3', kind: 'idea' }
    const sparse: unknown[] = []
    sparse.length = 2
    const withGetter = Object.defineProperty({}, 'a', {
        enumerable: true,
        get: () => 1,
    })
    const withNonEnumerable = Object.defineProperty({}, 'hidden', {
        enumerable: false,
        value: 1,
    })
    const withProto: unknown = JSON.parse('{"__proto__":1}')
    for (const metadata of [
        'text',
        '2026-10-05T01:02:03.123Z',
        3,
        true,
        [undefined],
        { a: [undefined] },
        { a: NaN },
        { a: new Date() },
        sparse,
        { [Symbol('x')]: 1 },
        withProto,
        { constructor: 1 },
        { prototype: 1 },
        withGetter,
        withNonEnumerable,
    ])
        await expect(send({ ...base, metadata })).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    await expect(send({ ...base, value: 'bad' })).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    await expect(send({ ...base, kind: 'other' })).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    const emptyObj = await send({ ...base, metadata: { a: undefined } })
    expect(emptyObj).toMatchObject({
        record: { value: 3, kind: 'idea', metadata: {} },
    })
    expect('a' in ((emptyObj.record?.metadata ?? {}) as Record<string, unknown>)).toBe(false)
    const nestedNormalized = await send({
        ...base,
        metadata: { a: 1, b: undefined, nested: { c: undefined, d: [1, { e: undefined, f: true }] } },
    })
    expect(nestedNormalized.record?.metadata).toStrictEqual({ a: 1, nested: { d: [1, { f: true }] } })
    expect(await send({ ...base, tags: ['one'], metadata: { key: 1 } })).toMatchObject({
        record: { value: 3, kind: 'idea', tags: ['one'], metadata: { key: 1 } },
    })
    expect(app.database.prepare('SELECT count(*) AS total FROM feedback_feedback').get()?.total).toBe(3)
})

it('runs an application abuse guard on both HTTP and direct calls before persistence', async () => {
    const guard = vi.fn<() => void>(() => {
        throw new Error('application rate limit')
    })
    const app = await setup({
        guard,
        models: {
            feedback: {
                idempotency: false as const,
                states: { received: { default: true } },
                fields: { text: { type: 'string' } },
                access: {
                    create: () => true,
                },
            },
        },
    })
    cleanups.push(app.close)
    const body = { model: 'feedback' as const, data: { text: 'hello' } }
    await expect(app.auth.api.createFeedback({ body })).rejects.toThrow('application rate limit')
    expect((await app.request('create', body)).status).toBe(500)
    expect(guard).toHaveBeenCalledTimes(2)
    expect(app.database.prepare('SELECT count(*) AS total FROM feedback_feedback').get()?.total).toBe(0)
})

it('scopes create rate limits per actor after authorization and rejects deeply nested JSON', async () => {
    const app = await setup({
        limits: { createsPerMinute: 1 },
        models: {
            feedback: {
                idempotency: false as const,
                states: { received: { default: true } },
                fields: {
                    text: { type: 'string', defaultValue: 'fallback' },
                    metadata: { type: 'json', required: false },
                },
                access: {
                    create: ({ session }) => !!session,
                },
            },
        },
    })
    cleanups.push(app.close)
    const alice = await app.user()
    const bob = await app.user()
    // Denied anonymous attempts hit the anonymous bucket and never exhaust authenticated users.
    expect((await app.request('create', { model: 'feedback', data: { text: 'spam' } })).status).toBe(403)
    expect((await app.request('create', { model: 'feedback', data: { text: 'spam' } })).status).toBe(429)
    // Alice uses her quota (including null -> defaultValue on omitted required).
    const first = await app.auth.api.createFeedback({
        headers: alice.headers,
        body: { model: 'feedback', data: { text: null as unknown as string } },
    })
    expect(first.record?.text).toBe('fallback')
    // Alice is now rate-limited, but Bob can still submit.
    await expect(
        app.auth.api.createFeedback({ headers: alice.headers, body: { model: 'feedback', data: { text: 'again' } } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })
    const second = await app.auth.api.createFeedback({
        headers: bob.headers,
        body: { model: 'feedback', data: { text: 'from bob' } },
    })
    expect(second.record?.text).toBe('from bob')
    // Deeply nested JSON is rejected before persistence (no poison pill).
    const carol = await app.user()
    let deep: unknown = 'leaf'
    for (let i = 0; i < 25; i++) deep = [deep]
    await expect(
        app.auth.api.createFeedback({
            headers: carol.headers,
            body: { model: 'feedback', data: { text: 'ok', metadata: deep as never } },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
})
