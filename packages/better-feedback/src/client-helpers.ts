import type {
    FeedbackDefinition,
    FeedbackHookResult,
    FeedbackInput,
    FeedbackListQuery,
    FeedbackRecord,
    FeedbackScopeTerm,
} from './types'

export type FeedbackError = {
    code?: string | undefined
    message?: string | undefined
    status?: number | undefined
    statusText?: string | undefined
}

export type FeedbackFetchResponse<T> = { data: T; error: null } | { data: null; error: FeedbackError }

export type NormalizedCreateResult<D = FeedbackDefinition, K extends string = string> = {
    model: K
    id: string
    accepted: true
    replayed: boolean
    revision: number | null
    record: (D extends FeedbackDefinition ? FeedbackRecord<D> : D) | null
    output: 'ok' | 'failed' | null
    hooks: FeedbackHookResult | null
}

export type FeedbackSubmitterOptions = {
    generateKey?: (() => string) | undefined
}

export type FeedbackSubmitter<
    D = FeedbackDefinition,
    K extends string = string,
    TInput = D extends FeedbackDefinition ? FeedbackInput<D['fields']> : Record<string, unknown>,
> = {
    readonly pendingKey: string | null
    submit: (data: TInput) => Promise<FeedbackFetchResponse<NormalizedCreateResult<D, K>>>
    reset: () => void
}

type RawCreateResult<K extends string = string, R = unknown> =
    | {
          model: K
          id: string
          revision: number
          record: R | null
          output: 'ok' | 'failed'
          hooks: FeedbackHookResult
          changed: boolean
          accepted: true
          replayed: false
      }
    | {
          model: K
          id: string
          accepted: true
          replayed: true
      }

type ExtractResultModel<T> = Extract<T, { replayed: false }> extends { model: infer K extends string } ? K : string
type ExtractResultRecord<T> =
    Extract<T, { replayed: false }> extends { record: (infer R) | null } ? Exclude<R, null> : Record<string, unknown>

const keyPattern = /^[A-Za-z0-9_-]{16,128}$/u

function canonicalValue(value: unknown, seen = new Set<object>()): unknown {
    if (value === undefined) return ['u']
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') {
        if (Number.isNaN(value)) return ['n', 'NaN']
        if (Object.is(value, -0)) return 0
        return Number.isFinite(value) ? value : ['n', String(value)]
    }
    if (typeof value === 'bigint') return ['b', value.toString()]
    if (value instanceof Date) return ['d', Number.isFinite(value.getTime()) ? value.toISOString() : 'invalid']
    if (typeof value === 'symbol') return ['s', value.description ?? '']
    if (typeof value === 'function') return ['f', value.name]
    if (typeof value !== 'object') return ['x']
    if (seen.has(value)) return ['cycle']
    seen.add(value)
    if (Array.isArray(value)) {
        const out = value.map((item) => canonicalValue(item, seen))
        seen.delete(value)
        return ['a', out]
    }
    const proto: unknown = Object.getPrototypeOf(value)
    if (
        proto !== Object.prototype &&
        proto !== null &&
        'toJSON' in value &&
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Non-plain object with toJSON method.
        typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Checked callable above.
        const serialized = (value as { toJSON: () => unknown }).toJSON()
        const normalized = canonicalValue(serialized, seen)
        seen.delete(value)
        return ['j', normalized]
    }
    const entries: [string, unknown][] = []
    for (const key of Object.keys(value).toSorted()) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Key comes from Object.keys(value) on a non-null object.
        const child = (value as Record<string, unknown>)[key]
        if (child === undefined) continue
        entries.push([key, canonicalValue(child, seen)])
    }
    seen.delete(value)
    return ['o', entries]
}

function canonicalSignature(value: unknown): string {
    return JSON.stringify(canonicalValue(value))
}

function normalizeCreateResult<D, K extends string>(
    raw: RawCreateResult<K, D extends FeedbackDefinition ? FeedbackRecord<D> : D>,
): NormalizedCreateResult<D, K> {
    if (raw.replayed) {
        return {
            model: raw.model,
            id: raw.id,
            accepted: true,
            replayed: true,
            revision: null,
            record: null,
            output: null,
            hooks: null,
        }
    }
    return {
        model: raw.model,
        id: raw.id,
        accepted: true,
        replayed: false,
        revision: raw.revision,
        record: raw.output === 'failed' ? null : raw.record,
        output: raw.output,
        hooks: raw.hooks,
    }
}

type CreateInputData<Fn> = Fn extends (input: infer Arg, ...rest: never[]) => unknown
    ? Arg extends { data: infer D }
        ? D
        : Record<string, unknown>
    : Record<string, unknown>

