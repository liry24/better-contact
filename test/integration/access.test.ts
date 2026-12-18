/* oxlint-disable no-await-in-loop -- Compare explicit false and accidental undefined denial across the same protected record. */
import { APIError } from 'better-auth'
import { expect, it, vi } from 'vite-plus/test'
import * as z from 'zod'

import { setup } from '../utils'

it('validates updates before record lookup across entry points and authorizes normalized changes once', async () => {
    let allowed = false
    const normalize = vi.fn<(value: string) => string>((value) => value.trim())
    const onUpdate = vi.fn<() => number>(() => 7)
    const update = vi.fn<(context: { changes: unknown }) => boolean>(() => allowed)
    const before = vi.fn<() => void>()
    const app = await setup({
        limits: { maxBytes: 128 },
        models: {
            feedback: {
                idempotency: false,
                fields: {
                    message: { type: 'string', validator: { input: z.string().min(2).transform(normalize) } },
                    score: { type: 'number', required: false },
                    managed: { type: 'number', input: false, defaultValue: 0, onUpdate },
                },
                states: { received: { default: true } },
                access: { create: () => true, update },
                hooks: { update: { before } },
            },
        },
    })
    try {
        const saved = await app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'saved' } } })
        const invalid = [
            { data: { unknown: 'x' }, code: 'FEEDBACK_FIELDS' },
            { data: { managed: 1 }, code: 'FEEDBACK_FIELDS' },
            { data: { score: 'wrong' }, code: 'FEEDBACK_FIELDS' },
            { data: { message: '' }, code: 'FEEDBACK_VALIDATION' },
            { data: { message: 'x'.repeat(128) }, code: 'FEEDBACK_SIZE' },
        ]
        for (const id of [saved.id, 'missing-id']) {
            for (const { data, code } of invalid) {
                const body = { model: 'feedback' as const, id, revision: 0, data }
                await expect(app.auth.api.updateFeedback({ body } as never)).rejects.toMatchObject({ body: { code } })
                await expect(
                    app.auth.api.feedbackUpdateFeedback({ body: { id, revision: 0, data } } as never),
                ).rejects.toMatchObject({ body: { code } })
                for (const [path, input] of [
                    ['update', body],
                    ['feedback/update', { id, revision: 0, data }],
                ] as const) {
                    const response = await app.request(path, input)
                    expect(response.status).toBe(400)
                    expect(await response.json()).toMatchObject({ code })
                }
                expect(
                    await app.auth.api.bulkFeedback({ body: { items: [{ ...body, operation: 'update' }] } } as never),
                ).toEqual({
                    results: [{ status: 'failed', id, error: { code, message: expect.any(String) } }],
                })
            }
            // Maintenance accepts managed fields but still validates every other malformed update.
            for (const { data, code } of invalid.filter((item) => !Object.hasOwn(item.data, 'managed')))
                await expect(
                    app.auth.api.maintainFeedback({
                        body: { model: 'feedback', id, revision: 0, data, operation: 'update' },
                    } as never),
                ).rejects.toMatchObject({ body: { code } })
        }
        expect(update).not.toHaveBeenCalled()
        for (const id of [saved.id, 'missing-id'])
            await expect(
                app.auth.api.updateFeedback({
                    body: { model: 'feedback', id, revision: 0, data: { message: 'valid' } },
                }),
            ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
        expect(before).not.toHaveBeenCalled()
        expect(app.database.prepare('SELECT message,managed,revision FROM feedback_feedback').all()).toEqual([
            { message: 'saved', managed: 0, revision: 0 },
        ])
        allowed = true
        normalize.mockClear()
        onUpdate.mockClear()
        update.mockClear()
        const result = await app.auth.api.updateFeedback({
            body: { model: 'feedback', id: saved.id, revision: 0, data: { message: ' next ' } },
        })
        expect(result.record).toMatchObject({ message: 'next', managed: 7, revision: 1 })
        expect(update).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ changes: { message: 'next', managed: 7 } }),
        )
        expect(normalize).toHaveBeenCalledTimes(1)
        expect(onUpdate).toHaveBeenCalledTimes(1)
        expect(before).toHaveBeenCalledTimes(1)
    } finally {
        app.close()
    }
})

