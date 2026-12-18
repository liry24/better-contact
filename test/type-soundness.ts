import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import * as v from 'valibot'
import * as z from 'zod'

import {
    applyFeedbackBulkResult,
    buildFeedbackListQuery,
    feedbackClient,
    feedbackDateHeader,
    createFeedbackSubmitter,
    mutateFeedbackRecord,
} from '../packages/better-feedback/src/client'
import type {
    FeedbackCreateChanges as ClientFeedbackCreateChanges,
    FeedbackFriendlyListQuery,
    FeedbackSubmitter,
    NormalizedCreateResult,
} from '../packages/better-feedback/src/client'
import { feedbackQueryClient } from '../packages/better-feedback/src/client-query'
import type { FeedbackListQueryView, FeedbackQueryOptions } from '../packages/better-feedback/src/client-query'
import {
    allowAllScope,
    composeGuards,
    feedback,
    feedbackDateHeader as serverFeedbackDateHeader,
    feedbackPolicy,
    defineStates,
    hmacAnonymousScope,
    mergeModelDefaults,
    publicForm,
    scopeIn,
    ticketWorkflow,
    turnstileGuard,
    userInquiry,
    userReference,
} from '../packages/better-feedback/src/index'
import type {
    FeedbackAfterHook,
    FeedbackAnonymousScopeResolver,
    FeedbackCreateBody,
    FeedbackCreateChanges,
    FeedbackHook,
    FeedbackHookStatus,
    FeedbackInput,
    FeedbackJsonValue,
    FeedbackListPolicy,
    FeedbackListQuery,
    FeedbackMaintenanceBody,
    FeedbackModel,
    FeedbackModelDefaults,
    FeedbackModels,
    FeedbackOperation,
    FeedbackOptions,
    FeedbackPolicy,
    FeedbackRecord,
    FeedbackResolveContext,
    FeedbackScopeTerm,
    FeedbackSession,
    FeedbackUpdateBody,
} from '../packages/better-feedback/src/index'

