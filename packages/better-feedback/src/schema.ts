/* oxlint-disable no-await-in-loop -- Field validation/default/transform order is deterministic. */
import type { DBFieldAttribute, DBPrimitive } from '@better-auth/core/db'
import { toKebabCase } from '@better-auth/core/utils/string'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError } from 'better-auth/api'

import type {
    FeedbackField,
    FeedbackFields,
    FeedbackModel,
    FeedbackModelDefaults,
    FeedbackModels,
    FeedbackOperation,
    StoredRecord,
} from './types'

export function fail(
    code: string,
    message: string,
    status:
        | 'BAD_REQUEST'
        | 'NOT_FOUND'
        | 'CONFLICT'
        | 'FORBIDDEN'
        | 'TOO_MANY_REQUESTS'
        | 'INTERNAL_SERVER_ERROR' = 'BAD_REQUEST',
): never {
    throw APIError.from(status, { code: `FEEDBACK_${code}`, message })
}
export const baseFields = {
    userId: { type: 'string', required: false, input: false, index: true },
    state: { type: 'string', input: false, index: true },
    revision: { type: 'number', input: false },
    createdAt: { type: 'date', input: false },
    updatedAt: { type: 'date', input: false },
} satisfies FeedbackFields
export const submissionFields = {
    submissionToken: { type: 'string', required: false, input: false, returned: false, unique: true },
    submissionFingerprint: { type: 'string', required: false, input: false, returned: false },
} satisfies FeedbackFields
const reserved = new Set(
    ['id', ...Object.keys(baseFields), ...Object.getOwnPropertyNames(Object.prototype), 'prototype'].map((key) =>
        key.toLowerCase(),
    ),
)
export const tableName = (model: string) => `feedback_${model}`
export const scalarTypes = new Set(['string', 'number', 'date', 'boolean'])
export const filterOperators = new Set(['eq', 'ne', 'in', 'lt', 'lte', 'gt', 'gte'])
export function recordFields(fields: FeedbackFields): Record<string, FeedbackField> {
    return { id: { type: 'string' }, ...baseFields, ...fields }
}
const normalized = (name: string) => name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').toLowerCase()
function applicationFields(fields: FeedbackFields): Record<string, DBFieldAttribute> {
    const entries: [string, DBFieldAttribute][] = Object.entries(fields).map(([name, field]) => {
        const { transform: rawTransform, ...rest } = field
        const transform: NonNullable<DBFieldAttribute['transform']> | undefined = rawTransform
            ? {
                  ...(rawTransform.input
                      ? {
                            input: (value: DBPrimitive) =>
                                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Better Auth DBFieldAttribute transform expects DBPrimitive while runtime values are validated by prepare().
                                rawTransform.input!(value) as DBPrimitive | Promise<DBPrimitive>,
                        }
                      : {}),
                  ...(rawTransform.output
                      ? {
                            output: (value: DBPrimitive) =>
                                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Better Auth DBFieldAttribute transform expects DBPrimitive at runtime.
                                rawTransform.output!(value) as DBPrimitive | Promise<DBPrimitive>,
                        }
                      : {}),
              }
            : undefined
        if (!['json', 'string[]', 'number[]'].includes(String(field.type))) {
            return [name, { ...rest, ...(transform !== undefined ? { transform } : {}) }]
        }
        // Native adapter decoding otherwise revives ISO-looking JSON/array strings as Dates.
        // Decode at the supported field-transform boundary, preserving the user's transform exactly once.
        const userOutput = rawTransform?.output
        return [
            name,
            {
                ...rest,
                transform: {
                    ...transform,
                    output: async (stored: DBPrimitive): Promise<DBPrimitive> => {
                        const value = userOutput ? await userOutput(stored) : stored
                        if (typeof value !== 'string') {
                            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Preserves DBFieldAttribute output signature for non-string transformed values.
                            return value as DBPrimitive
                        }
                        const decoded: unknown = JSON.parse(value)
                        if (typeof decoded === 'string')
                            throw new Error('Feedback JSON root strings require a native string field')
                        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse result for non-string roots is DBPrimitive.
                        return decoded as DBPrimitive
                    },
                },
            },
        ]
    })
    return Object.fromEntries(entries)
}
export function modelFields(definition: FeedbackModels[string]): Record<string, DBFieldAttribute> {
    return {
        ...(definition.idempotency !== false ? submissionFields : {}),
        ...Object.fromEntries(
            Object.entries(baseFields).map(([key, value]) => [
                key,
                {
                    ...value,
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Keys come from the closed baseFields object above.
                    ...definition.schema?.fields?.[key as keyof typeof baseFields],
                },
            ]),
        ),
    }
}

