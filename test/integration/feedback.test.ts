import { DatabaseSync } from 'node:sqlite'

import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { testUtils } from 'better-auth/plugins'
import * as v from 'valibot'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import {
    composeGuards,
    feedback,
    hmacAnonymousScope,
    publicForm,
    ticketWorkflow,
    turnstileGuard,
    userInquiry,
} from '../../packages/better-feedback/src/index'
import type {
    FeedbackAccessContext,
    FeedbackCreateChanges,
    FeedbackHookContext,
    FeedbackModel,
    FeedbackModels,
    FeedbackOperation,
    FeedbackResolveContext,
    FeedbackSession,
} from '../../packages/better-feedback/src/index'
import { setup } from '../utils'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const close of cleanups.splice(0)) close()
})
const states = { received: { default: true }, reviewed: {}, custom_done: {} } as const
const allow = () => true

it('persists real native columns and async validators, defaults, mappings and transforms exactly once', async () => {
    const input = vi.fn<(value: unknown) => string>((value) => `stored:${String(value)}`)
    const output = vi.fn<(value: unknown) => string>((value) => String(value).replace(/^stored:/u, ''))
    const generated = vi.fn<() => string>(() => 'generated')
    const validation = vi.fn<(value: unknown) => Promise<{ value: number }>>(async (value) => ({
        value: Number(value),
    }))
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                states,
                fields: {
                    text: {
                        type: 'string',
                        fieldName: 'message_text',
                        transform: { input, output },
                        validator: { input: v.pipe(v.string(), v.trim(), v.minLength(2)) },
                    },
                    rating: {
                        type: 'number',
                        validator: { input: { '~standard': { version: 1, vendor: 'test', validate: validation } } },
                    },
                    enabled: { type: 'boolean', defaultValue: false },
                    token: { type: 'string', input: false, returned: false, defaultValue: generated },
                    priority: { type: 'number', input: false, defaultValue: 0 },
                    optional: { type: 'string', required: false },
                    schemaDefault: { type: 'string', validator: { input: z.string().default('schema') } },
                    date: { type: 'date', required: false },
                },
                access: {
                    create: allow,
                    read: allow,
                    update: allow,
                },
            },
        },
    })
    cleanups.push(app.close)
    const result = await app.auth.api.createFeedback({
        body: { model: 'feedback', data: { text: ' hi ', rating: '3', date: new Date('2026-01-01') } },
    })
    expect(result).toMatchObject({
        model: 'feedback',
        output: 'ok',
        record: {
            text: 'hi',
            rating: 3,
            state: 'received',
            revision: 0,
            enabled: false,
            priority: 0,
            schemaDefault: 'schema',
        },
    })
    expect(result.record).not.toHaveProperty('token')
    expect(generated).toHaveBeenCalledTimes(1)
    expect(input).toHaveBeenCalledTimes(1)
    expect(validation).toHaveBeenCalledTimes(1)
    expect(app.database.prepare('SELECT message_text, rating, token FROM feedback_feedback').get()).toMatchObject({
        message_text: 'stored:hi',
        rating: 3,
        token: 'generated',
    })
    expect(
        app.database
            .prepare('PRAGMA table_info(feedback_feedback)')
            .all()
            .map((row) => row.name),
    ).not.toContain('data')
    const id = result.record!.id
    await app.auth.api.readFeedback({ body: { model: 'feedback', id } })
    expect(validation).toHaveBeenCalledTimes(1)
    await expect(
        app.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'x', rating: '3' } } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_VALIDATION' } })
    for (const spoof of [
        { state: 'reviewed' },
        { userId: 'fake' },
        { createdAt: new Date() },
        { revision: 9 },
        { priority: 10 },
        { token: 'x' },
        { role: 'admin' },
        { bypass: true },
    ]) {
        await expect(
            app.auth.api.createFeedback({
                body: { model: 'feedback', data: { text: 'hi', rating: '3', ...spoof } } as never,
            }),
        ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    }
    await expect(
        app.auth.api.updateFeedback({
            body: { model: 'feedback', id, revision: 0, data: { state: 'reviewed' } } as never,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    await expect(
        app.auth.api.updateFeedback({ body: { model: 'feedback', id, revision: 0, data: { priority: 1 } } as never }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
    const managed = await app.auth.api.maintainFeedback({
        body: { operation: 'update', model: 'feedback', id, revision: 0, data: { priority: 1 } },
    })
    expect(managed).toMatchObject({ record: { priority: 1, revision: 1 } })
    for (const path of ['maintain', 'maintain-feedback', 'maintainFeedback'])
        expect((await app.request(path, { operation: 'delete', model: 'feedback', id, revision: 1 })).status).toBe(404)
})

it('uses authoritative sessions and per-operation policies for HTTP and direct API; no implicit own history', async () => {
    const staff = new Set<string>()
    const targets = new Map([['post-1', 'owner-1']])
    const isStaff = ({ session }: FeedbackHookContext | { session: { user: { id: string } } | null }) =>
        !!session && staff.has(session.user.id)
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                states,
                fields: { text: { type: 'string' } },
                access: {
                    create: allow,
                },
            },
            report: {
                idempotency: false as const,
                states,
                fields: { targetId: { type: 'string' }, reason: { type: 'string' } },
                access: {
                    create: ({ session, changes }) => !!session && targets.get(String(changes.targetId)) === 'owner-1',
                    read: isStaff,
                    list: (ctx) => (isStaff(ctx) ? { where: [] } : false),
                    update: isStaff,
                    transition: () => false,
                },
            },
        },
    })
    cleanups.push(app.close)
    expect((await app.request('create', { model: 'feedback', data: { text: 'Anonymous' } })).status).toBe(200)
    const submitter = await app.user()
    const reader = await app.user()
    staff.add(reader.id)
    const body = { model: 'report' as const, data: { targetId: 'post-1', reason: 'Abuse' } }
    await expect(app.auth.api.createFeedback({ body })).rejects.toMatchObject({
        body: { code: 'FEEDBACK_ACCESS_DENIED' },
    })
    expect((await app.request('create', body)).status).toBe(403)
    expect(
        (await app.request('create', { ...body, data: { ...body.data, targetId: 'missing' } }, submitter.headers))
            .status,
    ).toBe(403)
    const response = await app.request('create', body, submitter.headers)
    expect(response.status).toBe(200)
    const created = (await response.json()) as { record: { id: string; userId: string } }
    expect(created.record.userId).toBe(submitter.id)
    const target = { model: 'report' as const, id: created.record.id }
    await expect(app.auth.api.readFeedback({ body: target, headers: submitter.headers })).rejects.toMatchObject({
        body: { code: 'FEEDBACK_NOT_FOUND' },
    })
    await expect(
        app.auth.api.listFeedback({ body: { model: 'report' }, headers: submitter.headers }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_ACCESS_DENIED' } })
    expect((await app.auth.api.readFeedback({ body: target, headers: reader.headers })).record?.id).toBe(target.id)
    await expect(
        app.auth.api.transitionFeedback({
            body: { ...target, revision: 0, state: 'reviewed' },
            headers: reader.headers,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
    expect(
        (await app.request('transition', { ...target, revision: 0, state: 'reviewed' }, reader.headers)).status,
    ).toBe(404)
    expect(
        (
            await app.auth.api.bulkFeedback({
                headers: reader.headers,
                body: {
                    items: [
                        { ...target, operation: 'transition', revision: 0, state: 'reviewed' },
                        { ...target, operation: 'update', revision: 0, data: { state: 'reviewed' } },
                    ] as never,
                },
            })
        ).results.map((row) => row.status),
    ).toEqual(['failed', 'failed'])
    await expect(
        app.auth.api.deleteFeedback({ body: { ...target, revision: 0 }, headers: reader.headers }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
    await app.auth.api.signOut({ headers: reader.headers })
    await expect(app.auth.api.readFeedback({ body: target, headers: reader.headers })).rejects.toMatchObject({
        body: { code: 'FEEDBACK_NOT_FOUND' },
    })
})

it('orders custom state hooks, rejects before persistence, skips no-ops and reports after failures as saved', async () => {
    const calls: string[] = []
    const hook = (name: string) => () => {
        calls.push(name)
    }
    const app = await setup({
        models: {
            inquiry: {
                idempotency: false as const,
                fields: { text: { type: 'string' } },
                states: {
                    received: {
                        default: true,
                        hooks: {
                            beforeEnter: hook('initial-before'),
                            afterEnter: hook('initial-after'),
                            beforeLeave: hook('leave-before'),
                            afterLeave: hook('leave-after'),
                        },
                    },
                    triaged: {
                        hooks: {
                            beforeEnter: hook('enter-before'),
                            afterEnter: () => {
                                calls.push('enter-after')
                                throw new Error('notification failed')
                            },
                        },
                    },
                    blocked: {
                        hooks: {
                            beforeEnter: () => {
                                throw new Error('rejected')
                            },
                        },
                    },
                },
                access: {
                    create: allow,
                    transition: allow,
                    read: allow,
                },
                hooks: {
                    create: { before: hook('create-before'), after: hook('create-after') },
                    transition: { before: hook('transition-before'), after: hook('transition-after') },
                },
            },
        },
    })
    cleanups.push(app.close)
    const first = await app.auth.api.createFeedback({ body: { model: 'inquiry', data: { text: 'Hello' } } })
    const target = { model: 'inquiry' as const, id: first.record!.id }
    expect(calls.splice(0)).toEqual(['create-before', 'initial-before', 'create-after', 'initial-after'])
    expect(
        await app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'received' } }),
    ).toMatchObject({ changed: false })
    expect(calls).toEqual([])
    await expect(
        app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'unknown' } } as never),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_STATE' } })
    await expect(
        app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'blocked' } }),
    ).rejects.toMatchObject({ statusCode: 500, body: { code: 'FEEDBACK_HOOK_FAILED' } })
    expect((await app.auth.api.readFeedback({ body: target })).record?.revision).toBe(0)
    calls.splice(0)
    const moved = await app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'triaged' } })
    expect(calls).toEqual([
        'transition-before',
        'leave-before',
        'enter-before',
        'leave-after',
        'enter-after',
        'transition-after',
    ])
    expect(moved).toMatchObject({
        record: { state: 'triaged', revision: 1 },
        hooks: { status: 'failed', failed: ['afterEnter'] },
    })
    expect(app.database.prepare('SELECT state,revision FROM feedback_inquiry').get()).toMatchObject({
        state: 'triaged',
        revision: 1,
    })
    await expect(
        app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'received' } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_CONFLICT' } })
})

