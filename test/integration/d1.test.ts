import { DatabaseSync } from 'node:sqlite'

import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthClient } from 'better-auth/client'
import { getMigrations } from 'better-auth/db/migration'
import { drizzle } from 'drizzle-orm/d1'
import { Miniflare } from 'miniflare'
import { expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import { feedbackClient } from '../../packages/better-feedback/src/client'
import { feedback } from '../../packages/better-feedback/src/index'
import * as schema from '../fixtures/d1-schema'

it.each(['native', 'drizzle'] as const)(
    'persists and races through the real local D1 %s adapter without transactions',
    async (driver) => {
        const worker = new Miniflare({
            workers: [
                {
                    config: {
                        name: 'd1-test',
                        compatibilityDate: '2026-12-08',
                        manifest: {
                            mainModule: 'index.mjs',
                            modules: {
                                'index.mjs': {
                                    type: 'esm',
                                    contents: 'export default {fetch(){return new Response("test")}}',
                                },
                            },
                        },
                        env: { DB: { type: 'd1', id: 'DB' } },
                    },
                },
            ],
        })
        try {
            const database = await worker.getD1Database('DB')
            let arrivals = 0,
                release!: () => void
            const gate = new Promise<void>((resolve) => {
                release = resolve
            })
            const afterCreate = vi.fn<() => void>()
            const transform = vi.fn<(value: unknown) => string>((value) => `stored:${String(value)}`)
            const iso = '2026-10-05T01:02:03.123Z'
            const jsonSchema = z.object({ at: z.string(), nested: z.array(z.string()) })
            const jsonOutput = vi.fn<(value: unknown) => z.infer<typeof jsonSchema>>((value) =>
                jsonSchema.parse(typeof value === 'string' ? JSON.parse(value) : value),
            )
            const plugin = feedback({
                models: {
                    report: {
                        schema: { modelName: 'submissions', fields: { userId: { fieldName: 'author_id' } } },
                        fields: {
                            message: {
                                type: 'string',
                                fieldName: 'body',
                                validator: { input: z.string().trim() },
                                transform: { input: transform, output: (value: unknown) => String(value).slice(7) },
                            },
                            enabled: { type: 'boolean', defaultValue: true },
                            dueAt: { type: 'date' },
                            labels: { type: 'string[]' },
                            payload: {
                                type: 'json',
                                validator: { input: jsonSchema, output: jsonSchema },
                                transform: { output: jsonOutput },
                            },
                        },
                        states: { received: { default: true }, reviewed: {} },
                        idempotency: { anonymousScope: () => 'server-verified-test-visitor' },
                        access: {
                            create: () => true,
                            list: () => ({ where: [] }),
                            transition: () => true,
                        },
                        hooks: {
                            create: {
                                before: async () => {
                                    if (++arrivals === 2) release()
                                    await gate
                                },
                                after: afterCreate,
                            },
                        },
                        list: { count: true, filters: ['state'] },
                    },
                },
            })
            const options = {
                database,
                baseURL: 'http://localhost:3000',
                secret: 'd1-test-feedback-secret-at-least-thirty-two-characters',
                advanced: { disableOriginCheck: false, disableCSRFCheck: false },
                plugins: [plugin],
                logger: { disabled: true },
            }
            // Compile official DDL against empty SQLite: Better Auth 1.7.0's D1 introspection
            // queries protected internal tables. The runtime below still uses the real D1 binding.
            const bootstrap = new DatabaseSync(':memory:')
            try {
                const migrations = await getMigrations({ ...options, database: bootstrap })
                await database.exec(await migrations.compileMigrations())
            } finally {
                bootstrap.close()
            }
            const auth = betterAuth(
                driver === 'native'
                    ? options
                    : { ...options, database: drizzleAdapter(drizzle(database), { provider: 'sqlite', schema }) },
            )
            const adapter = (await auth.$context).adapter
            const transaction = vi
                .spyOn(adapter, 'transaction')
                .mockRejectedValue(new Error('D1 transactions unavailable'))
            const body = {
                model: 'report' as const,
                data: {
                    message: ' hello ',
                    dueAt: new Date('2026-01-01'),
                    labels: [iso],
                    payload: { at: iso, nested: [iso] },
                },
                idempotencyKey: crypto.randomUUID(),
            }
            const raced = await Promise.all([auth.api.createFeedback({ body }), auth.api.createFeedback({ body })])
            expect(new Set(raced.map((result) => result.id)).size).toBe(1)
            expect(raced.filter((result) => !result.replayed)).toHaveLength(1)
            expect(afterCreate).toHaveBeenCalledTimes(1)
            expect(transaction).not.toHaveBeenCalled()
            const accepted = raced.find((result) => !result.replayed)!
            if (accepted.replayed) throw new Error('Expected first submission')
            expect(accepted.record).toMatchObject({ message: 'hello', enabled: true, dueAt: new Date('2026-01-01') })
            expect(accepted.record?.payload).toEqual(body.data.payload)
            expect(accepted.record?.labels).toEqual([iso])
            const beforeRead = jsonOutput.mock.calls.length
            const stored = await adapter.findOne({
                model: 'feedback_report',
                where: [{ field: 'id', value: accepted.id }],
            })
            expect(stored).toMatchObject({ payload: body.data.payload, labels: [iso] })
            expect(jsonOutput).toHaveBeenCalledTimes(beforeRead + 1)
            const client = createAuthClient({
                baseURL: 'http://localhost:3000',
                plugins: [feedbackClient<typeof auth>()],
                fetchOptions: { customFetchImpl: (input, init) => auth.handler(new Request(input, init)) },
            })
            for (const response of [
                await client.feedback.report.list({}),
                await client.feedback.list({ model: 'report' }),
            ]) {
                expect(response.error).toBeNull()
                expect(response.data?.records[0]?.payload).toEqual(body.data.payload)
                expect(response.data?.records[0]?.labels).toEqual([iso])
                expect(response.data?.records[0]?.dueAt).toBeInstanceOf(Date)
            }
            const raw = await database.prepare('SELECT body,submissionToken FROM submissions').first()
            expect(raw).toMatchObject({ body: 'stored:hello', submissionToken: expect.stringMatching(/^v1:/u) })
            const transformed = transform.mock.calls.length
            expect(await auth.api.createFeedback({ body })).toEqual({
                model: 'report',
                id: accepted.id,
                accepted: true,
                replayed: true,
            })
            expect(transform).toHaveBeenCalledTimes(transformed)
            await expect(auth.api.readFeedback({ body: { model: 'report', id: accepted.id } })).rejects.toMatchObject({
                body: { code: 'FEEDBACK_NOT_FOUND' },
            })
            const updated = await auth.api.transitionFeedback({
                body: { model: 'report', id: accepted.id, revision: 0, state: 'reviewed' },
            })
            expect(updated.record?.state).toBe('reviewed')
            const page = await auth.api.listFeedback({
                body: { model: 'report', count: true, filters: [{ field: 'state', value: 'reviewed' }] },
            })
            expect(page.count).toBe(1)
            expect(page.records[0]).not.toHaveProperty('submissionToken')
            expect(page.records[0]).not.toHaveProperty('submissionFingerprint')
            await expect(
                auth.api.createFeedback({ body: { ...body, data: { ...body.data, message: 'different' } } }),
            ).rejects.toMatchObject({ body: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT' } })
        } finally {
            await worker.dispose()
        }
    },
    60_000,
)