it('denies missing, false and undefined access before lifecycle hooks for HTTP and direct calls', async () => {
    const before = vi.fn<() => void>()
    const after = vi.fn<() => void>()
    const lifecycle = { before, after }
    const access = {
        create: () => true,
        read: () => true,
        list: () => ({ where: [] }),
        update: () => true,
        transition: () => true,
        delete: () => true,
    }
    const app = await setup({
        models: {
            feedback: {
                fields: { message: { type: 'string' } },
                states: { received: { default: true } },
                idempotency: { anonymousScope: () => 'verified-test-visitor' },
                access,
                hooks: {
                    create: lifecycle,
                    read: lifecycle,
                    list: lifecycle,
                    update: lifecycle,
                    transition: lifecycle,
                    delete: lifecycle,
                },
            },
            unconfigured: {
                idempotency: false,
                fields: { message: { type: 'string' } },
                states: { received: { default: true } },
                hooks: { create: lifecycle, list: lifecycle },
            },
        },
    })
    try {
        const body = { model: 'feedback' as const, data: { message: 'saved' }, idempotencyKey: crypto.randomUUID() }
        const saved = await app.auth.api.createFeedback({ body })
        before.mockClear()
        after.mockClear()
        const target = { model: 'feedback' as const, id: saved.id }
        for (const denial of [false, undefined]) {
            // Exercise a JavaScript callback with a bad return without relaxing the public TypeScript contract.
            Object.assign(access, Object.fromEntries(Object.keys(access).map((operation) => [operation, () => denial])))
            await expect(app.auth.api.createFeedback({ body })).rejects.toMatchObject({
                body: { code: 'FEEDBACK_ACCESS_DENIED' },
            })
            expect(
                (await app.request('feedback/create', { data: body.data, idempotencyKey: crypto.randomUUID() })).status,
            ).toBe(403)
            await expect(app.auth.api.listFeedback({ body: { model: 'feedback', count: true } })).rejects.toMatchObject(
                { body: { code: 'FEEDBACK_ACCESS_DENIED' } },
            )
            expect((await app.request('feedback/list', {})).status).toBe(403)
            await expect(app.auth.api.readFeedback({ body: target })).rejects.toMatchObject({
                body: { code: 'FEEDBACK_NOT_FOUND' },
            })
            await expect(
                app.auth.api.updateFeedback({ body: { ...target, revision: 0, data: { message: 'changed' } } }),
            ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
            // No-op transitions still need permission before skipping persistence and hooks.
            await expect(
                app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'received' } }),
            ).rejects.toMatchObject({ body: { code: 'FEEDBACK_NOT_FOUND' } })
            await expect(app.auth.api.deleteFeedback({ body: { ...target, revision: 0 } })).rejects.toMatchObject({
                body: { code: 'FEEDBACK_NOT_FOUND' },
            })
            expect(
                await app.auth.api.bulkFeedback({ body: { items: [{ ...target, revision: 0, operation: 'delete' }] } }),
            ).toEqual({
                results: [
                    {
                        status: 'failed',
                        id: target.id,
                        error: { code: 'FEEDBACK_NOT_FOUND', message: 'Feedback record unavailable' },
                    },
                ],
            })
        }
        await expect(
            app.auth.api.unconfiguredCreateFeedback({ body: { data: { message: 'denied' } } }),
        ).rejects.toMatchObject({ body: { code: 'FEEDBACK_ACCESS_DENIED' } })
        expect((await app.request('unconfigured/list', {})).status).toBe(403)
        expect(before).not.toHaveBeenCalled()
        expect(after).not.toHaveBeenCalled()
        expect(app.database.prepare('SELECT message,revision FROM feedback_feedback').all()).toEqual([
            { message: 'saved', revision: 0 },
        ])
        expect(app.database.prepare('SELECT count(*) AS n FROM feedback_unconfigured').get()?.n).toBe(0)
    } finally {
        app.close()
    }
})

