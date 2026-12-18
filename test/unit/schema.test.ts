import { expect, it } from 'vite-plus/test'
import * as z from 'zod'

import { feedback, mergeModelDefaults } from '../../packages/better-feedback/src/index'
import type { FeedbackModel, FeedbackModelDefaults } from '../../packages/better-feedback/src/index'
import { buildSchema, normalizeFieldValue, prepare, present } from '../../packages/better-feedback/src/schema'

const valid = { states: { received: { default: true } }, fields: { message: { type: 'string' as const } } }
it.each(Object.getOwnPropertyNames(Object.prototype))('rejects prototype member %s as a field or column', (name) => {
    for (const key of [name, name.toUpperCase()]) {
        for (const fields of [
            { [key]: { type: 'string' as const, required: false } },
            { optional: { type: 'string' as const, required: false, fieldName: key } },
        ])
            expect(() => feedback({ models: { feedback: { ...valid, fields } } })).toThrow(/feedback field/u)
    }
})

it('rejects unsafe names, ambiguous defaults, reserved fields and unsupported mappings', () => {
    for (const models of [
        {},
        { 'Bad-Name': valid },
        { feedback: { ...valid, states: { a: {}, b: {} } } },
        { feedback: { ...valid, states: { a: { default: true }, b: { default: true } } } },
        { feedback: { ...valid, fields: { state: { type: 'string' } } } },
        { feedback: { ...valid, fields: { submissionToken: { type: 'string' } } } },
        { feedback: { ...valid, fields: { submission_fingerprint: { type: 'string' } } } },
        { feedback: { ...valid, idempotency: { retentionSeconds: 60 } } },
        { feedback: { ...valid, fields: { x: { type: 'string', fieldName: 'USERID' } } } },
        { feedback: { ...valid, fields: { user_id: { type: 'string' } } } },
        { feedback: { ...valid, fields: { someKey: { type: 'string' }, some_key: { type: 'string' } } } },
        {
            feedback: {
                ...valid,
                fields: { x: { type: 'string', fieldName: 'same' }, y: { type: 'string', fieldName: 'SAME' } },
            },
        },
        { feedback: { ...valid, fields: { x: { type: 'object' } } } },
        { feedback: { ...valid, fields: { x: { type: 'number', bigint: true } } } },
        { feedback: { ...valid, fields: { x: { type: 'string', input: false } } } },
        { feedback: { ...valid, fields: { x: { type: 'string', resolve: () => 'x' } } } },
        { feedback: { ...valid, fields: { x: { type: 'string', input: false, resolve: 'bad' } } } },
        {
            feedback: {
                ...valid,
                fields: { x: { type: 'string', validate: z.string(), validator: { input: z.string() } } },
            },
        },
        { feedback: { ...valid, fields: JSON.parse('{"__proto__":{"type":"string"}}') } },
    ])
        expect(() => feedback({ models } as never)).toThrow(/Feedback|feedback/u)
})

it('emits native model schemas with validators, resolve fields and limits intact', () => {
    const plugin = feedback({
        limits: { createsPerMinute: false },
        models: {
            feedback: {
                ...valid,
                fields: {
                    ...valid.fields,
                    ip: { type: 'string', input: false, resolve: ({ headers }) => headers.get('x-ip') ?? '0.0.0.0' },
                    tag: { type: 'string', validate: z.string().trim() },
                },
            },
            rating: { ...valid, fields: { score: { type: 'number' } } },
        },
    })
    expect(plugin.id).toBe('feedback')
    expect('version' in plugin).toBe(false)
    expect(Object.keys(plugin.schema)).toEqual(['feedback_feedback', 'feedback_rating'])
    expect(plugin.schema.feedback_rating?.fields.score).toEqual({ type: 'number' })
    expect(plugin.schema.feedback_feedback?.fields).not.toHaveProperty('data')
    expect(plugin.schema.feedback_feedback?.fields.submissionToken).toMatchObject({
        unique: true,
        input: false,
        returned: false,
    })
    const disabled = feedback({ models: { feedback: { ...valid, idempotency: false } } })
    expect(disabled.schema.feedback_feedback?.fields).not.toHaveProperty('submissionToken')
    expect(disabled.schema.feedback_feedback?.fields).not.toHaveProperty('submissionFingerprint')
    expect(() => feedback({ models: { feedback: valid }, limits: { maxBulk: 101 } })).toThrow(/Feedback|feedback/u)
    expect(() => feedback({ models: { feedback: valid }, limits: { createsPerMinute: 0 } })).toThrow(
        /Feedback|feedback/u,
    )
    expect(() => feedback({ models: { feedback: valid }, limits: { createsPerMinute: -1 } })).toThrow(
        /Feedback|feedback/u,
    )
    expect(() => feedback({ models: { feedback: valid }, limits: { createsPerMinute: 1.5 } })).toThrow(
        /Feedback|feedback/u,
    )
})