type IsAny<T> = 0 extends 1 & T ? true : false
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Generic function comparison detects exact type equality, including any widening.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- An explicit type argument is the compile-time assertion under test.
const assertType = <_T extends true>() => {}
const auth = betterAuth({
    plugins: [
        feedback({
            limits: { createsPerMinute: false },
            guard(event) {
                assertType<Equal<IsAny<typeof event>, false>>()
                if (event.model === 'feedback') assertType<Equal<typeof event.changes.score, number | undefined>>()
            },
            onHookError(event) {
                assertType<Equal<typeof event.model, 'feedback' | 'inquiry' | 'abuse_report'>>()
                assertType<Equal<typeof event.operation, FeedbackOperation>>()
                assertType<Equal<typeof event.hook, FeedbackAfterHook>>()
            },
            rateLimitScope: ({ headers }) => headers.get('x-ip'),
            models: {
                feedback: {
                    idempotency: false,
                    fields: {
                        message: { type: 'string', validate: v.pipe(v.string(), v.trim()) },
                        score: { type: 'number', validator: { input: z.string().transform(Number) } },
                        kind: { type: 'string', validate: z.enum(['bug', 'idea']) },
                        meta: { type: 'json', required: false, validate: z.object({ tag: z.string() }) },
                        occurredAt: { type: 'date', required: false, validate: z.iso.datetime() },
                        hidden: { type: 'string', input: false, returned: false, defaultValue: 'private' },
                        priority: { type: 'number', input: false, defaultValue: 0 },
                        resolvedSource: {
                            type: 'string',
                            input: false,
                            resolve: (ctx: FeedbackResolveContext) => {
                                assertType<Equal<IsAny<typeof ctx>, false>>()
                                assertType<Equal<typeof ctx.operation, 'create'>>()
                                return ctx.headers.get('x-source') ?? 'direct'
                            },
                        },
                        serialized: {
                            type: 'json',
                            defaultValue: {},
                            transform: { output: (value: unknown) => JSON.stringify(value) },
                        },
                        encodedDate: { type: 'date', required: false, transform: { output: () => String(new Date()) } },
                        encodedBoolean: { type: 'boolean', required: false, transform: { output: () => Number(true) } },
                        encoded: {
                            type: 'string',
                            required: false,
                            transform: { output: (value: unknown) => String(value).length },
                            validator: { output: z.number().transform(String) },
                        },
                    },
                    states: {
                        received: {
                            default: true,
                            hooks: {
                                beforeEnter(event) {
                                    assertType<Equal<typeof event.model, 'feedback'>>()
                                    assertType<Equal<typeof event.targetState, 'received' | 'reviewed' | null>>()
                                    assertType<Equal<IsAny<typeof event>, false>>()
                                    assertType<Equal<typeof event.changes.resolvedSource, string | undefined>>()
                                },
                            },
                        },
                        reviewed: {},
                    },
                    access: {
                        create(event) {
                            assertType<Equal<typeof event.model, 'feedback'>>()
                            assertType<Equal<typeof event.operation, 'create'>>()
                            assertType<Equal<typeof event.changes.score, number | undefined>>()
                            assertType<Equal<typeof event.changes.kind, 'bug' | 'idea' | undefined>>()
                            assertType<Equal<typeof event.changes.occurredAt, Date | null | undefined>>()
                            assertType<Equal<IsAny<typeof event.changes>, false>>()
                            if (event.session) {
                                const customRole = event.session.user.role
                                assertType<Equal<typeof customRole, unknown>>()
                                assertType<Equal<IsAny<typeof customRole>, false>>()
                            }
                            // @ts-expect-error Input validation has already produced a native number.
                            const wrong: string = event.changes.score
                            // @ts-expect-error Another model's field is absent.
                            void event.changes.question
                            // @ts-expect-error Authorization context has no lifecycle-only previous record.
                            void event.previous
                            void wrong
                            return true
                        },
                        transition(event) {
                            assertType<Equal<typeof event.targetState, 'received' | 'reviewed' | null>>()
                            return !!event.session
                        },
                    },
                    hooks: {
                        list: {
                            before(event) {
                                assertType<Equal<IsAny<typeof event>, false>>()
                                assertType<Equal<typeof event.model, 'feedback'>>()
                                assertType<Equal<typeof event.operation, 'list'>>()
                                assertType<Equal<typeof event.targetState, 'received' | 'reviewed' | null>>()
                            },
                        },
                        update: {
                            before(event) {
                                assertType<Equal<typeof event.changes.message, string | undefined>>()
                                assertType<Equal<typeof event.changes.score, number | undefined>>()
                            },
                        },
                        create: {
                            before(event) {
                                assertType<Equal<IsAny<typeof event.changes>, false>>()
                                assertType<Equal<typeof event.changes.message, string>>()
                                assertType<Equal<typeof event.changes.score, number>>()
                                assertType<Equal<typeof event.changes.kind, 'bug' | 'idea'>>()
                                assertType<Equal<typeof event.changes.resolvedSource, string>>()
                                assertType<Equal<typeof event.changes.meta, { tag: string } | null | undefined>>()
                                // @ts-expect-error Required create hook changes cannot be undefined.
                                const badScore: undefined = event.changes.score
                                void badScore
                            },
                            after: async (event): Promise<void> => {
                                assertType<Equal<IsAny<typeof event>, false>>()
                                assertType<Equal<IsAny<typeof event.record>, false>>()
                                assertType<Equal<typeof event.changes.message, string>>()
                                assertType<Equal<typeof event.changes.resolvedSource, string>>()
                                if (!event.record) return
                                assertType<Equal<typeof event.record.message, string>>()
                                assertType<Equal<typeof event.record.score, number>>()
                                assertType<Equal<typeof event.record.state, 'received' | 'reviewed'>>()
                                assertType<Equal<typeof event.record.hidden, string>>()
                                // Adapter output has run; response validation has not run in this hook.
                                assertType<Equal<typeof event.record.encoded, number | null | undefined>>()
                                assertType<Equal<typeof event.record.serialized, FeedbackJsonValue>>()
                                assertType<Equal<typeof event.record.encodedDate, Date | string | null | undefined>>()
                                assertType<
                                    Equal<typeof event.record.encodedBoolean, number | boolean | null | undefined>
                                >()
                                // Auth self-reference is supported without a manually imported context.
                                const page = await auth.api.listFeedback({ body: { model: 'inquiry' } })
                                assertType<Equal<IsAny<typeof page>, false>>()
                                if (page.model === 'inquiry') {
                                    const question: string | undefined = page.records[0]?.question
                                    const hasMore: boolean = page.hasMore
                                    void question
                                    void hasMore
                                }
                            },
                        },
                    },
                },
                inquiry: {
                    fields: { question: { type: 'string' } },
                    states: { waiting: { default: true }, answered: {} },
                    access: {
                        list: () => ({ where: [] }),
                    },
                    idempotency: {
                        anonymousScope: ({ model }) => {
                            assertType<Equal<typeof model, 'inquiry'>>()
                            return 'verified'
                        },
                    },
                    rateLimitScope: ({ model }) => {
                        assertType<Equal<typeof model, 'inquiry'>>()
                        return 'rate-verified'
                    },
                },
                abuse_report: {
                    idempotency: false,
                    fields: { target: { type: 'string' } },
                    states: { submitted: { default: true } },
                },
            },
        }),
    ],
})
const client = createAuthClient({ plugins: [feedbackClient<typeof auth>()] })
const defaultClient = createAuthClient({ plugins: [feedbackClient()] })
const readonlyAuth = {
    options: {
        plugins: [
            feedback({
                models: {
                    note: {
                        idempotency: false,
                        fields: { body: { type: 'string' } },
                        states: { open: { default: true } },
                    },
                },
            }),
        ] as const,
    },
}
const readonlyClient = createAuthClient({ plugins: [feedbackClient<typeof readonlyAuth>()] })