const boomPolicy = () => {
    throw new Error('policy bug')
}

const customPolicy = () => {
    throw new APIError('TOO_MANY_REQUESTS', { code: 'CUSTOM_POLICY_ERROR', message: 'Quota exhausted' })
}

it('fails closed on non-APIError policy exceptions while rethrowing explicit APIError rejections', async () => {
    const before = vi.fn<() => void>()
    const access = {
        create: () => true,
        read: () => true,
        list: () => ({ where: [] }),
        update: () => true,
        transition: () => true,
        delete: () => true,
    }
    const app = await setup({
        models: {
            feedback: {
                idempotency: false,
                fields: { message: { type: 'string' } },
                states: {
                    received: { default: true },
                    reviewed: {},
                },
                access,
                hooks: {
                    create: { before },
                    read: { before },
                    list: { before },
                    update: { before },
                    transition: { before },
                    delete: { before },
                },
            },
        },
    })
    try {
        const saved = await app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'initial' } } })
        before.mockClear()
        const target = { model: 'feedback' as const, id: saved.id }

        // Non-APIError throws in access policies must fail closed as denied / not found.
        Object.assign(access, {
            create: boomPolicy,
            read: boomPolicy,
            list: boomPolicy,
            update: boomPolicy,
            transition: boomPolicy,
            delete: boomPolicy,
        })
        await expect(
            app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'blocked' } } }),
        ).rejects.toMatchObject({ statusCode: 403, body: { code: 'FEEDBACK_ACCESS_DENIED' } })
        await expect(app.auth.api.listFeedback({ body: { model: 'feedback' } })).rejects.toMatchObject({
            statusCode: 403,
            body: { code: 'FEEDBACK_ACCESS_DENIED' },
        })
        await expect(app.auth.api.readFeedback({ body: target })).rejects.toMatchObject({
            statusCode: 404,
            body: { code: 'FEEDBACK_NOT_FOUND' },
        })
        await expect(
            app.auth.api.updateFeedback({ body: { ...target, revision: 0, data: { message: 'x' } } }),
        ).rejects.toMatchObject({ statusCode: 404, body: { code: 'FEEDBACK_NOT_FOUND' } })
        await expect(
            app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'reviewed' } }),
        ).rejects.toMatchObject({ statusCode: 404, body: { code: 'FEEDBACK_NOT_FOUND' } })
        await expect(app.auth.api.deleteFeedback({ body: { ...target, revision: 0 } })).rejects.toMatchObject({
            statusCode: 404,
            body: { code: 'FEEDBACK_NOT_FOUND' },
        })

        // Explicit APIError instances thrown by access policies are rethrown as-is.
        Object.assign(access, {
            create: customPolicy,
            read: customPolicy,
            list: customPolicy,
            update: customPolicy,
            transition: customPolicy,
            delete: customPolicy,
        })
        await expect(
            app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'blocked' } } }),
        ).rejects.toMatchObject({ statusCode: 429, body: { code: 'CUSTOM_POLICY_ERROR', message: 'Quota exhausted' } })
        await expect(app.auth.api.listFeedback({ body: { model: 'feedback' } })).rejects.toMatchObject({
            statusCode: 429,
            body: { code: 'CUSTOM_POLICY_ERROR' },
        })
        await expect(app.auth.api.readFeedback({ body: target })).rejects.toMatchObject({
            statusCode: 429,
            body: { code: 'CUSTOM_POLICY_ERROR' },
        })
        await expect(
            app.auth.api.updateFeedback({ body: { ...target, revision: 0, data: { message: 'x' } } }),
        ).rejects.toMatchObject({ statusCode: 429, body: { code: 'CUSTOM_POLICY_ERROR' } })
        await expect(
            app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'reviewed' } }),
        ).rejects.toMatchObject({ statusCode: 429, body: { code: 'CUSTOM_POLICY_ERROR' } })
        await expect(app.auth.api.deleteFeedback({ body: { ...target, revision: 0 } })).rejects.toMatchObject({
            statusCode: 429,
            body: { code: 'CUSTOM_POLICY_ERROR' },
        })
        expect(before).not.toHaveBeenCalled()
    } finally {
        app.close()
    }
})

