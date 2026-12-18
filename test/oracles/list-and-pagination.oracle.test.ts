/*
This oracle owns UTF-8/serial ordering (`compareUtf8`, `compareId`), allowlist configuration validation
(`validateList`), and scope-enforced filter/search/sort/cursor pagination (`listRecords`) in
`packages/better-feedback/src/list.ts`.

```ts
validateList(definition)
const page1 = await listRecords(adapter, definition, model, query, policyScope, maxPage, serial)
const page2 = await listRecords(adapter, definition, model, { ...query, cursor: page1.nextCursor ?? undefined }, policyScope, maxPage, serial)
```

Why naive array slicing or unverified cursors break here: user filters must combine via `AND` after declarative
`policyScope` predicates in the database before pagination or counting, non-ASCII keys above `0xd7ff` must follow
UTF-8 byte order rather than UTF-16 code units, tie groups across identical sort keys require deterministic ID
tie-breaking across page boundaries, and cursors must bind strictly to model, `where`, and sort order.

The laws.
1. `list/utf8-and-id-ordering`: `compareUtf8` matches exact UTF-8 byte lexicographic order across ASCII, BMP,
   surrogates, and PUA code points (`\ud83d\ude00` > `\ue000`) for arbitrary strings and shared prefixes;
   `compareId` compares numerically when `serial = true` and via `compareUtf8` when `serial = false`.
2. `list/allowlist-validation`: `validateList` permits distinct visible untransformed scalar allowlists up to 20
   fields per section (allowing booleans and nullable fields in `filters`, excluding nullable/boolean fields from
   `orderBy`, and restricting `search` to strings) and rejects invalid, duplicated, oversized, hidden, transformed,
   output-validated, or non-scalar configurations.
3. `list/query-scope-cursor-and-pagination`: `listRecords` enforces `limit` bounds, allowlists, operator/value
   validity, wildcard-free search terms, bound base64url cursors, DB-level `policyScope` preservation on every
   adapter query, deterministic multi-page keyset traversal without duplicates or omissions across heavy tie groups
   (including `tailGroup` and `tailFallback` tie recovery), and optional filtered total `count`.

How the oracle knows.
Pure independent UTF-8 comparators, allowlist validators, and in-memory record filter/sort/cursor reference models
compute expected outcomes and full traversal slices over a local adapter recording every `findMany`/`count` call.

Limits.
HTTP/service endpoint parsing of list payloads and end-to-end Better Auth adapter round-trips are covered in
`service-transitions.oracle.test.ts` and `plugin-endpoints.oracle.test.ts`.
*/
import type { DBAdapter, Where } from '@better-auth/core/db/adapter'
import { oracleProperty } from '@tanstack/oracles'

import type {
    FeedbackField,
    FeedbackListQuery,
    FeedbackModel,
    StoredRecord,
} from '../../packages/better-feedback/src/types'
import {
    errorClass,
    fc,
    outcome,
    replaceAt,
    SEEDS,
    serializeValue,
    settled,
    toOutcome,
    traceCheck,
    weighted,
    type Arbitrary,
    type Entry,
    type Observe,
} from './support'

type ListModule = typeof import('../../packages/better-feedback/src/list')

const utf8Encoder = new TextEncoder()

async function loadListModule(observe: Observe): Promise<ListModule | undefined> {
    try {
        return await import('../../packages/better-feedback/src/list')
    } catch (error) {
        observe('module load', { threw: errorClass(error) })
        return undefined
    }
}

function refCompareUtf8(a: string, b: string): number {
    const left = utf8Encoder.encode(a)
    const right = utf8Encoder.encode(b)
    const len = Math.min(left.length, right.length)
    for (let index = 0; index < len; index += 1) {
        if (left[index] !== right[index]) return left[index]! - right[index]!
    }
    return left.length - right.length
}

function refCompareId(a: string, b: string, serial: boolean): number {
    return serial ? Number(a) - Number(b) : refCompareUtf8(a, b)
}

interface CompareHistory {
    readonly kind: 'generated' | 'edge-surrogates' | 'serial-ids'
    readonly pairs: readonly (readonly [string, string])[]
}

const compareSampleArb = oneofCompareString()

function oneofCompareString(): Arbitrary<string> {
    return weighted(
        [2, fc.constant('')],
        [3, fc.string({ minLength: 1, maxLength: 6 })],
        [
            4,
            fc.constantFrom(
                'a',
                'ab',
                '2',
                '10',
                '100',
                '日本語',
                '\ud7ff',
                'a\ud7ff',
                'a\ud800',
                '\ud83d\ude00',
                '\ud83d\ude00a',
                '\ud83d\ude01',
                '\ud800\udc00',
                '\ud800\ue000',
                'x\ud83d\ude00',
                'x\ud83d\ude01',
                'x\ue000',
                '\ue000',
                '\uffff',
            ),
        ],
    )
}

const compareHistoryArb: Arbitrary<CompareHistory> = fc.record({
    kind: fc.constantFrom<'generated' | 'edge-surrogates' | 'serial-ids'>('generated', 'edge-surrogates', 'serial-ids'),
    pairs: fc.array(fc.tuple(compareSampleArb, compareSampleArb), { minLength: 2, maxLength: 10 }),
})

function buildOrderingModel(history: CompareHistory): Entry[] {
    const rows: unknown[] = []
    for (const [left, right] of history.pairs) {
        const utf8Sign = Math.sign(refCompareUtf8(left, right))
        const reverseSign = Math.sign(refCompareUtf8(right, left))
        const serialCmp = refCompareId(left, right, true)
        const nonSerialSign = Math.sign(refCompareId(left, right, false))
        rows.push({
            left,
            right,
            utf8Sign,
            reverseSign,
            antisymmetric: utf8Sign === -reverseSign || (utf8Sign === 0 && reverseSign === 0),
            serialValue: serializeValue(serialCmp),
            nonSerialSign,
        })
    }
    return [['pairs', rows]]
}

const baseStateMap: FeedbackModel['states'] = {
    open: { default: true },
    closed: {},
}

const baseFieldNames = new Set(['id', 'userId', 'state', 'revision', 'createdAt', 'updatedAt'])
const refScalarTypes = new Set(['string', 'number', 'date', 'boolean'])

type AllowlistScenario =
    | 'valid-allowlists'
    | 'boundary-20-and-21'
    | 'duplicate-names'
    | 'bad-scalar-fields'
    | 'order-by-restrictions'
    | 'search-restrictions'

interface AllowlistHistory {
    readonly scenario: AllowlistScenario
    readonly extraStrings: readonly string[]
}

const allowlistScenarios: readonly AllowlistScenario[] = [
    'valid-allowlists',
    'boundary-20-and-21',
    'duplicate-names',
    'bad-scalar-fields',
    'order-by-restrictions',
    'search-restrictions',
]

function makeAllowlistFields(): FeedbackModel['fields'] {
    const fields: FeedbackModel['fields'] = {
        category: {
            type: 'string',
            validator: {
                input: {
                    '~standard': { version: 1, vendor: 'test', validate: (v: unknown) => ({ value: String(v) }) },
                },
            },
        },
        optionalNote: { type: 'string', required: false },
        score: { type: 'number' },
        urgent: { type: 'boolean' },
        dueAt: { type: 'date' },
        secret: { type: 'string', returned: false },
        transformed: { type: 'string', transform: { input: (v: unknown) => String(v) } },
        outValidated: {
            type: 'string',
            validator: {
                output: {
                    '~standard': { version: 1, vendor: 'test', validate: (v: unknown) => ({ value: String(v) }) },
                },
            },
        },
        tags: { type: 'string[]' },
        meta: { type: 'json' },
        tier: { type: ['free', 'pro'] },
    }
    for (let index = 0; index < 21; index += 1) {
        fields[`extra${index}`] = { type: 'string' }
    }
    return fields
}

function lookupScalarField(fields: FeedbackModel['fields'], name: string): FeedbackField {
    const core: Record<string, FeedbackField> = {
        id: { type: 'string' },
        userId: { type: 'string', required: false, input: false },
        state: { type: 'string', input: false },
        revision: { type: 'number', input: false },
        createdAt: { type: 'date', input: false },
        updatedAt: { type: 'date', input: false },
        ...fields,
    }
    const field = Object.hasOwn(core, name) ? core[name] : undefined
    if (
        !field ||
        field.returned === false ||
        field.transform ||
        field.validator?.output ||
        !refScalarTypes.has(String(field.type))
    ) {
        throw Object.assign(new Error('Feedback list queries require visible, untransformed scalar fields'), {
            statusCode: 400,
            code: 'FEEDBACK_QUERY',
        })
    }
    return field
}

function refValidateAllowlist(definition: FeedbackModel): 'ok' | Record<string, unknown> {
    for (const kind of ['filters', 'orderBy', 'search'] as const) {
        const names = definition.list?.[kind] ?? []
        if (names.length > 20 || new Set(names).size !== names.length) {
            return { threw: 'Error', message: 'Invalid feedback list field allowlist' }
        }
        for (const name of names) {
            try {
                const field = lookupScalarField(definition.fields, name)
                if (kind === 'orderBy' && (field.required === false || field.type === 'boolean')) {
                    return {
                        threw: 'Error',
                        message: 'Feedback ordering requires non-null string, number or date fields',
                    }
                }
                if (kind === 'search' && field.type !== 'string') {
                    return { threw: 'Error', message: 'Feedback search requires string fields' }
                }
            } catch {
                return {
                    threw: 'APIError',
                    statusCode: 400,
                    code: 'FEEDBACK_QUERY',
                    message: 'Feedback list queries require visible, untransformed scalar fields',
                }
            }
        }
    }
    return 'ok'
}

function runValidateCase(listMod: ListModule, definition: FeedbackModel): unknown {
    const res = outcome(() => listMod.validateList(definition))
    return 'returned' in res ? 'ok' : res
}

