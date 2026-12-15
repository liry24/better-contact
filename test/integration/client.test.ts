import { DatabaseSync } from 'node:sqlite'

import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import { getMigrations } from 'better-auth/db/migration'
import { expect, it } from 'vite-plus/test'
import * as z from 'zod'

import { feedbackClient, feedbackDateHeader } from '../../packages/better-feedback/src/client'
import { feedback } from '../../packages/better-feedback/src/index'
import { setup } from '../utils'

it('shares authorization, validation, scoping and hooks across native model and generic client/server routes', async () => {
    const events: string[] = []
    const errors: (string | null)[] = []
    const app = await setup({
        models: {
            feedback: {
                idempotency: false,
                fields: { message: { type: 'string' }, priority: { type: 'number', input: false, defaultValue: 0 } },
                states: { received: { default: true }, reviewed: {} },
                list: { count: true },
                access: {
                    create: () => true,
                    read: ({ session }) => !!session,
                    list: ({ session }) => (session ? { where: [{ field: 'state', value: 'received' }] } : false),
                    update: ({ session }) => !!session,
                    transition: () => false,
                    delete: ({ session }) => !!session,
                },
                hooks: {
                    create: {
                        after: () => {
                            events.push('create')
                        },
                    },
                    read: {
                        before: () => {
                            events.push('read.before')
                        },
                        after: () => {
                            events.push('read.after')
                        },
                    },
                    list: {
                        after: () => {
                            throw new Error('observer')
                        },
                    },
                },
            },
            abuse_report: {
                idempotency: false,
                fields: { target: { type: 'string' } },
                states: { submitted: { default: true }, verified: {} },
                access: {
                    create: ({ session, changes }) => !!session && changes.target === 'verified-target',
                },
            },
        },
        onHookError: ({ id }) => {
            errors.push(id)
        },
    })
    try {
        const requests: { path: string; method: string }[] = []
        const makeClient = (headers = new Headers()) =>
            createAuthClient({
                baseURL: 'http://localhost:3000',
                plugins: [feedbackClient<typeof app.auth>()],
                fetchOptions: {
                    headers,
                    customFetchImpl: async (input, init) => {
                        const request = new Request(input, init)
                        requests.push({ path: new URL(request.url).pathname, method: request.method })
                        return app.auth.handler(request)
                    },
                },
            })
        const client = makeClient()
        const fixed = await client.feedback.feedback.create({ data: { message: 'fixed' } })
        const generic = await client.feedback.create({ model: 'feedback', data: { message: 'generic' } })
        expect(fixed.error).toBeNull()
        expect(generic.error).toBeNull()
        const id = fixed.data!.id
        expect((await client.feedback.feedback.read({ id })).error?.status).toBe(404)
        expect((await client.feedback.read({ model: 'feedback', id })).error?.status).toBe(404)
        expect((await client.feedback.feedback.list({})).error?.status).toBe(403)
        expect((await client.feedback.list({ model: 'feedback' })).error?.status).toBe(403)
        expect((await client.feedback.abuseReport.create({ data: { target: 'verified-target' } })).error?.status).toBe(
            403,
        )
        const staff = await app.user()
        const reviewer = makeClient(staff.headers)
        expect((await reviewer.feedback.abuseReport.create({ data: { target: 'bad-target' } })).error?.status).toBe(403)
        expect(
            (await reviewer.feedback.create({ model: 'abuse_report', data: { target: 'verified-target' } })).error,
        ).toBeNull()
        expect((await reviewer.feedback.abuseReport.create({ data: { target: 'verified-target' } })).error).toBeNull()
        expect((await reviewer.feedback.feedback.read({ id })).data?.record.message).toBe('fixed')
        expect(events.slice(-2)).toEqual(['read.before', 'read.after'])
        const page = await reviewer.feedback.feedback.list({})
        expect(page.error).toBeNull()
        expect(page.data?.records).toHaveLength(2)
        expect(page.data?.hooks).toEqual({ status: 'failed', failed: ['list.after'] })
        expect(errors).toContain(null)
        expect((await reviewer.feedback.list({ model: 'feedback', count: true })).data?.count).toBe(2)
        expect(
            (await reviewer.feedback.feedback.transition({ id, revision: 0, state: 'reviewed' })).error?.status,
        ).toBe(404)
        expect(
            (await reviewer.feedback.transition({ model: 'feedback', id, revision: 0, state: 'reviewed' })).error
                ?.status,
        ).toBe(404)
        await expect(
            app.auth.api.feedbackTransitionFeedback({
                headers: staff.headers,
                body: { id, revision: 0, state: 'reviewed' },
            }),
        ).rejects.toThrow('unavailable')
        expect(
            (await app.request('feedback/update', { id, revision: 0, data: { state: 'reviewed' } }, staff.headers))
                .status,
        ).toBe(400)
        expect(
            (await app.request('feedback/create', { model: 'abuse_report', data: { message: 'spoof' } })).status,
        ).toBe(400)
        expect(
            (
                await app.request(
                    'feedback/bulk',
                    { items: [{ model: 'abuse_report', id, revision: 0, operation: 'delete' }] },
                    staff.headers,
                )
            ).status,
        ).toBe(400)
        for (const data of [{ userId: staff.id }, { state: 'reviewed' }, { priority: 9 }])
            expect((await app.request('feedback/create', { data: { message: 'spoof', ...data } })).status).toBe(400)
        const bulk = await reviewer.feedback.feedback.bulk({
            items: [{ operation: 'transition', id, revision: 0, state: 'reviewed' }],
        })
        expect(bulk.data?.results).toEqual([
            { status: 'failed', id, error: { code: 'FEEDBACK_NOT_FOUND', message: 'Feedback record unavailable' } },
        ])
        expect(
            (
                await reviewer.feedback.bulk({
                    items: [{ operation: 'transition', model: 'feedback', id, revision: 0, state: 'reviewed' }],
                })
            ).data?.results,
        ).toEqual(bulk.data?.results)
        const saved = await reviewer.feedback.feedback.update({ id, revision: 0, data: { message: 'updated' } })
        expect(saved.data?.record?.message).toBe('updated')
        await app.auth.api.maintainFeedback({
            body: { operation: 'transition', model: 'feedback', id, revision: 1, state: 'reviewed' },
        })
        expect((await reviewer.feedback.feedback.list({ count: true })).data?.count).toBe(1)
        expect(
            (await app.request('feedback/maintain', { id, revision: 2, state: 'received' }, staff.headers)).status,
        ).toBe(404)
        expect((await reviewer.feedback.feedback.delete({ id, revision: 2 })).data?.deleted).toBe(true)
        expect(
            requests.filter(({ path }) => path.includes('/feedback/')).every(({ method }) => method === 'POST'),
        ).toBe(true)
        expect(requests.some(({ path }) => path.endsWith('/feedback/abuse-report/create'))).toBe(true)
    } finally {
        app.close()
    }
})

