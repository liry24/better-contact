import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import * as v from 'valibot'
import * as z from 'zod'

import { contactClient } from '../packages/better-contact/src/client'
import type { ContactCreateChanges as ClientContactCreateChanges } from '../packages/better-contact/src/client'
import { contact } from '../packages/better-contact/src/index'
import type {
    ContactCreateBody,
    ContactCreateChanges,
    ContactHook,
    ContactHookStatus,
    ContactInput,
    ContactJsonValue,
    ContactListPolicy,
    ContactModelDefaults,
    ContactPolicy,
    ContactRecord,
    ContactResolveContext,
    ContactSession,
} from '../packages/better-contact/src/index'

type IsAny<T> = 0 extends 1 & T ? true : false
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Generic function comparison detects exact type equality, including any widening.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- An explicit type argument is the compile-time assertion under test.
const assertType = <_T extends true>() => {}
const auth = betterAuth({
    plugins: [
        contact({
            limits: { createsPerMinute: false },
            guard(event) {
                assertType<Equal<IsAny<typeof event>, false>>()
                if (event.model === 'feedback') assertType<Equal<typeof event.changes.score, number | undefined>>()
            },
            onHookError(event) {
                assertType<Equal<typeof event.model, 'feedback' | 'inquiry' | 'abuse_report'>>()
            },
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
                            resolve: (ctx: ContactResolveContext) => {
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
                                assertType<Equal<typeof event.record.serialized, ContactJsonValue>>()
                                assertType<Equal<typeof event.record.encodedDate, Date | string | null | undefined>>()
                                assertType<
                                    Equal<typeof event.record.encodedBoolean, number | boolean | null | undefined>
                                >()
                                // Auth self-reference is supported without a manually imported context.
                                const page = await auth.api.listContacts({ body: { model: 'inquiry' } })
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
const client = createAuthClient({ plugins: [contactClient<typeof auth>()] })
const defaultClient = createAuthClient({ plugins: [contactClient()] })
const readonlyAuth = {
    options: {
        plugins: [
            contact({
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
const readonlyClient = createAuthClient({ plugins: [contactClient<typeof readonlyAuth>()] })

const definition = { fields: { text: { type: 'string' as const } }, states: { received: { default: true } } }
contact({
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
contact({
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
contact({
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
contact({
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
contact({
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
contact({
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
assertType<Equal<IsAny<typeof contact>, false>>()
assertType<Equal<IsAny<typeof contactClient>, false>>()
assertType<Equal<IsAny<typeof auth>, false>>()
assertType<Equal<IsAny<typeof auth.api>, false>>()
assertType<Equal<IsAny<typeof auth.api.feedbackCreateContact>, false>>()
assertType<Equal<IsAny<typeof auth.api.createContact>, false>>()
assertType<Equal<IsAny<typeof client.contact>, false>>()
assertType<Equal<IsAny<typeof client.contact.feedback.create>, false>>()
assertType<Equal<IsAny<typeof defaultClient.contact>, false>>()
assertType<Equal<IsAny<typeof readonlyClient.contact.note.create>, false>>()
assertType<Equal<IsAny<Plugin['schema']['contact_feedback']['fields']['message']>, false>>()
assertType<Equal<Plugin['schema']['contact_feedback']['fields']['message']['type'], 'string'>>()
assertType<Equal<IsAny<ContactInput<Models['feedback']['fields']>>, false>>()
assertType<Equal<IsAny<ContactRecord<Models['feedback']>>, false>>()

async function contracts(model: 'feedback' | 'inquiry', dynamic: string) {
    const fixed = await client.contact.feedback.create({ data: { message: 'hi', score: '2', kind: 'bug' } })
    assertType<Equal<IsAny<typeof fixed.data>, false>>()
    if (fixed.data?.record) {
        assertType<Equal<typeof fixed.data.model, 'feedback'>>()
        assertType<Equal<typeof fixed.data.record.score, number>>()
        assertType<Equal<typeof fixed.data.record.kind, 'bug' | 'idea'>>()
        assertType<Equal<typeof fixed.data.record.meta, { tag: string } | null | undefined>>()
        assertType<Equal<typeof fixed.data.record.occurredAt, Date | null | undefined>>()
        assertType<Equal<typeof fixed.data.record.resolvedSource, string>>()
        assertType<Equal<typeof fixed.data.record.encoded, string | null | undefined>>()
        assertType<Equal<typeof fixed.data.record.serialized, ContactJsonValue>>()
        assertType<Equal<typeof fixed.data.hooks.status, ContactHookStatus>>()
        // @ts-expect-error Native JSON decoding happens after an output transform returning encoded JSON.
        const encodedText: string = fixed.data.record.serialized
        void encodedText
        // @ts-expect-error Hidden output fields stay server-only.
        void fixed.data.record.hidden
    }
    const page = await client.contact.feedback.list({})
    if (page.data) assertType<Equal<typeof page.data.hasMore, boolean>>()
    await client.contact.feedback.read({ id: 'a' })
    await client.contact.feedback.update({ id: 'a', revision: 0, data: { score: '3' } })
    await client.contact.feedback.transition({ id: 'a', revision: 0, state: 'reviewed' })
    await client.contact.feedback.delete({ id: 'a', revision: 0 })
    const bulkRes = await client.contact.feedback.bulk({
        items: [{ operation: 'transition', id: 'a', revision: 0, state: 'reviewed' }],
    })
    const firstBulk = bulkRes.data?.results[0]
    if (firstBulk?.status === 'failed') {
        assertType<Equal<typeof firstBulk.id, string>>()
        assertType<Equal<typeof firstBulk.error, { code: string; message: string }>>()
    }
    await client.contact.abuseReport.create({ data: { target: 'a' } })
    await readonlyClient.contact.note.create({ data: { body: 'hi' } })
    const body: ContactCreateBody<Models> =
        model === 'feedback'
            ? { model, data: { message: 'hi', score: '1', kind: 'idea' } }
            : { model, data: { question: 'hello' }, idempotencyKey: 'retry' }
    const generic = await client.contact.create(body)
    if (generic.data?.model === 'inquiry' && !generic.data.replayed && generic.data.record) {
        const question = generic.data.record.question
        assertType<Equal<typeof question, string>>()
        // @ts-expect-error Narrowed result cannot have fields from another model.
        void generic.data.record.score
    }
    if (dynamic === 'inquiry')
        await client.contact.create({ model: dynamic, data: { question: 'hello' }, idempotencyKey: 'retry' })
    // @ts-expect-error Union model plus one model's data is not a discriminated input.
    await client.contact.create({ model, data: { message: 'hi', score: '1', kind: 'bug' }, idempotencyKey: 'retry' })
    // @ts-expect-error Runtime names must be narrowed.
    await client.contact.create({ model: dynamic, data: { question: 'hello' }, idempotencyKey: 'retry' })
    // @ts-expect-error Model typo.
    await client.contact.feedbak.create({ data: { message: 'hi', score: '1', kind: 'bug' } })
    // @ts-expect-error Operation typo.
    await client.contact.feedback.upsert({ data: {} })
    // @ts-expect-error Fixed-model callers cannot spoof the binding.
    await client.contact.feedback.create({ model: 'inquiry', data: { message: 'hi', score: '1', kind: 'bug' } })
    // @ts-expect-error Zod input is a string.
    await client.contact.feedback.create({ data: { message: 'hi', score: 1, kind: 'bug' } })
    // @ts-expect-error Valibot input is a string.
    await client.contact.feedback.create({ data: { message: 1, score: '1', kind: 'bug' } })
    // @ts-expect-error Enum validate shorthand rejects invalid values.
    await client.contact.feedback.create({ data: { message: 'hi', score: '1', kind: 'other' } })
    // @ts-expect-error Managed fields cannot be supplied.
    await client.contact.feedback.update({ id: 'a', revision: 0, data: { priority: 1 } })
    // @ts-expect-error State belongs to another model.
    await client.contact.feedback.transition({ id: 'a', revision: 0, state: 'answered' })
    await client.contact.feedback.bulk({
        // @ts-expect-error Fixed bulk cannot smuggle a different state.
        items: [{ operation: 'transition', id: 'a', revision: 0, state: 'answered' }],
    })
    await client.contact.bulk({
        // @ts-expect-error Generic bulk preserves state/model correlation too.
        items: [{ operation: 'transition', model: 'feedback', id: 'a', revision: 0, state: 'answered' }],
    })
    // @ts-expect-error Server-only maintenance does not become a model route.
    await client.contact.feedback.maintain({})
    // @ts-expect-error Keys are mandatory on protected models.
    await client.contact.inquiry.create({ data: { question: 'hello' } })
}
void contracts

// Ergonomic alignment assertions: ContactSession, ContactCreateChanges, model validate, defaults, and contextual resolve.
assertType<
    Equal<ContactCreateChanges<{ a: { type: 'string' } }>, ClientContactCreateChanges<{ a: { type: 'string' } }>>
>()
const verifySession: ContactSession = {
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

const sharedPolicy: ContactPolicy = ({ session }) => !!session
const sharedListPolicy: ContactListPolicy = ({ session }) => (session ? { where: [] } : false)
const sharedHook: ContactHook = ({ model, operation }) => {
    void model
    void operation
}
const sharedDefaults: ContactModelDefaults = {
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
        contact({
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
                                assertType<Equal<typeof session, ContactSession>>()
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
const defaultsClient = createAuthClient({ plugins: [contactClient<typeof defaultsAuth>()] })
assertType<Equal<IsAny<typeof defaultsClient.contact.bugReport.create>, false>>()

async function verifyDefaultsAndResolve() {
    const createdBug = await defaultsClient.contact.bugReport.create({ data: { comment: 'broken' } })
    if (createdBug.data && !createdBug.data.replayed && createdBug.data.record) {
        assertType<Equal<typeof createdBug.data.record.fingerprint, string>>()
        assertType<Equal<typeof createdBug.data.record.comment, string>>()
        assertType<Equal<typeof createdBug.data.record.state, 'queued' | 'done'>>()
    }
    await defaultsClient.contact.bugReport.transition({ id: '1', revision: 0, state: 'done' })
    await defaultsClient.contact.escalation.create({ data: { reason: 'urgent' }, idempotencyKey: 'k1' })
    await defaultsClient.contact.escalation.transition({ id: '1', revision: 0, state: 'resolved' })
    // @ts-expect-error Inherited defaults.idempotency: false rejects idempotencyKey unless overridden.
    await defaultsClient.contact.bugReport.create({ data: { comment: 'broken' }, idempotencyKey: 'nope' })
    // @ts-expect-error Contextual resolve preserves input: false managed field exclusion.
    await defaultsClient.contact.bugReport.create({ data: { comment: 'broken', fingerprint: 'spoof' } })
    // @ts-expect-error Inherited defaults.states only allows queued | done for bug_report.
    await defaultsClient.contact.bugReport.transition({ id: '1', revision: 0, state: 'resolved' })
    // @ts-expect-error Overridden idempotency on escalation requires idempotencyKey.
    await defaultsClient.contact.escalation.create({ data: { reason: 'urgent' } })
    // @ts-expect-error Overridden states on escalation excludes inherited default states.
    await defaultsClient.contact.escalation.transition({ id: '1', revision: 0, state: 'done' })
}
void verifyDefaultsAndResolve

contact({
    models: {
        // @ts-expect-error Missing states is rejected when defaults.states is not provided.
        orphan: { fields: { title: { type: 'string' } } },
    },
})
contact({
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
contact({
    models: {
        feedback: {
            ...definition,
            // @ts-expect-error Model-level validate requires a StandardSchemaV1 object.
            validate: 'not-a-schema',
        },
    },
})
