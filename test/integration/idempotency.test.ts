import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { APIError } from 'better-auth'
import { expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import { feedback, turnstileGuard } from '../../packages/better-feedback/src/index'
import type { FeedbackJsonValue } from '../../packages/better-feedback/src/index'
import { setup } from '../utils'

const key = (): string => crypto.randomUUID()
const base = {
    fields: {
        text: {
            type: 'string' as const,
            validator: {
                input: z
                    .string()
                    .trim()
                    .min(1)
                    .refine(async () => true),
            },
        },
    },
    states: { received: { default: true }, done: {} },
    access: {
        create: () => true,
    },
}
it('applies the create limit before submission lookup while preserving replays within the limit', async () => {
    const after = vi.fn<() => void>()
    const app = await setup({
        limits: { createsPerMinute: 2 },
        models: {
            report: {
                ...base,
                idempotency: { anonymousScope: () => 'verified-test-visitor' },
                hooks: { create: { after } },
            },
        },
    })
    try {
        const body = { model: 'report' as const, data: { text: 'saved' }, idempotencyKey: key() }
        const saved = await app.auth.api.createFeedback({ body })
        expect(await app.auth.api.createFeedback({ body })).toEqual({
            model: 'report',
            id: saved.id,
            accepted: true,
            replayed: true,
        })
        const lookup = vi.spyOn((await app.auth.$context).adapter, 'findOne')
        await expect(app.auth.api.createFeedback({ body })).rejects.toMatchObject({
            body: { code: 'FEEDBACK_RATE_LIMIT' },
        })
        expect(lookup).not.toHaveBeenCalled()
        expect(after).toHaveBeenCalledTimes(1)
        expect(app.database.prepare('SELECT count(*) AS total FROM feedback_report').get()?.total).toBe(1)
    } finally {
        app.close()
    }
})

it('protects by default without reserving rejected submissions or repeating hooks after output failures', async () => {
    let reject = true
    const afterEnter = vi.fn<() => void>()
    const app = await setup({
        models: {
            report: {
                ...base,
                fields: { text: { type: 'string', validator: { output: z.never() } } },
                states: { received: { default: true, hooks: { afterEnter } } },
                access: {
                    create: base.access.create,
                },
                hooks: {
                    create: {
                        before: () => {
                            if (reject) throw new Error('veto')
                        },
                    },
                },
            },
        },
    })
    try {
        const user = await app.user(),
            body = { model: 'report' as const, data: { text: 'accepted' }, idempotencyKey: key() }
        await expect(app.auth.api.createFeedback({ headers: user.headers, body })).rejects.toMatchObject({
            statusCode: 500,
            body: { code: 'FEEDBACK_HOOK_FAILED' },
        })
        expect(app.database.prepare('SELECT count(*) AS n FROM feedback_report').get()?.n).toBe(0)
        expect(
            app.database.prepare("SELECT name FROM sqlite_master WHERE name='feedback__receipt'").get(),
        ).toBeUndefined()
        reject = false
        const first = await app.auth.api.createFeedback({ headers: user.headers, body })
        expect(first).toMatchObject({ accepted: true, record: null, output: 'failed', replayed: false })
        expect(await app.auth.api.createFeedback({ headers: user.headers, body })).toEqual({
            model: 'report',
            id: first.id,
            accepted: true,
            replayed: true,
        })
        expect(afterEnter).toHaveBeenCalledTimes(1)
    } finally {
        app.close()
    }
})
it('replays identity only, rechecks policies and never regenerates defaults or reapplies adapter transforms', async () => {
    let allowed = true,
        replayAllowed = true
    const generated = vi.fn<() => string>(() => key()),
        schemaDefault = vi.fn<() => string>(() => key()),
        notification = vi.fn<() => void>()
    const transform = vi.fn<(value: unknown) => string>((value) => `${String(value)}!`)
    const app = await setup({
        models: {
            report: {
                ...base,
                fields: {
                    ...base.fields,
                    generated: { type: 'string', input: false, defaultValue: generated },
                    schemaDefault: { type: 'string', validator: { input: z.string().default(schemaDefault) } },
                    secret: { type: 'string', returned: false, defaultValue: 'hidden' },
                    encoded: {
                        type: 'string',
                        transform: { input: transform, output: (value: unknown) => String(value).slice(0, -1) },
                    },
                },
                access: {
                    create: ({ session }) => allowed && !!session,
                },
                hooks: {
                    create: { after: notification },
                },
                idempotency: { replay: () => replayAllowed },
            },
        },
    })
    try {
        const user = await app.user(),
            body = { model: 'report' as const, data: { text: ' hello ', encoded: 'once' }, idempotencyKey: key() }
        const first = await app.auth.api.createFeedback({ headers: user.headers, body })
        if (first.replayed) throw new Error('Expected new submission')
        expect(first.record).not.toHaveProperty('submissionToken')
        expect(first.record).not.toHaveProperty('submissionFingerprint')
        await app.auth.api.maintainFeedback({
            body: {
                operation: 'update',
                model: 'report',
                id: first.id,
                revision: 0,
                data: { text: 'staff-only change' },
            },
        })
        expect(
            await app.auth.api.createFeedback({
                headers: user.headers,
                body: { ...body, data: { encoded: 'once', text: 'hello' } },
            }),
        ).toEqual({ model: 'report', id: first.id, accepted: true, replayed: true })
        for (const fn of [generated, schemaDefault, transform, notification]) expect(fn).toHaveBeenCalledTimes(1)
        expect((await app.request('read', { model: 'report', id: first.id }, user.headers)).status).toBe(404)
        expect((await app.request('list', { model: 'report' }, user.headers)).status).toBe(403)
        expect(
            (await app.request('create', { ...body, data: { text: 'changed', encoded: 'once' } }, user.headers)).status,
        ).toBe(409)
        replayAllowed = false
        expect((await app.request('create', body, user.headers)).status).toBe(404)
        replayAllowed = true
        allowed = false
        expect((await app.request('create', body, user.headers)).status).toBe(403)
    } finally {
        app.close()
    }
})
it('binds keys to model and server-resolved actor, requiring a verified anonymous scope only at use', async () => {
    const proofA = key(),
        proofB = key(),
        proofs = new Map([
            [proofA, 'a'],
            [proofB, 'b'],
        ])
    const app = await setup({
        models: {
            feedback: {
                ...base,
                idempotency: { anonymousScope: ({ headers }) => proofs.get(headers.get('x-test-proof') ?? '') ?? null },
            },
            report: base,
            other: base,
        },
    })
    try {
        const user = await app.user(),
            other = await app.user(),
            body = { model: 'report' as const, data: { text: 'same' }, idempotencyKey: key() }
        const first = await app.auth.api.createFeedback({ headers: user.headers, body }),
            second = await app.auth.api.createFeedback({ headers: other.headers, body }),
            another = await app.auth.api.createFeedback({ headers: user.headers, body: { ...body, model: 'other' } })
        expect(new Set([first.id, second.id, another.id]).size).toBe(3)
        expect((await app.request('create', body)).status).toBe(403)
        const a = new Headers({ 'x-test-proof': proofA }),
            b = new Headers({ 'x-test-proof': proofB }),
            anonymousBody = { ...body, model: 'feedback' as const }
        const anonymous = await app.auth.api.createFeedback({ headers: a, body: anonymousBody })
        expect((await app.auth.api.createFeedback({ headers: a, body: anonymousBody })).id).toBe(anonymous.id)
        expect((await app.auth.api.createFeedback({ headers: b, body: anonymousBody })).id).not.toBe(anonymous.id)
        for (const bad of [
            { ...body, scope: user.id },
            { ...body, userId: user.id },
            { ...body, idempotencyKey: 'short' },
            { model: 'report', data: { text: 'same' } },
            { ...body, data: { text: 'same', submissionToken: 'spoof' } },
            { ...body, data: { text: 'same', submissionFingerprint: 'spoof' } },
        ])
            expect((await app.request('create', bad, user.headers)).status).toBe(400)
        proofs.delete(proofA)
        expect((await app.request('create', anonymousBody, a)).status).toBe(403)
    } finally {
        app.close()
    }
})
it('uses one insert without transactions and recovers only positively verified lost acknowledgements', async () => {
    const hook = vi.fn<() => void>(),
        app = await setup({
            models: {
                report: {
                    ...base,
                    access: {
                        create: base.access.create,
                    },
                    hooks: {
                        create: { after: hook },
                    },
                },
            },
        })
    try {
        const user = await app.user(),
            adapter = (await app.auth.$context).adapter,
            body = { model: 'report' as const, data: { text: 'atomic' }, idempotencyKey: key() }
        const transaction = vi.spyOn(adapter, 'transaction').mockRejectedValue(new Error('unavailable'))
        app.database.exec(
            "CREATE TRIGGER fail_feedback BEFORE INSERT ON feedback_report BEGIN SELECT RAISE(ABORT,'insert failure'); END",
        )
        await expect(app.auth.api.createFeedback({ headers: user.headers, body })).rejects.toThrow(/insert failure/u)
        expect(app.database.prepare('SELECT count(*) AS n FROM feedback_report').get()?.n).toBe(0)
        app.database.exec('DROP TRIGGER fail_feedback')
        const create = adapter.create.bind(adapter)
        const insert = vi.spyOn(adapter, 'create').mockImplementation(async (args) => {
            await create(args)
            throw new Error('ack lost')
        })
        const accepted = await app.auth.api.createFeedback({ headers: user.headers, body })
        expect(accepted).toEqual({ model: 'report', id: expect.any(String), accepted: true, replayed: true })
        insert.mockRestore()
        expect((await app.auth.api.createFeedback({ headers: user.headers, body })).id).toBe(accepted.id)
        expect(hook).not.toHaveBeenCalled()
        expect(transaction).not.toHaveBeenCalled()
        const original = new Error('uncertain insert'),
            find = adapter.findOne.bind(adapter)
        let attempted = false
        const read = vi.spyOn(adapter, 'findOne').mockImplementation(async (args) => {
            if (attempted && args.model === 'feedback_report') throw new Error('lookup unavailable')
            return find(args)
        })
        const failed = vi.spyOn(adapter, 'create').mockImplementation(async () => {
            attempted = true
            throw original
        })
        await expect(
            app.auth.api.createFeedback({ headers: user.headers, body: { ...body, idempotencyKey: key() } }),
        ).rejects.toBe(original)
        failed.mockRestore()
        read.mockRestore()
    } finally {
        app.close()
    }
})
it('does not treat unrelated uniqueness errors as success or repeat failed notification hooks', async () => {
    const hook = vi.fn<() => void>(() => {
            throw new Error('offline')
        }),
        app = await setup({
            models: {
                report: {
                    ...base,
                    fields: { text: { type: 'string', unique: true } },
                    access: {
                        create: base.access.create,
                    },
                    hooks: {
                        create: { after: hook },
                    },
                },
            },
        })
    try {
        const user = await app.user(),
            body = { model: 'report' as const, data: { text: 'accepted' }, idempotencyKey: key() }
        const accepted = await app.auth.api.createFeedback({ headers: user.headers, body })
        if (accepted.replayed) throw new Error('Expected new submission')
        expect(accepted.hooks).toEqual({ status: 'failed', failed: ['create.after'] })
        const replay = await app.auth.api.createFeedback({ headers: user.headers, body })
        expect(replay).not.toHaveProperty('hooks')
        expect(replay).not.toHaveProperty('record')
        await expect(
            app.auth.api.createFeedback({ headers: user.headers, body: { ...body, idempotencyKey: key() } }),
        ).rejects.toThrow(/UNIQUE constraint/iu)
        expect(hook).toHaveBeenCalledTimes(1)
    } finally {
        app.close()
    }
})
it('handles independent connection races and physical deletion ends protection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'feedback-race-')),
        hook = vi.fn<() => void>()
    let arrivals = 0,
        release!: () => void
    const gate = new Promise<void>((resolve) => {
        release = resolve
    })
    const options = {
        models: {
            report: {
                ...base,
                access: {
                    create: base.access.create,
                },
                hooks: {
                    create: {
                        before: async () => {
                            if (++arrivals === 2) release()
                            await gate
                        },
                        after: hook,
                    },
                },
            },
        },
    }
    const first = await setup(options, join(directory, 'race.sqlite')),
        second = await setup(options, join(directory, 'race.sqlite'))
    try {
        const user = await first.user(),
            body = { model: 'report' as const, data: { text: 'race' }, idempotencyKey: key() }
        const raced = await Promise.allSettled([
            first.auth.api.createFeedback({ headers: user.headers, body }),
            second.auth.api.createFeedback({ headers: user.headers, body }),
        ])
        expect(raced.filter((result) => result.status === 'fulfilled').length).toBeGreaterThanOrEqual(1)
        const accepted = await first.auth.api.createFeedback({ headers: user.headers, body })
        expect((await second.auth.api.createFeedback({ headers: user.headers, body })).id).toBe(accepted.id)
        expect(hook).toHaveBeenCalledTimes(1)
        expect(first.database.prepare('SELECT count(*) AS n FROM feedback_report').get()?.n).toBe(1)
        await first.auth.api.maintainFeedback({
            body: { operation: 'delete', model: 'report', id: accepted.id, revision: 0 },
        })
        const reused = await second.auth.api.createFeedback({ headers: user.headers, body })
        expect(reused.id).not.toBe(accepted.id)
        expect(reused.replayed).toBe(false)
        expect(hook).toHaveBeenCalledTimes(2)
    } finally {
        first.close()
        second.close()
        await rm(directory, { recursive: true, force: true })
    }
}, 20_000)
it('emits no protection columns or indexes when disabled and rejects unused keys', async () => {
    const definition = { ...base, idempotency: false as const }
    expect(feedback({ models: { feedback: definition } }).schema.feedback_feedback?.fields).not.toHaveProperty(
        'submissionToken',
    )
    const app = await setup({ models: { feedback: definition } })
    try {
        const body = { model: 'feedback' as const, data: { text: 'same' } },
            first = await app.auth.api.createFeedback({ body }),
            second = await app.auth.api.createFeedback({ body })
        expect(first.id).not.toBe(second.id)
        expect(
            JSON.stringify(
                app.database.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='feedback_feedback'").all(),
            ),
        ).not.toMatch(/submission|fingerprint|receipt/iu)
        expect((await app.request('create', { ...body, idempotencyKey: key() })).status).toBe(400)
    } finally {
        app.close()
    }
})
it('uses versioned canonical content and fails closed on changed normalization', async () => {
    let suffix = ''
    const app = await setup({
        models: {
            report: {
                ...base,
                fields: {
                    text: {
                        type: 'string',
                        validator: { input: z.string().transform((value) => value.trim() + suffix) },
                    },
                    date: { type: 'date' },
                    details: { type: 'json' },
                },
            },
        },
    })
    try {
        const user = await app.user(),
            body = {
                model: 'report' as const,
                data: { text: ' hello ', date: new Date('2026-01-01'), details: { a: 1, b: ['x', false] } },
                idempotencyKey: key(),
            }
        const first = await app.auth.api.createFeedback({ headers: user.headers, body }),
            reordered = { ...body, data: { ...body.data, details: { b: ['x', false], a: 1 } } }
        expect((await app.auth.api.createFeedback({ headers: user.headers, body: reordered })).id).toBe(first.id)
        expect((await app.request('create', reordered, user.headers)).status).toBe(200)
        const row = app.database.prepare('SELECT submissionToken,submissionFingerprint FROM feedback_report').get()
        expect(row?.submissionToken).toMatch(/^v1:[0-9a-f]{64}$/u)
        expect(row?.submissionFingerprint).toMatch(/^v1:[0-9a-f]{64}$/u)
        suffix = 'changed'
        expect((await app.request('create', body, user.headers)).status).toBe(409)
        suffix = ''
        app.database.prepare('UPDATE feedback_report SET submissionFingerprint=?').run('v0:unknown')
        expect((await app.request('create', body, user.headers)).status).toBe(409)
        expect(app.database.prepare('SELECT count(*) AS n FROM feedback_report').get()?.n).toBe(1)
    } finally {
        app.close()
    }
})