it('keeps saved identities and receipts when actual output Dates exceed metadata bounds', async () => {
    const app = await setup({
        models: {
            feedback: {
                fields: {
                    message: {
                        type: 'string',
                        validator: {
                            output: z
                                .string()
                                .transform(() =>
                                    Object.fromEntries(
                                        Array.from({ length: 350 }, (_, index) => [
                                            `d${index}`,
                                            new Date('2026-01-01'),
                                        ]),
                                    ),
                                ),
                        },
                    },
                },
                states: { received: { default: true } },
                idempotency: { anonymousScope: () => 'verified-visitor' },
                access: {
                    create: () => true,
                    read: () => true,
                    update: () => true,
                },
            },
        },
    })
    try {
        const client = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [feedbackClient<typeof app.auth>()],
            fetchOptions: { customFetchImpl: (input, init) => app.auth.handler(new Request(input, init)) },
        })
        const body = { model: 'feedback' as const, data: { message: 'stored' }, idempotencyKey: crypto.randomUUID() }
        const first = await client.feedback.create(body)
        expect(first.error).toBeNull()
        expect(first.data).toMatchObject({
            accepted: true,
            replayed: false,
            output: 'failed',
            record: null,
            revision: 0,
        })
        expect(app.database.prepare('SELECT count(*) AS n FROM feedback_feedback').get()?.n).toBe(1)
        expect(
            (await client.feedback.feedback.create({ data: body.data, idempotencyKey: body.idempotencyKey })).data,
        ).toEqual({ model: 'feedback', id: first.data!.id, accepted: true, replayed: true })
        const readError = await client.feedback.feedback.read({ id: first.data!.id })
        expect(readError.error).toMatchObject({
            code: 'FEEDBACK_OUTPUT',
            status: 500,
        })
        const changed = await client.feedback.feedback.bulk({
            items: [{ operation: 'update', id: first.data!.id, revision: 0, data: { message: 'updated' } }],
        })
        expect(changed.error).toBeNull()
        expect(changed.data?.results[0]).toMatchObject({
            status: 'success',
            result: { id: first.data!.id, revision: 1, record: null, output: 'failed' },
        })
        expect(app.database.prepare('SELECT message,revision FROM feedback_feedback').get()).toMatchObject({
            message: 'updated',
            revision: 1,
        })
    } finally {
        app.close()
    }
})