const definition = { fields: { text: { type: 'string' as const } }, states: { received: { default: true } } }
feedback({
    models: {
        feedback: {
            ...definition,
            access: {
                // @ts-expect-error An authorization callback must return a boolean, never void.
                create: () => {},
            },
        },
    },
})
feedback({
    models: {
        feedback: {
            ...definition,
            access: {
                // @ts-expect-error List access requires false or a database scope.
                list: () => true,
            },
        },
    },
})
feedback({
    models: {
        feedback: {
            ...definition,
            access: {
                // @ts-expect-error Create authorization does not accept a query scope.
                create: () => ({ where: [] }),
            },
        },
    },
})
feedback({
    models: {
        feedback: {
            ...definition,
            hooks: {
                create: {
                    // @ts-expect-error Authorization belongs in access, separate from lifecycle hooks.
                    authorize: () => true,
                },
            },
        },
    },
})
feedback({
    models: {
        feedback: {
            ...definition,
            hooks: {
                create: {
                    // @ts-expect-error Lifecycle hooks return void; boolean authorization belongs in access.
                    before: () => true,
                },
            },
        },
    },
})
feedback({
    models: {
        feedback: {
            ...definition,
            // @ts-expect-error The superseded combined operations structure is no longer accepted.
            operations: { create: { authorize: () => true } },
        },
    },
})
type Plugin = (typeof auth.options.plugins)[0]
type Models = { [K in keyof Plugin['options']['models']]: Plugin['options']['models'][K] }
assertType<Equal<IsAny<typeof feedback>, false>>()
assertType<Equal<IsAny<typeof feedbackClient>, false>>()
assertType<Equal<IsAny<typeof auth>, false>>()
assertType<Equal<IsAny<typeof auth.api>, false>>()
assertType<Equal<IsAny<typeof auth.api.feedbackCreateFeedback>, false>>()
assertType<Equal<IsAny<typeof auth.api.createFeedback>, false>>()
assertType<Equal<IsAny<typeof client.feedback>, false>>()
assertType<Equal<IsAny<typeof client.feedback.feedback.create>, false>>()
assertType<Equal<IsAny<typeof defaultClient.feedback>, false>>()
assertType<Equal<IsAny<typeof readonlyClient.feedback.note.create>, false>>()
assertType<Equal<IsAny<Plugin['schema']['feedback_feedback']['fields']['message']>, false>>()
assertType<Equal<Plugin['schema']['feedback_feedback']['fields']['message']['type'], 'string'>>()
assertType<Equal<IsAny<FeedbackInput<Models['feedback']['fields']>>, false>>()
assertType<Equal<IsAny<FeedbackRecord<Models['feedback']>>, false>>()

async function contracts(model: 'feedback' | 'inquiry', dynamic: string) {
    const fixed = await client.feedback.feedback.create({ data: { message: 'hi', score: '2', kind: 'bug' } })
    assertType<Equal<IsAny<typeof fixed.data>, false>>()
    if (fixed.data?.record) {
        assertType<Equal<typeof fixed.data.model, 'feedback'>>()
        assertType<Equal<typeof fixed.data.record.score, number>>()
        assertType<Equal<typeof fixed.data.record.kind, 'bug' | 'idea'>>()
        assertType<Equal<typeof fixed.data.record.meta, { tag: string } | null | undefined>>()
        assertType<Equal<typeof fixed.data.record.occurredAt, Date | null | undefined>>()
        assertType<Equal<typeof fixed.data.record.resolvedSource, string>>()
        assertType<Equal<typeof fixed.data.record.encoded, string | null | undefined>>()
        assertType<Equal<typeof fixed.data.record.serialized, FeedbackJsonValue>>()
        assertType<Equal<typeof fixed.data.hooks.status, FeedbackHookStatus>>()
        // @ts-expect-error Native JSON decoding happens after an output transform returning encoded JSON.
        const encodedText: string = fixed.data.record.serialized
        void encodedText
        // @ts-expect-error Hidden output fields stay server-only.
        void fixed.data.record.hidden
    }
    const page = await client.feedback.feedback.list({})
    if (page.data) assertType<Equal<typeof page.data.hasMore, boolean>>()
    await client.feedback.feedback.read({ id: 'a' })
    await client.feedback.feedback.update({ id: 'a', revision: 0, data: { score: '3' } })
    await client.feedback.feedback.transition({ id: 'a', revision: 0, state: 'reviewed' })
    await client.feedback.feedback.delete({ id: 'a', revision: 0 })
    const bulkRes = await client.feedback.feedback.bulk({
        items: [{ operation: 'transition', id: 'a', revision: 0, state: 'reviewed' }],
    })
    const firstBulk = bulkRes.data?.results[0]
    if (firstBulk?.status === 'failed') {
        assertType<Equal<typeof firstBulk.id, string>>()
        assertType<Equal<typeof firstBulk.error, { code: string; message: string }>>()
    }
    await client.feedback.abuseReport.create({ data: { target: 'a' } })
    await readonlyClient.feedback.note.create({ data: { body: 'hi' } })
    const body: FeedbackCreateBody<Models> =
        model === 'feedback'
            ? { model, data: { message: 'hi', score: '1', kind: 'idea' } }
            : { model, data: { question: 'hello' }, idempotencyKey: 'retry' }
    const generic = await client.feedback.create(body)
    if (generic.data?.model === 'inquiry' && !generic.data.replayed && generic.data.record) {
        const question = generic.data.record.question
        assertType<Equal<typeof question, string>>()
        // @ts-expect-error Narrowed result cannot have fields from another model.
        void generic.data.record.score
    }
    if (dynamic === 'inquiry')
        await client.feedback.create({ model: dynamic, data: { question: 'hello' }, idempotencyKey: 'retry' })
    // @ts-expect-error Union model plus one model's data is not a discriminated input.
    await client.feedback.create({ model, data: { message: 'hi', score: '1', kind: 'bug' }, idempotencyKey: 'retry' })
    // @ts-expect-error Runtime names must be narrowed.
    await client.feedback.create({ model: dynamic, data: { question: 'hello' }, idempotencyKey: 'retry' })
    // @ts-expect-error Model typo.
    await client.feedback.feedbak.create({ data: { message: 'hi', score: '1', kind: 'bug' } })
    // @ts-expect-error Operation typo.
    await client.feedback.feedback.upsert({ data: {} })
    // @ts-expect-error Fixed-model callers cannot spoof the binding.
    await client.feedback.feedback.create({ model: 'inquiry', data: { message: 'hi', score: '1', kind: 'bug' } })
    // @ts-expect-error Zod input is a string.
    await client.feedback.feedback.create({ data: { message: 'hi', score: 1, kind: 'bug' } })
    // @ts-expect-error Valibot input is a string.
    await client.feedback.feedback.create({ data: { message: 1, score: '1', kind: 'bug' } })
    // @ts-expect-error Enum validate shorthand rejects invalid values.
    await client.feedback.feedback.create({ data: { message: 'hi', score: '1', kind: 'other' } })
    // @ts-expect-error Managed fields cannot be supplied.
    await client.feedback.feedback.update({ id: 'a', revision: 0, data: { priority: 1 } })
    // @ts-expect-error State belongs to another model.
    await client.feedback.feedback.transition({ id: 'a', revision: 0, state: 'answered' })
    await client.feedback.feedback.bulk({
        // @ts-expect-error Fixed bulk cannot smuggle a different state.
        items: [{ operation: 'transition', id: 'a', revision: 0, state: 'answered' }],
    })
    await client.feedback.bulk({
        // @ts-expect-error Generic bulk preserves state/model correlation too.
        items: [{ operation: 'transition', model: 'feedback', id: 'a', revision: 0, state: 'answered' }],
    })
    // @ts-expect-error Server-only maintenance does not become a model route.
    await client.feedback.feedback.maintain({})
    // @ts-expect-error Keys are mandatory on protected models.
    await client.feedback.inquiry.create({ data: { question: 'hello' } })
}
void contracts