it('CAS makes concurrent transitions have exactly one winner and one after hook', async () => {
    let entered = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
        release = resolve
    })
    const after = vi.fn<() => void>()
    const app = await setup({
        models: {
            feedback: {
                idempotency: false as const,
                states,
                fields: { text: { type: 'string' } },
                access: {
                    create: allow,
                    transition: allow,
                },
                hooks: {
                    transition: {
                        before: async () => {
                            entered++
                            if (entered === 2) release()
                            await barrier
                        },
                        after: after,
                    },
                },
            },
        },
    })
    cleanups.push(app.close)
    const initial = await app.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'x' } } })
    const body = { model: 'feedback' as const, id: initial.record!.id, revision: 0, state: 'reviewed' as const }
    const results = await Promise.allSettled([
        app.auth.api.transitionFeedback({ body }),
        app.auth.api.transitionFeedback({ body }),
    ])
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((row) => row.status === 'rejected')).toHaveLength(1)
    expect(after).toHaveBeenCalledTimes(1)
})

it('scopes before pagination, isolates owners and rejects unsupported scopes and overlarge batches', async () => {
    let unsafe = false
    const app = await setup({
        limits: { maxBulk: 2 },
        models: {
            rating: {
                idempotency: false as const,
                states,
                fields: { score: { type: 'number', validator: { input: z.number().int().min(1).max(5) } } },
                access: {
                    create: ({ session }) => !!session,
                    list: ({ session }) =>
                        unsafe
                            ? ({ where: [{ field: 'userId', value: session!.user.id, connector: 'OR' }] } as never)
                            : session
                              ? { where: [{ field: 'userId', value: session.user.id }] }
                              : false,
                },
            },
        },
    })
    cleanups.push(app.close)
    const a = await app.user()
    const b = await app.user()
    const aIds = new Set<string>()
    for (let i = 0; i < 5; i++)
        for (const user of [a, b]) {
            const row = await app.auth.api.createFeedback({
                headers: user.headers,
                body: { model: 'rating', data: { score: 5 } },
            })
            if (user === a) aIds.add(row.record!.id)
        }
    let cursor: string | undefined
    const found: string[] = []
    do {
        const page = await app.auth.api.listFeedback({
            headers: a.headers,
            body: { model: 'rating', limit: 2, ...(cursor ? { cursor } : {}) },
        })
        for (const row of page.records) {
            expect(row.userId).toBe(a.id)
            found.push(row.id)
        }
        cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(new Set(found)).toEqual(aIds)
    expect(found).toHaveLength(5)
    unsafe = true
    await expect(app.auth.api.listFeedback({ headers: a.headers, body: { model: 'rating' } })).rejects.toMatchObject({
        body: { code: 'FEEDBACK_SCOPE' },
    })
    expect(
        (
            await app.request(
                'bulk',
                {
                    items: Array.from({ length: 3 }, () => ({
                        model: 'rating',
                        operation: 'delete',
                        id: found[0],
                        revision: 0,
                    })),
                },
                a.headers,
            )
        ).status,
    ).toBe(400)
})

it('guards size/rate, validates defaults/async output and preserves accepted submissions on hook failure', async () => {
    const app = await setup({
        limits: { maxBytes: 100, createsPerMinute: 5 },
        models: {
            feedback: {
                idempotency: false as const,
                states,
                fields: {
                    text: {
                        type: 'string',
                        validator: {
                            input: z.string(),
                            output: z.string().transform(async (value) => value.toUpperCase()),
                        },
                    },
                },
                access: {
                    create: allow,
                },
                hooks: {
                    create: {
                        after: () => {
                            throw new Error('private notification error')
                        },
                    },
                },
            },
        },
    })
    cleanups.push(app.close)
    const body = { model: 'feedback' as const, data: { text: 'hello' } }
    const result = await app.auth.api.createFeedback({ body })
    expect(result).toMatchObject({ record: { text: 'HELLO' }, hooks: { status: 'failed', failed: ['create.after'] } })
    expect((await app.request('create', body)).status).toBe(200)
    await expect(
        app.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'x'.repeat(100) } } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_SIZE' } })
    await expect(
        app.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 42 } } } as never),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_VALIDATION' } })
    await app.auth.api.createFeedback({ body })
    await expect(app.auth.api.createFeedback({ body })).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })
    expect(app.database.prepare('SELECT count(*) AS total FROM feedback_feedback').get()?.total).toBe(3)
})