type CreateResultFromFn<Fn> = Fn extends (
    input: never,
    fetchOptions?: { throw?: false },
) => Promise<FeedbackFetchResponse<infer R>>
    ? R
    : Fn extends (...args: never[]) => Promise<FeedbackFetchResponse<infer R>>
      ? R
      : RawCreateResult

/** Manages idempotency key lifecycle, identical-retry key reuse, field-edit key rotation, and in-flight deduplication. */
export function createFeedbackSubmitter<
    Fn extends (input: { data: never; idempotencyKey: string }) => Promise<FeedbackFetchResponse<RawCreateResult>>,
>(
    createFn: Fn,
    options?: FeedbackSubmitterOptions,
): FeedbackSubmitter<
    ExtractResultRecord<CreateResultFromFn<Fn>>,
    ExtractResultModel<CreateResultFromFn<Fn>>,
    CreateInputData<Fn>
>
export function createFeedbackSubmitter(
    createFn: (input: { data: never; idempotencyKey: string }) => Promise<FeedbackFetchResponse<RawCreateResult>>,
    options?: FeedbackSubmitterOptions,
): FeedbackSubmitter<unknown, string, unknown> {
    const generateKey = options?.generateKey ?? (() => crypto.randomUUID())
    type Normalized = NormalizedCreateResult<unknown>
    let activeKey: string | null = null
    let activeSignature: string | null = null
    let inFlight: { signature: string; promise: Promise<FeedbackFetchResponse<Normalized>>; token: object } | null =
        null
    const clearInFlight = (token: object) => {
        if (inFlight?.token === token) {
            inFlight = null
        }
    }

    return {
        get pendingKey() {
            return activeKey
        },
        submit(data: unknown) {
            const signature = canonicalSignature(data)
            if (inFlight) {
                if (inFlight.signature === signature) {
                    return inFlight.promise
                }
                return Promise.resolve({
                    data: null,
                    error: {
                        code: 'FEEDBACK_SUBMISSION_IN_FLIGHT',
                        status: 409,
                        message: 'A different submission is already in progress',
                    },
                })
            }
            if (activeKey === null || activeSignature !== signature) {
                const candidate = generateKey()
                if (!keyPattern.test(candidate)) {
                    throw new Error('Feedback submitter idempotencyKey must be 16-128 ASCII [A-Za-z0-9_-] characters')
                }
                activeKey = candidate
                activeSignature = signature
            }
            const keyForAttempt = activeKey
            const attemptToken = {}
            const pending = (async (): Promise<FeedbackFetchResponse<Normalized>> => {
                try {
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Public overloads enforce exact TInput compatibility with createFn.
                    const response = await createFn({ data: data as never, idempotencyKey: keyForAttempt })
                    if (response.error !== null) {
                        if (response.error.code === 'FEEDBACK_IDEMPOTENCY_CONFLICT' && activeKey === keyForAttempt) {
                            activeKey = null
                            activeSignature = null
                        }
                        return { data: null, error: response.error }
                    }
                    if (activeKey === keyForAttempt) {
                        activeKey = null
                        activeSignature = null
                    }
                    const normalized = normalizeCreateResult(response.data)
                    return { data: normalized, error: null }
                } catch (error) {
                    return {
                        data: null,
                        error: {
                            code: 'FEEDBACK_REQUEST_FAILED',
                            message: error instanceof Error ? error.message : 'Feedback submission failed',
                        },
                    }
                } finally {
                    clearInFlight(attemptToken)
                }
            })()
            inFlight = { signature, promise: pending, token: attemptToken }
            return pending
        },
        reset() {
            activeKey = null
            activeSignature = null
            inFlight = null
        },
    }
}

export type FeedbackConflictPolicy<D = FeedbackDefinition> = {
    onConflict: 'reload' | 'retry'
    read: (target: { id: string }) => Promise<
        FeedbackFetchResponse<{
            record: D extends FeedbackDefinition ? FeedbackRecord<D> : D
        }>
    >
    retryIf?: ((latest: D extends FeedbackDefinition ? FeedbackRecord<D> : D) => boolean | Promise<boolean>) | undefined
}

export type FeedbackMutateOutcome<TData, D = FeedbackDefinition> = {
    data: TData | null
    error: FeedbackError | null
    conflict: boolean
    latest: (D extends FeedbackDefinition ? FeedbackRecord<D> : D) | null
}

function isConflictError(error: FeedbackError): boolean {
    return error.status === 409 || error.code === 'FEEDBACK_CONFLICT'
}