it('works cleanly with omitted or relative baseURL and revives wildcard date paths', async () => {
    const app = await setup({
        models: {
            feedback: {
                idempotency: false,
                fields: {
                    message: { type: 'string' },
                    followUpAt: { type: 'date' },
                },
                states: { received: { default: true } },
                access: {
                    create: () => true,
                    read: () => true,
                    list: () => ({ where: [] }),
                },
            },
            inquiry: {
                idempotency: { anonymousScope: () => 'anon-relative' },
                fields: {
                    message: { type: 'string' },
                    followUpAt: { type: 'date' },
                },
                states: { received: { default: true } },
                access: {
                    create: () => true,
                    list: () => ({ where: [] }),
                },
            },
        },
    })
    try {
        const resolveFetch = (input: RequestInfo | URL, init?: RequestInit) => {
            if (input instanceof Request) return app.auth.handler(input)
            const raw = String(input)
            const resolved = /^https?:\/\//u.test(raw) ? raw : new URL(raw, 'http://localhost:3000').toString()
            return app.auth.handler(new Request(resolved, init))
        }

        const relativeClient = createAuthClient({
            basePath: '/api/auth',
            plugins: [feedbackClient<typeof app.auth>()],
            fetchOptions: { customFetchImpl: resolveFetch },
        })
        const noBaseClient = createAuthClient({
            plugins: [feedbackClient()],
            fetchOptions: { customFetchImpl: resolveFetch },
        })

        const due = new Date('2026-07-15T09:30:00.000Z')
        const created = await relativeClient.feedback.feedback.create({
            data: { message: 'relative-1', followUpAt: due },
        })
        expect(created.error).toBeNull()
        expect(created.data?.record?.followUpAt).toEqual(due)
        expect(created.data?.record?.followUpAt).toBeInstanceOf(Date)
        await relativeClient.feedback.feedback.create({
            data: { message: 'relative-2', followUpAt: due },
        })

        const second = await noBaseClient.feedback.create({
            model: 'inquiry',
            data: { message: 'nobase', followUpAt: due },
            idempotencyKey: crypto.randomUUID(),
        })
        expect(second.error).toBeNull()
        if (!second.data || second.data.replayed) throw new Error('Expected created record')
        const secondRecord = second.data.record as { followUpAt?: unknown } | null
        expect(secondRecord?.followUpAt).toEqual(due)
        expect(secondRecord?.followUpAt).toBeInstanceOf(Date)

        const listed = await noBaseClient.feedback.list({ model: 'feedback', limit: 1 })
        expect(listed.error).toBeNull()
        expect(listed.data?.hasMore).toBe(true)
        const firstRow = listed.data?.records[0] as { createdAt?: unknown; followUpAt?: unknown } | undefined
        expect(firstRow?.createdAt).toBeInstanceOf(Date)
        expect(firstRow?.followUpAt).toBeInstanceOf(Date)
    } finally {
        app.close()
    }
})