function buildAllowlistModel(history: AllowlistHistory): Entry[] {
    const fields = makeAllowlistFields()
    const makeDef = (list: FeedbackModel['list']): FeedbackModel => ({
        states: baseStateMap,
        fields,
        ...(list ? { list } : {}),
    })
    const expectedCases: readonly [string, FeedbackModel][] = (() => {
        switch (history.scenario) {
            case 'valid-allowlists':
                return [
                    ['omitted', makeDef(undefined)],
                    [
                        'mixedValid',
                        makeDef({
                            filters: [
                                'id',
                                'userId',
                                'state',
                                'revision',
                                'createdAt',
                                'category',
                                'optionalNote',
                                'score',
                                'urgent',
                                'dueAt',
                            ],
                            orderBy: [
                                'id',
                                'state',
                                'revision',
                                'createdAt',
                                'updatedAt',
                                'category',
                                'score',
                                'dueAt',
                            ],
                            search: ['id', 'userId', 'state', 'category', 'optionalNote'],
                            count: true,
                        }),
                    ],
                ]
            case 'boundary-20-and-21': {
                const twenty = Array.from({ length: 20 }, (_, idx) => `extra${idx}`)
                const twentyOne = Array.from({ length: 21 }, (_, idx) => `extra${idx}`)
                return [
                    ['filters20', makeDef({ filters: twenty })],
                    ['filters21', makeDef({ filters: twentyOne })],
                    ['orderBy20', makeDef({ orderBy: twenty })],
                    ['orderBy21', makeDef({ orderBy: twentyOne })],
                    ['search20', makeDef({ search: twenty })],
                    ['search21', makeDef({ search: twentyOne })],
                ]
            }
            case 'duplicate-names':
                return [
                    ['dupFilters', makeDef({ filters: ['state', 'state'] })],
                    ['dupOrderBy', makeDef({ orderBy: ['score', 'score'] })],
                    ['dupSearch', makeDef({ search: ['category', 'category'] })],
                ]
            case 'bad-scalar-fields':
                return [
                    ['unknown', makeDef({ filters: ['missing'] })],
                    ['protoKey', makeDef({ filters: ['toString'] })],
                    ['hidden', makeDef({ filters: ['secret'] })],
                    ['transformed', makeDef({ filters: ['transformed'] })],
                    ['outValidated', makeDef({ filters: ['outValidated'] })],
                    ['stringArray', makeDef({ filters: ['tags'] })],
                    ['json', makeDef({ filters: ['meta'] })],
                    ['enumArray', makeDef({ filters: ['tier'] })],
                    ['unknownOrderBy', makeDef({ orderBy: ['missing'] })],
                    ['hiddenSearch', makeDef({ search: ['secret'] })],
                ]
            case 'order-by-restrictions':
                return [
                    ['nullableBase', makeDef({ orderBy: ['userId'] })],
                    ['nullableCustom', makeDef({ orderBy: ['optionalNote'] })],
                    ['booleanField', makeDef({ orderBy: ['urgent'] })],
                    ['validNumericDate', makeDef({ orderBy: ['revision', 'dueAt', 'score'] })],
                ]
            case 'search-restrictions':
                return [
                    ['numberField', makeDef({ search: ['score'] })],
                    ['dateField', makeDef({ search: ['createdAt'] })],
                    ['booleanField', makeDef({ search: ['urgent'] })],
                    ['validNullableString', makeDef({ search: ['optionalNote'] })],
                ]
            default:
                throw new Error(`Unhandled allowlist scenario: ${String(history.scenario)}`)
        }
    })()

    return expectedCases.map(([label, def]) => [label, refValidateAllowlist(def)])
}

function allowlistOutcome(res: unknown): unknown {
    return res
}

function getAllowlistDefs(history: AllowlistHistory): readonly [string, FeedbackModel][] {
    const fields = makeAllowlistFields()
    const makeDef = (list: FeedbackModel['list']): FeedbackModel => ({
        states: baseStateMap,
        fields,
        ...(list ? { list } : {}),
    })
    switch (history.scenario) {
        case 'valid-allowlists':
            return [
                ['omitted', makeDef(undefined)],
                [
                    'mixedValid',
                    makeDef({
                        filters: [
                            'id',
                            'userId',
                            'state',
                            'revision',
                            'createdAt',
                            'category',
                            'optionalNote',
                            'score',
                            'urgent',
                            'dueAt',
                        ],
                        orderBy: ['id', 'state', 'revision', 'createdAt', 'updatedAt', 'category', 'score', 'dueAt'],
                        search: ['id', 'userId', 'state', 'category', 'optionalNote'],
                        count: true,
                    }),
                ],
            ]
        case 'boundary-20-and-21': {
            const twenty = Array.from({ length: 20 }, (_, idx) => `extra${idx}`)
            const twentyOne = Array.from({ length: 21 }, (_, idx) => `extra${idx}`)
            return [
                ['filters20', makeDef({ filters: twenty })],
                ['filters21', makeDef({ filters: twentyOne })],
                ['orderBy20', makeDef({ orderBy: twenty })],
                ['orderBy21', makeDef({ orderBy: twentyOne })],
                ['search20', makeDef({ search: twenty })],
                ['search21', makeDef({ search: twentyOne })],
            ]
        }
        case 'duplicate-names':
            return [
                ['dupFilters', makeDef({ filters: ['state', 'state'] })],
                ['dupOrderBy', makeDef({ orderBy: ['score', 'score'] })],
                ['dupSearch', makeDef({ search: ['category', 'category'] })],
            ]
        case 'bad-scalar-fields':
            return [
                ['unknown', makeDef({ filters: ['missing'] })],
                ['protoKey', makeDef({ filters: ['toString'] })],
                ['hidden', makeDef({ filters: ['secret'] })],
                ['transformed', makeDef({ filters: ['transformed'] })],
                ['outValidated', makeDef({ filters: ['outValidated'] })],
                ['stringArray', makeDef({ filters: ['tags'] })],
                ['json', makeDef({ filters: ['meta'] })],
                ['enumArray', makeDef({ filters: ['tier'] })],
                ['unknownOrderBy', makeDef({ orderBy: ['missing'] })],
                ['hiddenSearch', makeDef({ search: ['secret'] })],
            ]
        case 'order-by-restrictions':
            return [
                ['nullableBase', makeDef({ orderBy: ['userId'] })],
                ['nullableCustom', makeDef({ orderBy: ['optionalNote'] })],
                ['booleanField', makeDef({ orderBy: ['urgent'] })],
                ['validNumericDate', makeDef({ orderBy: ['revision', 'dueAt', 'score'] })],
            ]
        case 'search-restrictions':
            return [
                ['numberField', makeDef({ search: ['score'] })],
                ['dateField', makeDef({ search: ['createdAt'] })],
                ['booleanField', makeDef({ search: ['urgent'] })],
                ['validNullableString', makeDef({ search: ['optionalNote'] })],
            ]
        default:
            throw new Error(`Unhandled allowlist scenario: ${String(history.scenario)}`)
    }
}

type PaginationScenario =
    | 'generated-traversal'
    | 'limit-and-query-rejections'
    | 'cursor-tamper-and-mismatch'
    | 'tie-overflow-first-query'
    | 'tail-fallback-empty-group'
    | 'date-same-ms-ties'

interface RowSeed {
    readonly id: string
    readonly userId: string | null
    readonly state: string
    readonly title: string
    readonly score: number
    readonly urgent: boolean
    readonly createdAt: number
    readonly secret: string
}

interface PaginationHistory {
    readonly scenario: PaginationScenario
    readonly serial: boolean
    readonly maxPage: number
    readonly limit: number | undefined
    readonly orderField: 'id' | 'score' | 'title' | 'createdAt'
    readonly direction: 'asc' | 'desc'
    readonly stateFilter: string | undefined
    readonly scoreMin: number | undefined
    readonly searchTerm: string | undefined
    readonly includeCount: boolean
    readonly scopeUserId: string | null
    readonly rows: readonly RowSeed[]
}

const paginationScenarios: readonly PaginationScenario[] = [
    'generated-traversal',
    'limit-and-query-rejections',
    'cursor-tamper-and-mismatch',
    'tie-overflow-first-query',
    'tail-fallback-empty-group',
    'date-same-ms-ties',
]

function makePaginationDefinition(
    extra: {
        readonly allowCount?: boolean
        readonly filters?: readonly string[]
        readonly orderBy?: readonly string[]
        readonly search?: readonly string[]
    } = {},
): FeedbackModel {
    return {
        states: baseStateMap,
        fields: {
            title: { type: 'string' },
            score: { type: 'number' },
            urgent: { type: 'boolean' },
            note: { type: 'string', required: false },
            secret: { type: 'string', returned: false },
        },
        list: {
            filters: [...(extra.filters ?? ['id', 'userId', 'state', 'score', 'urgent', 'createdAt', 'title', 'note'])],
            orderBy: [...(extra.orderBy ?? ['id', 'score', 'title', 'createdAt'])],
            search: [...(extra.search ?? ['title', 'note'])],
            count: extra.allowCount ?? true,
        },
    }
}

function toStoredRow(seed: RowSeed): StoredRecord {
    const ts = new Date(seed.createdAt)
    return {
        id: seed.id,
        userId: seed.userId,
        state: seed.state,
        revision: 1,
        createdAt: ts,
        updatedAt: new Date(seed.createdAt + 1000),
        title: seed.title,
        score: seed.score,
        urgent: seed.urgent,
        note: seed.userId ? `note-${seed.id}` : null,
        secret: seed.secret,
    }
}

function refStorageValid(field: FeedbackField, value: unknown): boolean {
    if (value === undefined || value === null) return field.required === false
    switch (field.type) {
        case 'string':
            return typeof value === 'string'
        case 'number':
            return typeof value === 'number' && Number.isFinite(value)
        case 'boolean':
            return typeof value === 'boolean'
        case 'date':
            return value instanceof Date && Number.isFinite(value.getTime())
        default:
            return false
    }
}

function refQueryValue(field: FeedbackField, value: unknown): Where['value'] {
    const parsed = field.type === 'date' && typeof value === 'string' ? new Date(value) : value
    if (!refStorageValid(field, parsed) || parsed === undefined) {
        throw Object.assign(new Error('Invalid feedback query value'), { statusCode: 400, code: 'FEEDBACK_QUERY' })
    }
    return parsed as Where['value']
}

function normalizeComparable(v: unknown): string | number | boolean | null {
    if (v instanceof Date) return v.getTime()
    if (v === undefined || v === null) return null
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    return JSON.stringify(v)
}

function refCompareValues(a: unknown, b: unknown): number {
    const left = normalizeComparable(a)
    const right = normalizeComparable(b)
    if (left === right) return 0
    if (left === null) return -1
    if (right === null) return 1
    if (typeof left === 'number' && typeof right === 'number') return left - right
    if (typeof left === 'string' && typeof right === 'string') return refCompareUtf8(left, right)
    return String(left) < String(right) ? -1 : 1
}

function refMatchesClause(row: StoredRecord, clause: Where, serial: boolean): boolean {
    const actual = row[clause.field]
    const op = clause.operator ?? 'eq'
    if (clause.field === 'id' && serial && typeof actual === 'string' && typeof clause.value === 'string') {
        const diff = Number(actual) - Number(clause.value)
        switch (op) {
            case 'eq':
                return diff === 0
            case 'ne':
                return diff !== 0
            case 'gt':
                return diff > 0
            case 'gte':
                return diff >= 0
            case 'lt':
                return diff < 0
            case 'lte':
                return diff <= 0
            default:
                break
        }
    }
    switch (op) {
        case 'eq':
            return refCompareValues(actual, clause.value) === 0
        case 'ne':
            return refCompareValues(actual, clause.value) !== 0
        case 'gt':
            return refCompareValues(actual, clause.value) > 0
        case 'gte':
            return refCompareValues(actual, clause.value) >= 0
        case 'lt':
            return refCompareValues(actual, clause.value) < 0
        case 'lte':
            return refCompareValues(actual, clause.value) <= 0
        case 'in':
            return Array.isArray(clause.value) && clause.value.some((item) => refCompareValues(actual, item) === 0)
        case 'contains':
            return typeof actual === 'string' && typeof clause.value === 'string' && actual.includes(clause.value)
        default:
            return true
    }
}