const operations: readonly FeedbackOperation[] = ['create', 'read', 'update', 'transition', 'delete', 'list']

function isStandardSchema(value: unknown): value is StandardSchemaV1 {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null || !('~standard' in value))
        return false
    const standard: unknown = value['~standard']
    return (
        typeof standard === 'object' &&
        standard !== null &&
        'version' in standard &&
        standard.version === 1 &&
        'validate' in standard &&
        typeof standard.validate === 'function'
    )
}

export type FeedbackModelInput = Omit<FeedbackModel, 'states'> & { states?: FeedbackModel['states'] | undefined }

type DefinedProperties<T> = {
    [K in keyof T as undefined extends T[K] ? ([Exclude<T[K], undefined>] extends [never] ? never : K) : K]: Exclude<
        T[K],
        undefined
    >
}

type MergeCleanObjects<A, B> = Omit<DefinedProperties<A>, keyof DefinedProperties<B>> & DefinedProperties<B>

type MergeModelStates<Model, Defaults> = 'states' extends keyof Model
    ? [Exclude<Model['states'], undefined>] extends [never]
        ? [NonNullable<Defaults>] extends [never]
            ? FeedbackModel['states']
            : 'states' extends keyof NonNullable<Defaults>
              ? [Exclude<NonNullable<Defaults>['states'], undefined>] extends [never]
                  ? FeedbackModel['states']
                  : Exclude<NonNullable<Defaults>['states'], undefined>
              : FeedbackModel['states']
        : Exclude<Model['states'], undefined>
    : [NonNullable<Defaults>] extends [never]
      ? FeedbackModel['states']
      : 'states' extends keyof NonNullable<Defaults>
        ? [Exclude<NonNullable<Defaults>['states'], undefined>] extends [never]
            ? FeedbackModel['states']
            : Exclude<NonNullable<Defaults>['states'], undefined>
        : FeedbackModel['states']

type MergeModelIdempotency<Model, Defaults> = 'idempotency' extends keyof Model
    ? [Exclude<Model['idempotency'], undefined>] extends [never]
        ? [NonNullable<Defaults>] extends [never]
            ? undefined
            : 'idempotency' extends keyof NonNullable<Defaults>
              ? NonNullable<Defaults>['idempotency']
              : undefined
        : Exclude<Model['idempotency'], undefined>
    : [NonNullable<Defaults>] extends [never]
      ? undefined
      : 'idempotency' extends keyof NonNullable<Defaults>
        ? NonNullable<Defaults>['idempotency']
        : undefined

type MergeModelList<Model, Defaults> = 'list' extends keyof Model
    ? [Exclude<Model['list'], undefined>] extends [never]
        ? [NonNullable<Defaults>] extends [never]
            ? undefined
            : 'list' extends keyof NonNullable<Defaults>
              ? Exclude<NonNullable<Defaults>['list'], undefined> extends object
                  ? DefinedProperties<Exclude<NonNullable<Defaults>['list'], undefined>>
                  : undefined
              : undefined
        : [NonNullable<Defaults>] extends [never]
          ? Exclude<Model['list'], undefined> extends object
              ? DefinedProperties<Exclude<Model['list'], undefined>>
              : undefined
          : 'list' extends keyof NonNullable<Defaults>
            ? [Exclude<NonNullable<Defaults>['list'], undefined>] extends [never]
                ? Exclude<Model['list'], undefined> extends object
                    ? DefinedProperties<Exclude<Model['list'], undefined>>
                    : undefined
                : Exclude<NonNullable<Defaults>['list'], undefined> extends object
                  ? Exclude<Model['list'], undefined> extends object
                      ? MergeCleanObjects<
                            Exclude<NonNullable<Defaults>['list'], undefined>,
                            Exclude<Model['list'], undefined>
                        >
                      : undefined
                  : undefined
            : Exclude<Model['list'], undefined> extends object
              ? DefinedProperties<Exclude<Model['list'], undefined>>
              : undefined
    : [NonNullable<Defaults>] extends [never]
      ? undefined
      : 'list' extends keyof NonNullable<Defaults>
        ? Exclude<NonNullable<Defaults>['list'], undefined> extends object
            ? DefinedProperties<Exclude<NonNullable<Defaults>['list'], undefined>>
            : undefined
        : undefined