// Ergonomic alignment assertions: FeedbackSession, FeedbackCreateChanges, model validate, defaults, and contextual resolve.
assertType<
    Equal<FeedbackCreateChanges<{ a: { type: 'string' } }>, ClientFeedbackCreateChanges<{ a: { type: 'string' } }>>
>()
const verifySession: FeedbackSession = {
    user: {
        id: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
        email: 'u@example.com',
        emailVerified: true,
        name: 'User',
        role: 'moderator',
    },
    session: {
        id: 's1',
        createdAt: new Date(),
        updatedAt: new Date(),
        userId: 'u1',
        expiresAt: new Date(),
        token: 'tok',
    },
}
if (verifySession) {
    const customFlag: unknown = verifySession.user.customFlag
    assertType<Equal<IsAny<typeof customFlag>, false>>()
}

const sharedPolicy: FeedbackPolicy = ({ session }) => !!session
const sharedListPolicy: FeedbackListPolicy = ({ session }) => (session ? { where: [] } : false)
const sharedHook: FeedbackHook = ({ model, operation }) => {
    void model
    void operation
}
const sharedDefaults: FeedbackModelDefaults = {
    states: { queued: { default: true }, done: {} },
    idempotency: false,
    schema: { fields: { userId: { references: { model: 'user', field: 'id' } } } },
    list: { filters: ['state'], orderBy: ['createdAt'], count: true },
    access: { create: sharedPolicy, list: sharedListPolicy },
    hooks: { create: { before: sharedHook, after: sharedHook } },
}
void sharedDefaults

const defaultsAuth = betterAuth({
    plugins: [
        feedback({
            defaults: {
                states: { queued: { default: true }, done: {} },
                idempotency: false,
                schema: { fields: { userId: { references: { model: 'user', field: 'id' } } } },
                list: { filters: ['state'], orderBy: ['createdAt'], count: true },
                access: {
                    create: sharedPolicy,
                    list: sharedListPolicy,
                    transition: ({ model, operation, targetState }) => {
                        assertType<Equal<typeof model, string>>()
                        assertType<Equal<typeof operation, 'transition'>>()
                        assertType<Equal<IsAny<typeof model>, false>>()
                        void targetState
                        return true
                    },
                },
                hooks: {
                    create: {
                        before: ({ model, operation, changes }) => {
                            assertType<Equal<typeof model, string>>()
                            assertType<Equal<typeof operation, 'create'>>()
                            assertType<Equal<IsAny<typeof changes>, false>>()
                        },
                        after: sharedHook,
                    },
                },
            },
            models: {
                bug_report: {
                    fields: {
                        fingerprint: {
                            type: 'string',
                            required: true,
                            input: false,
                            resolve: ({ headers, session }) => {
                                assertType<Equal<typeof headers, Headers>>()
                                assertType<Equal<IsAny<typeof headers>, false>>()
                                assertType<Equal<typeof session, FeedbackSession>>()
                                return headers.get('x-fp') ?? 'anon'
                            },
                        },
                        comment: { type: 'string' },
                        note: { type: 'string', required: false },
                    },
                    validate: z.object({ comment: z.string(), note: z.string().nullable().optional() }),
                },
                escalation: {
                    states: { open: { default: true }, resolved: {} },
                    idempotency: { replay: () => true },
                    fields: { reason: { type: 'string' } },
                    validate: v.object({ reason: v.string() }),
                },
            },
        }),
    ],
})
const defaultsClient = createAuthClient({ plugins: [feedbackClient<typeof defaultsAuth>()] })
assertType<Equal<IsAny<typeof defaultsClient.feedback.bugReport.create>, false>>()