/** Runs an optimistic-locked mutation with optional conflict reload or conditional single retry. */
export async function mutateFeedbackRecord<TData, D = FeedbackDefinition>(
    record: { id: string; revision: number },
    mutateFn: (target: { id: string; revision: number }) => Promise<FeedbackFetchResponse<TData>>,
    conflictPolicy?: FeedbackConflictPolicy<D>,
): Promise<FeedbackMutateOutcome<TData, D>> {
    const first = await mutateFn({ id: record.id, revision: record.revision })
    if (first.error === null) {
        return { data: first.data, error: null, conflict: false, latest: null }
    }
    const conflict = isConflictError(first.error)
    if (!conflict || !conflictPolicy) {
        return { data: null, error: first.error, conflict, latest: null }
    }
    const reloaded = await conflictPolicy.read({ id: record.id })
    if (reloaded.error !== null) {
        return { data: null, error: reloaded.error, conflict: true, latest: null }
    }
    const latest = reloaded.data.record
    if (conflictPolicy.onConflict === 'reload') {
        return { data: null, error: first.error, conflict: true, latest }
    }
    const shouldRetry = conflictPolicy.retryIf ? await conflictPolicy.retryIf(latest) : true
    if (!shouldRetry) {
        return { data: null, error: first.error, conflict: true, latest }
    }
    const latestRevision =
        latest !== null && typeof latest === 'object' && 'revision' in latest && typeof latest.revision === 'number'
            ? latest.revision
            : record.revision
    const retried = await mutateFn({ id: record.id, revision: latestRevision })
    if (retried.error === null) {
        let updatedLatest = latest
        if (retried.data !== null && typeof retried.data === 'object' && 'record' in retried.data) {
            const retriedRecord = retried.data.record
            if (retriedRecord !== null && retriedRecord !== undefined) {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Successful mutation responses returning a record match FeedbackRecord<D>.
                updatedLatest = retriedRecord as D extends FeedbackDefinition ? FeedbackRecord<D> : D
            }
        }
        return { data: retried.data, error: null, conflict: false, latest: updatedLatest }
    }
    return { data: null, error: retried.error, conflict: isConflictError(retried.error), latest }
}

export type FeedbackBulkItemInput = {
    operation: 'update' | 'transition' | 'delete'
    id: string
    state?: string | undefined
}

export type FeedbackBulkEntryResult<R> =
    | {
          status: 'success'
          result:
              | {
                    id: string
                    revision: number
                    record: R | null
                    output: 'ok' | 'failed'
                }
              | {
                    deleted: true
                }
      }
    | {
          status: 'failed'
          id: string
          error: { code: string; message: string }
      }

export type FeedbackBulkApplyResult<R> = {
    records: R[]
    conflictIds: string[]
    outputFailedIds: string[]
    failures: { id: string; code: string; message: string }[]
}

/** Positionally reconciles an ordered `bulk` response into an immutable copy of `records`. */
export function applyFeedbackBulkResult<R extends { id: string; revision: number; state?: string }>(
    records: readonly R[],
    items: readonly FeedbackBulkItemInput[],
    bulkResult: { results: readonly FeedbackBulkEntryResult<R>[] },
): FeedbackBulkApplyResult<R> {
    if (items.length !== bulkResult.results.length) {
        throw new RangeError(
            `Bulk items length (${items.length}) does not match bulk results length (${bulkResult.results.length})`,
        )
    }
    const next = [...records]
    const failures: { id: string; code: string; message: string }[] = []
    const conflictIds: string[] = []
    const conflictSeen = new Set<string>()
    const outputFailedIds: string[] = []
    const outputFailedSeen = new Set<string>()
    for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        const entry = bulkResult.results[i]!
        if (entry.status === 'failed') {
            if (entry.id !== item.id) {
                throw new RangeError(`Bulk failure ID mismatch at index ${i}: expected ${item.id}, got ${entry.id}`)
            }
            failures.push({ id: entry.id, code: entry.error.code, message: entry.error.message })
            if (entry.error.code === 'FEEDBACK_CONFLICT' && !conflictSeen.has(entry.id)) {
                conflictSeen.add(entry.id)
                conflictIds.push(entry.id)
            }
            continue
        }
        const result = entry.result
        if (!('id' in result)) {
            if (item.operation !== 'delete') {
                throw new RangeError(
                    `Bulk result operation mismatch at index ${i}: expected ${item.operation} for ${item.id}, got delete`,
                )
            }
            const idx = next.findIndex((row) => row.id === item.id)
            if (idx !== -1) next.splice(idx, 1)
            continue
        }
        if (item.operation === 'delete') {
            throw new RangeError(
                `Bulk result operation mismatch at index ${i}: expected delete for ${item.id}, got mutation`,
            )
        }
        if (result.id !== item.id) {
            throw new RangeError(`Bulk result ID mismatch at index ${i}: expected ${item.id}, got ${result.id}`)
        }
        const idx = next.findIndex((row) => row.id === result.id)
        if (result.record !== null) {
            if (idx !== -1) next[idx] = result.record
        } else {
            if (!outputFailedSeen.has(result.id)) {
                outputFailedSeen.add(result.id)
                outputFailedIds.push(result.id)
            }
            if (idx !== -1) {
                next[idx] = {
                    ...next[idx]!,
                    ...(item.operation === 'transition' && typeof item.state === 'string' ? { state: item.state } : {}),
                    revision: result.revision,
                }
            }
        }
    }
    return { records: next, conflictIds, outputFailedIds, failures }
}

