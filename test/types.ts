import type { BetterAuthPluginRegistry } from '@better-auth/core'
import type { DBFieldAttribute } from '@better-auth/core/db'
import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import * as v from 'valibot'
import * as z from 'zod'

import { feedbackClient } from '../packages/better-feedback/src/client'
import type {
    FeedbackCreateBody,
    FeedbackCreateChanges as ClientFeedbackCreateChanges,
    FeedbackHookStatus,
    FeedbackListResult,
} from '../packages/better-feedback/src/client'
import { feedback } from '../packages/better-feedback/src/index'
import type {
    FeedbackCreateChanges,
    FeedbackModelDefaults,
    FeedbackSession,
} from '../packages/better-feedback/src/index'

const auth = betterAuth({
    plugins: [
        feedback({
            limits: { createsPerMinute: false },
            models: {
                feedback: {
                    idempotency: false,
                    states: { received: { default: true }, reviewed: {} },
                    fields: {
                        score: { type: 'number', validator: { input: z.string().transform(Number) } },
                        label: { type: 'string', validate: v.pipe(v.string(), v.trim()) },
                        defaulted: { type: 'string', validate: z.string().default('default') },
                        secret: { type: 'string', input: false, returned: false, defaultValue: 'secret' },
                        priority: { type: 'number', input: false, defaultValue: 0 },
                        resolved: {
                            type: 'string',
                            input: false,
                            resolve: ({ headers }) => headers.get('x-region') ?? 'global',
                        },
                        result: {
                            type: 'string',
                            required: false,
                            validator: {
                                output: z
                                    .string()
                                    .nullable()
                                    .transform((value) => value?.length ?? 0),
                            },
                        },
                    },
                },
                inquiry: {
                    states: { new: { default: true }, answered: {} },
                    fields: { question: { type: 'string' } },
                },
            },
        }),
    ],
})
const client = createAuthClient({ plugins: [feedbackClient<typeof auth>()] })
const defaultClient = createAuthClient({ plugins: [feedbackClient()] })
const readonlyServer = {
    options: {
        plugins: [
            feedback({
                models: {
                    ping: {
                        idempotency: false,
                        states: { open: { default: true } },
                        fields: { note: { type: 'string' } },
                    },
                },
            }),
        ] as const,
    },
}
const readonlyClient = createAuthClient({ plugins: [feedbackClient<typeof readonlyServer>()] })
type RegistryCreator = BetterAuthPluginRegistry<unknown, unknown>['feedback']['creator']
const registered: RegistryCreator = feedback
void registered
const native: DBFieldAttribute = { type: 'string' }
void native
void defaultClient