type MergedFeedbackModel<Model extends FeedbackModelInput, Defaults extends FeedbackModelDefaults | undefined> = Omit<
    Model,
    'states' | 'idempotency' | 'list' | 'schema' | 'rateLimitScope' | 'access' | 'hooks'
> & {
    states: MergeModelStates<Model, Defaults>
    schema?: FeedbackModel['schema'] | undefined
    rateLimitScope?: FeedbackModel['rateLimitScope'] | undefined
    access?: FeedbackModel['access'] | undefined
    hooks?: FeedbackModel['hooks'] | undefined
} & ([MergeModelIdempotency<Model, Defaults>] extends [never]
        ? { idempotency?: FeedbackModel['idempotency'] | undefined }
        : undefined extends MergeModelIdempotency<Model, Defaults>
          ? { idempotency?: FeedbackModel['idempotency'] | undefined }
          : { idempotency: MergeModelIdempotency<Model, Defaults> }) &
    ([MergeModelList<Model, Defaults>] extends [never]
        ? { list?: FeedbackModel['list'] | undefined }
        : undefined extends MergeModelList<Model, Defaults>
          ? { list?: Exclude<MergeModelList<Model, Defaults>, undefined> | undefined }
          : { list: MergeModelList<Model, Defaults> })

const cleanList = (value: FeedbackModel['list']): FeedbackModel['list'] =>
    value
        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Filtered entries belong to FeedbackModel['list'].
          (Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as FeedbackModel['list'])
        : undefined

export function mergeModelDefaults<
    const D extends FeedbackModelDefaults | undefined,
    const M extends Record<string, FeedbackModelInput>,