it('skips resolve on idempotency replay, excludes resolved values from fingerprint, and fails closed on replay policy throws', async () => {
    let counter = 0
    let replayMode: 'allow' | 'deny' | 'throw' | 'api' = 'allow'
    const resolvedValues: string[] = []
    const app = await setup({
        models: {
            report: {
                fields: {
                    text: { type: 'string' },
                    resolvedTag: {
                        type: 'string',
                        input: false,
                        resolve: () => {
                            counter += 1
                            const value = `tag-${counter}`
                            resolvedValues.push(value)
                            return value
                        },
                    },
                },
                states: { received: { default: true } },
                access: { create: () => true },
                idempotency: {
                    replay: () => {
                        if (replayMode === 'deny') return false
                        if (replayMode === 'throw') throw new Error('replay exploded')
                        if (replayMode === 'api')
                            throw new APIError('FORBIDDEN', { code: 'REPLAY_BLOCKED', message: 'No replay' })
                        return true
                    },
                },
            },
        },
    })
    try {
        const user = await app.user()
        const body = { model: 'report' as const, data: { text: 'hello' }, idempotencyKey: key() }
        const first = await app.auth.api.createFeedback({ headers: user.headers, body })
        expect(first.replayed).toBe(false)
        if (first.replayed) throw new Error('Expected created record')
        expect(first.record).toMatchObject({ text: 'hello', resolvedTag: 'tag-1' })
        expect(resolvedValues).toEqual(['tag-1'])

        // Replay must NOT invoke resolve again, and must NOT conflict even though resolve would yield tag-2.
        const replay = await app.auth.api.createFeedback({ headers: user.headers, body })
        expect(replay).toEqual({
            model: 'report',
            id: first.id,
            accepted: true,
            replayed: true,
        })
        expect(resolvedValues).toEqual(['tag-1'])

        // Non-APIError throw in idempotency.replay fails closed as FEEDBACK_NOT_FOUND (record-scoped policy).
        replayMode = 'throw'
        await expect(app.auth.api.createFeedback({ headers: user.headers, body })).rejects.toMatchObject({
            statusCode: 404,
            body: { code: 'FEEDBACK_NOT_FOUND' },
        })
        expect(resolvedValues).toEqual(['tag-1'])

        // Explicit APIError in idempotency.replay is rethrown as-is.
        replayMode = 'api'
        await expect(app.auth.api.createFeedback({ headers: user.headers, body })).rejects.toMatchObject({
            statusCode: 403,
            body: { code: 'REPLAY_BLOCKED', message: 'No replay' },
        })
    } finally {
        app.close()
    }
})

