/* oxlint-disable no-await-in-loop -- Hook lifecycle order is part of the public contract. */
import type { Where } from '@better-auth/core/db/adapter'
import { APIError } from 'better-auth/api'

import { digest } from './canonical'
import { listRecords, validateList } from './list'
import {
    checkSize,
    fail,
    filterOperators,
    normalizeFieldValue,
    object,
    prepare,
    present,
    recordFields,
    scalarTypes,
    storageValue,
    tableName,
    validateOmittedFields,
} from './schema'
import { lookupSubmission, resolveAnonymousScope, submissionToken, validateIdempotencyKey } from './submission'
import type { FeedbackAdapter } from './submission'
import type {
    FeedbackAccessContext,
    FeedbackAfterHook,
    FeedbackHook,
    FeedbackHookContext,
    FeedbackHookResult,
    FeedbackListQuery,
    FeedbackModel,
    FeedbackModels,
    FeedbackOperation,
    FeedbackOptions,
    FeedbackScope,
    FeedbackSession,
    StoredRecord,
} from './types'

type Actor = { session: FeedbackSession; headers: Headers }
type Target = { model: string; id: string; revision?: number | undefined }
type NamedHook = readonly [string, FeedbackHook | undefined]
type AfterNamedHook = readonly [FeedbackAfterHook, FeedbackHook | undefined]
type FeedbackLogger = { error: (message: string, ...args: unknown[]) => void }

function isolated<T extends { headers: Headers }>(event: T): T {
    const copy: T = structuredClone({ ...event, headers: null })
    copy.headers = new Headers(event.headers)
    return copy
}

function context<O extends FeedbackOperation>(
    actor: Actor,
    name: string,
    operation: O,
    record: StoredRecord | null,
    changes: Record<string, unknown> = {},
    targetState: string | null = null,
): FeedbackAccessContext & { operation: O } {
    return { ...actor, model: name, operation, record, changes, targetState }
}

async function validateModel(definition: FeedbackModel, candidate: Record<string, unknown>) {
    if (!definition.validate) return
    let outcome: Awaited<ReturnType<(typeof definition.validate)['~standard']['validate']>>
    try {
        outcome = await definition.validate['~standard'].validate(structuredClone(candidate))
    } catch {
        fail('VALIDATION', 'Feedback model validation failed')
    }
    if (outcome.issues) fail('VALIDATION', outcome.issues[0]?.message || 'Feedback model validation failed')
}

async function authorize(
    definition: FeedbackModel,
    event: FeedbackAccessContext & { operation: Exclude<FeedbackOperation, 'list'> },
    managed = false,
) {
    if (managed) return
    const policy = definition.access?.[event.operation]
    let allowed: unknown = false
    if (policy) {
        try {
            allowed = await policy(isolated(event))
        } catch (error) {
            if (error instanceof APIError) throw error
            allowed = false
        }
    }
    if (allowed !== true) {
        if (event.record) fail('NOT_FOUND', 'Feedback record unavailable', 'NOT_FOUND')
        fail('ACCESS_DENIED', 'Feedback operation denied', 'FORBIDDEN')
    }
}

async function before(hooks: NamedHook[], event: FeedbackHookContext) {
    for (const [, hook] of hooks) {
        if (!hook) continue
        try {
            const outcome: unknown = await hook(isolated(event))
            if (typeof outcome === 'boolean') throw new Error('Unexpected hook result')
        } catch (error) {
            if (error instanceof APIError) throw error
            throw new APIError('INTERNAL_SERVER_ERROR', {
                code: 'FEEDBACK_HOOK_FAILED',
                message: 'Feedback before hook failed',
            })
        }
    }
}

async function result(
    name: string,
    definition: FeedbackModel,
    record: StoredRecord,
    hooks: FeedbackHookResult,
    changed = true,
) {
    // Response validation also happens after persistence. An incompatible serializer must not invite resubmission.
    try {
        return {
            model: name,
            id: record.id,
            revision: record.revision,
            record: await present(definition.fields, record),
            output: 'ok' as const,
            hooks,
            changed,
        }
    } catch {
        return {
            model: name,
            id: record.id,
            revision: record.revision,
            record: null,
            output: 'failed' as const,
            hooks,
            changed,
        }
    }
}

async function find(adapter: FeedbackAdapter, target: Target) {
    const record = await adapter.findOne<StoredRecord>({
        model: tableName(target.model),
        where: [{ field: 'id', value: target.id }],
    })
    if (!record) fail('NOT_FOUND', 'Feedback record unavailable', 'NOT_FOUND')
    return record
}