>(defaults: D, models: M): { [K in keyof M]: MergedFeedbackModel<M[K], D> } {
    if (defaults !== undefined) {
        if (!object(defaults)) throw new Error('Unsupported feedback defaults configuration')
        if (defaults.schema !== undefined) {
            if (!object(defaults.schema)) throw new Error('Unsupported feedback defaults.schema configuration')
            if ('modelName' in defaults.schema && defaults.schema.modelName !== undefined)
                throw new Error('Feedback defaults.schema cannot specify modelName')
            if (Object.keys(defaults.schema).some((key) => key !== 'fields' && key !== 'modelName'))
                throw new Error('Unsupported feedback defaults.schema configuration')
        }
        if (defaults.states !== undefined && !object(defaults.states))
            throw new Error('Unsupported feedback defaults.states configuration')
        if (defaults.list !== undefined && !object(defaults.list))
            throw new Error('Unsupported feedback defaults.list configuration')
        if (defaults.access !== undefined && !object(defaults.access))
            throw new Error('Unsupported feedback defaults.access configuration')
        if (defaults.hooks !== undefined && !object(defaults.hooks))
            throw new Error('Unsupported feedback defaults.hooks configuration')
        if (defaults.rateLimitScope !== undefined && typeof defaults.rateLimitScope !== 'function')
            throw new Error('Unsupported feedback defaults.rateLimitScope configuration')
    }
    if (!object(models)) throw new Error('Feedback models must be an object')
    const merged: FeedbackModels = {}
    for (const [name, model] of Object.entries(models)) {
        if (!object(model)) throw new Error(`Unsupported feedback model configuration: ${name}`)
        if (model.schema !== undefined && !object(model.schema))
            throw new Error(`Unsupported feedback schema configuration: ${name}`)
        if (model.list !== undefined && !object(model.list))
            throw new Error(`Unsupported feedback list configuration: ${name}`)
        const states =
            model.states !== undefined
                ? model.states
                : defaults?.states !== undefined && object(defaults.states)
                  ? { ...defaults.states }
                  : defaults?.states
        const idempotency = model.idempotency !== undefined ? model.idempotency : defaults?.idempotency
        const rateLimitScope = model.rateLimitScope !== undefined ? model.rateLimitScope : defaults?.rateLimitScope
        let schema = model.schema
        if (defaults?.schema !== undefined) {
            const schemaFields =
                defaults.schema.fields || model.schema?.fields
                    ? { ...defaults.schema.fields, ...model.schema?.fields }
                    : undefined
            schema = {
                ...(model.schema?.modelName !== undefined ? { modelName: model.schema.modelName } : {}),
                ...(schemaFields !== undefined ? { fields: schemaFields } : {}),
            }
        }
        const list =
            defaults?.list !== undefined
                ? model.list !== undefined
                    ? { ...cleanList(defaults.list), ...cleanList(model.list) }
                    : cleanList(defaults.list)
                : model.list !== undefined
                  ? cleanList(model.list)
                  : undefined
        const access =
            defaults?.access !== undefined
                ? model.access !== undefined
                    ? { ...defaults.access, ...model.access }
                    : { ...defaults.access }
                : model.access
        let hooks = model.hooks
        if (defaults?.hooks !== undefined) {
            const mergedHooks: NonNullable<FeedbackModel['hooks']> = {}
            for (const op of operations) {
                const defaultOp = defaults.hooks[op]
                const modelOp = model.hooks?.[op]
                if (!defaultOp && !modelOp) continue
                const beforeHook = modelOp?.before ?? defaultOp?.before
                const afterHook = modelOp?.after ?? defaultOp?.after
                mergedHooks[op] = {
                    ...(beforeHook !== undefined ? { before: beforeHook } : {}),
                    ...(afterHook !== undefined ? { after: afterHook } : {}),
                }
            }
            hooks = mergedHooks
        }
        merged[name] = {
            ...model,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Missing states are rejected cleanly in buildSchema.
            states: states as FeedbackModel['states'],
            ...(schema !== undefined ? { schema } : {}),
            ...(list !== undefined ? { list } : {}),
            ...(idempotency !== undefined ? { idempotency } : {}),
            ...(rateLimitScope !== undefined ? { rateLimitScope } : {}),
            ...(access !== undefined ? { access } : {}),
            ...(hooks !== undefined ? { hooks } : {}),
        }
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every model entry is populated with merged defaults above.
    return merged as unknown as { [K in keyof M]: MergedFeedbackModel<M[K], D> }
}

export function buildSchema(models: FeedbackModels) {
    const schema: NonNullable<BetterAuthPlugin['schema']> = {}
    const tables = new Set(['user', 'session', 'account', 'verification'])
    const namespaces = new Set([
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
        'prototype',
        'to-string',
        'value-of',
        'to-locale-string',
        'has-own-property',
        'is-prototype-of',
        'property-is-enumerable',
    ])
    if (!Object.keys(models).length) throw new Error('Feedback requires at least one model')
    for (const [model, definition] of Object.entries(models)) {
        // Require canonical segments so runtime kebab-case and inferred camelCase stay bijective.
        const namespace = model.replaceAll('_', '-')
        const camel = model.replace(/_([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())
        if (
            !/^[a-z][a-z0-9]*(?:_[a-z][a-z0-9]*)*$/u.test(model) ||
            model.length > 40 ||
            reserved.has(model) ||
            namespaces.has(namespace) ||
            toKebabCase(camel) !== namespace
        )
            throw new Error(`Unsafe feedback model: ${model}`)
        namespaces.add(namespace)
        if (!definition.states || !object(definition.states))
            throw new Error(`Feedback ${model} requires at least one state`)
        const states = Object.entries(definition.states)
        if (!states.length) throw new Error(`Feedback ${model} requires at least one state`)
        if (states.filter(([, value]) => value.default === true).length !== 1)
            throw new Error(`Feedback ${model} requires exactly one default state`)
        for (const [key] of states) validateStateKey(key)
        if (definition.validate !== undefined && !isStandardSchema(definition.validate))
            throw new Error(`Unsupported feedback validate configuration: ${model}`)
        const modelName = definition.schema?.modelName ?? tableName(model)
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/u.test(modelName) || tables.has(normalized(modelName)))
            throw new Error(`Unsafe or colliding feedback table: ${modelName}`)
        tables.add(normalized(modelName))
        for (const [key, override] of Object.entries(definition.schema?.fields ?? {})) {
            if (override === undefined) continue
            if (
                !Object.hasOwn(baseFields, key) ||
                Object.keys(override).some(
                    (attr) => attr !== 'fieldName' && !(key === 'userId' && attr === 'references'),
                )
            )
                throw new Error(`Unsupported feedback base field override: ${key}`)
        }
        const reference = definition.schema?.fields?.userId?.references
        if (
            reference &&
            (reference.model !== 'user' ||
                reference.field !== 'id' ||
                !['set null', 'cascade', 'restrict', 'no action'].includes(reference.onDelete ?? 'cascade'))
        )
            throw new Error('Feedback userId must reference user.id with a supported deletion action')
        const core = modelFields(definition)
        const columns = Object.values(core).map((field) => field.fieldName)
        if (columns.some((column) => column !== undefined && !/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/u.test(column)))
            throw new Error('Unsafe feedback base field mapping')
        const coreColumns = ['id', ...Object.entries(core).map(([key, field]) => field.fieldName ?? key)]
        if (new Set(coreColumns.map(normalized)).size !== coreColumns.length)
            throw new Error('Colliding feedback base field mappings')
        const physical = new Set([...reserved, ...coreColumns.map((column) => column.toLowerCase())])
        const logical = new Set([...reserved, ...Object.keys(core).map((key) => key.toLowerCase())])
        const generatedColumns = new Set(coreColumns.map(normalized))
        for (const [key, field] of Object.entries(definition.fields)) {
            const column = field.fieldName ?? key
            if (
                !/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/u.test(key) ||
                logical.has(key.toLowerCase()) ||
                !/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/u.test(column) ||
                physical.has(column.toLowerCase()) ||
                generatedColumns.has(normalized(column))
            )
                throw new Error(`Unsafe or colliding feedback field: ${key}`)
            physical.add(column.toLowerCase())
            logical.add(key.toLowerCase())
            generatedColumns.add(normalized(column))
            if (
                field.bigint ||
                !(Array.isArray(field.type)
                    ? field.type.length > 0 && field.type.every((value) => typeof value === 'string')
                    : ['string', 'number', 'boolean', 'date', 'json', 'string[]', 'number[]'].includes(field.type))
            )
                throw new Error(`Unsupported feedback storage mapping: ${key}`)
            if (field.validate && field.validator?.input)
                throw new Error(`Conflicting feedback input validators: ${key}`)
            if (field.resolve !== undefined && typeof field.resolve !== 'function')
                throw new Error(`Unsupported feedback resolve configuration: ${key}`)
            if (field.resolve !== undefined && field.input !== false)
                throw new Error(`Feedback resolve requires input: false on field: ${key}`)
            if (
                field.input === false &&
                field.required !== false &&
                field.defaultValue === undefined &&
                field.resolve === undefined
            )
                throw new Error(`Required managed feedback field needs a default or resolve: ${key}`)
        }
        schema[tableName(model)] = { modelName, fields: { ...core, ...applicationFields(definition.fields) } }
        if (
            definition.idempotency !== undefined &&
            definition.idempotency !== false &&
            (!object(definition.idempotency) ||
                Object.keys(definition.idempotency).some((key) => !['replay', 'anonymousScope'].includes(key)) ||
                Object.values(definition.idempotency).some((value) => typeof value !== 'function'))
        )
            throw new Error('Unsupported feedback idempotency configuration')
        if (definition.rateLimitScope !== undefined && typeof definition.rateLimitScope !== 'function')
            throw new Error(`Unsupported feedback rateLimitScope configuration: ${model}`)
    }
    return schema
}

export function validateStateKey(key: string): string {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(key) || reserved.has(key.toLowerCase()))
        throw new Error(`Unsafe feedback state: ${key}`)
    return key
}

export function object(value: unknown): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    )
}