it('supports SSR relative basePath and cross-origin POST with origin/CSRF checks enabled', async () => {
    const database = new DatabaseSync(':memory:')
    try {
        const auth = betterAuth({
            database,
            baseURL: 'http://localhost:3000',
            basePath: '/auth',
            secret: 'ssr-cors-feedback-secret-more-than-thirty-two-chars',
            trustedOrigins: ['https://app.example'],
            advanced: {
                disableOriginCheck: false,
                disableCSRFCheck: false,
            },
            logger: { disabled: true },
            plugins: [
                feedback({
                    models: {
                        feedback: {
                            idempotency: false,
                            fields: { message: { type: 'string' }, dueAt: { type: 'date' } },
                            states: { received: { default: true } },
                            access: { create: () => true, list: () => ({ where: [] }) },
                        },
                    },
                }),
            ],
        })
        await (await getMigrations(auth.options)).runMigrations()

        // SSR client with relative baseURL: fetch receives /auth/... (rewritten to http://localhost:3000/auth/...).
        const ssrClient = createAuthClient({
            plugins: [feedbackClient<typeof auth>()],
            fetchOptions: {
                baseURL: '/auth',
                customFetchImpl: (input, init) => {
                    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
                    const resolved = url.startsWith('http') ? url : `http://localhost:3000${url}`
                    return auth.handler(new Request(resolved, init))
                },
            },
        })
        const due = new Date('2026-11-01T12:00:00.000Z')
        const ssrCreated = await ssrClient.feedback.feedback.create({ data: { message: 'ssr', dueAt: due } })
        expect(ssrCreated.error).toBeNull()
        expect(ssrCreated.data?.record?.dueAt).toEqual(due)
        const ssrList = await ssrClient.feedback.feedback.list({})
        expect(ssrList.data?.records[0]?.dueAt).toBeInstanceOf(Date)

        // Cross-origin trusted POST returns Access-Control-Expose-Headers including feedbackDateHeader and revives Dates.
        const corsClient = createAuthClient({
            baseURL: 'https://api.example/auth',
            plugins: [feedbackClient<typeof auth>()],
            fetchOptions: {
                headers: { origin: 'https://app.example', cookie: 'csrf_test=1' },
                customFetchImpl: async (input, init) => {
                    const req = new Request(input, init)
                    const mappedUrl = req.url.replace('https://api.example', 'http://localhost:3000')
                    const res = await auth.handler(new Request(mappedUrl, req))
                    return res
                },
            },
        })
        const corsCreated = await corsClient.feedback.feedback.create({ data: { message: 'cors', dueAt: due } })
        expect(corsCreated.error).toBeNull()
        expect(corsCreated.data?.record?.dueAt).toEqual(due)

        const rawCorsRes = await auth.handler(
            new Request('http://localhost:3000/auth/feedback/feedback/list', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    origin: 'https://app.example',
                    cookie: 'csrf_test=1',
                },
                body: '{}',
            }),
        )
        expect(rawCorsRes.status).toBe(200)
        expect(rawCorsRes.headers.get('access-control-expose-headers')).toContain(feedbackDateHeader)

        // Untrusted cookie-bearing cross-origin POST is rejected with 403 by Better Auth origin/CSRF check.
        const untrustedRes = await auth.handler(
            new Request('http://localhost:3000/auth/feedback/feedback/create', {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    origin: 'https://evil.example',
                    cookie: 'csrf_test=1',
                },
                body: JSON.stringify({ data: { message: 'bad', dueAt: due } }),
            }),
        )
        expect(untrustedRes.status).toBe(403)

        // Cross-origin proxy stripping x-better-feedback-date-paths produces diagnostic error.
        const strippedClient = createAuthClient({
            baseURL: 'https://api.example/auth',
            plugins: [feedbackClient<typeof auth>()],
            fetchOptions: {
                headers: { origin: 'https://app.example' },
                customFetchImpl: async (input, init) => {
                    const req = new Request(input, init)
                    const mappedUrl = req.url.replace('https://api.example', 'http://localhost:3000')
                    const res = await auth.handler(new Request(mappedUrl, req))
                    const strippedHeaders = new Headers(res.headers)
                    strippedHeaders.delete(feedbackDateHeader)
                    return new Response(res.body, { status: res.status, headers: strippedHeaders })
                },
            },
        })
        await expect(strippedClient.feedback.feedback.list({})).rejects.toThrow(
            /Access-Control-Expose-Headers.*x-better-feedback-date-paths/u,
        )
    } finally {
        database.close()
    }
})