function revision(target: Target, record: StoredRecord) {
    if (target.revision !== record.revision)
        fail('CONFLICT', 'Feedback revision changed; reload before retrying', 'CONFLICT')
    return [
        { field: 'id', value: record.id },
        { field: 'revision', value: record.revision },
    ] satisfies Where[]
}

function scope(definition: FeedbackModel, value: unknown): Where[] {
    if (!object(value) || Object.keys(value).length !== 1 || !Array.isArray(value.where) || value.where.length > 20)
        fail('SCOPE', 'List policy must return a bounded declarative AND scope', 'FORBIDDEN')
    const fields = recordFields(definition.fields)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every term is checked below before becoming a DB predicate.
    return (value as FeedbackScope).where.map((term) => {
        if (
            !object(term) ||
            Object.keys(term).some((key) => !['field', 'operator', 'value'].includes(key)) ||
            !Object.hasOwn(fields, term.field)
        )
            fail('SCOPE', 'Unsupported list scope', 'FORBIDDEN')
        const field = fields[term.field]!
        if (field.transform || !scalarTypes.has(String(field.type)))
            fail('SCOPE', 'Scope requires an untransformed scalar column', 'FORBIDDEN')
        const operator = term.operator ?? 'eq'
        if (!filterOperators.has(operator)) fail('SCOPE', 'Unsupported list scope operator', 'FORBIDDEN')
        if (operator === 'in') {
            if (
                !Array.isArray(term.value) ||
                term.value.length < 1 ||
                term.value.length > 100 ||
                !term.value.every((item) => storageValue(field, item))
            )
                fail('SCOPE', 'Invalid list scope values', 'FORBIDDEN')
            return {
                field: term.field,
                operator,
                value:
                    field.type === 'number'
                        ? term.value.map((item) => Number(item))
                        : term.value.map((item) => String(item)),
                connector: 'AND',
            }
        }
        const scalar = term.value
        if (
            (typeof scalar !== 'string' &&
                typeof scalar !== 'number' &&
                typeof scalar !== 'boolean' &&
                !(scalar instanceof Date) &&
                scalar !== null) ||
            !storageValue({ ...field, required: false }, scalar)
        )
            fail('SCOPE', 'Invalid list scope value', 'FORBIDDEN')
        return { field: term.field, operator, value: scalar, connector: 'AND' }
    })
}