interface QueryLog {
    readonly op: 'findMany' | 'count'
    readonly model: string
    readonly where: readonly Where[]
    readonly limit?: number
    readonly sortBy?: { readonly field: string; readonly direction: 'asc' | 'desc' }
}

function createListAdapter(
    seeds: readonly RowSeed[],
    options: {
        readonly serial: boolean
        readonly unsortedTies?: boolean
        readonly emptyTailGroup?: boolean
        readonly expectedModel?: string
        readonly rawRows?: readonly StoredRecord[]
    },
) {
    const dataset = options.rawRows ? options.rawRows.map((row) => structuredClone(row)) : seeds.map(toStoredRow)
    const expectedModel = options.expectedModel ?? 'feedback_ticket'
    const logs: QueryLog[] = []

    const adapter: Pick<DBAdapter, 'findMany' | 'count'> = {
        async findMany<T>(params: {
            model: string
            where?: Where[] | undefined
            limit?: number | undefined
            sortBy?: { field: string; direction: 'asc' | 'desc' } | undefined
            offset?: number | undefined
        }): Promise<T[]> {
            const where = params.where ?? []
            logs.push({
                op: 'findMany',
                model: params.model,
                where: structuredClone(where),
                ...(params.limit !== undefined ? { limit: params.limit } : {}),
                ...(params.sortBy ? { sortBy: structuredClone(params.sortBy) } : {}),
            })
            if (params.model !== expectedModel) {
                return []
            }
            if (options.emptyTailGroup && params.sortBy?.field === 'id' && !where.some((w) => w.field === 'id')) {
                return []
            }
            const filtered = dataset.filter((row) =>
                where.every((clause) => refMatchesClause(row, clause, options.serial)),
            )
            const sort = params.sortBy
            const sorted = sort
                ? filtered.toSorted((left, right) => {
                      const cmp =
                          sort.field === 'id'
                              ? refCompareId(left.id, right.id, options.serial)
                              : refCompareValues(left[sort.field], right[sort.field])
                      if (cmp !== 0) return sort.direction === 'asc' ? cmp : -cmp
                      // Reverse insertion order on ties when testing orderTies recovery when adapter leaves tie order arbitrary.
                      return options.unsortedTies ? -1 : 0
                  })
                : filtered
            const sliced = params.limit !== undefined ? sorted.slice(0, params.limit) : sorted
            return structuredClone(sliced) as T[]
        },
        async count(params: { model: string; where?: Where[] | undefined }): Promise<number> {
            const where = params.where ?? []
            logs.push({
                op: 'count',
                model: params.model,
                where: structuredClone(where),
            })
            if (params.model !== expectedModel) {
                return 0
            }
            return dataset.filter((row) => where.every((clause) => refMatchesClause(row, clause, options.serial)))
                .length
        },
    }

    return { adapter, logs }
}

async function settledCode(run: () => Promise<unknown>): Promise<string | undefined> {
    const out = await settled(run)
    return 'threw' in out ? (out.code ?? out.threw) : undefined
}

function presentRefRecord(row: StoredRecord): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row)) {
        if (key !== 'secret') out[key] = value
    }
    return serializeValue(out) as Record<string, unknown>
}

function refFilterAndSort(
    history: PaginationHistory,
    query: FeedbackListQuery,
    policyScope: readonly Where[],
): { readonly rows: readonly StoredRecord[]; readonly expectedWhere: readonly Where[] } {
    const definition = makePaginationDefinition()
    const where: Where[] = [...policyScope]
    for (const term of query.filters ?? []) {
        const field = lookupScalarField(definition.fields, term.field)
        const op = term.operator ?? 'eq'
        const val =
            op === 'in'
                ? (term.value as readonly unknown[]).map((item) => {
                      refQueryValue(field, item)
                      return field.type === 'number' ? Number(item) : String(item)
                  })
                : refQueryValue(field, term.value)
        where.push({ field: term.field, operator: op, value: val as Where['value'], connector: 'AND' })
    }
    if (query.search) {
        where.push({
            field: query.search.field,
            operator: 'contains',
            value: query.search.term,
            connector: 'AND',
        })
    }
    const dataset = normalizeSeeds(history.rows, history.serial).map(toStoredRow)
    const filtered = dataset.filter((row) => where.every((clause) => refMatchesClause(row, clause, history.serial)))
    const sort = query.orderBy ?? { field: 'id', direction: 'asc' }
    const sorted = filtered.toSorted((left, right) => {
        const cmp =
            sort.field === 'id'
                ? refCompareId(left.id, right.id, history.serial)
                : refCompareValues(left[sort.field], right[sort.field])
        if (cmp !== 0) return sort.direction === 'asc' ? cmp : -cmp
        const idCmp = refCompareId(left.id, right.id, history.serial)
        return sort.direction === 'asc' ? idCmp : -idCmp
    })
    return { rows: sorted, expectedWhere: where }
}