it('rejects client namespace collisions at startup and keeps canonical names bijective', () => {
    for (const name of [
        'create',
        'read',
        'list',
        'update',
        'transition',
        'delete',
        'bulk',
        'maintain',
        'then',
        'catch',
        'finally',
        'constructor',
        'to_string',
        'value_of',
        'a__b',
        'a_',
        'a_1',
        'a_b_c',
    ]) {
        expect(() => feedback({ models: { [name]: valid } })).toThrow(/feedback model/u)
    }
    expect(() => feedback({ models: { a_b: valid, a__b: valid } })).toThrow(/feedback model/u)
    const plugin = feedback({ models: { abuse_report: valid } })
    expect(plugin.endpoints.abuseReportCreateFeedback.path).toBe('/feedback/abuse-report/create')
    expect(plugin.endpoints.createFeedback.path).toBe('/feedback/create')
})

const defaultCreateBefore = () => {}
const defaultReadAfter = () => {}
const overrideCreateBefore = () => {}
const defaultAccessCreate = () => true
const overrideAccessCreate = () => false

it('merges defaults cleanly without mutating caller defaults or models and rejects invalid defaults', () => {
    const defaults: FeedbackModelDefaults = {
        idempotency: false,
        states: {
            received: { default: true },
            resolved: {},
        },
        schema: {
            fields: {
                userId: { fieldName: 'reporter_id', references: { model: 'member', field: 'id' } },
            },
        },
        list: {
            filters: ['state'],
            orderBy: ['createdAt'],
            search: ['message'],
            count: true,
        },
        access: {
            create: defaultAccessCreate,
            read: () => true,
        },
        hooks: {
            create: { before: defaultCreateBefore },
            read: { after: defaultReadAfter },
        },
    }
    const defaultsSnapshot = {
        idempotency: defaults.idempotency,
        statesKeys: Object.keys(defaults.states ?? {}),
        listFilters: defaults.list?.filters,
        accessCreate: defaults.access?.create,
        hookCreateBefore: defaults.hooks?.create?.before,
    }
    const overrideStates = {
        open: { default: true },
        closed: {},
    }
    const inheritedModel = {
        fields: { message: { type: 'string' as const } },
    }
    const overrideIdempotency = { replay: () => true }
    const overriddenModel = {
        states: overrideStates,
        fields: { message: { type: 'string' as const } },
        idempotency: overrideIdempotency,
        schema: {
            modelName: 'custom_feedback_table',
            fields: {
                createdAt: { fieldName: 'created_ts' },
            },
        },
        list: { filters: ['state', 'message'], count: false },
        access: { create: overrideAccessCreate },
        hooks: {
            create: { before: overrideCreateBefore },
        },
    }
    const merged = mergeModelDefaults(defaults, {
        inherited: inheritedModel,
        overridden: overriddenModel,
    })

    expect(merged.inherited?.states).toEqual(defaults.states)
    expect(merged.inherited?.states).not.toBe(defaults.states)
    expect(merged.inherited?.idempotency).toBe(false)
    expect(merged.inherited?.schema).toEqual({
        fields: {
            userId: { fieldName: 'reporter_id', references: { model: 'member', field: 'id' } },
        },
    })
    expect(merged.inherited?.list?.filters).toEqual(['state'])
    expect(merged.inherited?.access?.create).toBe(defaultAccessCreate)
    expect(merged.inherited?.hooks?.create?.before).toBe(defaultCreateBefore)
    expect(merged.inherited?.hooks?.read?.after).toBe(defaultReadAfter)

    expect(merged.overridden?.states).toBe(overrideStates)
    expect(merged.overridden?.idempotency).toBe(overrideIdempotency)
    expect(merged.overridden?.schema).toEqual({
        modelName: 'custom_feedback_table',
        fields: {
            userId: { fieldName: 'reporter_id', references: { model: 'member', field: 'id' } },
            createdAt: { fieldName: 'created_ts' },
        },
    })
    expect(merged.overridden?.list).toEqual({
        filters: ['state', 'message'],
        orderBy: ['createdAt'],
        search: ['message'],
        count: false,
    })
    expect(merged.overridden?.access?.create).toBe(overrideAccessCreate)
    expect(merged.overridden?.access?.read).toBe(defaults.access?.read)
    expect(merged.overridden?.hooks?.create?.before).toBe(overrideCreateBefore)
    expect(merged.overridden?.hooks?.read?.after).toBe(defaultReadAfter)

    // Caller defaults and models remain untouched; without defaults, access/list/hooks preserve caller references.
    expect(defaults.idempotency).toBe(defaultsSnapshot.idempotency)
    expect(Object.keys(defaults.states ?? {})).toEqual(defaultsSnapshot.statesKeys)
    expect(defaults.list?.filters).toBe(defaultsSnapshot.listFilters)
    expect(defaults.access?.create).toBe(defaultsSnapshot.accessCreate)
    expect(defaults.hooks?.create?.before).toBe(defaultsSnapshot.hookCreateBefore)
    expect('states' in inheritedModel).toBe(false)

    const mutableAccess = { create: defaultAccessCreate }
    const noDefaultsMerged = mergeModelDefaults(undefined, {
        plain: { ...valid, access: mutableAccess },
    })
    expect(noDefaultsMerged.plain?.access).toBe(mutableAccess)

    const undefOverride = mergeModelDefaults(
        { states: { open: { default: true } }, list: { filters: ['state'], orderBy: ['createdAt'], count: true } },
        { note: { fields: { title: { type: 'string' } }, list: { filters: undefined, count: false } } },
    )
    expect(undefOverride.note.list).toEqual({ filters: ['state'], orderBy: ['createdAt'], count: false })

    expect(() =>
        mergeModelDefaults(
            { schema: { modelName: 'forbidden' } as unknown as NonNullable<FeedbackModelDefaults['schema']> },
            { feedback: valid },
        ),
    ).toThrow(/defaults\.schema cannot specify modelName/u)
    expect(() => mergeModelDefaults('bad' as unknown as FeedbackModelDefaults, { feedback: valid })).toThrow(
        /defaults/u,
    )
    expect(() =>
        mergeModelDefaults(
            { states: 'bad' as unknown as NonNullable<FeedbackModelDefaults['states']> },
            { feedback: valid },
        ),
    ).toThrow(/defaults\.states/u)
    expect(() =>
        mergeModelDefaults({ list: [] as unknown as NonNullable<FeedbackModelDefaults['list']> }, { feedback: valid }),
    ).toThrow(/defaults\.list/u)
    expect(() =>
        mergeModelDefaults(
            { access: 'bad' as unknown as NonNullable<FeedbackModelDefaults['access']> },
            { feedback: valid },
        ),
    ).toThrow(/defaults\.access/u)
    expect(() =>
        mergeModelDefaults(
            { hooks: 'bad' as unknown as NonNullable<FeedbackModelDefaults['hooks']> },
            { feedback: valid },
        ),
    ).toThrow(/defaults\.hooks/u)
    expect(() =>
        mergeModelDefaults(
            { schema: 'bad' as unknown as NonNullable<FeedbackModelDefaults['schema']> },
            { feedback: valid },
        ),
    ).toThrow(/defaults\.schema/u)
})