const maxJsonDepth = 20
const maxJsonNodes = 10_000
const forbiddenJsonKeys = new Set(['__proto__', 'prototype', 'constructor'])
function normalizeJsonValue(
    value: unknown,
    seen = new Set<object>(),
    depth = 0,
    budget = { count: 0 },
): { ok: true; value: unknown } | { ok: false } {
    if (depth > maxJsonDepth || ++budget.count > maxJsonNodes) return { ok: false }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return { ok: true, value }
    if (typeof value === 'number') return Number.isFinite(value) ? { ok: true, value } : { ok: false }
    if (typeof value !== 'object' || seen.has(value)) return { ok: false }
    seen.add(value)
    if (Array.isArray(value)) {
        if (Reflect.ownKeys(value).length !== value.length + 1) {
            seen.delete(value)
            return { ok: false }
        }
        const out: unknown[] = []
        for (let index = 0; index < value.length; index++) {
            const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                seen.delete(value)
                return { ok: false }
            }
            const child = normalizeJsonValue(descriptor.value, seen, depth + 1, budget)
            if (!child.ok) {
                seen.delete(value)
                return { ok: false }
            }
            out.push(child.value)
        }
        seen.delete(value)
        return { ok: true, value: out }
    }
    if (object(value)) {
        const out: Record<string, unknown> = {}
        for (const key of Reflect.ownKeys(value)) {
            if (typeof key !== 'string' || forbiddenJsonKeys.has(key)) {
                seen.delete(value)
                return { ok: false }
            }
            const descriptor = Object.getOwnPropertyDescriptor(value, key)
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                seen.delete(value)
                return { ok: false }
            }
            if (descriptor.value === undefined) {
                if (++budget.count > maxJsonNodes) {
                    seen.delete(value)
                    return { ok: false }
                }
                continue
            }
            const child = normalizeJsonValue(descriptor.value, seen, depth + 1, budget)
            if (!child.ok) {
                seen.delete(value)
                return { ok: false }
            }
            out[key] = child.value
        }
        seen.delete(value)
        return { ok: true, value: out }
    }
    seen.delete(value)
    return { ok: false }
}