async function verifyDefaultsAndResolve() {
    const createdBug = await defaultsClient.feedback.bugReport.create({ data: { comment: 'broken' } })
    if (createdBug.data && !createdBug.data.replayed && createdBug.data.record) {
        assertType<Equal<typeof createdBug.data.record.fingerprint, string>>()
        assertType<Equal<typeof createdBug.data.record.comment, string>>()
        assertType<Equal<typeof createdBug.data.record.state, 'queued' | 'done'>>()
    }
    await defaultsClient.feedback.bugReport.transition({ id: '1', revision: 0, state: 'done' })
    await defaultsClient.feedback.escalation.create({ data: { reason: 'urgent' }, idempotencyKey: 'k1' })
    await defaultsClient.feedback.escalation.transition({ id: '1', revision: 0, state: 'resolved' })
    // @ts-expect-error Inherited defaults.idempotency: false rejects idempotencyKey unless overridden.
    await defaultsClient.feedback.bugReport.create({ data: { comment: 'broken' }, idempotencyKey: 'nope' })
    // @ts-expect-error Contextual resolve preserves input: false managed field exclusion.
    await defaultsClient.feedback.bugReport.create({ data: { comment: 'broken', fingerprint: 'spoof' } })
    // @ts-expect-error Inherited defaults.states only allows queued | done for bug_report.
    await defaultsClient.feedback.bugReport.transition({ id: '1', revision: 0, state: 'resolved' })
    // @ts-expect-error Overridden idempotency on escalation requires idempotencyKey.
    await defaultsClient.feedback.escalation.create({ data: { reason: 'urgent' } })
    // @ts-expect-error Overridden states on escalation excludes inherited default states.
    await defaultsClient.feedback.escalation.transition({ id: '1', revision: 0, state: 'done' })
}
void verifyDefaultsAndResolve

feedback({
    models: {
        // @ts-expect-error Missing states is rejected when defaults.states is not provided.
        orphan: { fields: { title: { type: 'string' } } },
    },
})
feedback({
    defaults: {
        schema: {
            // @ts-expect-error defaults.schema cannot specify modelName.
            modelName: 'shared_table',
        },
    },
    models: {
        feedback: definition,
    },
})
feedback({
    models: {
        feedback: {
            ...definition,
            // @ts-expect-error Model-level validate requires a StandardSchemaV1 object.
            validate: 'not-a-schema',
        },
    },
})

// Part 1 & 2 & 3 soundness: exactOptionalPropertyTypes, presets, policies, guards, list inference, and client query.
void feedbackDateHeader
void serverFeedbackDateHeader
const maybeUndefined: string | undefined = undefined
const exactOptionalListQuery: FeedbackListQuery = {
    cursor: maybeUndefined,
    limit: undefined,
    filters: undefined,
    orderBy: undefined,
    search: undefined,
    count: undefined,
}
const readonlyInTerm: FeedbackScopeTerm = {
    field: 'state',
    operator: undefined,
    value: ['open', 'closed'] as const,
}
void exactOptionalListQuery
void readonlyInTerm

const sharedAnonScope: FeedbackAnonymousScopeResolver = hmacAnonymousScope({
    secret: 'shared-hmac-secret-at-least-sixteen-bytes',
    cookie: 'vid',
    ipHeader: 'x-forwarded-for',
    includeUserAgent: true,
})
const standalonePolicy: FeedbackPolicy = feedbackPolicy.all(
    feedbackPolicy.authenticated(),
    feedbackPolicy.any(feedbackPolicy.owner(), feedbackPolicy.role(['admin'])),
)
const standaloneModel: FeedbackModel = {
    fields: { subject: { type: 'string' } },
    states: defineStates(['open', 'closed']),
    schema: userReference('set null'),
    rateLimitScope: sharedAnonScope,
    access: {
        create: standalonePolicy,
        list: () => scopeIn('state', ['open', 'closed'] as const),
        read: ({ session }) => !!session && allowAllScope.where.length === 0,
    },
}
void standaloneModel