it('rejects boolean returns and raw errors in before hooks while preserving thrown APIErrors', async () => {
    let mode: 'ok' | 'boolean' | 'raw' | 'api' = 'ok'
    const runHook = (): void => {
        if (mode === 'raw') throw new Error('boom')
        if (mode === 'api') throw new APIError('UNPROCESSABLE_ENTITY', { code: 'HOOK_VETO', message: 'Explicit veto' })
        return mode === 'boolean' ? (false as unknown as void) : undefined
    }
    const afterHook = vi.fn<() => void>()
    let activeBeforeTarget:
        | 'none'
        | 'create'
        | 'enter'
        | 'read'
        | 'list'
        | 'update'
        | 'transition'
        | 'leave'
        | 'delete' = 'none'
    const guardHook = (target: typeof activeBeforeTarget) => (): void =>
        activeBeforeTarget === target ? runHook() : undefined
    const app = await setup({
        models: {
            feedback: {
                idempotency: false,
                fields: { message: { type: 'string' } },
                states: {
                    received: {
                        default: true,
                        hooks: {
                            beforeEnter: guardHook('enter'),
                            beforeLeave: guardHook('leave'),
                        },
                    },
                    reviewed: {
                        hooks: {
                            beforeEnter: guardHook('enter'),
                        },
                    },
                },
                access: {
                    create: () => true,
                    read: () => true,
                    list: () => ({ where: [] }),
                    update: () => true,
                    transition: () => true,
                    delete: () => true,
                },
                hooks: {
                    create: { before: guardHook('create'), after: afterHook },
                    read: { before: guardHook('read'), after: afterHook },
                    list: { before: guardHook('list'), after: afterHook },
                    update: { before: guardHook('update'), after: afterHook },
                    transition: { before: guardHook('transition'), after: afterHook },
                    delete: { before: guardHook('delete'), after: afterHook },
                },
            },
        },
    })
    try {
        const created = await app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'seed' } } })
        const target = { model: 'feedback' as const, id: created.id }
        afterHook.mockClear()

        for (const [hookTarget, invoke] of [
            ['create', () => app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'nope' } } })],
            ['enter', () => app.auth.api.createFeedback({ body: { model: 'feedback', data: { message: 'nope' } } })],
            ['read', () => app.auth.api.readFeedback({ body: target })],
            ['list', () => app.auth.api.listFeedback({ body: { model: 'feedback' } })],
            [
                'update',
                () => app.auth.api.updateFeedback({ body: { ...target, revision: 0, data: { message: 'changed' } } }),
            ],
            [
                'transition',
                () => app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'reviewed' } }),
            ],
            ['leave', () => app.auth.api.transitionFeedback({ body: { ...target, revision: 0, state: 'reviewed' } })],
            ['delete', () => app.auth.api.deleteFeedback({ body: { ...target, revision: 0 } })],
        ] as const) {
            activeBeforeTarget = hookTarget
            for (const badMode of ['boolean', 'raw'] as const) {
                mode = badMode
                await expect(invoke()).rejects.toMatchObject({
                    statusCode: 500,
                    body: { code: 'FEEDBACK_HOOK_FAILED', message: 'Feedback before hook failed' },
                })
            }
            mode = 'api'
            await expect(invoke()).rejects.toMatchObject({
                statusCode: 422,
                body: { code: 'HOOK_VETO', message: 'Explicit veto' },
            })
        }
        expect(afterHook).not.toHaveBeenCalled()
        expect(app.database.prepare('SELECT message,state,revision FROM feedback_feedback').all()).toEqual([
            { message: 'seed', state: 'received', revision: 0 },
        ])
    } finally {
        app.close()
    }
})