export function normalizeFieldValue(field: Pick<FeedbackField, 'type' | 'transform'>, value: unknown): unknown {
    let next = field.type === 'date' && typeof value === 'string' ? new Date(value) : value
    if (field.type === 'json' && next !== null && next !== undefined && !field.transform?.input) {
        if (!Array.isArray(next) && !object(next))
            fail('FIELDS', 'Feedback value is incompatible with its native storage type')
        const result = normalizeJsonValue(next)
        if (!result.ok) fail('FIELDS', 'Feedback value is incompatible with its native storage type')
        next = result.value
    }
    return next
}

export function storageValue(field: Pick<FeedbackField, 'type' | 'required'>, value: unknown): boolean {
    if (value === undefined || value === null) return field.required === false
    if (Array.isArray(field.type)) return typeof value === 'string' && field.type.includes(value)
    switch (field.type) {
        case 'string':
            return typeof value === 'string'
        case 'number':
            return typeof value === 'number' && Number.isFinite(value)
        case 'boolean':
            return typeof value === 'boolean'
        case 'date':
            return value instanceof Date && Number.isFinite(value.getTime())
        case 'string[]':
            return Array.isArray(value) && Array.from(value).every((item) => typeof item === 'string')
        case 'number[]':
            return (
                Array.isArray(value) &&
                Array.from(value).every((item) => typeof item === 'number' && Number.isFinite(item))
            )
        case 'json':
            return (Array.isArray(value) || object(value)) && normalizeJsonValue(value).ok
        default:
            return false
    }
}

export function checkSize(value: unknown, maxBytes: number) {
    try {
        if (new TextEncoder().encode(JSON.stringify(value)).length <= maxBytes) return
    } catch {
        /* Non-serializable submissions are rejected before application code runs. */
    }
    fail('SIZE', 'Feedback submission is not serializable or exceeds the size limit')
}