it('bulk returns honest ordered partial results and management never bypasses validation', async () => {
    const models = {
        feedback: {
            idempotency: false as const,
            states,
            fields: { text: { type: 'string' } },
            access: {
                create: allow,
                update: allow,
                delete: allow,
                transition: allow,
            },
        },
    } satisfies FeedbackModels
    const app = await setup({ models })
    cleanups.push(app.close)
    const created = await app.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'one' } } })
    const target = { model: 'feedback' as const, id: created.record!.id }
    const result = await app.auth.api.bulkFeedback({
        body: {
            items: [
                { ...target, operation: 'update', revision: 0, data: { text: 'two' } },
                { ...target, operation: 'transition', revision: 0, state: 'reviewed' },
                { ...target, operation: 'delete', revision: 1 },
            ],
        },
    })
    expect(result.results.map((row) => row.status)).toEqual(['success', 'failed', 'success'])
    expect(result.results[1]).toMatchObject({
        status: 'failed',
        id: target.id,
        error: { code: 'FEEDBACK_CONFLICT', message: expect.any(String) },
    })
    expect(app.database.prepare('SELECT count(*) AS total FROM feedback_feedback').get()?.total).toBe(0)
    await expect(
        // @ts-expect-error Runtime callers must also reject unknown states.
        app.auth.api.maintainFeedback({ body: { ...target, operation: 'transition', revision: 0, state: 'nonsense' } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_STATE' } })
})

it('validates fields with validate shorthand and resolves input:false fields in declaration order', async () => {
    const order: string[] = []
    const observed: { hook: string; changes?: unknown; record?: unknown }[] = []
    let forceLargeResolve = false
    const app = await setup({
        limits: { maxBytes: 256 },
        models: {
            ticket: {
                idempotency: false,
                states: {
                    queued: {
                        default: true,
                        hooks: {
                            beforeEnter: ({ changes }) => {
                                observed.push({ hook: 'beforeEnter', changes: { ...changes } })
                            },
                            afterEnter: ({ record }) => {
                                observed.push({ hook: 'afterEnter', record: { ...record } })
                            },
                        },
                    },
                },
                fields: {
                    subject: {
                        type: 'string',
                        validate: v.pipeAsync(
                            v.string(),
                            v.trim(),
                            v.minLength(3),
                            v.transformAsync(async (value) => value.toUpperCase()),
                        ),
                    },
                    clientIp: {
                        type: 'string',
                        input: false,
                        resolve: (ctx: FeedbackResolveContext) => {
                            order.push('clientIp')
                            observed.push({ hook: 'resolve:clientIp', changes: { ...ctx.changes } })
                            expect(ctx.model).toBe('ticket')
                            expect(ctx.operation).toBe('create')
                            expect(ctx.targetState).toBe('queued')
                            return forceLargeResolve ? 'x'.repeat(300) : (ctx.headers?.get('x-client-ip') ?? 'local')
                        },
                    },
                    summary: {
                        type: 'string',
                        input: false,
                        resolve: (ctx: FeedbackResolveContext) => {
                            order.push('summary')
                            const actor = ctx.session?.user.id ?? 'anon'
                            return `${actor}:${String(ctx.changes.subject)}:${String(ctx.changes.clientIp)}`
                        },
                    },
                    resolvedAt: {
                        type: 'date',
                        input: false,
                        resolve: () => '2026-06-01T12:00:00.000Z',
                    },
                },
                access: { create: allow, read: allow },
                hooks: {
                    create: {
                        before: ({ changes }) => {
                            observed.push({ hook: 'create.before', changes: { ...changes } })
                        },
                        after: ({ record }) => {
                            observed.push({ hook: 'create.after', record: { ...record } })
                        },
                    },
                },
            },
        },
    })
    cleanups.push(app.close)

    const user = await app.user()
    await expect(
        app.auth.api.createFeedback({ body: { model: 'ticket', data: { subject: '  x ' } }, headers: user.headers }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_VALIDATION' } })

    await expect(
        app.auth.api.createFeedback({
            body: { model: 'ticket', data: { subject: 'help', clientIp: 'spoofed' } } as never,
            headers: user.headers,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })

    const headers = new Headers(user.headers)
    headers.set('x-client-ip', '203.0.113.9')
    const created = await app.auth.api.createFeedback({
        body: { model: 'ticket', data: { subject: '  need help  ' } },
        headers,
    })

    expect(order).toEqual(['clientIp', 'summary'])
    expect(created.record).toMatchObject({
        subject: 'NEED HELP',
        clientIp: '203.0.113.9',
        summary: `${user.id}:NEED HELP:203.0.113.9`,
        resolvedAt: new Date('2026-06-01T12:00:00.000Z'),
    })
    expect(observed.map((entry) => entry.hook)).toEqual([
        'resolve:clientIp',
        'create.before',
        'beforeEnter',
        'create.after',
        'afterEnter',
    ])
    expect(observed[0]?.changes).toEqual({ subject: 'NEED HELP' })
    expect(observed[1]?.changes).toMatchObject({
        subject: 'NEED HELP',
        clientIp: '203.0.113.9',
        summary: `${user.id}:NEED HELP:203.0.113.9`,
        resolvedAt: new Date('2026-06-01T12:00:00.000Z'),
    })
    expect(observed[3]?.record).toMatchObject({
        clientIp: '203.0.113.9',
        summary: `${user.id}:NEED HELP:203.0.113.9`,
    })

    const stored = await app.auth.api.readFeedback({
        body: { model: 'ticket', id: created.id },
        headers: user.headers,
    })
    expect(stored.record?.resolvedAt).toEqual(new Date('2026-06-01T12:00:00.000Z'))

    forceLargeResolve = true
    await expect(
        app.auth.api.createFeedback({
            body: { model: 'ticket', data: { subject: 'overflow' } },
            headers: user.headers,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_SIZE' } })
})

it('supports maintainFeedback operation create with managed fields, state overrides, hooks and optional idempotency', async () => {
    const guard = vi.fn<() => void>(() => {
        throw new Error('guard should be bypassed')
    })
    const hookEvents: { hook: string; session: unknown; record?: unknown }[] = []
    let resolveOriginCount = 0
    const app = await setup({
        limits: { createsPerMinute: 1 },
        guard,
        models: {
            keyed: {
                states: {
                    received: {
                        default: true,
                        hooks: {
                            afterEnter: ({ session, record }) => {
                                hookEvents.push({ hook: 'enter:received', session, record })
                            },
                        },
                    },
                    triaged: {
                        hooks: {
                            beforeEnter: ({ session }) => {
                                hookEvents.push({ hook: 'beforeEnter:triaged', session })
                            },
                            afterEnter: ({ session, record }) => {
                                hookEvents.push({ hook: 'enter:triaged', session, record })
                            },
                        },
                    },
                },
                fields: {
                    body: { type: 'string', validate: z.string().trim().min(1) },
                    origin: {
                        type: 'string',
                        input: false,
                        resolve: () => {
                            resolveOriginCount += 1
                            return `resolved-${resolveOriginCount}`
                        },
                    },
                    derived: {
                        type: 'string',
                        input: false,
                        resolve: (ctx: FeedbackResolveContext) =>
                            `${String(ctx.changes.body)}:${String(ctx.changes.origin)}`,
                    },
                },
                access: { create: () => false },
                hooks: {
                    create: {
                        before: ({ session }) => {
                            hookEvents.push({ hook: 'create.before', session })
                        },
                        after: ({ session, record }) => {
                            hookEvents.push({ hook: 'create.after', session, record })
                        },
                    },
                },
            },
            unkeyed: {
                idempotency: false,
                states: { open: { default: true } },
                fields: { title: { type: 'string' } },
                access: { create: () => false },
            },
        },
    })
    cleanups.push(app.close)

    const user = await app.user()
    // 1. Default state, omitted resolve fields computed, bypassed access/guard/rate-limit.
    const first = await app.auth.api.maintainFeedback({
        body: {
            operation: 'create',
            model: 'keyed',
            data: { body: '  from worker  ' },
        },
    })
    expect(guard).not.toHaveBeenCalled()
    expect(first).toMatchObject({
        replayed: false,
        record: {
            userId: null,
            state: 'received',
            body: 'from worker',
            origin: 'resolved-1',
            derived: 'from worker:resolved-1',
        },
    })
    expect(hookEvents.map((event) => [event.hook, event.session])).toEqual([
        ['create.before', null],
        ['create.after', null],
        ['enter:received', null],
    ])

    // 2. Explicit managed field overrides resolve only for that field; omitted resolve sees override; custom state + userId + idempotencyKey.
    hookEvents.splice(0)
    const second = await app.auth.api.maintainFeedback({
        body: {
            operation: 'create',
            model: 'keyed',
            userId: user.id,
            state: 'triaged',
            idempotencyKey: 'job-idempotency-123',
            data: { body: 'override test', origin: 'manual-origin' },
        },
    })
    expect(resolveOriginCount).toBe(1)
    expect(second).toMatchObject({
        replayed: false,
        record: {
            userId: user.id,
            state: 'triaged',
            body: 'override test',
            origin: 'manual-origin',
            derived: 'override test:manual-origin',
        },
    })
    expect(hookEvents.map((event) => event.hook)).toEqual([
        'create.before',
        'beforeEnter:triaged',
        'create.after',
        'enter:triaged',
    ])

    // 3. Managed idempotency replay & conflict on same userId + key.
    const replay = await app.auth.api.maintainFeedback({
        body: {
            operation: 'create',
            model: 'keyed',
            userId: user.id,
            state: 'triaged',
            idempotencyKey: 'job-idempotency-123',
            data: { body: 'override test', origin: 'manual-origin' },
        },
    })
    if (!('id' in second)) throw new Error('Expected created record')
    expect(replay).toMatchObject({ id: second.id, replayed: true })
    await expect(
        app.auth.api.maintainFeedback({
            body: {
                operation: 'create',
                model: 'keyed',
                userId: user.id,
                idempotencyKey: 'job-idempotency-123',
                data: { body: 'different payload' },
            },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT' } })

    // 4. Unknown state and idempotencyKey on unkeyed model reject explicitly.
    await expect(
        app.auth.api.maintainFeedback({
            body: {
                operation: 'create',
                model: 'keyed',
                state: 'unknown-state',
                data: { body: 'bad' },
            } as never,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_STATE' } })
    await expect(
        app.auth.api.maintainFeedback({
            body: {
                operation: 'create',
                model: 'unkeyed',
                idempotencyKey: 'unkeyed-test-key-001',
                data: { title: 'hello' },
            } as never,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_IDEMPOTENCY_DISABLED' } })
})

it('supports createsPerMinute: false while preserving guard and scopes anonymous rate limits by anonymousScope', async () => {
    const guardCalls: string[] = []
    const disabledLimiterApp = await setup({
        limits: { createsPerMinute: false },
        guard: ({ operation }) => {
            guardCalls.push(operation)
        },
        models: {
            feedback: {
                idempotency: false,
                fields: { text: { type: 'string' } },
                states: { received: { default: true } },
                access: { create: allow },
            },
        },
    })
    cleanups.push(disabledLimiterApp.close)

    for (let i = 0; i < 4; i += 1) {
        const created = await disabledLimiterApp.auth.api.createFeedback({
            body: { model: 'feedback', data: { text: `msg-${i}` } },
        })
        expect(created.id).toBeTruthy()
    }
    expect(guardCalls).toEqual(['create', 'create', 'create', 'create'])

    let scopeCalls = 0
    const scopedApp = await setup({
        limits: { createsPerMinute: 1 },
        models: {
            feedback: {
                idempotency: {
                    anonymousScope: ({ headers }) => {
                        scopeCalls += 1
                        return headers?.get('x-visitor-id') ?? null
                    },
                },
                fields: { text: { type: 'string' } },
                states: { received: { default: true } },
                access: { create: allow },
            },
        },
    })
    cleanups.push(scopedApp.close)

    const visitorA = new Headers({ 'x-visitor-id': 'visitor-a' })
    const visitorB = new Headers({ 'x-visitor-id': 'visitor-b' })

    await scopedApp.auth.api.createFeedback({
        headers: visitorA,
        body: { model: 'feedback', data: { text: 'a1' }, idempotencyKey: 'visitor-a-key-0001' },
    })
    // anonymousScope must be called once per request (reused for both rate limiting and submission token).
    expect(scopeCalls).toBe(1)

    // Visitor A is rate-limited on a second key, while Visitor B still has its own bucket.
    await expect(
        scopedApp.auth.api.createFeedback({
            headers: visitorA,
            body: { model: 'feedback', data: { text: 'a2' }, idempotencyKey: 'visitor-a-key-0002' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })
    expect(scopeCalls).toBe(2)

    const bCreated = await scopedApp.auth.api.createFeedback({
        headers: visitorB,
        body: { model: 'feedback', data: { text: 'b1' }, idempotencyKey: 'visitor-b-key-0001' },
    })
    expect(bCreated.id).toBeTruthy()
    expect(scopeCalls).toBe(3)

    // Returning null from anonymousScope falls back to the shared anonymous bucket (`feedback:anonymous`).
    await expect(
        scopedApp.auth.api.createFeedback({
            body: { model: 'feedback', data: { text: 'anon-1' }, idempotencyKey: 'visitor-anon-key-01' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_IDEMPOTENCY_SCOPE' } })
    await expect(
        scopedApp.auth.api.createFeedback({
            body: { model: 'feedback', data: { text: 'anon-2' }, idempotencyKey: 'visitor-anon-key-02' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })
    expect(scopeCalls).toBe(5)

    // Unkeyed model still allows null-less anonymous rate limit bucket on a separate app with anonymousScope returning null.
    const unkeyedScopeApp = await setup({
        limits: { createsPerMinute: 1 },
        models: {
            feedback: {
                idempotency: false,
                fields: { text: { type: 'string' } },
                states: { received: { default: true } },
                access: { create: allow },
            },
        },
    })
    cleanups.push(unkeyedScopeApp.close)
    await unkeyedScopeApp.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'u1' } } })
    await expect(
        unkeyedScopeApp.auth.api.createFeedback({ body: { model: 'feedback', data: { text: 'u2' } } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })
})

it('runs model-level cross-field validate on create and merged updates only, in lifecycle order', async () => {
    const order: string[] = []
    let validateCalls = 0
    let throwValidator = false

    const crossFieldSchema: NonNullable<FeedbackModel['validate']> = {
        '~standard': {
            version: 1,
            vendor: 'test',
            validate: async (value) => {
                validateCalls += 1
                order.push('validate')
                if (throwValidator) throw new Error('boom inside validator')
                const data = value as { kind?: unknown; severity?: unknown; clientTag?: unknown }
                if (data.clientTag !== 'verified-tag') {
                    return { issues: [{ message: 'Resolved tag must be verified-tag' }] }
                }
                if (data.kind === 'bug' && (data.severity === null || data.severity === undefined)) {
                    return { issues: [{ message: 'Bug reports require severity' }] }
                }
                return { value }
            },
        },
    }

    const severitySchema = z.enum(['bug', 'idea'])
    const createBeforeChanges: FeedbackCreateChanges<{
        kind: { type: 'string'; validate: typeof severitySchema }
        severity: { type: 'string'; required: false }
        title: { type: 'string' }
        clientTag: { type: 'string'; input: false }
    }>[] = []

    const app = await setup({
        models: {
            ticket: {
                idempotency: false as const,
                states: {
                    received: {
                        default: true,
                        hooks: {
                            beforeEnter: () => {
                                order.push('beforeEnter')
                            },
                        },
                    },
                    closed: {},
                },
                fields: {
                    kind: { type: 'string', validate: severitySchema },
                    severity: { type: 'string', required: false },
                    title: { type: 'string' },
                    clientTag: {
                        type: 'string',
                        input: false,
                        resolve: ({ headers }: FeedbackResolveContext) => {
                            order.push('resolve')
                            return headers.get('x-client-tag') ?? 'verified-tag'
                        },
                    },
                },
                validate: crossFieldSchema,
                access: {
                    create: allow,
                    read: allow,
                    update: allow,
                    transition: allow,
                    delete: allow,
                },
                hooks: {
                    create: {
                        before: ({ changes }) => {
                            createBeforeChanges.push(changes)
                            order.push('create.before')
                        },
                        after: () => {
                            order.push('create.after')
                        },
                    },
                    update: {
                        before: () => {
                            order.push('update.before')
                        },
                    },
                },
            },
        },
    })
    cleanups.push(app.close)
    const user = await app.user()

    // Failed create: resolve runs before validate; validate rejects before hooks or DB writes.
    await expect(
        app.auth.api.createFeedback({
            headers: new Headers([...user.headers.entries(), ['x-client-tag', 'wrong']]),
            body: { model: 'ticket', data: { kind: 'idea', title: 'Need dark mode' } },
        }),
    ).rejects.toMatchObject({
        statusCode: 400,
        body: { code: 'FEEDBACK_VALIDATION', message: 'Resolved tag must be verified-tag' },
    })
    expect(order).toEqual(['resolve', 'validate'])
    expect(app.database.prepare('SELECT count(*) AS total FROM feedback_ticket').get()?.total).toBe(0)

    // Throwing validator converts to FEEDBACK_VALIDATION instead of 500.
    throwValidator = true
    order.length = 0
    await expect(
        app.auth.api.createFeedback({
            headers: user.headers,
            body: { model: 'ticket', data: { kind: 'idea', title: 'Need dark mode' } },
        }),
    ).rejects.toMatchObject({
        statusCode: 400,
        body: { code: 'FEEDBACK_VALIDATION', message: 'Feedback model validation failed' },
    })
    throwValidator = false

    // Successful create verifies lifecycle order and FeedbackCreateChanges contains resolved clientTag.
    order.length = 0
    const created = await app.auth.api.createFeedback({
        headers: user.headers,
        body: { model: 'ticket', data: { kind: 'idea', title: 'Need dark mode' } },
    })
    if (created.replayed || !created.record) throw new Error('Expected created record')
    expect(order).toEqual(['resolve', 'validate', 'create.before', 'beforeEnter', 'create.after'])
    expect(createBeforeChanges).toEqual([
        {
            kind: 'idea',
            title: 'Need dark mode',
            clientTag: 'verified-tag',
        },
    ])

    // Partial update validates merged { ...record, ...changes }: changing kind -> 'bug' without severity fails.
    const callsBeforeFailedUpdate = validateCalls
    order.length = 0
    await expect(
        app.auth.api.updateFeedback({
            headers: user.headers,
            body: { model: 'ticket', id: created.id, revision: created.record.revision, data: { kind: 'bug' } },
        }),
    ).rejects.toMatchObject({
        statusCode: 400,
        body: { code: 'FEEDBACK_VALIDATION', message: 'Bug reports require severity' },
    })
    expect(validateCalls).toBe(callsBeforeFailedUpdate + 1)
    expect(order).toEqual(['validate'])

    // Partial update supplying severity with kind -> 'bug' passes against merged candidate.
    order.length = 0
    const updated = await app.auth.api.updateFeedback({
        headers: user.headers,
        body: {
            model: 'ticket',
            id: created.id,
            revision: created.record.revision,
            data: { kind: 'bug', severity: 'high' },
        },
    })
    expect(updated.record).toMatchObject({ kind: 'bug', severity: 'high', title: 'Need dark mode' })
    expect(order).toEqual(['validate', 'update.before'])
    if (!updated.record) throw new Error('Expected updated record')

    // Partial update updating title alone keeps existing severity ('high') and passes cross-field validation.
    const titleOnly = await app.auth.api.updateFeedback({
        headers: user.headers,
        body: { model: 'ticket', id: created.id, revision: updated.record.revision, data: { title: 'Updated bug' } },
    })
    expect(titleOnly.record).toMatchObject({ kind: 'bug', severity: 'high', title: 'Updated bug' })
    if (!titleOnly.record) throw new Error('Expected updated record')

    // No-op empty update short-circuits before model validation.
    const callsBeforeNoop = validateCalls
    await app.auth.api.updateFeedback({
        headers: user.headers,
        body: { model: 'ticket', id: created.id, revision: titleOnly.record.revision, data: {} },
    })
    expect(validateCalls).toBe(callsBeforeNoop)

    // maintainFeedback update runs model validation against merged state as well.
    await expect(
        app.auth.api.maintainFeedback({
            body: {
                operation: 'update',
                model: 'ticket',
                id: created.id,
                revision: titleOnly.record.revision,
                data: { severity: null },
            },
        }),
    ).rejects.toMatchObject({
        statusCode: 400,
        body: { code: 'FEEDBACK_VALIDATION', message: 'Bug reports require severity' },
    })
    expect(validateCalls).toBe(callsBeforeNoop + 1)

    // transition and delete must NOT invoke model validation.
    const callsBeforeTransitionAndDelete = validateCalls
    const transitioned = await app.auth.api.transitionFeedback({
        headers: user.headers,
        body: { model: 'ticket', id: created.id, revision: titleOnly.record.revision, state: 'closed' },
    })
    if (!transitioned.record) throw new Error('Expected transitioned record')
    await app.auth.api.deleteFeedback({
        headers: user.headers,
        body: { model: 'ticket', id: created.id, revision: transitioned.record.revision },
    })
    expect(validateCalls).toBe(callsBeforeTransitionAndDelete)
})

const readRole = (session: FeedbackSession) => {
    if (!session) return undefined
    const role = session.user.role
    return typeof role === 'string' ? role : undefined
}

it('inherits shared model defaults, supports overrides, and reads custom FeedbackSession user fields without casts', async () => {
    const database = new DatabaseSync(':memory:')
    cleanups.push(() => {
        if (database.isOpen) database.close()
    })
    database.exec('PRAGMA foreign_keys = ON;')
    const hookEvents: string[] = []
    const sessionRolesSeen: (string | undefined)[] = []
    const fixtures = testUtils()
    const auth = betterAuth({
        database,
        baseURL: 'http://localhost:3000',
        secret: 'test-feedback-secret-at-least-thirty-two-characters',
        advanced: { disableOriginCheck: false, disableCSRFCheck: false },
        user: {
            additionalFields: {
                role: { type: 'string', required: false, defaultValue: 'member' },
            },
        },
        plugins: [
            feedback({
                defaults: {
                    idempotency: false,
                    states: {
                        received: { default: true },
                        done: {},
                    },
                    schema: {
                        fields: {
                            userId: { references: { model: 'user', field: 'id', onDelete: 'cascade' } },
                        },
                    },
                    list: {
                        filters: ['state'],
                        orderBy: ['createdAt'],
                        count: true,
                    },
                    access: {
                        create: ({ session }) => {
                            const role = readRole(session)
                            sessionRolesSeen.push(role)
                            return role === 'member' || role === 'moderator'
                        },
                        read: allow,
                        list: ({ session }) => (readRole(session) === 'moderator' ? { where: [] } : false),
                        transition: ({ session }) => readRole(session) === 'moderator',
                    },
                    hooks: {
                        create: {
                            before: ({ model }) => {
                                hookEvents.push(`default.create.before:${model}`)
                            },
                            after: ({ model }) => {
                                hookEvents.push(`default.create.after:${model}`)
                            },
                        },
                    },
                },
                models: {
                    bug_report: {
                        fields: {
                            title: { type: 'string' },
                            clientTag: {
                                type: 'string',
                                input: false,
                                resolve: ({ headers }) => headers.get('x-client-tag') ?? 'default-tag',
                            },
                        },
                    },
                    feature_request: {
                        idempotency: { replay: () => true },
                        states: {
                            open: { default: true },
                            planned: {},
                        },
                        fields: {
                            title: { type: 'string' },
                        },
                        access: {
                            create: ({ session }: FeedbackAccessContext) => {
                                const role = readRole(session)
                                sessionRolesSeen.push(role)
                                return role === 'moderator'
                            },
                        },
                        hooks: {
                            create: {
                                before: ({ model }: FeedbackHookContext) => {
                                    hookEvents.push(`override.create.before:${model}`)
                                },
                            },
                        },
                    },
                },
            }),
            {
                ...fixtures,
                init: (context: Parameters<typeof fixtures.init>[0]) => {
                    const initialized = fixtures.init(context)
                    return { ...initialized, options: initialized.options ?? {} }
                },
            },
        ],
        logger: { disabled: true },
    })
    await (await getMigrations(auth.options)).runMigrations()

    const { test } = await auth.$context
    const memberUser = await test.saveUser(
        test.createUser({ name: 'Member', email: 'member@example.com', role: 'member' }),
    )
    const modUser = await test.saveUser(
        test.createUser({ name: 'Moderator', email: 'mod@example.com', role: 'moderator' }),
    )
    const memberLogin = await test.login({ userId: memberUser.id })
    memberLogin.headers.set('origin', 'http://localhost:3000')
    const modLogin = await test.login({ userId: modUser.id })
    modLogin.headers.set('origin', 'http://localhost:3000')

    // bug_report inherits defaults.idempotency: false, defaults.states, defaults.access, defaults.hooks, and contextual resolve.
    const bug = await auth.api.createFeedback({
        headers: new Headers([...memberLogin.headers.entries(), ['x-client-tag', 'web-v2']]),
        body: { model: 'bug_report', data: { title: 'Button clipped' } },
    })
    if (bug.replayed || !bug.record) throw new Error('Expected created bug_report')
    expect(bug.record).toMatchObject({
        title: 'Button clipped',
        clientTag: 'web-v2',
        state: 'received',
    })
    expect(sessionRolesSeen).toEqual(['member'])

    // Member cannot list (defaults.access.list), moderator can list and see count from defaults.list.
    await expect(
        auth.api.listFeedback({ headers: memberLogin.headers, body: { model: 'bug_report' } }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'FEEDBACK_ACCESS_DENIED' } })
    const modList = await auth.api.listFeedback({
        headers: modLogin.headers,
        body: { model: 'bug_report', count: true, filters: [{ field: 'state', value: 'received' }] },
    })
    expect(modList.count).toBe(1)
    expect(modList.records).toHaveLength(1)

    // feature_request overrides idempotency, states, access.create, and hooks.create.before while keeping hooks.create.after.
    await expect(
        auth.api.createFeedback({
            headers: memberLogin.headers,
            body: {
                model: 'feature_request',
                data: { title: 'Add shortcuts' },
                idempotencyKey: 'feature-req-key-0001',
            },
        }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'FEEDBACK_ACCESS_DENIED' } })

    const feature = await auth.api.createFeedback({
        headers: modLogin.headers,
        body: {
            model: 'feature_request',
            data: { title: 'Add shortcuts' },
            idempotencyKey: 'feature-req-key-0001',
        },
    })
    if (feature.replayed || !feature.record) throw new Error('Expected created feature_request')
    expect(feature.record).toMatchObject({ title: 'Add shortcuts', state: 'open' })
    expect(hookEvents).toEqual([
        'default.create.before:bug_report',
        'default.create.after:bug_report',
        'override.create.before:feature_request',
        'default.create.after:feature_request',
    ])

    // Transition validates per-model states (bug_report -> done works; feature_request -> done fails, -> planned works).
    await auth.api.transitionFeedback({
        headers: modLogin.headers,
        body: { model: 'bug_report', id: bug.id, revision: bug.record.revision, state: 'done' },
    })
    await expect(
        auth.api.transitionFeedback({
            headers: modLogin.headers,
            body: {
                model: 'feature_request',
                id: feature.id,
                revision: feature.record.revision,
                state: 'done' as 'open',
            },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_STATE' } })
    await auth.api.transitionFeedback({
        headers: modLogin.headers,
        body: { model: 'feature_request', id: feature.id, revision: feature.record.revision, state: 'planned' },
    })
})

const largeDateMap = () =>
    Object.fromEntries(Array.from({ length: 350 }, (_, index) => [`d${index}`, new Date('2026-01-01T00:00:00.000Z')]))

it('bypasses feedbackResponse on direct auth.api calls while returning 500 FEEDBACK_OUTPUT on HTTP reads and 403 on FEEDBACK_SCOPE', async () => {
    let invalidScope = false
    const app = await setup({
        models: {
            large: {
                idempotency: false as const,
                fields: {
                    label: {
                        type: 'string',
                        validator: { output: z.string().transform(() => largeDateMap()) },
                    },
                },
                states: { received: { default: true } },
                access: {
                    create: allow,
                    read: allow,
                    list: () =>
                        invalidScope
                            ? ({ where: [{ field: 'label', value: 'x', connector: 'OR' }] } as never)
                            : { where: [] },
                    update: allow,
                },
            },
        },
    })
    cleanups.push(app.close)

    // Direct auth.api calls bypass the 8 KiB HTTP transport header limit and retain Date instances.
    const directCreate = await app.auth.api.createFeedback({ body: { model: 'large', data: { label: 'one' } } })
    expect(directCreate.output).toBe('ok')
    expect(directCreate.record).not.toBeNull()
    expect((directCreate.record!.label as Record<string, Date>).d0).toBeInstanceOf(Date)

    const directRead = await app.auth.api.readFeedback({ body: { model: 'large', id: directCreate.id } })
    expect((directRead.record.label as Record<string, Date>).d349).toBeInstanceOf(Date)

    const directList = await app.auth.api.listFeedback({ body: { model: 'large' } })
    expect((directList.records[0]!.label as Record<string, Date>).d0).toBeInstanceOf(Date)

    const directUpdate = await app.auth.api.updateFeedback({
        body: { model: 'large', id: directCreate.id, revision: 0, data: { label: 'two' } },
    })
    expect(directUpdate.output).toBe('ok')
    expect((directUpdate.record!.label as Record<string, Date>).d0).toBeInstanceOf(Date)

    const directBulk = await app.auth.api.bulkFeedback({
        body: {
            items: [
                { operation: 'update', model: 'large', id: directCreate.id, revision: 1, data: { label: 'three' } },
            ],
        },
    })
    expect(directBulk.results[0]).toMatchObject({ status: 'success', result: { output: 'ok' } })

    // HTTP requests keep feedbackResponse: read/list return 500 FEEDBACK_OUTPUT, mutations degrade record to null.
    const httpRead = await app.request('large/read', { id: directCreate.id })
    expect(httpRead.status).toBe(500)
    expect(await httpRead.json()).toMatchObject({ code: 'FEEDBACK_OUTPUT' })

    const httpList = await app.request('large/list', {})
    expect(httpList.status).toBe(500)
    expect(await httpList.json()).toMatchObject({ code: 'FEEDBACK_OUTPUT' })

    const httpCreate = await app.request('large/create', { data: { label: 'http-one' } })
    expect(httpCreate.status).toBe(200)
    expect(await httpCreate.json()).toMatchObject({ output: 'failed', record: null, accepted: true })

    // FEEDBACK_SCOPE fails with 403 FORBIDDEN over both HTTP and direct API.
    invalidScope = true
    await expect(app.auth.api.listFeedback({ body: { model: 'large' } })).rejects.toMatchObject({
        statusCode: 403,
        body: { code: 'FEEDBACK_SCOPE' },
    })
    const httpInvalidScope = await app.request('large/list', {})
    expect(httpInvalidScope.status).toBe(403)
    expect(await httpInvalidScope.json()).toMatchObject({ code: 'FEEDBACK_SCOPE' })
})

it('logs after-hook failures via context logger and delivers operation in onHookError even when observer throws', async () => {
    const database = new DatabaseSync(':memory:')
    cleanups.push(() => {
        if (database.isOpen) database.close()
    })
    const loggedErrors: { message: string; payload: unknown }[] = []
    const observedHooks: { model: string; operation: FeedbackOperation; hook: string; id: string | null }[] = []
    let throwObserver = false

    const auth = betterAuth({
        database,
        baseURL: 'http://localhost:3000',
        secret: 'hook-logger-test-secret-at-least-thirty-two-characters',
        advanced: { disableOriginCheck: false, disableCSRFCheck: false },
        logger: {
            level: 'error',
            log(level, message, ...args) {
                if (level === 'error') loggedErrors.push({ message, payload: args[0] })
            },
        },
        plugins: [
            feedback({
                onHookError: ({ model, operation, hook, id }) => {
                    observedHooks.push({ model, operation, hook, id })
                    if (throwObserver) throw new Error('observer crashed')
                },
                models: {
                    feedback: {
                        idempotency: false,
                        fields: { message: { type: 'string' } },
                        states: { open: { default: true }, closed: {} },
                        access: { create: allow, transition: allow, delete: allow },
                        hooks: {
                            create: {
                                after: () => {
                                    throw new Error('create-after-boom')
                                },
                            },
                            transition: {
                                after: () => {
                                    return false as unknown as void
                                },
                            },
                            delete: {
                                after: () => {
                                    throw new Error('delete-after-boom')
                                },
                            },
                        },
                    },
                },
            }),
        ],
    })
    await (await getMigrations(auth.options)).runMigrations()

    const created = await auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'hello' } } })
    expect(created.hooks).toEqual({ status: 'failed', failed: ['create.after'] })

    await auth.api.transitionFeedback({
        body: { model: 'feedback', id: created.id, revision: 0, state: 'closed' },
    })

    throwObserver = true
    const deleted = await auth.api.deleteFeedback({
        body: { model: 'feedback', id: created.id, revision: 1 },
    })
    expect(deleted.hooks).toEqual({ status: 'failed', failed: ['delete.after'] })

    expect(observedHooks).toEqual([
        { model: 'feedback', operation: 'create', hook: 'create.after', id: created.id },
        { model: 'feedback', operation: 'transition', hook: 'transition.after', id: created.id },
        { model: 'feedback', operation: 'delete', hook: 'delete.after', id: created.id },
    ])
    expect(loggedErrors.map((entry) => entry.message)).toEqual([
        'better-feedback after hook failed',
        'better-feedback after hook failed',
        'better-feedback after hook failed',
        'better-feedback onHookError failed',
    ])
})

it('separates rateLimitScope across top-level, defaults, and models without disturbing idempotency.anonymousScope', async () => {
    expect(() =>
        feedback({
            rateLimitScope: 'bad' as never,
            models: { feedback: { fields: { text: { type: 'string' } }, states: { open: { default: true } } } },
        }),
    ).toThrow(/rateLimitScope/u)

    expect(() =>
        feedback({
            defaults: { rateLimitScope: 'bad' as never },
            models: { feedback: { fields: { text: { type: 'string' } }, states: { open: { default: true } } } },
        }),
    ).toThrow(/rateLimitScope/u)

    expect(() =>
        feedback({
            models: {
                feedback: {
                    rateLimitScope: 'bad' as never,
                    fields: { text: { type: 'string' } },
                    states: { open: { default: true } },
                },
            },
        }),
    ).toThrow(/rateLimitScope/u)

    let idempotencyScopeCalls = 0
    const app = await setup({
        limits: { createsPerMinute: 1 },
        rateLimitScope: ({ headers }) => headers.get('x-top-ip'),
        defaults: {
            rateLimitScope: ({ headers }) => headers.get('x-default-ip'),
        },
        models: {
            inherited: {
                idempotency: false,
                fields: { text: { type: 'string' } },
                states: { open: { default: true } },
                access: { create: allow },
            },
            split_scopes: {
                idempotency: {
                    anonymousScope: ({ headers }) => {
                        idempotencyScopeCalls += 1
                        return headers.get('x-visitor-token')
                    },
                },
                rateLimitScope: ({ headers }) => headers.get('x-rate-ip'),
                fields: { text: { type: 'string' } },
                states: { open: { default: true } },
                access: { create: allow },
            },
            top_fallback: {
                idempotency: false,
                rateLimitScope: undefined,
                fields: { text: { type: 'string' } },
                states: { open: { default: true } },
                access: { create: allow },
            },
        },
    })
    cleanups.push(app.close)

    // Unkeyed model uses defaults.rateLimitScope per actor.
    await app.auth.api.createFeedback({
        headers: new Headers({ 'x-default-ip': 'ip-1' }),
        body: { model: 'inherited', data: { text: 'a' } },
    })
    await expect(
        app.auth.api.createFeedback({
            headers: new Headers({ 'x-default-ip': 'ip-1' }),
            body: { model: 'inherited', data: { text: 'b' } },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })
    await app.auth.api.createFeedback({
        headers: new Headers({ 'x-default-ip': 'ip-2' }),
        body: { model: 'inherited', data: { text: 'c' } },
    })

    // Per-model rateLimitScope overrides defaults/idempotency for rate limiting while keeping idempotency scoped by anonymousScope.
    const sameVisitorNewIp = new Headers({ 'x-visitor-token': 'visitor-1', 'x-rate-ip': '198.51.100.1' })
    const key1 = 'split-scope-key-0001'
    const first = await app.auth.api.createFeedback({
        headers: sameVisitorNewIp,
        body: { model: 'split_scopes', data: { text: 'hello' }, idempotencyKey: key1 },
    })
    expect(idempotencyScopeCalls).toBe(1)

    // Same x-rate-ip with a different key hits rate limit even for a different visitor token.
    await expect(
        app.auth.api.createFeedback({
            headers: new Headers({ 'x-visitor-token': 'visitor-2', 'x-rate-ip': '198.51.100.1' }),
            body: { model: 'split_scopes', data: { text: 'other' }, idempotencyKey: 'split-scope-key-0002' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_RATE_LIMIT' } })

    // Different x-rate-ip with same visitor token replays idempotency key!
    const replay = await app.auth.api.createFeedback({
        headers: new Headers({ 'x-visitor-token': 'visitor-1', 'x-rate-ip': '198.51.100.2' }),
        body: { model: 'split_scopes', data: { text: 'hello' }, idempotencyKey: key1 },
    })
    expect(replay).toEqual({ model: 'split_scopes', id: first.id, accepted: true, replayed: true })

    // top_fallback inherits defaults.rateLimitScope (merged in mergeModelDefaults), falling back cleanly when null.
    await app.auth.api.createFeedback({
        headers: new Headers({ 'x-default-ip': 'ip-9' }),
        body: { model: 'top_fallback', data: { text: 'ok' } },
    })
})

it('skips single-use guard on idempotency replay and runs Turnstile guard + presets end to end', async () => {
    const usedTokens = new Set<string>()
    let guardCalls = 0
    const singleUseTurnstile = turnstileGuard({
        secret: 'turnstile-test-secret',
        skipAuthenticated: true,
        fetch: async (_url, init) => {
            const params = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams()
            const token = params.get('response') ?? ''
            if (!token || usedTokens.has(token)) {
                return Response.json({ success: false })
            }
            usedTokens.add(token)
            return Response.json({ success: true })
        },
    })

    const database = new DatabaseSync(':memory:')
    cleanups.push(() => {
        if (database.isOpen) database.close()
    })
    database.exec('PRAGMA foreign_keys = ON;')
    const fixtures = testUtils()
    const auth = betterAuth({
        database,
        baseURL: 'http://localhost:3000',
        secret: 'presets-integration-secret-at-least-thirty-two-chars',
        advanced: { disableOriginCheck: false, disableCSRFCheck: false },
        user: {
            additionalFields: {
                role: { type: 'string', required: false, defaultValue: 'member' },
            },
        },
        plugins: [
            feedback({
                guard: composeGuards(() => {
                    guardCalls++
                }, singleUseTurnstile),
                models: {
                    lead: publicForm({
                        fields: { email: { type: 'string', validate: z.email() } },
                        anonymousScope: hmacAnonymousScope({
                            secret: 'hmac-secret-at-least-sixteen-bytes',
                            ipHeader: 'x-forwarded-for',
                        }),
                    }),
                    inquiry: userInquiry({
                        fields: { subject: { type: 'string' }, body: { type: 'string' } },
                        staffRoles: ['support'],
                        editableInStates: ['open'],
                    }),
                    ticket: ticketWorkflow({
                        staffRoles: ['support'],
                        adminRoles: ['admin'],
                        transitions: {
                            open: ['in_progress', 'closed'],
                            in_progress: ['resolved', 'closed'],
                            resolved: ['closed'],
                        },
                        fields: {
                            title: { type: 'string' },
                            priority: { type: 'number', defaultValue: 1 },
                        },
                        list: {
                            filters: ['state', 'priority'],
                            orderBy: ['createdAt', 'priority'],
                            search: ['title'],
                            count: true,
                        },
                    }),
                },
            }),
            {
                ...fixtures,
                init: (context: Parameters<typeof fixtures.init>[0]) => {
                    const initialized = fixtures.init(context)
                    return { ...initialized, options: initialized.options ?? {} }
                },
            },
        ],
        logger: { disabled: true },
    })
    await (await getMigrations(auth.options)).runMigrations()

    // 1. publicForm + single-use Turnstile guard + idempotency replay without re-invoking guard.
    const leadKey = 'lead-idempotency-key-0001'
    const leadHeaders = new Headers({
        'x-forwarded-for': '203.0.113.5, 10.0.0.1',
        'x-turnstile-token': 'one-time-token-1',
    })
    const createdLead = await auth.api.createFeedback({
        headers: leadHeaders,
        body: { model: 'lead', data: { email: 'alice@example.com' }, idempotencyKey: leadKey },
    })
    expect(createdLead.replayed).toBe(false)
    expect(guardCalls).toBe(1)

    // Retry with same single-use Turnstile token (already spent) succeeds as replay without running guard!
    const replayedLead = await auth.api.createFeedback({
        headers: leadHeaders,
        body: { model: 'lead', data: { email: 'alice@example.com' }, idempotencyKey: leadKey },
    })
    expect(replayedLead).toEqual({ model: 'lead', id: createdLead.id, accepted: true, replayed: true })
    expect(guardCalls).toBe(1)

    // Mismatched payload with spent token runs guard and fails 403 FEEDBACK_TURNSTILE (closes existence oracle).
    await expect(
        auth.api.createFeedback({
            headers: leadHeaders,
            body: { model: 'lead', data: { email: 'bob@example.com' }, idempotencyKey: leadKey },
        }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'FEEDBACK_TURNSTILE' } })
    expect(guardCalls).toBe(2)

    // Mismatched payload with a fresh valid Turnstile token passes guard and fails 409 CONFLICT.
    await expect(
        auth.api.createFeedback({
            headers: new Headers({
                'x-forwarded-for': '203.0.113.5, 10.0.0.1',
                'x-turnstile-token': 'one-time-token-2',
            }),
            body: { model: 'lead', data: { email: 'bob@example.com' }, idempotencyKey: leadKey },
        }),
    ).rejects.toMatchObject({ statusCode: 409, body: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT' } })
    expect(guardCalls).toBe(3)

    // New key with already-spent Turnstile token fails 403 FEEDBACK_TURNSTILE.
    await expect(
        auth.api.createFeedback({
            headers: leadHeaders,
            body: { model: 'lead', data: { email: 'alice@example.com' }, idempotencyKey: 'lead-idempotency-key-0002' },
        }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: 'FEEDBACK_TURNSTILE' } })
    expect(guardCalls).toBe(4)

    // 2. Setup users with roles for userInquiry and ticketWorkflow tests.
    const { test } = await auth.$context
    const alice = await test.saveUser(test.createUser({ name: 'Alice', email: 'alice@test.com', role: 'member' }))
    const bob = await test.saveUser(test.createUser({ name: 'Bob', email: 'bob@test.com', role: 'member' }))
    const support = await test.saveUser(test.createUser({ name: 'Sup', email: 'sup@test.com', role: 'support' }))
    const admin = await test.saveUser(test.createUser({ name: 'Adm', email: 'adm@test.com', role: 'admin' }))

    const aliceHeaders = (await test.login({ userId: alice.id })).headers
    const bobHeaders = (await test.login({ userId: bob.id })).headers
    const supportHeaders = (await test.login({ userId: support.id })).headers
    const adminHeaders = (await test.login({ userId: admin.id })).headers

    // userInquiry: owner can create, read, list own, update only while open; staff can read/transition/list all.
    const inq = await auth.api.createFeedback({
        headers: aliceHeaders,
        body: { model: 'inquiry', data: { subject: 'Help', body: 'Initial' }, idempotencyKey: 'inq-key-0000000001' },
    })
    await expect(
        auth.api.readFeedback({ headers: bobHeaders, body: { model: 'inquiry', id: inq.id } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })

    const updatedOpen = await auth.api.updateFeedback({
        headers: aliceHeaders,
        body: { model: 'inquiry', id: inq.id, revision: 0, data: { body: 'Edited while open' } },
    })
    expect(updatedOpen).toMatchObject({ model: 'inquiry', record: { body: 'Edited while open' } })

    await auth.api.transitionFeedback({
        headers: supportHeaders,
        body: { model: 'inquiry', id: inq.id, revision: 1, state: 'answered' },
    })
    await expect(
        auth.api.updateFeedback({
            headers: aliceHeaders,
            body: { model: 'inquiry', id: inq.id, revision: 2, data: { body: 'Too late' } },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })

    // ticketWorkflow: owner creates/reads/lists own, cannot update/transition; staff obeys transitionMap; only admin deletes.
    const tkt = await auth.api.createFeedback({
        headers: aliceHeaders,
        body: { model: 'ticket', data: { title: 'Bug' }, idempotencyKey: 'tkt-key-0000000001' },
    })
    await expect(
        auth.api.transitionFeedback({
            headers: aliceHeaders,
            body: { model: 'ticket', id: tkt.id, revision: 0, state: 'in_progress' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })

    // Staff cannot jump open -> resolved directly or no-op open -> open.
    await expect(
        auth.api.transitionFeedback({
            headers: supportHeaders,
            body: { model: 'ticket', id: tkt.id, revision: 0, state: 'resolved' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
    await expect(
        auth.api.transitionFeedback({
            headers: supportHeaders,
            body: { model: 'ticket', id: tkt.id, revision: 0, state: 'open' },
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })

    await auth.api.transitionFeedback({
        headers: supportHeaders,
        body: { model: 'ticket', id: tkt.id, revision: 0, state: 'in_progress' },
    })
    await expect(
        auth.api.deleteFeedback({ headers: supportHeaders, body: { model: 'ticket', id: tkt.id, revision: 1 } }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
    await expect(
        auth.api.deleteFeedback({ headers: adminHeaders, body: { model: 'ticket', id: tkt.id, revision: 1 } }),
    ).resolves.toMatchObject({ deleted: true })
})

it('returns 500 FEEDBACK_OUTPUT when present() output validation fails and enforces Origin/CSRF checks in setup()', async () => {
    let corruptOnRead = false
    const app = await setup({
        models: {
            report: {
                idempotency: false,
                fields: {
                    code: {
                        type: 'string',
                        validator: {
                            output: {
                                '~standard': {
                                    version: 1,
                                    vendor: 'test',
                                    validate: (value) =>
                                        corruptOnRead ? { issues: [{ message: 'corrupted' }] } : { value },
                                },
                            },
                        },
                    },
                },
                states: { open: { default: true } },
                access: {
                    create: allow,
                    read: allow,
                    list: () => ({ where: [] }),
                },
            },
        },
    })
    cleanups.push(app.close)

    const created = await app.auth.api.createFeedback({
        body: { model: 'report', data: { code: 'valid' } },
    })
    corruptOnRead = true

    await expect(app.auth.api.readFeedback({ body: { model: 'report', id: created.id } })).rejects.toMatchObject({
        statusCode: 500,
        body: { code: 'FEEDBACK_OUTPUT' },
    })
    await expect(app.auth.api.listFeedback({ body: { model: 'report' } })).rejects.toMatchObject({
        statusCode: 500,
        body: { code: 'FEEDBACK_OUTPUT' },
    })
    expect((await app.request('read', { model: 'report', id: created.id })).status).toBe(500)
    expect((await app.request('list', { model: 'report' })).status).toBe(500)

    const evilPost = await app.request(
        'list',
        { model: 'report' },
        new Headers({ origin: 'https://evil.example', cookie: 'csrf_test=1' }),
    )
    expect(evilPost.status).toBe(403)
})

it('accepts narrowed transform.input types without validator.input and requires fields with defaultValue: undefined', async () => {
    const app = await setup({
        models: {
            metric: {
                idempotency: false,
                states: { open: { default: true } },
                fields: {
                    code: {
                        type: 'string',
                        transform: {
                            input: (value: number) => String(value),
                            output: (value: string) => Number(value),
                        },
                    },
                    requiredWithUndefDefault: {
                        type: 'string',
                        defaultValue: undefined,
                    },
                },
                access: {
                    create: allow,
                    read: allow,
                    update: allow,
                },
            },
        },
    })
    cleanups.push(app.close)

    const created = await app.auth.api.createFeedback({
        body: { model: 'metric', data: { code: 404, requiredWithUndefDefault: 'ok' } },
    })
    expect(created.record?.code).toBe(404)
    const rawRow = app.database.prepare('SELECT code FROM feedback_metric WHERE id = ?').get(created.id) as {
        code: string
    }
    expect(rawRow.code).toBe('404')

    const updated = await app.auth.api.updateFeedback({
        body: { model: 'metric', id: created.id, revision: 0, data: { code: 500 } },
    })
    expect(updated.record?.code).toBe(500)

    await expect(
        app.auth.api.createFeedback({
            body: { model: 'metric', data: { code: 1 } } as never,
        }),
    ).rejects.toMatchObject({ body: { code: 'FEEDBACK_FIELDS' } })
})