const presetAuth = betterAuth({
    plugins: [
        feedback({
            guard: composeGuards(turnstileGuard({ secret: 'ts-secret', skipAuthenticated: true })),
            defaults: {
                rateLimitScope: sharedAnonScope,
                list: { filters: ['state'], count: true },
            },
            models: {
                lead_unkeyed: publicForm({
                    fields: { email: { type: 'string' } },
                    idempotency: false,
                    rateLimitScope: sharedAnonScope,
                    list: { filters: ['state'], orderBy: ['createdAt'] },
                }),
                lead_keyed: publicForm({
                    fields: { email: { type: 'string' } },
                    anonymousScope: sharedAnonScope,
                    replay: feedbackPolicy.anyone(),
                }),
                support_inquiry: userInquiry({
                    fields: { subject: { type: 'string' }, urgent: { type: 'boolean' } },
                    staffRoles: ['support'],
                    editableInStates: ['open'],
                    access: {
                        update: feedbackPolicy.all(feedbackPolicy.owner(), ({ record }) => record?.urgent === false),
                    },
                    list: {
                        filters: ['state', 'urgent'],
                        orderBy: ['createdAt'],
                        search: ['subject'],
                        count: true,
                    },
                }),
                support_ticket: ticketWorkflow({
                    staffRoles: ['support'],
                    adminRoles: ['admin'],
                    transitions: {
                        open: ['in_progress', 'closed'],
                        in_progress: ['resolved'],
                    },
                    fields: {
                        title: { type: 'string' },
                        priority: { type: 'number' },
                    },
                    list: {
                        filters: ['state', 'priority', 'userId'],
                        orderBy: ['createdAt', 'priority'],
                        search: ['title'],
                        count: true,
                    },
                }),
            },
        }),
    ],
})

const presetClient = createAuthClient({
    plugins: [feedbackClient<typeof presetAuth>(), feedbackQueryClient<typeof presetAuth>()],
})
type PresetPlugin = (typeof presetAuth.options.plugins)[0]
type PresetModels = PresetPlugin['options']['models']

async function presetAndClientDxChecks() {
    assertType<Equal<IsAny<typeof presetClient.feedback>, false>>()
    assertType<Equal<IsAny<typeof presetClient.feedbackQuery>, false>>()

    await presetClient.feedback.leadUnkeyed.create({ data: { email: 'a@b.com' } })
    // @ts-expect-error publicForm with idempotency: false forbids idempotencyKey.
    await presetClient.feedback.leadUnkeyed.create({ data: { email: 'a@b.com' }, idempotencyKey: 'nope' })
    await presetClient.feedback.leadKeyed.create({ data: { email: 'a@b.com' }, idempotencyKey: 'key-1234567890123456' })
    // @ts-expect-error publicForm with anonymousScope requires idempotencyKey.
    await presetClient.feedback.leadKeyed.create({ data: { email: 'a@b.com' } })

    // @ts-expect-error support_ticket transition validates literal state keys.
    await presetClient.feedback.supportTicket.transition({ id: '1', revision: 0, state: 'unknown' })
    await presetClient.feedback.supportTicket.transition({ id: '1', revision: 0, state: 'in_progress' })

    const directLeadProbe = await presetClient.feedback.leadKeyed.create({
        data: { email: 'a@b.com' },
        idempotencyKey: 'key-1234567890123456',
    })
    if (directLeadProbe.data) {
        assertType<Equal<typeof directLeadProbe.data.model, 'lead_keyed'>>()
    }
    const submitter = createFeedbackSubmitter(presetClient.feedback.leadKeyed.create)
    const submitterTypeProbe: FeedbackSubmitter<
        FeedbackRecord<PresetModels['lead_keyed']>,
        'lead_keyed',
        { email: string }
    > = submitter
    void submitterTypeProbe
    const subRes = await submitter.submit({ email: 'a@b.com' })
    if (subRes.data) {
        const checkSubData: NormalizedCreateResult<
            FeedbackRecord<PresetModels['lead_keyed']>,
            'lead_keyed'
        > = subRes.data
        assertType<Equal<typeof subRes.data.model, 'lead_keyed'>>()
        assertType<Equal<typeof subRes.data.record, FeedbackRecord<PresetModels['lead_keyed']> | null>>()
        void checkSubData
    }
    // @ts-expect-error submitter rejects wrong field types on inferred input.
    await submitter.submit({ email: 123 })

    const friendlyQuery: FeedbackFriendlyListQuery<PresetModels['support_ticket']> = {
        filters: { state: 'open', priority: [1, 2] },
        orderBy: { field: 'priority', direction: 'desc' },
        search: { field: 'title', term: 'bug' },
        cursor: null,
    }
    const builtQuery = buildFeedbackListQuery<PresetModels['support_ticket']>(friendlyQuery)
    void builtQuery
    const badFriendly: FeedbackFriendlyListQuery<PresetModels['support_ticket']> = {
        // @ts-expect-error Filter key is checked against preserved list.filters allowlist.
        filters: { nonexistent: 'x' },
    }
    void badFriendly

    const queryOpts: FeedbackQueryOptions = { auth: 'optional' }
    const view: FeedbackListQueryView<PresetModels['support_ticket'], 'support_ticket'> =
        presetClient.feedbackQuery.createListQuery('support_ticket', friendlyQuery, queryOpts)
    const state = view.list.get()
    if (state.data?.records[0]) {
        const firstTicket = state.data.records[0]
        assertType<Equal<typeof firstTicket.title, string>>()
        assertType<Equal<typeof firstTicket.state, 'open' | 'in_progress' | 'resolved' | 'closed'>>()
        const outcome = await mutateFeedbackRecord(
            firstTicket,
            ({ id, revision }) =>
                presetClient.feedback.supportTicket.transition({ id, revision, state: 'in_progress' }),
            {
                onConflict: 'retry',
                read: ({ id }) => presetClient.feedback.supportTicket.read({ id }),
                retryIf: (latest) => latest.state === 'open',
            },
        )
        void outcome
        const bulkApplied = applyFeedbackBulkResult(
            state.data.records,
            [{ operation: 'transition', id: firstTicket.id, state: 'in_progress' }],
            { results: [] },
        )
        assertType<Equal<typeof bulkApplied.outputFailedIds, string[]>>()
        assertType<Equal<typeof bulkApplied.conflictIds, string[]>>()
        const viewHasPrev: boolean = view.hasPrev
        const viewPrevPage: () => Promise<void> = view.prevPage
        void viewHasPrev
        void viewPrevPage
        void bulkApplied
    }
    const maint: FeedbackMaintenanceBody<PresetModels> = {
        operation: 'create',
        model: 'lead_keyed',
        data: { email: 'm@b.com' },
        userId: undefined,
        state: undefined,
        idempotencyKey: undefined,
    }
    void maint

    const updateWithExactUndefined: FeedbackUpdateBody<PresetModels> = {
        model: 'support_inquiry',
        id: '1',
        revision: 0,
        data: { subject: undefined, urgent: undefined },
    }
    const maintUpdateWithUndefined: FeedbackMaintenanceBody<PresetModels> = {
        operation: 'update',
        model: 'support_inquiry',
        id: '1',
        revision: 0,
        data: { subject: undefined, urgent: undefined },
    }
    const maintCreateWithOptionalUndefined: FeedbackMaintenanceBody<{
        opt: { fields: { title: { type: 'string' }; note: { type: 'string'; required: false } }; states: { open: {} } }
    }> = {
        operation: 'create',
        model: 'opt',
        data: { title: 'hi', note: undefined },
    }
    void updateWithExactUndefined
    void maintUpdateWithUndefined
    void maintCreateWithOptionalUndefined
}
void presetAndClientDxChecks