async function assertions() {
    await readonlyClient.feedback.ping.create({ data: { note: 'ok' } })
    await defaultClient.feedback.create({ model: 'any', data: {}, idempotencyKey: crypto.randomUUID() })
    const list = await client.feedback.feedback.list({})
    const hasMore: boolean | undefined = list.data?.hasMore
    const listTyped: FeedbackListResult<never> | undefined = undefined
    void hasMore
    void listTyped
    const read = await auth.api.readFeedback({ body: { model: 'inquiry', id: 'x' } })
    if (read.model === 'inquiry') {
        const question: string = read.record.question
        void question
    }
    const bulk = await client.feedback.bulk({
        items: [{ operation: 'delete', model: 'inquiry', id: 'x', revision: 0 }],
    })
    const item = bulk.data?.results[0]
    if (item?.status === 'success' && 'deleted' in item.result) {
        const status: FeedbackHookStatus = item.result.hooks.status
        void status
    }
    if (item?.status === 'failed') {
        const failedId: string = item.id
        const failedCode: string = item.error.code
        const failedMessage: string = item.error.message
        void failedId
        void failedCode
        void failedMessage
    }
    const result = await auth.api.createFeedback({ body: { model: 'feedback', data: { score: '3', label: 'hi' } } })
    if (result.model === 'feedback' && !result.replayed && result.record) {
        const n: number = result.record.score
        const state: 'received' | 'reviewed' = result.record.state
        const resolved: string = result.record.resolved
        const output: number | null | undefined = result.record.result
        void n
        void state
        void resolved
        void output
        // @ts-expect-error Output is native number, not validator input string.
        const wrong: string = result.record.score
        // @ts-expect-error Hidden fields are not returned.
        void result.record.secret
        void wrong
    }
    const bodyRef: FeedbackCreateBody<{
        inquiry: { fields: { question: { type: 'string' } }; states: { new: { default: true } } }
    }> = {
        model: 'inquiry',
        data: { question: 'hello' },
        idempotencyKey: crypto.randomUUID(),
    }
    await client.feedback.create(bodyRef)
    // @ts-expect-error A keyed model requires its key.
    await client.feedback.create({ model: 'inquiry', data: { question: 'hello' } })
    await client.feedback.create({
        model: 'inquiry',
        data: { question: 'hello' },
        idempotencyKey: crypto.randomUUID(),
        // @ts-expect-error Clients cannot choose an authoritative actor scope.
        scope: 'someone-else',
    })
    const receipt = await client.feedback.create({
        model: 'inquiry',
        data: { question: 'hello' },
        idempotencyKey: crypto.randomUUID(),
    })
    if (receipt.data?.replayed) {
        const accepted: true = receipt.data.accepted
        void accepted
        // @ts-expect-error Replays contain no row contents.
        void receipt.data.record
    }
    // @ts-expect-error Disabled models reject unused keys.
    await client.feedback.create({ model: 'feedback', data: { score: '3', label: 'hi' }, idempotencyKey: 'unused' })
    await client.feedback.transition({ model: 'inquiry', id: 'x', revision: 0, state: 'answered' })
    await auth.api.maintainFeedback({
        body: {
            operation: 'create',
            model: 'feedback',
            data: { score: '3', label: 'hi' },
            state: 'reviewed',
            userId: null,
        },
    })
    await auth.api.maintainFeedback({
        body: {
            operation: 'create',
            model: 'inquiry',
            data: { question: 'hello' },
            idempotencyKey: 'key-1234567890123456',
            userId: 'user-1',
        },
    })
    await auth.api.maintainFeedback({
        // @ts-expect-error Disabled idempotency models reject keys in maintenance create too.
        body: { operation: 'create', model: 'feedback', data: { score: '3', label: 'hi' }, idempotencyKey: 'unused' },
    })
    // @ts-expect-error Zod input must be string.
    await auth.api.createFeedback({ body: { model: 'feedback', data: { score: 3, label: 'hi' } } })
    // @ts-expect-error Valibot input must be string.
    await client.feedback.create({ model: 'feedback', data: { score: '3', label: 3 } })
    // @ts-expect-error Fields from another model are rejected.
    await client.feedback.create({ model: 'inquiry', data: { score: '3', label: 'hi' } })
    // @ts-expect-error Managed fields cannot be supplied.
    await client.feedback.create({ model: 'feedback', data: { score: '3', label: 'hi', priority: 1 } })
    // @ts-expect-error Resolve fields are also managed and cannot be supplied on public create.
    await client.feedback.create({ model: 'feedback', data: { score: '3', label: 'hi', resolved: 'spoof' } })
    // @ts-expect-error Unknown model.
    await client.feedback.create({ model: 'other', data: {} })
    // @ts-expect-error State belongs to another model.
    await client.feedback.transition({ model: 'inquiry', id: 'x', revision: 0, state: 'reviewed' })
    // @ts-expect-error Update cannot set state.
    await client.feedback.update({ model: 'inquiry', id: 'x', revision: 0, data: { state: 'answered' } })
    // @ts-expect-error Maintenance is server-only.
    await client.maintainFeedback({})
    // @ts-expect-error No feedback maintenance HTTP path is inferred.
    await client.feedback.maintain({})
    const createdFeedback = await client.feedback.feedback.create({ data: { score: '3', label: 'hi' } })
    if (createdFeedback.data && !createdFeedback.data.replayed && createdFeedback.data.record) {
        const resolvedRegion: string = createdFeedback.data.record.resolved
        void resolvedRegion
    }
    type CreateChangesMatch = FeedbackCreateChanges<{
        msg: { type: 'string' }
        opt: { type: 'string'; required: false }
    }>
    const clientCreateChanges: ClientFeedbackCreateChanges<{
        msg: { type: 'string' }
        opt: { type: 'string'; required: false }
    }> = { msg: 'ok' }
    const serverCreateChanges: CreateChangesMatch = clientCreateChanges
    const checkDefaults: FeedbackModelDefaults = { states: { open: { default: true } }, idempotency: false }
    const checkSession: FeedbackSession = null
    void serverCreateChanges
    void checkDefaults
    void checkSession
}
void assertions