function makeBase64Url(text: string): string {
    let binary = ''
    for (const byte of utf8Encoder.encode(text)) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

function decodeCursorJson(cursor: string): Record<string, unknown> {
    const padded = cursor
        .replace(/-/gu, '+')
        .replace(/_/gu, '/')
        .padEnd(Math.ceil(cursor.length / 4) * 4, '=')
    const bin = atob(padded)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
    if (Array.isArray(parsed) && parsed[0] === 'object') {
        return Object.fromEntries(parsed.slice(1) as [string, unknown][])
    }
    return parsed as Record<string, unknown>
}

const singleRowArb: Arbitrary<RowSeed> = fc.record({
    id: weighted(
        [
            3,
            fc.constantFrom(
                '1',
                '2',
                '3',
                '10',
                '11',
                'id_a',
                'id_b',
                'id_c',
                'id_d',
                'id_e',
                'id_f',
                'id_g',
                'id_h',
                'id_i',
            ),
        ],
        [1, fc.string({ minLength: 1, maxLength: 8 })],
    ),
    userId: fc.constantFrom<string | null>(null, 'u1', 'u2'),
    state: fc.constantFrom('open', 'closed'),
    title: weighted(
        [3, fc.constantFrom('alpha', 'beta', 'tie-title', '日本語\ud83d\ude00', 'pua\ue000')],
        [2, fc.string({ minLength: 1, maxLength: 8 })],
    ),
    score: fc.constantFrom(1, 2, 5, 10, 20),
    urgent: fc.boolean(),
    createdAt: fc.constantFrom(1_700_000_000_000, 1_700_000_005_000, 1_700_000_010_000),
    secret: fc.string({ minLength: 1, maxLength: 10 }),
})

const paginationHistoryArb: Arbitrary<PaginationHistory> = fc.record({
    scenario: weighted(
        [15, fc.constant('generated-traversal' as const)],
        [
            1,
            fc.constantFrom<PaginationScenario>(
                'limit-and-query-rejections',
                'cursor-tamper-and-mismatch',
                'tie-overflow-first-query',
                'tail-fallback-empty-group',
                'date-same-ms-ties',
            ),
        ],
    ),
    serial: fc.boolean(),
    maxPage: fc.integer({ min: 1, max: 10 }),
    limit: fc.constantFrom<number | undefined>(undefined, 1, 2, 3),
    orderField: fc.constantFrom<'id' | 'score' | 'title' | 'createdAt'>('id', 'score', 'title', 'createdAt'),
    direction: fc.constantFrom<'asc' | 'desc'>('asc', 'desc'),
    stateFilter: fc.constantFrom<string | undefined>(undefined, 'open', 'closed'),
    scoreMin: fc.constantFrom<number | undefined>(undefined, 2),
    searchTerm: fc.constantFrom<string | undefined>(undefined, 'tie', 'a'),
    includeCount: fc.boolean(),
    scopeUserId: fc.constantFrom<string | null>(null, 'u1'),
    rows: fc.array(singleRowArb, { minLength: 0, maxLength: 9 }),
})

function normalizeSeeds(seeds: readonly RowSeed[], serial: boolean): RowSeed[] {
    const seen = new Set<string>()
    return seeds.map((row, idx) => {
        const usable = serial ? /^\d+$/u.test(row.id) && !seen.has(row.id) : row.id.length > 0 && !seen.has(row.id)
        const id = usable ? row.id : serial ? String(1000 + idx) : `uniq_${idx}`
        seen.add(id)
        return { ...row, id }
    })
}

function buildTraversalQuery(history: PaginationHistory): {
    readonly query: FeedbackListQuery
    readonly policyScope: Where[]
    readonly effectiveMaxPage: number
} {
    const filters: NonNullable<FeedbackListQuery['filters']>[number][] = []
    if (history.stateFilter !== undefined) filters.push({ field: 'state', value: history.stateFilter })
    if (history.scoreMin !== undefined) filters.push({ field: 'score', operator: 'gte', value: history.scoreMin })
    const effectiveMaxPage = Math.max(history.maxPage, history.limit ?? 1)
    const query: FeedbackListQuery = {
        ...(history.limit !== undefined ? { limit: history.limit } : {}),
        ...(filters.length > 0 ? { filters } : {}),
        ...(history.searchTerm ? { search: { field: 'title', term: history.searchTerm } } : {}),
        ...(history.includeCount ? { count: true } : {}),
        orderBy: { field: history.orderField, direction: history.direction },
    }
    const policyScope: Where[] = history.scopeUserId
        ? [{ field: 'userId', operator: 'eq', value: history.scopeUserId }]
        : []
    return { query, policyScope, effectiveMaxPage }
}

function makeFixedRows(count: number, serial: boolean): RowSeed[] {
    const ids = serial
        ? ['10', '2', '1', '3', '11', '4', '5', '6', '7']
        : ['id_b', 'id_a', 'id_c', 'id_e', 'id_d', 'id_f', 'id_g', 'id_h', 'id_i']
    return Array.from({ length: count }, (_, idx) => ({
        id: ids[idx] ?? String(idx + 20),
        userId: idx % 2 === 0 ? 'u1' : null,
        state: idx % 3 === 0 ? 'closed' : 'open',
        title: `row-${idx}`,
        score: idx < 5 ? 10 : 20,
        urgent: idx % 2 === 0,
        createdAt: 1_700_000_000_000,
        secret: `s-${idx}`,
    }))
}

function buildPaginationModel(history: PaginationHistory): Entry[] {
    switch (history.scenario) {
        case 'generated-traversal': {
            const { query, policyScope, effectiveMaxPage } = buildTraversalQuery(history)
            const expectedLimit = history.limit ?? Math.min(20, effectiveMaxPage)
            const { rows } = refFilterAndSort(history, query, policyScope)
            const pages: {
                readonly ids: readonly string[]
                readonly hasMore: boolean
                readonly hasCursor: boolean
                readonly count?: number
            }[] = []
            for (let offset = 0; offset < rows.length || (offset === 0 && rows.length === 0); offset += expectedLimit) {
                const slice = rows.slice(offset, offset + expectedLimit)
                const hasMore = offset + slice.length < rows.length
                pages.push({
                    ids: slice.map((r) => r.id),
                    hasMore,
                    hasCursor: hasMore,
                    ...(history.includeCount ? { count: rows.length } : {}),
                })
                if (!hasMore) break
            }
            return [
                [
                    'traversal',
                    {
                        allRecords: rows.map(presentRefRecord),
                        pages,
                        allScoped: true,
                        totalCount: rows.length,
                    },
                ],
            ]
        }

        case 'limit-and-query-rejections': {
            const limitErr = {
                threw: 'APIError',
                statusCode: 400,
                code: 'FEEDBACK_LIMIT',
                message: 'Invalid feedback page size',
            }
            return [
                [
                    'defaultLimitOnLargeMax',
                    { limit: 20, ids: ['1', '2', '3', '4', '5', '6', '7', '8', '9'].slice(0, 9), hasMore: false },
                ],
                ['defaultLimitCappedByMaxPage', { limit: 3, ids: ['1', '2', '3'], hasMore: true }],
                ['limitZero', limitErr],
                ['limitNegative', limitErr],
                ['limitFloat', limitErr],
                ['limitAboveMax', limitErr],
                ['limitExactMax', { ids: ['1', '2', '3'], hasMore: true }],
                [
                    'filters21',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Too many feedback filters',
                    },
                ],
                ['filters20Valid', { model: 'ticket', hasMore: false }],
                [
                    'filterNotEnabled',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Feedback filter not enabled',
                    },
                ],
                [
                    'filterUnsupportedOp',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Unsupported feedback filter',
                    },
                ],
                ['filterDefaultEqAndAllOps', { matchedIds: ['id_a'] }],
                [
                    'filterInNotArray',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback filter values',
                    },
                ],
                [
                    'filterInEmpty',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback filter values',
                    },
                ],
                [
                    'filterInTooMany',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback filter values',
                    },
                ],
                [
                    'filterInDateRejected',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback filter values',
                    },
                ],
                [
                    'filterInBadItem',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback query value',
                    },
                ],
                ['filterIn100Number', { matchedIds: ['id_a'], andConnector: true }],
                ['filterInString', { matchedIds: ['id_a', 'id_c'], valuesType: 'string' }],
                [
                    'filterBadNumber',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback query value',
                    },
                ],
                [
                    'filterBadDateIso',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback query value',
                    },
                ],
                ['filterValidDateIsoAndNullUserId', { matchedIds: ['id_b'], andConnector: true }],
                [
                    'filterUndefinedVal',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback query value',
                    },
                ],
                [
                    'searchDisabledField',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Search requires an enabled field and 1\u2013200 characters without wildcard escapes',
                    },
                ],
                [
                    'searchBlank',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Search requires an enabled field and 1\u2013200 characters without wildcard escapes',
                    },
                ],
                [
                    'searchTooLong',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Search requires an enabled field and 1\u2013200 characters without wildcard escapes',
                    },
                ],
                [
                    'searchWildcardPct',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Search requires an enabled field and 1\u2013200 characters without wildcard escapes',
                    },
                ],
                [
                    'searchWildcardUnder',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Search requires an enabled field and 1\u2013200 characters without wildcard escapes',
                    },
                ],
                [
                    'searchWildcardSlash',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Search requires an enabled field and 1\u2013200 characters without wildcard escapes',
                    },
                ],
                ['search200CharsAndConnector', { andConnector: true }],
                [
                    'countDisabled',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Feedback counts are not enabled',
                    },
                ],
                [
                    'orderDisabled',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Feedback ordering not enabled',
                    },
                ],
                [
                    'orderBadDirection',
                    {
                        threw: 'APIError',
                        statusCode: 400,
                        code: 'FEEDBACK_QUERY',
                        message: 'Invalid feedback sort direction',
                    },
                ],
                [
                    'defaultOrderIsIdAsc',
                    { ids: ['id_a', 'id_b', 'id_c', 'id_d'], count: 4, nextHasUrlSafeChars: false },
                ],
                ['defaultSerialFalseOmitted', { ids: ['10', '2'] }],
                ['idSortPage2SingleQuery', { ids: ['id_b'], findManyCalls: 1, limits: [2] }],
                [
                    'listUndefinedRejectsAll',
                    {
                        filterCode: 'FEEDBACK_QUERY',
                        searchCode: 'FEEDBACK_QUERY',
                        countCode: 'FEEDBACK_QUERY',
                        orderCode: 'FEEDBACK_QUERY',
                    },
                ],
                [
                    'listEmptyRejectsAll',
                    {
                        filterCode: 'FEEDBACK_QUERY',
                        searchCode: 'FEEDBACK_QUERY',
                        orderCode: 'FEEDBACK_QUERY',
                    },
                ],
                ['nullableDateSameKeyMixed', { ids: ['id_null', 'id_d1'], hasMore: true }],
            ]
        }

        case 'cursor-tamper-and-mismatch': {
            const cursorErr = {
                threw: 'APIError',
                statusCode: 400,
                code: 'FEEDBACK_CURSOR',
                message: 'Invalid or mismatched feedback cursor',
            }
            return [
                ['badChars', cursorErr],
                ['standardBase64Rejected', cursorErr],
                ['emptyCursorHandling', { threw: false }],
                ['nonJson', cursorErr],
                ['nonObjectJson', cursorErr],
                ['invalidUtf8', cursorErr],
                ['wrongBinding', cursorErr],
                ['nonStringId', cursorErr],
                ['emptyId', cursorErr],
                ['over128Id', cursorErr],
                ['exact128IdValid', { ids: ['z_item'], hasMore: false }],
                ['badValueType', cursorErr],
                ['mismatchOnModel', cursorErr],
                ['mismatchOnFilter', cursorErr],
                ['mismatchOnPolicy', cursorErr],
                ['mismatchOnSort', cursorErr],
                ['unpaddedAndUrlSafeRoundTrip', { ids: ['2', '10'], decodedHasPadding: false }],
            ]
        }

        case 'tie-overflow-first-query':
            return [
                ['page1', { ids: ['id_a', 'id_b'], hasMore: true, limits: [3, 3] }],
                ['page2FromEqualOnly', { ids: ['id_c', 'id_d'], hasMore: true, findManyCalls: 1, limits: [3] }],
                ['page3Mixed', { ids: ['id_e', 'id_f'], hasMore: true, limits: [3, 2, 1] }],
                ['page4Done', { ids: ['id_g'], hasMore: false }],
            ]

        case 'tail-fallback-empty-group':
            return [
                ['pageFallback', { ids: ['05', '2'], hasMore: true, findManyCalls: 3, limits: [3, 3, 2] }],
                ['dateDescWithTies', { ids: ['id_e', 'id_d'], hasMore: true, limits: [3, 1] }],
            ]

        case 'date-same-ms-ties':
            return [
                ['dateAscTraversal', { ids: ['id_a', 'id_b', 'id_c', 'id_d', 'id_e'], allMatched: true }],
                ['dateDescTraversal', { ids: ['id_e', 'id_d', 'id_c', 'id_b', 'id_a'], allMatched: true }],
            ]
        default:
            throw new Error(`Unhandled pagination scenario: ${String(history.scenario)}`)
    }
}

async function driveTraversal(listMod: ListModule, history: PaginationHistory, observe: Observe): Promise<void> {
    const def = makePaginationDefinition({ allowCount: true })
    const { query, policyScope, effectiveMaxPage } = buildTraversalQuery(history)
    const { adapter, logs } = createListAdapter(normalizeSeeds(history.rows, history.serial), {
        serial: history.serial,
        unsortedTies: true,
    })

    const pages: {
        readonly ids: readonly string[]
        readonly hasMore: boolean
        readonly hasCursor: boolean
        readonly count?: number
    }[] = []
    const collected: Record<string, unknown>[] = []
    let cursor: string | undefined
    let guard = 0

    try {
        while (guard < 25) {
            guard += 1
            const page = await listMod.listRecords(
                adapter,
                def,
                'ticket',
                { ...query, ...(cursor ? { cursor } : {}) },
                policyScope,
                effectiveMaxPage,
                history.serial,
            )
            for (const rec of page.records) {
                collected.push(serializeValue(rec) as Record<string, unknown>)
            }
            pages.push({
                ids: page.records.map((r) => String(r.id)),
                hasMore: page.hasMore,
                hasCursor: page.nextCursor !== null,
                ...(Object.hasOwn(page, 'count') ? { count: page.count } : {}),
            })
            if (!page.hasMore) break
            if (!page.nextCursor) break
            cursor = page.nextCursor
        }
        const allScoped = logs.every((entry) =>
            policyScope.every((scopeClause) =>
                entry.where.some(
                    (w) =>
                        w.field === scopeClause.field &&
                        w.operator === scopeClause.operator &&
                        w.value === scopeClause.value,
                ),
            ),
        )
        observe('traversal', {
            allRecords: collected,
            pages,
            allScoped,
            totalCount: collected.length,
        })
    } catch (error) {
        observe('traversal', toOutcome(error))
    }
}