export function createService<M extends FeedbackModels>(options: FeedbackOptions<M>) {
    if (options.rateLimitScope !== undefined && typeof options.rateLimitScope !== 'function')
        throw new Error('Unsupported feedback rateLimitScope configuration')
    for (const definition of Object.values(options.models)) validateList(definition)
    const maxBytes = options.limits?.maxBytes ?? 16_384
    const maxPage = options.limits?.maxPage ?? 100
    const maxBulk = options.limits?.maxBulk ?? 50
    const createsPerMinute = options.limits?.createsPerMinute ?? 60
    for (const limit of [maxBytes, maxPage, maxBulk])
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Feedback limits must be positive integers')
    if (createsPerMinute !== false && (!Number.isSafeInteger(createsPerMinute) || createsPerMinute < 1))
        throw new Error('Feedback limits must be positive integers')
    if (maxPage > 1000 || maxBulk > 100) throw new Error('Feedback page/bulk limits exceed supported bounds')
    // Bounded by configured models, covering direct API and HTTP alike. Apps can add a distributed guard.
    const windows = new Map<string, { start: number; count: number }>()
    function checkRateLimit(bucket: string, now: number) {
        if (createsPerMinute === false) return
        if (windows.size > 10_000) {
            for (const [key, entry] of windows) if (now - entry.start >= 60_000) windows.delete(key)
        }
        const window = windows.get(bucket)
        if (!window || now - window.start >= 60_000) windows.set(bucket, { start: now, count: 1 })
        else if (window.count >= createsPerMinute)
            fail('RATE_LIMIT', 'Feedback submission limit reached', 'TOO_MANY_REQUESTS')
        else window.count++
    }
    function model(name: string): FeedbackModel {
        if (!Object.hasOwn(options.models, name)) fail('MODEL', 'Unknown feedback model')
        return options.models[name]!
    }
    async function after(
        hooks: readonly AfterNamedHook[],
        event: FeedbackHookContext,
        logger?: FeedbackLogger,
    ): Promise<FeedbackHookResult> {
        let ran = 0
        const failed: string[] = []
        for (const [name, hook] of hooks) {
            if (!hook) continue
            ran++
            try {
                const outcome: unknown = await hook(isolated(event))
                if (typeof outcome === 'boolean') throw new Error('Unexpected hook result')
            } catch (error) {
                failed.push(name)
                const id = event.record?.id ?? event.previous?.id ?? null
                logger?.error('better-feedback after hook failed', {
                    model: event.model,
                    operation: event.operation,
                    id,
                    hook: name,
                    error,
                })
                try {
                    await options.onHookError?.({
                        model: event.model,
                        operation: event.operation,
                        id,
                        hook: name,
                        error,
                    })
                } catch (observerError) {
                    /* Observability failures do not change the persisted result. */
                    logger?.error('better-feedback onHookError failed', {
                        model: event.model,
                        operation: event.operation,
                        id,
                        hook: name,
                        error: observerError,
                    })
                }
            }
        }
        return {
            status: failed.length ? 'failed' : ran ? 'completed' : 'skipped',
            failed,
        }
    }
    async function create(
        adapter: FeedbackAdapter,
        actor: Actor,
        body: {
            model: string
            data: unknown
            idempotencyKey?: string | undefined
            userId?: string | null | undefined
            state?: string | undefined
        },
        managed = false,
        logger?: FeedbackLogger,
    ) {
        const definition = model(body.model)
        const defaultState = Object.entries(definition.states).find(([, value]) => value.default === true)![0]
        const state = managed && body.state !== undefined ? body.state : defaultState
        if (!Object.hasOwn(definition.states, state)) fail('STATE', 'Unknown feedback state')
        const keyed = definition.idempotency !== false
        if (!keyed && body.idempotencyKey !== undefined)
            fail('IDEMPOTENCY_DISABLED', 'This model disables submission keys')
        const now = Date.now()
        let token: string | null = null
        if (managed) {
            if (keyed && body.idempotencyKey !== undefined) {
                const key = validateIdempotencyKey(body.idempotencyKey)
                token = await submissionToken(actor, body.model, key, null, true, body.userId)
            }
        } else {
            const key = keyed ? validateIdempotencyKey(body.idempotencyKey) : null
            const idempotencyScopeResolver =
                keyed && definition.idempotency ? definition.idempotency.anonymousScope : undefined
            const anonymousIdempotencyScope = !actor.session
                ? await resolveAnonymousScope(definition, actor, body.model)
                : null
            const validIdempotencyScope =
                typeof anonymousIdempotencyScope === 'string' &&
                anonymousIdempotencyScope.length > 0 &&
                anonymousIdempotencyScope.length <= 512
                    ? anonymousIdempotencyScope
                    : null
            let validRateScope: string | null = null
            if (!actor.session) {
                const rateResolver = definition.rateLimitScope ?? idempotencyScopeResolver ?? options.rateLimitScope
                const rateScopeValue =
                    rateResolver === undefined
                        ? null
                        : rateResolver === idempotencyScopeResolver
                          ? anonymousIdempotencyScope
                          : await rateResolver({ model: body.model, headers: new Headers(actor.headers) })
                validRateScope =
                    typeof rateScopeValue === 'string' && rateScopeValue.length > 0 && rateScopeValue.length <= 512
                        ? rateScopeValue
                        : null
            }
            checkRateLimit(
                `${body.model}:${actor.session ? `user:${actor.session.user.id}` : validRateScope ? `anonymous:${validRateScope}` : 'anonymous'}`,
                now,
            )
            token = key ? await submissionToken(actor, body.model, key, validIdempotencyScope) : null
        }
        const existing = token ? await lookupSubmission(adapter, body.model, token) : null
        const defaults = { keys: [] as string[], replay: !!existing, deferredValidationKeys: [] as string[] }
        const data = await prepare(definition.fields, body.data, 'create', managed, maxBytes, defaults)
        // Only normalized, explicitly submitted values identify content. Generated defaults,
        // resolved values and adapter encodings never enter this versioned fingerprint.
        const submitted = Object.fromEntries(
            Object.entries(data).filter(
                ([key]) =>
                    object(body.data) &&
                    Object.hasOwn(body.data, key) &&
                    body.data[key] !== undefined &&
                    !defaults.keys.includes(key),
            ),
        )
        const fingerprint = token
            ? 'v1:' +
              (await digest([
                  'feedback-content-v1',
                  submitted,
                  ...(managed && body.state !== undefined ? [state] : []),
              ]))
            : null
        const matchesExisting =
            existing !== null && existing.submissionToken === token && existing.submissionFingerprint === fingerprint
        if (existing && !matchesExisting && defaults.deferredValidationKeys.length > 0) {
            await validateOmittedFields(definition.fields, defaults.deferredValidationKeys)
        }
        const event = context(actor, body.model, 'create', null, existing ? submitted : data, state)
        await authorize(definition, event, managed)
        async function replay(record: StoredRecord, recheckAuth = false, guardRan = false) {
            // Recheck policy after races too. A receipt never grants read/list access or returns row contents.
            if (recheckAuth) await authorize(definition, { ...event, changes: submitted }, managed)
            let permitted: unknown = true
            let replayError: APIError | null = null
            if (!managed) {
                const replayPolicy = definition.idempotency && definition.idempotency.replay
                if (replayPolicy) {
                    try {
                        permitted = await replayPolicy(isolated({ ...event, record, changes: submitted }))
                    } catch (error) {
                        if (error instanceof APIError) replayError = error
                        else permitted = false
                    }
                }
            }
            const matched = record.submissionToken === token && record.submissionFingerprint === fingerprint
            if (replayError !== null || permitted !== true || !matched) {
                if (!managed && !guardRan) await options.guard?.(isolated(event))
                if (replayError !== null) throw replayError
                if (permitted !== true) fail('NOT_FOUND', 'Feedback record unavailable', 'NOT_FOUND')
                fail(
                    'IDEMPOTENCY_CONFLICT',
                    'Submission key was used with different content or normalization version',
                    'CONFLICT',
                )
            }
            return { model: body.model, id: record.id, accepted: true as const, replayed: true as const }
        }
        if (existing) return replay(existing)
        if (!managed) await options.guard?.(isolated(event))
        for (const [key, field] of Object.entries(definition.fields)) {
            if (!field.resolve) continue
            if (managed && object(body.data) && Object.hasOwn(body.data, key) && body.data[key] !== undefined) continue
            let resolved: unknown = await field.resolve(
                isolated({
                    model: body.model,
                    operation: 'create',
                    session: actor.session,
                    headers: actor.headers,
                    changes: data,
                    targetState: state,
                }),
            )
            resolved = normalizeFieldValue(field, resolved)
            if (!storageValue(field, resolved))
                fail('FIELDS', 'Feedback value is incompatible with its native storage type')
            if (resolved !== undefined) data[key] = resolved
        }
        checkSize(data, maxBytes)
        await validateModel(definition, data)
        const entering = definition.states[state]!.hooks
        await before(
            [
                ['create.before', definition.hooks?.create?.before],
                ['beforeEnter', entering?.beforeEnter],
            ],
            { ...event, changes: data, previous: null },
        )
        let record: StoredRecord
        try {
            record = await adapter.create<StoredRecord>({
                model: tableName(body.model),
                data: {
                    ...data,
                    state,
                    userId: managed ? (body.userId ?? null) : (actor.session?.user.id ?? null),
                    revision: 0,
                    createdAt: new Date(now),
                    updatedAt: new Date(now),
                    ...(token ? { submissionToken: token, submissionFingerprint: fingerprint } : {}),
                },
            })
        } catch (error) {
            // A unique-key race or lost INSERT acknowledgement may already have persisted the row.
            // Only a positive authenticated lookup proves success; retain the original error otherwise.
            let winner: StoredRecord | null = null
            if (token) {
                try {
                    winner = await lookupSubmission(adapter, body.model, token)
                } catch {
                    /* Outcome remains uncertain. */
                }
            }
            if (winner) return replay(winner, true, true)
            throw error
        }
        const hooks = await after(
            [
                ['create.after', definition.hooks?.create?.after],
                ['afterEnter', entering?.afterEnter],
            ],
            { ...event, changes: data, record, previous: null },
            logger,
        )
        return {
            ...(await result(body.model, definition, record, hooks)),
            accepted: true as const,
            replayed: false as const,
        }
    }
    async function read(adapter: FeedbackAdapter, actor: Actor, body: Target, logger?: FeedbackLogger) {
        const definition = model(body.model)
        const record = await find(adapter, body)
        const event = { ...context(actor, body.model, 'read', record), previous: null }
        await authorize(definition, event)
        await before([['read.before', definition.hooks?.read?.before]], event)
        const output = await present(definition.fields, record)
        const hooks = await after([['read.after', definition.hooks?.read?.after]], event, logger)
        return { model: body.model, record: output, hooks }
    }
    async function list(
        adapter: FeedbackAdapter,
        actor: Actor,
        body: { model: string } & FeedbackListQuery,
        serial = false,
        logger?: FeedbackLogger,
    ) {
        const definition = model(body.model)
        const policy = definition.access?.list
        const event = { ...context(actor, body.model, 'list', null), previous: null }
        let allowed: unknown = false
        if (policy) {
            try {
                allowed = await policy(isolated(event))
            } catch (error) {
                if (error instanceof APIError) throw error
                allowed = false
            }
        }
        if (allowed === false || allowed === undefined) fail('ACCESS_DENIED', 'Feedback operation denied', 'FORBIDDEN')
        const where = scope(definition, allowed)
        await before([['list.before', definition.hooks?.list?.before]], event)
        const page = await listRecords(adapter, definition, body.model, body, where, maxPage, serial)
        const hooks = await after([['list.after', definition.hooks?.list?.after]], event, logger)
        return { ...page, hooks }
    }
    async function mutate(
        adapter: FeedbackAdapter,
        actor: Actor,
        operation: 'update' | 'transition' | 'delete',
        body: Target & { data?: unknown; state?: string | undefined },
        managed = false,
        logger?: FeedbackLogger,
    ) {
        const definition = model(body.model)
        if (operation === 'transition' && (!body.state || !Object.hasOwn(definition.states, body.state)))
            fail('STATE', 'Unknown feedback state')
        let changes =
            operation === 'update' ? await prepare(definition.fields, body.data, 'update', managed, maxBytes) : {}
        const record = await find(adapter, body)
        if (operation === 'transition' && record.state !== body.state)
            changes = await prepare(definition.fields, {}, 'update', true, maxBytes)
        const event = context(actor, body.model, operation, record, changes, body.state ?? null)
        await authorize(definition, event, managed)
        const where = revision(body, record)
        if (operation === 'transition' && record.state === body.state)
            return result(body.model, definition, record, { status: 'skipped', failed: [] }, false)
        if (operation === 'update' && !Object.keys(changes).length)
            return result(body.model, definition, record, { status: 'skipped', failed: [] }, false)
        if (operation === 'update') await validateModel(definition, { ...record, ...changes })
        const previous = record
        if (operation === 'delete') {
            await before([['delete.before', definition.hooks?.delete?.before]], { ...event, previous })
            const deleted = await adapter.consumeOne<StoredRecord>({ model: tableName(body.model), where })
            if (!deleted) fail('CONFLICT', 'Feedback revision changed; reload before retrying', 'CONFLICT')
            return {
                deleted: true as const,
                hooks: await after(
                    [['delete.after', definition.hooks?.delete?.after]],
                    {
                        ...event,
                        record: null,
                        previous: deleted,
                    },
                    logger,
                ),
            }
        }
        const leaving = definition.states[record.state]?.hooks
        const entering = body.state ? definition.states[body.state]?.hooks : undefined
        const beforeHooks: NamedHook[] =
            operation === 'transition'
                ? [
                      ['transition.before', definition.hooks?.transition?.before],
                      ['beforeLeave', leaving?.beforeLeave],
                      ['beforeEnter', entering?.beforeEnter],
                  ]
                : [['update.before', definition.hooks?.update?.before]]
        await before(beforeHooks, { ...event, previous })
        const saved = await adapter.incrementOne<StoredRecord>({
            model: tableName(body.model),
            where,
            increment: { revision: 1 },
            set: { ...changes, ...(operation === 'transition' ? { state: body.state } : {}), updatedAt: new Date() },
        })
        if (!saved) fail('CONFLICT', 'Feedback revision changed; reload before retrying', 'CONFLICT')
        const afterHooks: AfterNamedHook[] =
            operation === 'transition'
                ? [
                      ['afterLeave', leaving?.afterLeave],
                      ['afterEnter', entering?.afterEnter],
                      ['transition.after', definition.hooks?.transition?.after],
                  ]
                : [['update.after', definition.hooks?.update?.after]]
        const hooks = await after(afterHooks, { ...event, record: saved, previous }, logger)
        return result(body.model, definition, saved, hooks)
    }
    return { create, read, list, mutate, maxBulk }
}