it('validates states presence and StandardSchema model validate configuration in buildSchema', () => {
    expect(() => buildSchema(mergeModelDefaults(undefined, { feedback: { fields: valid.fields } }))).toThrow(
        /requires at least one state/u,
    )
    expect(() => buildSchema({ feedback: { fields: valid.fields, states: {} } })).toThrow(
        /requires at least one state/u,
    )

    const badValidators: unknown[] = [
        'bad',
        123,
        {},
        { '~standard': {} },
        { '~standard': { version: 2, vendor: 'bad', validate: () => ({ value: {} }) } },
        { '~standard': { version: 1, vendor: 'bad', validate: 'not-a-function' } },
    ]
    for (const bad of badValidators) {
        expect(() =>
            feedback({
                models: {
                    feedback: {
                        ...valid,
                        validate: bad as NonNullable<FeedbackModel['validate']>,
                    },
                },
            }),
        ).toThrow(/validate configuration/u)
    }

    const customStandardSchema: NonNullable<FeedbackModel['validate']> = {
        '~standard': {
            version: 1,
            vendor: 'custom',
            validate: (input) => ({ value: input }),
        },
    }
    expect(() =>
        feedback({
            models: {
                zod_checked: { ...valid, validate: z.object({ message: z.string() }) },
                custom_checked: { ...valid, validate: customStandardSchema },
            },
        }),
    ).not.toThrow()
})