async function driveLimitAndQueryRejections(listMod: ListModule, observe: Observe): Promise<void> {
    const def = makePaginationDefinition({ allowCount: true })
    const noCountDef = makePaginationDefinition({ allowCount: false })
    const rows9 = makeFixedRows(9, true).map((row, idx) => ({ ...row, id: String(idx + 1) }))
    const adapterSerial = createListAdapter(rows9, { serial: true })

    observe(
        'defaultLimitOnLargeMax',
        await (async () => {
            const res = await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', {}, [], 25, true))
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[]; hasMore: boolean }
            return { limit: 20, ids: page.records.map((r) => r.id), hasMore: page.hasMore }
        })(),
    )

    observe(
        'defaultLimitCappedByMaxPage',
        await (async () => {
            const res = await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', {}, [], 3, true))
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[]; hasMore: boolean }
            return { limit: page.records.length, ids: page.records.map((r) => r.id), hasMore: page.hasMore }
        })(),
    )

    observe(
        'limitZero',
        await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', { limit: 0 }, [], 10)),
    )
    observe(
        'limitNegative',
        await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', { limit: -1 }, [], 10)),
    )
    observe(
        'limitFloat',
        await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', { limit: 1.5 }, [], 10)),
    )
    observe(
        'limitAboveMax',
        await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', { limit: 4 }, [], 3)),
    )
    observe(
        'limitExactMax',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(adapterSerial.adapter, def, 'ticket', { limit: 3 }, [], 3, true),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[]; hasMore: boolean }
            return { ids: page.records.map((r) => r.id), hasMore: page.hasMore }
        })(),
    )

    const filter21 = Array.from({ length: 21 }, () => ({ field: 'state', value: 'open' }))
    const filter20 = Array.from({ length: 20 }, () => ({ field: 'state', value: 'open' }))
    observe(
        'filters21',
        await settled(() => listMod.listRecords(adapterSerial.adapter, def, 'ticket', { filters: filter21 }, [], 10)),
    )
    observe(
        'filters20Valid',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(adapterSerial.adapter, def, 'ticket', { filters: filter20 }, [], 10),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { model: string; hasMore: boolean }
            return { model: page.model, hasMore: page.hasMore }
        })(),
    )

    observe(
        'filterNotEnabled',
        await settled(() =>
            listMod.listRecords(
                adapterSerial.adapter,
                makePaginationDefinition({ filters: ['state'] }),
                'ticket',
                { filters: [{ field: 'score', value: 1 }] },
                [],
                10,
            ),
        ),
    )
    observe(
        'filterUnsupportedOp',
        await settled(() =>
            listMod.listRecords(
                adapterSerial.adapter,
                def,
                'ticket',
                { filters: [{ field: 'state', operator: 'contains' as never, value: 'o' }] },
                [],
                10,
            ),
        ),
    )

    const rowsOps: RowSeed[] = [
        {
            id: 'id_a',
            userId: 'u1',
            state: 'open',
            title: 'alpha',
            score: 10,
            urgent: true,
            createdAt: 1_700_000_000_000,
            secret: 's1',
        },
        {
            id: 'id_b',
            userId: null,
            state: 'closed',
            title: 'beta',
            score: 20,
            urgent: false,
            createdAt: 1_700_000_010_000,
            secret: 's2',
        },
        {
            id: 'id_c',
            userId: 'u2',
            state: 'open',
            title: 'gamma',
            score: 30,
            urgent: true,
            createdAt: 1_700_000_020_000,
            secret: 's3',
        },
    ]
    const opsAdapter = createListAdapter(rowsOps, { serial: false })
    observe(
        'filterDefaultEqAndAllOps',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    opsAdapter.adapter,
                    def,
                    'ticket',
                    {
                        filters: [
                            { field: 'state', value: 'open' },
                            { field: 'state', operator: 'ne', value: 'closed' },
                            { field: 'score', operator: 'gt', value: 5 },
                            { field: 'score', operator: 'gte', value: 10 },
                            { field: 'score', operator: 'lt', value: 25 },
                            { field: 'score', operator: 'lte', value: 10 },
                            { field: 'urgent', value: true },
                        ],
                    },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[] }
            return { matchedIds: page.records.map((r) => r.id) }
        })(),
    )

    observe(
        'filterInNotArray',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'state', operator: 'in', value: 'open' }] },
                [],
                10,
            ),
        ),
    )
    observe(
        'filterInEmpty',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'state', operator: 'in', value: [] }] },
                [],
                10,
            ),
        ),
    )
    observe(
        'filterInTooMany',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'state', operator: 'in', value: Array.from({ length: 101 }, () => 'open') }] },
                [],
                10,
            ),
        ),
    )
    observe(
        'filterInDateRejected',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'createdAt', operator: 'in', value: [new Date(1_700_000_000_000)] as never }] },
                [],
                10,
            ),
        ),
    )
    observe(
        'filterInBadItem',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'score', operator: 'in', value: ['bad'] }] },
                [],
                10,
            ),
        ),
    )

    const in100Adapter = createListAdapter(rowsOps, { serial: false })
    observe(
        'filterIn100Number',
        await (async () => {
            const values = Array.from({ length: 100 }, (_, idx) => (idx === 0 ? 10 : 1000 + idx))
            const res = await settled(() =>
                listMod.listRecords(
                    in100Adapter.adapter,
                    def,
                    'ticket',
                    { filters: [{ field: 'score', operator: 'in', value: values }] },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[] }
            const firstWhere = in100Adapter.logs[0]?.where ?? []
            return {
                matchedIds: page.records.map((r) => r.id),
                andConnector: firstWhere.every((w) => w.connector === 'AND'),
            }
        })(),
    )
    observe(
        'filterInString',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    opsAdapter.adapter,
                    def,
                    'ticket',
                    { filters: [{ field: 'state', operator: 'in', value: ['open', 'missing'] }] },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[] }
            return { matchedIds: page.records.map((r) => r.id), valuesType: 'string' }
        })(),
    )

    observe(
        'filterBadNumber',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'score', value: Number.NaN }] },
                [],
                10,
            ),
        ),
    )
    observe(
        'filterBadDateIso',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'createdAt', value: 'not-a-date' }] },
                [],
                10,
            ),
        ),
    )

    const dateAdapter = createListAdapter(rowsOps, { serial: false })
    observe(
        'filterValidDateIsoAndNullUserId',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    dateAdapter.adapter,
                    def,
                    'ticket',
                    {
                        filters: [
                            { field: 'createdAt', value: new Date(1_700_000_010_000).toISOString() },
                            { field: 'userId', value: null },
                        ],
                    },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[] }
            const firstWhere = dateAdapter.logs[0]?.where ?? []
            return {
                matchedIds: page.records.map((r) => r.id),
                andConnector: firstWhere.length === 2 && firstWhere.every((w) => w.connector === 'AND'),
            }
        })(),
    )
    observe(
        'filterUndefinedVal',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { filters: [{ field: 'userId', value: undefined as never }] },
                [],
                10,
            ),
        ),
    )

    observe(
        'searchDisabledField',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { search: { field: 'state', term: 'open' } },
                [],
                10,
            ),
        ),
    )
    observe(
        'searchBlank',
        await settled(() =>
            listMod.listRecords(opsAdapter.adapter, def, 'ticket', { search: { field: 'title', term: '   ' } }, [], 10),
        ),
    )
    observe(
        'searchTooLong',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { search: { field: 'title', term: 'a'.repeat(201) } },
                [],
                10,
            ),
        ),
    )
    observe(
        'searchWildcardPct',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { search: { field: 'title', term: '100%' } },
                [],
                10,
            ),
        ),
    )
    observe(
        'searchWildcardUnder',
        await settled(() =>
            listMod.listRecords(opsAdapter.adapter, def, 'ticket', { search: { field: 'title', term: 'a_b' } }, [], 10),
        ),
    )
    observe(
        'searchWildcardSlash',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { search: { field: 'title', term: 'a\\b' } },
                [],
                10,
            ),
        ),
    )

    const searchAdapter = createListAdapter(rowsOps, { serial: false })
    observe(
        'search200CharsAndConnector',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    searchAdapter.adapter,
                    def,
                    'ticket',
                    { search: { field: 'title', term: 'x'.repeat(200) } },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const firstWhere = searchAdapter.logs[0]?.where ?? []
            return {
                andConnector:
                    firstWhere.length === 1 &&
                    firstWhere[0]?.connector === 'AND' &&
                    firstWhere[0]?.operator === 'contains',
            }
        })(),
    )

    observe(
        'countDisabled',
        await settled(() => listMod.listRecords(opsAdapter.adapter, noCountDef, 'ticket', { count: true }, [], 10)),
    )
    observe(
        'orderDisabled',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { orderBy: { field: 'urgent', direction: 'asc' } },
                [],
                10,
            ),
        ),
    )
    observe(
        'orderBadDirection',
        await settled(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                def,
                'ticket',
                { orderBy: { field: 'id', direction: 'up' as never } },
                [],
                10,
            ),
        ),
    )

    const fourRows: RowSeed[] = [
        { id: 'id_d', userId: 'u1', state: 'open', title: 'd', score: 1, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_a', userId: 'u1', state: 'open', title: 'a', score: 1, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_c', userId: 'u1', state: 'open', title: 'c', score: 1, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_b', userId: 'u1', state: 'open', title: 'b', score: 1, urgent: true, createdAt: 1000, secret: 's' },
    ]
    const defaultOrderAdapter = createListAdapter(fourRows, { serial: false })
    observe(
        'defaultOrderIsIdAsc',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(defaultOrderAdapter.adapter, def, 'ticket', { count: true }, [], 10),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[]; nextCursor: string | null; count?: number }
            return {
                ids: page.records.map((r) => r.id),
                count: page.count,
                nextHasUrlSafeChars: page.nextCursor !== null,
            }
        })(),
    )

    const defaultSerialRows: RowSeed[] = [
        { id: '2', userId: 'u1', state: 'open', title: 'two', score: 1, urgent: true, createdAt: 1000, secret: 's' },
        { id: '10', userId: 'u1', state: 'open', title: 'ten', score: 1, urgent: true, createdAt: 1000, secret: 's' },
    ]
    const defaultSerialAdapter = createListAdapter(defaultSerialRows, { serial: false, unsortedTies: true })
    observe(
        'defaultSerialFalseOmitted',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    defaultSerialAdapter.adapter,
                    def,
                    'ticket',
                    { orderBy: { field: 'score', direction: 'asc' } },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[] }
            return { ids: page.records.map((r) => r.id) }
        })(),
    )

    const idPageAdapter = createListAdapter(fourRows, { serial: false })
    observe(
        'idSortPage2SingleQuery',
        await (async () => {
            const p1 = await settled(() =>
                listMod.listRecords(idPageAdapter.adapter, def, 'ticket', { limit: 1 }, [], 10),
            )
            if (!('returned' in p1)) return p1
            const first = p1.returned as { nextCursor: string | null }
            const callsBefore = idPageAdapter.logs.length
            const p2 = await settled(() =>
                listMod.listRecords(
                    idPageAdapter.adapter,
                    def,
                    'ticket',
                    { limit: 1, cursor: first.nextCursor ?? undefined },
                    [],
                    10,
                ),
            )
            if (!('returned' in p2)) return p2
            const page = p2.returned as { records: { id: string }[] }
            return {
                ids: page.records.map((r) => r.id),
                findManyCalls: idPageAdapter.logs.length - callsBefore,
                limits: idPageAdapter.logs.slice(callsBefore).map((l) => l.limit),
            }
        })(),
    )

    const noListDef: FeedbackModel = { states: baseStateMap, fields: { title: { type: 'string' } } }
    const emptyListDef: FeedbackModel = { states: baseStateMap, fields: { title: { type: 'string' } }, list: {} }
    observe('listUndefinedRejectsAll', {
        filterCode: await settledCode(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                noListDef,
                'ticket',
                { filters: [{ field: 'state', value: 'open' }] },
                [],
                10,
            ),
        ),
        searchCode: await settledCode(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                noListDef,
                'ticket',
                { search: { field: 'title', term: 'a' } },
                [],
                10,
            ),
        ),
        countCode: await settledCode(() =>
            listMod.listRecords(opsAdapter.adapter, noListDef, 'ticket', { count: true }, [], 10),
        ),
        orderCode: await settledCode(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                noListDef,
                'ticket',
                { orderBy: { field: 'title', direction: 'asc' } },
                [],
                10,
            ),
        ),
    })
    observe('listEmptyRejectsAll', {
        filterCode: await settledCode(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                emptyListDef,
                'ticket',
                { filters: [{ field: 'state', value: 'open' }] },
                [],
                10,
            ),
        ),
        searchCode: await settledCode(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                emptyListDef,
                'ticket',
                { search: { field: 'title', term: 'a' } },
                [],
                10,
            ),
        ),
        orderCode: await settledCode(() =>
            listMod.listRecords(
                opsAdapter.adapter,
                emptyListDef,
                'ticket',
                { orderBy: { field: 'title', direction: 'asc' } },
                [],
                10,
            ),
        ),
    })

    const nullableDateDef: FeedbackModel = {
        states: baseStateMap,
        fields: { dueAt: { type: 'date', required: false } },
        list: { orderBy: ['dueAt'] },
    }
    const nullableDateRows: StoredRecord[] = [
        {
            id: 'id_d1',
            userId: null,
            state: 'open',
            revision: 1,
            createdAt: new Date(1000),
            updatedAt: new Date(1000),
            dueAt: new Date(2000),
        },
        {
            id: 'id_d2',
            userId: null,
            state: 'open',
            revision: 1,
            createdAt: new Date(1000),
            updatedAt: new Date(1000),
            dueAt: new Date(2000),
        },
        {
            id: 'id_null',
            userId: null,
            state: 'open',
            revision: 1,
            createdAt: new Date(1000),
            updatedAt: new Date(1000),
            dueAt: null,
        },
    ]
    const nullableDateAdapter = createListAdapter([], { serial: false, unsortedTies: true, rawRows: nullableDateRows })
    observe(
        'nullableDateSameKeyMixed',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    nullableDateAdapter.adapter,
                    nullableDateDef,
                    'ticket',
                    { limit: 2, orderBy: { field: 'dueAt', direction: 'asc' } },
                    [],
                    10,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[]; hasMore: boolean }
            return { ids: page.records.map((r) => r.id), hasMore: page.hasMore }
        })(),
    )
}