// Item 2.2: FeedbackOptions.onHookError uses FeedbackAfterHook uniformly.
const typedOnHookErrorOptions: FeedbackOptions<FeedbackModels> = {
    models: { note: standaloneModel },
    onHookError: ({ hook }) => {
        assertType<Equal<typeof hook, FeedbackAfterHook>>()
    },
}
void typedOnHookErrorOptions

// Item 1.9: mergeModelDefaults preserves literal models, states, idempotency, and list when passed to feedback().
const mergedLiteralModels = mergeModelDefaults(
    {
        states: { queued: { default: true }, done: {} },
        idempotency: false,
        list: { filters: ['state'], orderBy: ['createdAt'], count: true },
    },
    {
        issue: {
            fields: { summary: { type: 'string' }, tag: { type: 'string' } },
            list: { filters: undefined, search: ['summary'] },
        },
    },
)
const mergedLiteralAuth = betterAuth({ plugins: [feedback({ models: mergedLiteralModels })] })
const mergedLiteralClient = createAuthClient({ plugins: [feedbackClient<typeof mergedLiteralAuth>()] })
type MergedLiteralModels = (typeof mergedLiteralAuth.options.plugins)[0]['options']['models']
async function checkMergedLiteralTypes() {
    await mergedLiteralClient.feedback.issue.create({ data: { summary: 'x', tag: 'y' } })
    await mergedLiteralClient.feedback.issue.transition({ id: '1', revision: 0, state: 'done' })
    // @ts-expect-error Preserved defaults.idempotency: false forbids idempotencyKey.
    await mergedLiteralClient.feedback.issue.create({ data: { summary: 'x', tag: 'y' }, idempotencyKey: 'no' })
    // @ts-expect-error Preserved defaults.states rejects unknown state.
    await mergedLiteralClient.feedback.issue.transition({ id: '1', revision: 0, state: 'nope' })
    const q: FeedbackFriendlyListQuery<MergedLiteralModels['issue']> = {
        filters: { state: 'queued' },
        search: { field: 'summary', term: 'x' },
        orderBy: { field: 'createdAt', direction: 'asc' },
        count: true,
    }
    void q
}
void checkMergedLiteralTypes