type IsWideDefinition<D extends FeedbackDefinition> = string extends keyof D['fields'] ? true : false
type ListFilters<D extends FeedbackDefinition> =
    IsWideDefinition<D> extends true
        ? string
        : D extends { list: { filters: readonly (infer F extends string)[] } }
          ? F
          : never
type ListOrderBy<D extends FeedbackDefinition> =
    IsWideDefinition<D> extends true
        ? string
        : D extends { list: { orderBy: readonly (infer O extends string)[] } }
          ? O | 'id'
          : 'id'
type ListSearch<D extends FeedbackDefinition> =
    IsWideDefinition<D> extends true
        ? string
        : D extends { list: { search: readonly (infer S extends string)[] } }
          ? S
          : never
type ListCount<D extends FeedbackDefinition> =
    IsWideDefinition<D> extends true ? boolean : D extends { list: { count: true } } ? boolean : false

export type FeedbackFilterMapValue =
    | string
    | number
    | boolean
    | Date
    | null
    | readonly string[]
    | readonly number[]
    | undefined

export type FeedbackFriendlyScopeTerm<F extends string = string> = Omit<FeedbackScopeTerm, 'field'> & {
    field: F
}

export type FeedbackFriendlyListQuery<D extends FeedbackDefinition = FeedbackDefinition> = {
    cursor?: string | null | undefined
    limit?: number | undefined
    filters?:
        | ([ListFilters<D>] extends [never]
              ? never
              : | readonly FeedbackFriendlyScopeTerm<ListFilters<D>>[]
                | Partial<Record<ListFilters<D>, FeedbackFilterMapValue>>)
        | undefined
    orderBy?: { field: ListOrderBy<D>; direction: 'asc' | 'desc' } | undefined
    search?: ([ListSearch<D>] extends [never] ? never : { field: ListSearch<D>; term: string }) | undefined
    count?: ListCount<D> | undefined
}

function isScalarFilterValue(value: unknown): value is string | number | boolean | Date | null {
    return (
        typeof value === 'string' ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean' ||
        (value instanceof Date && Number.isFinite(value.getTime())) ||
        value === null
    )
}

function isFilterArrayValue(value: unknown): value is readonly string[] | readonly number[] {
    return (
        Array.isArray(value) &&
        (value.every((item) => typeof item === 'string') ||
            value.every((item) => typeof item === 'number' && Number.isFinite(item)))
    )
}

/** Normalizes flat filter maps, strips wildcard characters in `search.term`, and omits empty/undefined keys. */
export function buildFeedbackListQuery<D extends FeedbackDefinition = FeedbackDefinition>(
    query?: FeedbackFriendlyListQuery<D>,
): FeedbackListQuery {
    if (!query) return {}
    const out: FeedbackListQuery = {}
    if (typeof query.cursor === 'string') {
        const cursor = query.cursor.trim()
        if (cursor.length > 0) out.cursor = cursor
    }
    if (query.limit !== undefined) {
        out.limit = query.limit
    }
    if (query.filters !== undefined) {
        const normalizedFilters: FeedbackScopeTerm[] = []
        if (Array.isArray(query.filters)) {
            for (const term of query.filters) {
                if (term === undefined) continue
                if (Array.isArray(term.value)) {
                    if (term.value.length === 0 || !isFilterArrayValue(term.value)) continue
                } else if (!isScalarFilterValue(term.value)) {
                    continue
                }
                normalizedFilters.push({
                    field: term.field,
                    value: term.value,
                    ...(term.operator !== undefined ? { operator: term.operator } : {}),
                })
            }
        } else if (typeof query.filters === 'object' && query.filters !== null) {
            for (const [field, value] of Object.entries(query.filters)) {
                if (value === undefined) continue
                if (Array.isArray(value)) {
                    if (value.length > 0 && isFilterArrayValue(value)) {
                        normalizedFilters.push({ field, operator: 'in', value })
                    }
                } else if (isScalarFilterValue(value)) {
                    normalizedFilters.push({ field, value })
                }
            }
        }
        if (normalizedFilters.length > 0) {
            out.filters = normalizedFilters
        }
    }
    if (query.orderBy !== undefined) {
        out.orderBy = { field: query.orderBy.field, direction: query.orderBy.direction }
    }
    if (query.search !== undefined) {
        const term = query.search.term.replace(/[%_\\]/gu, '').trim()
        if (term.length > 0) {
            out.search = { field: query.search.field, term }
        }
    }
    if (query.count !== undefined) {
        out.count = query.count
    }
    return out
}