it('normalizes JSON undefined properties for submissionFingerprint equivalence and resolved JSON fields, and skips model validate on replay', async () => {
    let returnInvalidResolvedJson = false
    let validateCalls = 0
    const app = await setup({
        models: {
            report: {
                fields: {
                    payload: { type: 'json' },
                    resolvedPayload: {
                        type: 'json',
                        input: false,
                        resolve: () =>
                            returnInvalidResolvedJson
                                ? { bad: [undefined] }
                                : { resolved: 1, dropped: undefined, nested: { ok: true, empty: undefined } },
                    },
                },
                states: { received: { default: true } },
                validate: {
                    '~standard': {
                        version: 1,
                        vendor: 'test',
                        validate: (candidate) => {
                            validateCalls += 1
                            return { value: candidate }
                        },
                    },
                },
                access: { create: () => true },
                idempotency: { replay: () => true },
            },
        },
    })
    try {
        const user = await app.user()
        const idempotencyKey = key()
        const firstPayload = {
            a: 1,
            b: undefined,
            nested: { x: true, y: undefined },
        } as unknown as { [key: string]: FeedbackJsonValue }
        const differentUndefPayload = {
            a: 1,
            c: undefined,
            nested: { x: true, z: undefined },
        } as unknown as { [key: string]: FeedbackJsonValue }
        const first = await app.auth.api.createFeedback({
            headers: user.headers,
            body: {
                model: 'report',
                data: {
                    payload: firstPayload,
                },
                idempotencyKey,
            },
        })
        expect(first.replayed).toBe(false)
        if (first.replayed) throw new Error('Expected created record')
        expect(first.record?.payload).toStrictEqual({ a: 1, nested: { x: true } })
        expect('b' in ((first.record?.payload ?? {}) as Record<string, unknown>)).toBe(false)
        expect(first.record?.resolvedPayload).toStrictEqual({ resolved: 1, nested: { ok: true } })
        expect(validateCalls).toBe(1)

        // Omitting the undefined properties produces the exact same submissionFingerprint and replays.
        const replayExact = await app.auth.api.createFeedback({
            headers: user.headers,
            body: {
                model: 'report',
                data: {
                    payload: { a: 1, nested: { x: true } },
                },
                idempotencyKey,
            },
        })
        expect(replayExact).toEqual({
            model: 'report',
            id: first.id,
            accepted: true,
            replayed: true,
        })

        // Different undefined keys produce the same normalized payload and submissionFingerprint and also replay.
        const replayDifferentUndef = await app.auth.api.createFeedback({
            headers: user.headers,
            body: {
                model: 'report',
                data: {
                    payload: differentUndefPayload,
                },
                idempotencyKey,
            },
        })
        expect(replayDifferentUndef).toEqual({
            model: 'report',
            id: first.id,
            accepted: true,
            replayed: true,
        })
        // Model-level validate must NOT re-run on replay.
        expect(validateCalls).toBe(1)

        // Changing a concrete value still triggers 409 FEEDBACK_IDEMPOTENCY_CONFLICT.
        await expect(
            app.auth.api.createFeedback({
                headers: user.headers,
                body: {
                    model: 'report',
                    data: {
                        payload: { a: 2, nested: { x: true } },
                    },
                    idempotencyKey,
                },
            }),
        ).rejects.toMatchObject({ statusCode: 409, body: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT' } })

        // Invalid resolved JSON containing [undefined] fails cleanly with FEEDBACK_FIELDS.
        returnInvalidResolvedJson = true
        await expect(
            app.auth.api.createFeedback({
                headers: user.headers,
                body: {
                    model: 'report',
                    data: { payload: { a: 3 } },
                    idempotencyKey: key(),
                },
            }),
        ).rejects.toMatchObject({ statusCode: 400, body: { code: 'FEEDBACK_FIELDS' } })
    } finally {
        app.close()
    }
})

it('prevents idempotency key existence oracle on missing fields, mismatches, and denied replays under anonymous guard', async () => {
    let allowReplay = true
    let guardCount = 0
    const app = await setup({
        guard: async (ctx) => {
            guardCount++
            await turnstileGuard({
                secret: 'oracle-test-secret',
                fetch: async (_url, init) => {
                    const params = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams()
                    return Response.json({ success: params.get('response') === 'valid-token' })
                },
            })(ctx)
        },
        models: {
            report: {
                fields: {
                    message: { type: 'string', validate: z.string().min(1) },
                },
                states: { open: { default: true } },
                access: { create: () => true },
                idempotency: {
                    anonymousScope: ({ headers }) => headers.get('x-nat') ?? null,
                    replay: () => allowReplay,
                },
            },
        },
    })
    try {
        const existingKey = key()
        const unknownKey = key()
        const sharedNatHeaders = new Headers({ 'x-nat': 'shared-nat-1' })
        const authedNatHeaders = new Headers({ 'x-nat': 'shared-nat-1', 'x-turnstile-token': 'valid-token' })

        const created = await app.auth.api.createFeedback({
            headers: authedNatHeaders,
            body: { model: 'report', data: { message: 'hello' }, idempotencyKey: existingKey },
        })
        expect(guardCount).toBe(1)

        // 1. Empty payload fails validation identically (400 FEEDBACK_VALIDATION) for both existing and unknown keys.
        const emptyExisting = await app.request(
            'create',
            { model: 'report', data: {}, idempotencyKey: existingKey },
            sharedNatHeaders,
        )
        const emptyUnknown = await app.request(
            'create',
            { model: 'report', data: {}, idempotencyKey: unknownKey },
            sharedNatHeaders,
        )
        expect(emptyExisting.status).toBe(400)
        expect(emptyUnknown.status).toBe(400)
        expect(guardCount).toBe(1)

        // 2. Dummy valid payload without Turnstile token runs guard and fails 403 FEEDBACK_TURNSTILE for both keys.
        const dummyExisting = await app.request(
            'create',
            { model: 'report', data: { message: 'probe' }, idempotencyKey: existingKey },
            sharedNatHeaders,
        )
        const dummyUnknown = await app.request(
            'create',
            { model: 'report', data: { message: 'probe' }, idempotencyKey: unknownKey },
            sharedNatHeaders,
        )
        expect(dummyExisting.status).toBe(403)
        expect(dummyUnknown.status).toBe(403)
        expect((await dummyExisting.json()).code).toBe('FEEDBACK_TURNSTILE')
        expect((await dummyUnknown.json()).code).toBe('FEEDBACK_TURNSTILE')

        // 3. Denied replay without Turnstile token also runs guard and fails 403 (not 404).
        allowReplay = false
        const deniedNoToken = await app.request(
            'create',
            { model: 'report', data: { message: 'hello' }, idempotencyKey: existingKey },
            sharedNatHeaders,
        )
        expect(deniedNoToken.status).toBe(403)
        expect((await deniedNoToken.json()).code).toBe('FEEDBACK_TURNSTILE')

        // With valid Turnstile token, denied replay returns 404 and mismatch returns 409.
        const deniedWithToken = await app.request(
            'create',
            { model: 'report', data: { message: 'hello' }, idempotencyKey: existingKey },
            authedNatHeaders,
        )
        expect(deniedWithToken.status).toBe(404)

        allowReplay = true
        const mismatchWithToken = await app.request(
            'create',
            { model: 'report', data: { message: 'probe' }, idempotencyKey: existingKey },
            authedNatHeaders,
        )
        expect(mismatchWithToken.status).toBe(409)

        // 4. Legitimate exact replay still succeeds without Turnstile token.
        const countBeforeReplay = guardCount
        const replayed = await app.auth.api.createFeedback({
            headers: sharedNatHeaders,
            body: { model: 'report', data: { message: 'hello' }, idempotencyKey: existingKey },
        })
        expect(replayed).toEqual({ model: 'report', id: created.id, accepted: true, replayed: true })
        expect(guardCount).toBe(countBeforeReplay)
    } finally {
        app.close()
    }
})