it('normalizes JSON undefined properties and rejects unsafe or oversized JSON structures', async () => {
    const jsonField = { type: 'json' as const, required: false }
    const input = { a: 1, b: undefined, c: [{ d: undefined, e: 'x' }, { onlyUndef: undefined }] }
    const normalized = normalizeFieldValue(jsonField, input)
    expect(normalized).toStrictEqual({ a: 1, c: [{ e: 'x' }, {}] })
    // Does not mutate caller object.
    expect('b' in input).toBe(true)

    const prepared = await prepare(
        { metadata: jsonField },
        { metadata: { outer: undefined, keep: 'ok' } },
        'create',
        false,
        64 * 1024,
    )
    expect(prepared.metadata).toStrictEqual({ keep: 'ok' })
    expect('outer' in (prepared.metadata as Record<string, unknown>)).toBe(false)

    // Depth 20 is accepted, depth 21 (> maxJsonDepth 20) is rejected.
    let atLimit: Record<string, unknown> = { ok: 1 }
    for (let i = 0; i < 19; i++) atLimit = { nested: atLimit }
    expect(normalizeFieldValue(jsonField, atLimit)).toStrictEqual(atLimit)
    const tooDeep = { nested: atLimit }
    expect(() => normalizeFieldValue(jsonField, tooDeep)).toThrow(/incompatible with its native storage type/u)

    // Node budget > 10_000 is rejected cleanly.
    const wide: Record<string, unknown> = {}
    for (let i = 0; i < 10_005; i++) wide[`k${i}`] = 1
    expect(() => normalizeFieldValue(jsonField, wide)).toThrow(/incompatible with its native storage type/u)

    // Cyclic objects, extra array properties, sparse arrays, getters, Symbols, [undefined], forbidden keys reject.
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const extraArrayProp = Object.assign([1], { extra: 2 })
    const sparse: unknown[] = []
    sparse.length = 1
    const getterObj = Object.defineProperty({}, 'a', { enumerable: true, get: () => 1 })
    const nonEnumObj = Object.defineProperty({}, 'a', { enumerable: false, value: 1 })
    const protoObj: unknown = JSON.parse('{"__proto__":1}')
    for (const bad of [
        [undefined],
        { a: [undefined] },
        cycle,
        extraArrayProp,
        sparse,
        getterObj,
        nonEnumObj,
        { [Symbol('s')]: 1 },
        protoObj,
        { constructor: 1 },
        { prototype: 1 },
    ]) {
        expect(() => normalizeFieldValue(jsonField, bad)).toThrow(/incompatible with its native storage type/u)
    }

    await expect(
        present(
            { label: { type: 'string', validator: { output: z.string().min(5) } } },
            {
                id: 'r1',
                userId: null,
                state: 'open',
                revision: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
                label: 'bad',
            },
        ),
    ).rejects.toMatchObject({ statusCode: 500, body: { code: 'FEEDBACK_OUTPUT' } })
})