async function driveCursorTamperAndMismatch(listMod: ListModule, observe: Observe): Promise<void> {
    const def = makePaginationDefinition({ allowCount: true })
    const rows: RowSeed[] = [
        {
            id: '1',
            userId: 'u1',
            state: 'open',
            title: '日本語?>',
            score: 10,
            urgent: true,
            createdAt: 1000,
            secret: 's',
        },
        {
            id: '2',
            userId: 'u1',
            state: 'open',
            title: 'beta?>',
            score: 20,
            urgent: true,
            createdAt: 2000,
            secret: 's',
        },
        {
            id: '10',
            userId: 'u1',
            state: 'open',
            title: 'gamma',
            score: 30,
            urgent: true,
            createdAt: 3000,
            secret: 's',
        },
    ]
    const adapter = createListAdapter(rows, { serial: true })
    const first = await listMod.listRecords(
        adapter.adapter,
        def,
        'ticket',
        { limit: 1, orderBy: { field: 'title', direction: 'asc' } },
        [{ field: 'userId', operator: 'eq', value: 'u1' }],
        10,
        true,
    )
    const validCursor = first.nextCursor!
    const validParsed = decodeCursorJson(validCursor)
    const binding = String(validParsed.binding)

    const idPage1 = await settled(() => listMod.listRecords(adapter.adapter, def, 'ticket', { limit: 1 }, [], 10, true))
    const idCursor =
        'returned' in idPage1 && (idPage1.returned as { nextCursor: string | null }).nextCursor
            ? (idPage1.returned as { nextCursor: string }).nextCursor
            : ''
    const idBinding = String(decodeCursorJson(idCursor).binding)

    observe(
        'badChars',
        await settled(() => listMod.listRecords(adapter.adapter, def, 'ticket', { cursor: 'not+valid=' }, [], 10)),
    )
    const stdBase64Bytes = Uint8Array.from(
        JSON.stringify(['object', ['binding', idBinding], ['id', '1'], ['value', '??????']]),
        (c) => c.charCodeAt(0),
    )
    let stdBin = ''
    for (const byte of stdBase64Bytes) stdBin += String.fromCharCode(byte)
    observe(
        'standardBase64Rejected',
        await settled(() =>
            listMod.listRecords(adapter.adapter, def, 'ticket', { cursor: btoa(stdBin) }, [], 10, true),
        ),
    )
    observe(
        'emptyCursorHandling',
        await (async () => {
            const res = await settled(() => listMod.listRecords(adapter.adapter, def, 'ticket', { cursor: '' }, [], 10))
            return { threw: !('returned' in res) }
        })(),
    )
    observe(
        'nonJson',
        await settled(() =>
            listMod.listRecords(adapter.adapter, def, 'ticket', { cursor: makeBase64Url('not-json') }, [], 10),
        ),
    )
    observe(
        'nonObjectJson',
        await settled(() =>
            listMod.listRecords(adapter.adapter, def, 'ticket', { cursor: makeBase64Url('[1,2]') }, [], 10),
        ),
    )
    observe(
        'invalidUtf8',
        await (async () => {
            // Embed invalid UTF-8 bytes 0xff 0xfe inside valid tagged JSON so TextDecoder fatal: true rejects while fatal: false would decode \ufffd and accept.
            const tpl = JSON.stringify(['object', ['binding', idBinding], ['id', '1'], ['value', 'AAA']])
            const bytes = Uint8Array.from(tpl, (c) => c.charCodeAt(0))
            const pos = tpl.indexOf('AAA')
            bytes[pos] = 0xff
            bytes[pos + 1] = 0xfe
            bytes[pos + 2] = 0x20
            let bin = ''
            for (const b of bytes) bin += String.fromCharCode(b)
            const invalidUrl = btoa(bin).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
            return await settled(() =>
                listMod.listRecords(adapter.adapter, def, 'ticket', { cursor: invalidUrl }, [], 10, true),
            )
        })(),
    )
    observe(
        'wrongBinding',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                {
                    cursor: makeBase64Url(
                        JSON.stringify(['object', ['binding', 'wrong'], ['id', '1'], ['value', 'beta?>']]),
                    ),
                },
                [],
                10,
            ),
        ),
    )
    observe(
        'nonStringId',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                {
                    limit: 1,
                    orderBy: { field: 'title', direction: 'asc' },
                    cursor: makeBase64Url(
                        JSON.stringify(['object', ['binding', binding], ['id', 1], ['value', 'beta?>']]),
                    ),
                },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
            ),
        ),
    )
    observe(
        'emptyId',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                {
                    limit: 1,
                    orderBy: { field: 'title', direction: 'asc' },
                    cursor: makeBase64Url(
                        JSON.stringify(['object', ['binding', binding], ['id', ''], ['value', 'beta?>']]),
                    ),
                },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
            ),
        ),
    )
    observe(
        'over128Id',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                {
                    limit: 1,
                    orderBy: { field: 'title', direction: 'asc' },
                    cursor: makeBase64Url(
                        JSON.stringify(['object', ['binding', binding], ['id', 'x'.repeat(129)], ['value', 'beta?>']]),
                    ),
                },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
            ),
        ),
    )

    const rows128: RowSeed[] = [
        {
            id: 'x'.repeat(128),
            userId: 'u1',
            state: 'open',
            title: 'a',
            score: 1,
            urgent: true,
            createdAt: 1000,
            secret: 's',
        },
        { id: 'z_item', userId: 'u1', state: 'open', title: 'a', score: 1, urgent: true, createdAt: 1000, secret: 's' },
    ]
    const adapter128 = createListAdapter(rows128, { serial: false })
    const first128 = await listMod.listRecords(adapter128.adapter, def, 'ticket', { limit: 1 }, [], 10, false)
    observe(
        'exact128IdValid',
        await (async () => {
            const res = await settled(() =>
                listMod.listRecords(
                    adapter128.adapter,
                    def,
                    'ticket',
                    { limit: 1, cursor: first128.nextCursor ?? undefined },
                    [],
                    10,
                    false,
                ),
            )
            if (!('returned' in res)) return res
            const page = res.returned as { records: { id: string }[]; hasMore: boolean }
            return { ids: page.records.map((r) => r.id), hasMore: page.hasMore }
        })(),
    )

    observe(
        'badValueType',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                {
                    limit: 1,
                    orderBy: { field: 'title', direction: 'asc' },
                    cursor: makeBase64Url(
                        JSON.stringify(['object', ['binding', binding], ['id', '1'], ['value', 123]]),
                    ),
                },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
            ),
        ),
    )
    observe(
        'mismatchOnModel',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'bug',
                { limit: 1, orderBy: { field: 'title', direction: 'asc' }, cursor: validCursor },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
                true,
            ),
        ),
    )
    observe(
        'mismatchOnFilter',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                {
                    limit: 1,
                    filters: [{ field: 'state', value: 'open' }],
                    orderBy: { field: 'title', direction: 'asc' },
                    cursor: validCursor,
                },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
                true,
            ),
        ),
    )
    observe(
        'mismatchOnPolicy',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                { limit: 1, orderBy: { field: 'title', direction: 'asc' }, cursor: validCursor },
                [{ field: 'userId', operator: 'eq', value: 'u2' }],
                10,
                true,
            ),
        ),
    )
    observe(
        'mismatchOnSort',
        await settled(() =>
            listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                { limit: 1, orderBy: { field: 'score', direction: 'asc' }, cursor: validCursor },
                [{ field: 'userId', operator: 'eq', value: 'u1' }],
                10,
                true,
            ),
        ),
    )

    const rowsNumeric = [
        { id: '1', userId: 'u1', state: 'open', title: 'alpha?', score: 1, urgent: true, createdAt: 1000, secret: 's' },
        { id: '2', userId: 'u1', state: 'open', title: 'beta?>', score: 2, urgent: true, createdAt: 2000, secret: 's' },
        {
            id: '10',
            userId: 'u1',
            state: 'open',
            title: '日本語?>',
            score: 3,
            urgent: true,
            createdAt: 3000,
            secret: 's',
        },
    ]
    const numAdapter = createListAdapter(rowsNumeric, { serial: true })
    const p1 = await listMod.listRecords(numAdapter.adapter, def, 'ticket', { limit: 1 }, [], 10, true)
    const p2 = await listMod.listRecords(
        numAdapter.adapter,
        def,
        'ticket',
        { limit: 1, cursor: p1.nextCursor ?? undefined },
        [],
        10,
        true,
    )
    const p3 = await listMod.listRecords(
        numAdapter.adapter,
        def,
        'ticket',
        { limit: 1, cursor: p2.nextCursor ?? undefined },
        [],
        10,
        true,
    )
    observe('unpaddedAndUrlSafeRoundTrip', {
        ids: [...p2.records.map((r) => r.id), ...p3.records.map((r) => r.id)],
        decodedHasPadding: (p1.nextCursor ?? '').includes('='),
    })
}