it('reports completed, skipped, and failed after hooks and rejects boolean returns in after hooks', async () => {
    const errors: string[] = []
    let createAfterMode: 'ok' | 'throw' | 'boolean' = 'ok'
    let enterAfterFail = false
    let leaveAfterFail = false
    const app = await setup({
        onHookError: ({ hook }) => {
            errors.push(hook)
        },
        models: {
            unhooked: {
                idempotency: false,
                fields: { message: { type: 'string' } },
                states: { received: { default: true }, done: {} },
                access: {
                    create: () => true,
                    read: () => true,
                    list: () => ({ where: [] }),
                    update: () => true,
                    transition: () => true,
                    delete: () => true,
                },
            },
            feedback: {
                idempotency: false,
                fields: { message: { type: 'string' } },
                states: {
                    received: {
                        default: true,
                        hooks: {
                            afterEnter: (): void => (enterAfterFail ? (false as unknown as void) : undefined),
                            afterLeave: () => {
                                if (leaveAfterFail) throw new Error('leave failed')
                            },
                        },
                    },
                    reviewed: {},
                },
                access: {
                    create: () => true,
                    read: () => true,
                    list: () => ({ where: [] }),
                    update: () => true,
                    transition: () => true,
                    delete: () => true,
                },
                hooks: {
                    create: {
                        after: (): void => {
                            if (createAfterMode === 'throw') throw new Error('create after failed')
                            return createAfterMode === 'boolean' ? (true as unknown as void) : undefined
                        },
                    },
                    update: { after: () => {} },
                    transition: { after: () => {} },
                    delete: { after: () => {} },
                },
            },
        },
    })
    try {
        // Models with no configured after hooks report skipped.
        const unhooked = await app.auth.api.createFeedback({
            body: { model: 'unhooked', data: { message: 'hello' } },
        })
        expect(unhooked.hooks).toEqual({ status: 'skipped', failed: [] })

        // Healthy hooks report completed.
        const first = await app.auth.api.createFeedback({
            body: { model: 'feedback', data: { message: 'hello' } },
        })
        expect(first.hooks).toEqual({ status: 'completed', failed: [] })

        // No-op update and no-op transition report skipped even when after hooks are configured.
        const noopUpdate = await app.auth.api.updateFeedback({
            body: { model: 'feedback', id: first.id, revision: 0, data: {} },
        })
        expect(noopUpdate.hooks).toEqual({ status: 'skipped', failed: [] })
        const noopTransition = await app.auth.api.transitionFeedback({
            body: { model: 'feedback', id: first.id, revision: 0, state: 'received' },
        })
        expect(noopTransition.hooks).toEqual({ status: 'skipped', failed: [] })

        // Boolean return or thrown error in create.after + afterEnter marks failed and calls onHookError.
        createAfterMode = 'boolean'
        enterAfterFail = true
        const failedCreate = await app.auth.api.createFeedback({
            body: { model: 'feedback', data: { message: 'second' } },
        })
        expect(failedCreate.hooks).toEqual({ status: 'failed', failed: ['create.after', 'afterEnter'] })

        createAfterMode = 'throw'
        enterAfterFail = false
        const throwCreate = await app.auth.api.createFeedback({
            body: { model: 'feedback', data: { message: 'third' } },
        })
        expect(throwCreate.hooks).toEqual({ status: 'failed', failed: ['create.after'] })

        // Thrown error in afterLeave during transition records the failing hook without failing the transition.
        leaveAfterFail = true
        const failedTransition = await app.auth.api.transitionFeedback({
            body: { model: 'feedback', id: first.id, revision: 0, state: 'reviewed' },
        })
        expect(failedTransition.hooks).toEqual({ status: 'failed', failed: ['afterLeave'] })
        expect(errors).toEqual(['create.after', 'afterEnter', 'create.after', 'afterLeave'])
    } finally {
        app.close()
    }
})