// Item 1.9: concrete models without list subkeys disallow arbitrary strings/count: true.
type NoListModel = { fields: { msg: { type: 'string' } }; states: { open: {} } }
type OnlyFiltersModel = {
    fields: { msg: { type: 'string' } }
    states: { open: {} }
    list: { filters: readonly ['state'] }
}
const okOnlyIdOrder: FeedbackFriendlyListQuery<NoListModel> = {
    orderBy: { field: 'id', direction: 'asc' },
    count: false,
}
// @ts-expect-error Concrete model without list.filters disallows filters.
const badNoListFilter: FeedbackFriendlyListQuery<NoListModel> = { filters: { msg: 'x' } }
// @ts-expect-error Concrete model without list.orderBy only allows id.
const badNoListOrder: FeedbackFriendlyListQuery<NoListModel> = { orderBy: { field: 'createdAt', direction: 'asc' } }
// @ts-expect-error Concrete model without list.search disallows search.
const badNoListSearch: FeedbackFriendlyListQuery<NoListModel> = { search: { field: 'msg', term: 'x' } }
// @ts-expect-error Concrete model without list.count: true disallows count: true.
const badNoListCount: FeedbackFriendlyListQuery<NoListModel> = { count: true }
// @ts-expect-error Concrete model with only list.filters forbids count: true.
const badFilterCount: FeedbackFriendlyListQuery<OnlyFiltersModel> = { count: true }
void okOnlyIdOrder
void badNoListFilter
void badNoListOrder
void badNoListSearch
void badNoListCount
void badFilterCount

// Item 2.6: inline state hooks preserve S and contextual callback types, and list configs reject typos while allowing 'revision'.
const inlineHooksInquiry = userInquiry({
    fields: { subject: { type: 'string' } },
    states: {
        pending: {
            default: true,
            hooks: {
                beforeEnter: (ctx) => {
                    assertType<Equal<IsAny<typeof ctx>, false>>()
                    assertType<Equal<typeof ctx.changes.subject, string | undefined>>()
                    assertType<Equal<typeof ctx.targetState, 'pending' | 'resolved' | null>>()
                },
            },
        },
        resolved: {},
    },
    list: { filters: ['state', 'revision', 'subject'], orderBy: ['revision', 'createdAt'], count: true },
})
assertType<Equal<keyof typeof inlineHooksInquiry.states, 'pending' | 'resolved'>>()
// @ts-expect-error Preset list rejects nonexistent fields.
userInquiry({ fields: { subject: { type: 'string' } }, list: { filters: ['typo'] } })
// @ts-expect-error Preset list excludes custom string widening on search.
ticketWorkflow({ staffRoles: ['support'], fields: { subject: { type: 'string' } }, list: { search: ['typo'] } })
feedback({
    models: {
        bad_list_model: {
            ...definition,
            // @ts-expect-error Model list config rejects unknown properties such as sortBy.
            list: { sortBy: ['createdAt'] },
        },
    },
})

// Item 1.4: empty all()/any() combinators are rejected at compile time.
// @ts-expect-error feedbackPolicy.all requires at least one policy.
feedbackPolicy.all()
// @ts-expect-error feedbackPolicy.any requires at least one policy.
feedbackPolicy.any()

// @ts-expect-error publicForm disallows omitting both anonymousScope and idempotency: false.
publicForm({ fields: { msg: { type: 'string' } } })
// @ts-expect-error publicForm disallows combining idempotency: false with anonymousScope.
publicForm({
    fields: { msg: { type: 'string' } },
    idempotency: false,
    anonymousScope: sharedAnonScope,
})
ticketWorkflow({
    staffRoles: ['support'],
    fields: { title: { type: 'string' } },
    transitions: {
        // @ts-expect-error Invalid target state in ticketWorkflow transitions.
        open: ['nonexistent'],
    },
})

// Narrowed transform.input inference, optional transform fields, and explicit defaultValue: undefined handling.
const transformInferenceAuth = betterAuth({
    plugins: [
        feedback({
            models: {
                metric: {
                    idempotency: false,
                    states: { open: { default: true } },
                    fields: {
                        narrowInputOnly: {
                            type: 'string',
                            transform: {
                                input: (value: number) => String(value),
                            },
                        },
                        optionalTransformed: {
                            type: 'string',
                            required: false,
                            transform: {
                                input: (value: { code: number }) => String(value.code),
                                output: (value: string) => Number(value),
                            },
                        },
                        undefinedDefault: {
                            type: 'string',
                            defaultValue: undefined,
                        },
                        definedDefault: {
                            type: 'string',
                            defaultValue: 'preset',
                        },
                    },
                    hooks: {
                        create: {
                            before: ({ changes }) => {
                                assertType<Equal<typeof changes.narrowInputOnly, number>>()
                                assertType<Equal<typeof changes.definedDefault, string>>()
                            },
                        },
                    },
                },
            },
        }),
    ],
})
const transformInferenceClient = createAuthClient({ plugins: [feedbackClient<typeof transformInferenceAuth>()] })
async function checkTransformInference() {
    const res = await transformInferenceClient.feedback.metric.create({
        data: {
            narrowInputOnly: 42,
            optionalTransformed: { code: 7 },
            undefinedDefault: 'required',
        },
    })
    if (res.data && !res.data.replayed && res.data.record) {
        assertType<Equal<typeof res.data.record.narrowInputOnly, string>>()
        assertType<Equal<typeof res.data.record.optionalTransformed, number | null | undefined>>()
    }
    await transformInferenceClient.feedback.metric.create({
        data: {
            // @ts-expect-error narrowed transform.input rejects string where number is expected
            narrowInputOnly: 'wrong',
            undefinedDefault: 'ok',
        },
    })
    await transformInferenceClient.feedback.metric.create({
        // @ts-expect-error defaultValue: undefined does not make a required field optional
        data: {
            narrowInputOnly: 1,
        },
    })
}
void checkTransformInference