async function driveTieOverflowFirstQuery(listMod: ListModule, observe: Observe): Promise<void> {
    const def = makePaginationDefinition()
    const rows: RowSeed[] = [
        { id: 'id_e', userId: 'u1', state: 'open', title: 'e', score: 10, urgent: true, createdAt: 2000, secret: 's' },
        { id: 'id_d', userId: 'u1', state: 'open', title: 'd', score: 10, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_c', userId: 'u1', state: 'open', title: 'c', score: 10, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_b', userId: 'u1', state: 'open', title: 'b', score: 10, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_a', userId: 'u1', state: 'open', title: 'a', score: 10, urgent: true, createdAt: 1000, secret: 's' },
        { id: 'id_g', userId: 'u1', state: 'open', title: 'g', score: 30, urgent: true, createdAt: 3000, secret: 's' },
        { id: 'id_f', userId: 'u1', state: 'open', title: 'f', score: 20, urgent: true, createdAt: 2000, secret: 's' },
    ]
    const adapter = createListAdapter(rows, { serial: false, unsortedTies: true })
    const query: FeedbackListQuery = { limit: 2, orderBy: { field: 'score', direction: 'asc' } }

    const p1Res = await settled(() => listMod.listRecords(adapter.adapter, def, 'ticket', query, [], 10, false))
    if (!('returned' in p1Res)) {
        observe('page1', p1Res)
        return
    }
    const p1 = p1Res.returned as { records: { id: string }[]; hasMore: boolean; nextCursor: string | null }
    observe('page1', {
        ids: p1.records.map((r) => r.id),
        hasMore: p1.hasMore,
        limits: adapter.logs.map((l) => l.limit),
    })

    const callsBeforeP2 = adapter.logs.length
    const p2Res = await settled(() =>
        listMod.listRecords(
            adapter.adapter,
            def,
            'ticket',
            { ...query, cursor: p1.nextCursor ?? undefined },
            [],
            10,
            false,
        ),
    )
    if (!('returned' in p2Res)) {
        observe('page2FromEqualOnly', p2Res)
        return
    }
    const p2 = p2Res.returned as { records: { id: string }[]; hasMore: boolean; nextCursor: string | null }
    observe('page2FromEqualOnly', {
        ids: p2.records.map((r) => r.id),
        hasMore: p2.hasMore,
        findManyCalls: adapter.logs.length - callsBeforeP2,
        limits: adapter.logs.slice(callsBeforeP2).map((l) => l.limit),
    })

    const callsBeforeP3 = adapter.logs.length
    const p3Res = await settled(() =>
        listMod.listRecords(
            adapter.adapter,
            def,
            'ticket',
            { ...query, cursor: p2.nextCursor ?? undefined },
            [],
            10,
            false,
        ),
    )
    if (!('returned' in p3Res)) {
        observe('page3Mixed', p3Res)
        return
    }
    const p3 = p3Res.returned as { records: { id: string }[]; hasMore: boolean; nextCursor: string | null }
    observe('page3Mixed', {
        ids: p3.records.map((r) => r.id),
        hasMore: p3.hasMore,
        limits: adapter.logs.slice(callsBeforeP3).map((l) => l.limit),
    })

    const p4Res = await settled(() =>
        listMod.listRecords(
            adapter.adapter,
            def,
            'ticket',
            { ...query, cursor: p3.nextCursor ?? undefined },
            [],
            10,
            false,
        ),
    )
    if (!('returned' in p4Res)) {
        observe('page4Done', p4Res)
        return
    }
    const p4 = p4Res.returned as { records: { id: string }[]; hasMore: boolean }
    observe('page4Done', { ids: p4.records.map((r) => r.id), hasMore: p4.hasMore })
}

async function driveTailFallbackEmptyGroup(listMod: ListModule, observe: Observe): Promise<void> {
    const def = makePaginationDefinition()
    const rows: RowSeed[] = [
        { id: '05', userId: 'u1', state: 'open', title: 'prefix', score: 3, urgent: true, createdAt: 800, secret: 's' },
        { id: '1', userId: 'u1', state: 'open', title: 'x', score: 5, urgent: true, createdAt: 1000, secret: 's' },
        { id: '2', userId: 'u1', state: 'open', title: 'y', score: 5, urgent: true, createdAt: 1000, secret: 's' },
        { id: '10', userId: 'u1', state: 'open', title: 'z', score: 5, urgent: true, createdAt: 1000, secret: 's' },
    ]
    const anchorSeed = {
        id: '0',
        userId: 'u1',
        state: 'open',
        title: 'anchor',
        score: 1,
        urgent: true,
        createdAt: 500,
        secret: 's',
    }
    const fallbackAdapter = createListAdapter([anchorSeed, ...rows], {
        serial: true,
        unsortedTies: true,
        emptyTailGroup: true,
    })
    const query: FeedbackListQuery = { limit: 2, orderBy: { field: 'score', direction: 'asc' } }
    const startRes = await settled(() =>
        listMod.listRecords(fallbackAdapter.adapter, def, 'ticket', { ...query, limit: 1 }, [], 10, true),
    )
    if (!('returned' in startRes)) {
        observe('pageFallback', startRes)
        return
    }
    const startPage = startRes.returned as { nextCursor: string | null }
    const beforeCalls = fallbackAdapter.logs.length
    const pageRes = await settled(() =>
        listMod.listRecords(
            fallbackAdapter.adapter,
            def,
            'ticket',
            { ...query, cursor: startPage.nextCursor ?? undefined },
            [],
            10,
            true,
        ),
    )
    if (!('returned' in pageRes)) {
        observe('pageFallback', pageRes)
        return
    }
    const page = pageRes.returned as { records: { id: string }[]; hasMore: boolean }
    observe('pageFallback', {
        ids: page.records.map((r) => r.id),
        hasMore: page.hasMore,
        findManyCalls: fallbackAdapter.logs.length - beforeCalls,
        limits: fallbackAdapter.logs.slice(beforeCalls).map((l) => l.limit),
    })

    const dateRows: RowSeed[] = [
        { id: 'id_d', userId: 'u1', state: 'open', title: 'd', score: 1, urgent: true, createdAt: 2000, secret: 's' },
        { id: 'id_e', userId: 'u1', state: 'open', title: 'e', score: 1, urgent: true, createdAt: 2000, secret: 's' },
        { id: 'id_a', userId: 'u1', state: 'open', title: 'a', score: 1, urgent: true, createdAt: 1000, secret: 's' },
    ]
    const dateAdapter = createListAdapter(dateRows, { serial: false, unsortedTies: true })
    const datePageRes = await settled(() =>
        listMod.listRecords(
            dateAdapter.adapter,
            def,
            'ticket',
            { limit: 2, orderBy: { field: 'createdAt', direction: 'desc' } },
            [],
            10,
            false,
        ),
    )
    if (!('returned' in datePageRes)) {
        observe('dateDescWithTies', datePageRes)
        return
    }
    const datePage = datePageRes.returned as { records: { id: string }[]; hasMore: boolean }
    observe('dateDescWithTies', {
        ids: datePage.records.map((r) => r.id),
        hasMore: datePage.hasMore,
        limits: dateAdapter.logs.map((l) => l.limit),
    })
}

async function driveDateSameMsTies(listMod: ListModule, observe: Observe): Promise<void> {
    const def = makePaginationDefinition()
    const rows: RowSeed[] = [
        {
            id: 'id_e',
            userId: 'u1',
            state: 'open',
            title: 'e',
            score: 2,
            urgent: true,
            createdAt: 1_700_000_000_000,
            secret: 's',
        },
        {
            id: 'id_c',
            userId: 'u1',
            state: 'open',
            title: 'c',
            score: 1,
            urgent: true,
            createdAt: 1_700_000_000_000,
            secret: 's',
        },
        {
            id: 'id_a',
            userId: 'u1',
            state: 'open',
            title: 'a',
            score: 1,
            urgent: true,
            createdAt: 1_700_000_000_000,
            secret: 's',
        },
        {
            id: 'id_d',
            userId: 'u1',
            state: 'open',
            title: 'd',
            score: 2,
            urgent: true,
            createdAt: 1_700_000_000_000,
            secret: 's',
        },
        {
            id: 'id_b',
            userId: 'u1',
            state: 'open',
            title: 'b',
            score: 1,
            urgent: true,
            createdAt: 1_700_000_000_000,
            secret: 's',
        },
    ]
    const collectAll = async (direction: 'asc' | 'desc'): Promise<string[]> => {
        const adapter = createListAdapter(rows, { serial: false, unsortedTies: true })
        const ids: string[] = []
        let cursor: string | undefined
        for (let step = 0; step < 10; step += 1) {
            const page = await listMod.listRecords(
                adapter.adapter,
                def,
                'ticket',
                { limit: 2, orderBy: { field: 'createdAt', direction }, ...(cursor ? { cursor } : {}) },
                [],
                10,
                false,
            )
            for (const rec of page.records) ids.push(String(rec.id))
            if (!page.hasMore || !page.nextCursor) break
            cursor = page.nextCursor
        }
        return ids
    }

    try {
        const ascIds = await collectAll('asc')
        const descIds = await collectAll('desc')
        observe('dateAscTraversal', { ids: ascIds, allMatched: ascIds.length === 5 })
        observe('dateDescTraversal', { ids: descIds, allMatched: descIds.length === 5 })
    } catch (error) {
        observe('dateAscTraversal', toOutcome(error))
    }
}

oracleProperty({
    id: 'list/utf8-and-id-ordering',
    owns: ['packages/better-feedback/src/list.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every pair of strings, `compareUtf8` and `compareId` match exact UTF-8 byte order (serial numeric IDs when `serial = true`).',
        authority: 'list.ts (compareUtf8, compareId)',
        limits: 'None — full comparison contract over arbitrary, surrogate, and numeric ID strings.',
    },
    histories: {
        arbitrary: compareHistoryArb,
        states: ['generated', 'edge-surrogates', 'serial-ids'] as const,
        fixedSeeds: SEEDS,
        runs: 35,
        constructed: [
            {
                name: 'ascii-pairs',
                enters: ['generated'],
                build: () => ({
                    kind: 'generated',
                    pairs: [
                        ['alpha', 'beta'],
                        ['beta', 'alpha'],
                    ],
                }),
            },
            {
                name: 'edge-surrogates',
                enters: ['edge-surrogates'],
                build: () => ({
                    kind: 'edge-surrogates',
                    pairs: [
                        ['', 'a'],
                        ['a', 'ab'],
                        ['a', 'a'],
                        ['\ud7ff', '\ue000'],
                        ['\ud83d\ude00', '\ue000'],
                        ['x\ud83d\ude00', 'x\ue000'],
                        ['\ud83d\ude00', '\ud83d\ude00a'],
                        ['\ud83d\ude00', '\ud83d\ude01'],
                        ['\ud800\udc00', '\ud800\ue000'],
                    ],
                }),
            },
            {
                name: 'serial-ids',
                enters: ['serial-ids'],
                build: () => ({
                    kind: 'serial-ids',
                    pairs: [
                        ['2', '10'],
                        ['10', '2'],
                        ['100', '100'],
                    ],
                }),
            },
        ],
    },
    reached: (history) => [history.kind],
    model: buildOrderingModel,
    async driver(history, observe) {
        const listMod = await loadListModule(observe)
        if (!listMod) return
        const rows: unknown[] = []
        for (const [left, right] of history.pairs) {
            const cmpOutcome = outcome(() => listMod.compareUtf8(left, right))
            const revOutcome = outcome(() => listMod.compareUtf8(right, left))
            const serialOutcome = outcome(() => listMod.compareId(left, right, true))
            const nonSerialOutcome = outcome(() => listMod.compareId(left, right, false))
            if (
                !('returned' in cmpOutcome) ||
                !('returned' in revOutcome) ||
                !('returned' in serialOutcome) ||
                !('returned' in nonSerialOutcome)
            ) {
                observe('pairs', { cmpOutcome, revOutcome, serialOutcome, nonSerialOutcome })
                return
            }
            const utf8Sign = Math.sign(cmpOutcome.returned as number)
            const reverseSign = Math.sign(revOutcome.returned as number)
            const serialCmp = serialOutcome.returned as number
            const nonSerialSign = Math.sign(nonSerialOutcome.returned as number)
            rows.push({
                left,
                right,
                utf8Sign,
                reverseSign,
                antisymmetric: utf8Sign === -reverseSign || (utf8Sign === 0 && reverseSign === 0),
                serialValue: serialCmp,
                nonSerialSign,
            })
        }
        observe('pairs', rows)
    },
    check: traceCheck('list/utf8-and-id-ordering'),
    calibrations: [
        {
            name: 'rejects swapped surrogate vs PUA sign',
            law: 'list/utf8-and-id-ordering',
            history: { constructed: 'edge-surrogates' },
            corrupt: (trace) =>
                replaceAt(trace, 'pairs', (rows) =>
                    Array.isArray(rows)
                        ? rows.map((row) => ({ ...(row as Record<string, unknown>), utf8Sign: -1 }))
                        : rows,
                ),
        },
        {
            name: 'rejects lexical compare when serial is true',
            law: 'list/utf8-and-id-ordering',
            history: { constructed: 'serial-ids' },
            corrupt: (trace) =>
                replaceAt(trace, 'pairs', (rows) =>
                    Array.isArray(rows)
                        ? rows.map((row) => ({ ...(row as Record<string, unknown>), serialValue: 1 }))
                        : rows,
                ),
        },
    ],
})

oracleProperty({
    id: 'list/allowlist-validation',
    owns: ['packages/better-feedback/src/list.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every list allowlist configuration, `validateList` enforces <= 20 unique visible untransformed scalar fields, excludes nullable/boolean `orderBy` fields, and restricts `search` to string fields.',
        authority: 'list.ts (validateList, scalar)',
        limits: 'None — full configuration allowlist validation rules.',
    },
    histories: {
        arbitrary: fc.record({
            scenario: fc.constantFrom<AllowlistScenario>(...allowlistScenarios),
            extraStrings: fc.array(fc.constantFrom(...baseFieldNames), { minLength: 0, maxLength: 3 }),
        }),
        states: allowlistScenarios,
        fixedSeeds: SEEDS,
        runs: 30,
        constructed: allowlistScenarios.map((scenario) => ({
            name: scenario,
            enters: [scenario],
            build: () => ({ scenario, extraStrings: [] }),
        })),
    },
    reached: (history) => [history.scenario],
    model: buildAllowlistModel,
    async driver(history, observe) {
        const listMod = await loadListModule(observe)
        if (!listMod) return
        for (const [label, def] of getAllowlistDefs(history)) {
            observe(label, allowlistOutcome(runValidateCase(listMod, def)))
        }
    },
    check: traceCheck('list/allowlist-validation'),
    calibrations: [
        {
            name: 'rejects allowing 21 filters',
            law: 'list/allowlist-validation',
            history: { constructed: 'boundary-20-and-21' },
            corrupt: (trace) => replaceAt(trace, 'filters21', () => 'ok'),
        },
        {
            name: 'rejects allowing boolean orderBy',
            law: 'list/allowlist-validation',
            history: { constructed: 'order-by-restrictions' },
            corrupt: (trace) => replaceAt(trace, 'booleanField', () => 'ok'),
        },
    ],
})

oracleProperty({
    id: 'list/query-scope-cursor-and-pagination',
    owns: ['packages/better-feedback/src/list.ts'],
    work: { ratio: 1 },
    law: {
        statement:
            'For every `listRecords` query and policy scope, validation, DB-level `policyScope` preservation, cursor binding, keyset pagination with deterministic ID tie-breaking, `tailFallback`, and filtered counts match the reference query engine.',
        authority: 'list.ts (listRecords, orderTies, decodeBase64Url)',
        limits: 'Single-thread deterministic adapter; concurrent insert anomalies between queries are modeled only at the 3rd-query empty `tailGroup` boundary.',
    },
    histories: {
        arbitrary: paginationHistoryArb,
        states: paginationScenarios,
        fixedSeeds: SEEDS,
        runs: 45,
        constructed: [
            {
                name: 'generated-traversal',
                enters: ['generated-traversal'],
                build: () => ({
                    scenario: 'generated-traversal',
                    serial: false,
                    maxPage: 3,
                    limit: 2,
                    orderField: 'score',
                    direction: 'asc',
                    stateFilter: 'open',
                    scoreMin: undefined,
                    searchTerm: undefined,
                    includeCount: true,
                    scopeUserId: 'u1',
                    rows: makeFixedRows(5, false),
                }),
            },
            {
                name: 'limit-and-query-rejections',
                enters: ['limit-and-query-rejections'],
                build: () => ({
                    scenario: 'limit-and-query-rejections',
                    serial: true,
                    maxPage: 10,
                    limit: undefined,
                    orderField: 'id',
                    direction: 'asc',
                    stateFilter: undefined,
                    scoreMin: undefined,
                    searchTerm: undefined,
                    includeCount: false,
                    scopeUserId: null,
                    rows: [],
                }),
            },
            {
                name: 'cursor-tamper-and-mismatch',
                enters: ['cursor-tamper-and-mismatch'],
                build: () => ({
                    scenario: 'cursor-tamper-and-mismatch',
                    serial: true,
                    maxPage: 10,
                    limit: undefined,
                    orderField: 'title',
                    direction: 'asc',
                    stateFilter: undefined,
                    scoreMin: undefined,
                    searchTerm: undefined,
                    includeCount: false,
                    scopeUserId: 'u1',
                    rows: [],
                }),
            },
            {
                name: 'tie-overflow-first-query',
                enters: ['tie-overflow-first-query'],
                build: () => ({
                    scenario: 'tie-overflow-first-query',
                    serial: false,
                    maxPage: 10,
                    limit: undefined,
                    orderField: 'score',
                    direction: 'asc',
                    stateFilter: undefined,
                    scoreMin: undefined,
                    searchTerm: undefined,
                    includeCount: false,
                    scopeUserId: null,
                    rows: [],
                }),
            },
            {
                name: 'tail-fallback-empty-group',
                enters: ['tail-fallback-empty-group'],
                build: () => ({
                    scenario: 'tail-fallback-empty-group',
                    serial: true,
                    maxPage: 10,
                    limit: undefined,
                    orderField: 'score',
                    direction: 'asc',
                    stateFilter: undefined,
                    scoreMin: undefined,
                    searchTerm: undefined,
                    includeCount: false,
                    scopeUserId: null,
                    rows: [],
                }),
            },
            {
                name: 'date-same-ms-ties',
                enters: ['date-same-ms-ties'],
                build: () => ({
                    scenario: 'date-same-ms-ties',
                    serial: false,
                    maxPage: 10,
                    limit: undefined,
                    orderField: 'createdAt',
                    direction: 'asc',
                    stateFilter: undefined,
                    scoreMin: undefined,
                    searchTerm: undefined,
                    includeCount: false,
                    scopeUserId: null,
                    rows: [],
                }),
            },
        ],
    },
    reached: (history) => [history.scenario],
    model: buildPaginationModel,
    async driver(history, observe) {
        const listMod = await loadListModule(observe)
        if (!listMod) return
        switch (history.scenario) {
            case 'generated-traversal':
                await driveTraversal(listMod, history, observe)
                return
            case 'limit-and-query-rejections':
                await driveLimitAndQueryRejections(listMod, observe)
                return
            case 'cursor-tamper-and-mismatch':
                await driveCursorTamperAndMismatch(listMod, observe)
                return
            case 'tie-overflow-first-query':
                await driveTieOverflowFirstQuery(listMod, observe)
                return
            case 'tail-fallback-empty-group':
                await driveTailFallbackEmptyGroup(listMod, observe)
                return
            case 'date-same-ms-ties':
                await driveDateSameMsTies(listMod, observe)
                return
        }
    },
    check: traceCheck('list/query-scope-cursor-and-pagination'),
    calibrations: [
        {
            name: 'rejects mismatched filter cursor acceptance',
            law: 'list/query-scope-cursor-and-pagination',
            history: { constructed: 'cursor-tamper-and-mismatch' },
            corrupt: (trace) => replaceAt(trace, 'mismatchOnFilter', () => ({ returned: { records: [] } })),
        },
        {
            name: 'rejects unstable date tie ordering',
            law: 'list/query-scope-cursor-and-pagination',
            history: { constructed: 'date-same-ms-ties' },
            corrupt: (trace) =>
                replaceAt(trace, 'dateAscTraversal', () => ({
                    ids: ['id_e', 'id_b', 'id_a', 'id_c', 'id_d'],
                    allMatched: true,
                })),
        },
    ],
})