export async function validateOmittedFields(fields: FeedbackFields, keys: readonly string[]) {
    for (const key of keys) {
        const field = fields[key]
        if (!field) continue
        const inputValidator = field.validate ?? field.validator?.input
        let value: unknown = undefined
        if (inputValidator) {
            try {
                const validated = await inputValidator['~standard'].validate(undefined)
                if (validated.issues) fail('VALIDATION', 'Feedback field validation failed')
                value = validated.value
            } catch {
                fail('VALIDATION', 'Feedback field validation failed')
            }
        }
        value = normalizeFieldValue(field, value)
        if (!(field.transform?.input && value !== null && value !== undefined) && !storageValue(field, value))
            fail('FIELDS', 'Feedback value is incompatible with its native storage type')
    }
}

export async function prepare(
    fields: FeedbackFields,
    input: unknown,
    mode: 'create' | 'update',
    managed: boolean,
    maxBytes: number,
    defaults?: { keys: string[]; replay?: boolean; deferredValidationKeys?: string[] },
) {
    if (!object(input) || Reflect.ownKeys(input).length !== Object.keys(input).length)
        fail('FIELDS', 'Expected feedback fields')
    checkSize(input, maxBytes)
    for (const key of Object.keys(input))
        if (!Object.hasOwn(fields, key) || (!managed && fields[key]!.input === false))
            fail('FIELDS', 'Unknown or managed feedback field')
    const result: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(fields)) {
        if (mode === 'update' && !Object.hasOwn(input, key) && !field.onUpdate) continue
        let value = input[key]
        if (mode === 'create' && field.resolve !== undefined && value === undefined) continue
        // Native defaults/onUpdate are materialized once so policies see the exact proposed values.
        // Passing them explicitly prevents the adapter from running their factories a second time.
        let generated = false
        if (
            (value === undefined || (value === null && field.required !== false)) &&
            mode === 'create' &&
            field.defaultValue !== undefined
        ) {
            defaults?.keys.push(key)
            if (defaults?.replay) continue
            value = typeof field.defaultValue === 'function' ? field.defaultValue() : field.defaultValue
            generated = true
        } else if (value === undefined && mode === 'update' && field.onUpdate) {
            value = field.onUpdate()
            generated = true
        }
        const inputValidator = field.validate ?? field.validator?.input
        // Defer optional-on-replay input validators (e.g. z.default factories) unless the key mismatches below.
        if (
            defaults?.replay &&
            defaults.deferredValidationKeys &&
            mode === 'create' &&
            value === undefined &&
            inputValidator &&
            !(value == null && field.required === false)
        ) {
            defaults.deferredValidationKeys.push(key)
            continue
        }
        if (!generated && inputValidator && !(value == null && field.required === false)) {
            try {
                const validated = await inputValidator['~standard'].validate(value)
                if (validated.issues) fail('VALIDATION', 'Feedback field validation failed')
                value = validated.value
            } catch {
                fail('VALIDATION', 'Feedback field validation failed')
            }
        }
        value = normalizeFieldValue(field, value)
        if (
            (!(field.transform?.input && value !== null && value !== undefined) && !storageValue(field, value)) ||
            (generated && value === undefined)
        )
            fail('FIELDS', 'Feedback value is incompatible with its native storage type')
        if (value !== undefined) result[key] = value
    }
    checkSize(result, maxBytes)
    return result
}

export async function present(fields: FeedbackFields, row: StoredRecord) {
    const output: Record<string, unknown> = {
        id: row.id,
        userId: row.userId,
        state: row.state,
        revision: row.revision,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    }
    for (const [key, field] of Object.entries(fields)) {
        if (field.returned === false) continue
        let value = row[key]
        if (field.validator?.output) {
            try {
                const validated = await field.validator.output['~standard'].validate(value)
                if (validated.issues)
                    fail('OUTPUT', 'Stored feedback field failed output validation', 'INTERNAL_SERVER_ERROR')
                value = validated.value
            } catch {
                fail('OUTPUT', 'Stored feedback field failed output validation', 'INTERNAL_SERVER_ERROR')
            }
        }
        output[key] = value
    }
    return output
}
