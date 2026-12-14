import type { DBFieldAttribute, DBPrimitive, InferDBValueType } from '@better-auth/core/db'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Session, User } from 'better-auth'

export type ContactJsonValue =
    | null
    | string
    | number
    | boolean
    | ContactJsonValue[]
    | { [key: string]: ContactJsonValue }
type NativeValue<T extends DBFieldAttribute['type']> = T extends 'json'
    ? ContactJsonValue[] | { [key: string]: ContactJsonValue }
    : InferDBValueType<T>
// Native adapters can decode the transform's result after invoking it. JSON decoding is
// explicit in this plugin; date/boolean normalization still depends on adapter capabilities.
type DecodedOutput<F extends DBFieldAttribute, R> = F extends { references: { field: 'id' } }
    ? R extends null | undefined
        ? R
        : string
    : F['type'] extends 'json' | 'string[]' | 'number[]'
      ? R extends string
          ? ContactJsonValue
          : R
      : F['type'] extends 'date'
        ? R extends string
            ? R | Date
            : R
        : F['type'] extends 'boolean'
          ? R extends number
              ? R | boolean
              : R
          : R
type AdapterOutput<F extends DBFieldAttribute> = DecodedOutput<
    F,
    F extends { transform: { output: (...args: never[]) => infer R } } ? Awaited<R> : NativeValue<F['type']>
>
export type ContactSession = { user: User & Record<string, unknown>; session: Session } | null
export type ContactOperation = 'create' | 'list' | 'read' | 'update' | 'transition' | 'delete'
export type StoredRecord = {
    id: string
    userId: string | null
    state: string
    revision: number
    createdAt: Date
    updatedAt: Date
} & Record<string, unknown>
export type ContactScopeTerm = {
    field: string
    operator?: 'eq' | 'ne' | 'in' | 'lt' | 'lte' | 'gt' | 'gte'
    value: string | number | boolean | Date | null | string[] | number[]
}
export type ContactScope = { where: readonly ContactScopeTerm[] }
export type ContactAccessContext = {
    model: string
    operation: ContactOperation
    session: ContactSession
    record: Readonly<StoredRecord> | null
    changes: Readonly<Record<string, unknown>>
    targetState: string | null
    headers: Headers
}
export type ContactPolicy = (context: ContactAccessContext) => boolean | Promise<boolean>
export type ContactListPolicy = (context: ContactAccessContext) => false | ContactScope | Promise<false | ContactScope>
export type ContactHookContext = ContactAccessContext & { previous: Readonly<StoredRecord> | null }
export type ContactHook = (context: ContactHookContext) => void | Promise<void>
export type ContactResolveContext<K extends string = string, D extends ContactDefinition | undefined = undefined> = {
    model: K
    operation: 'create'
    session: ContactSession
    headers: Headers
    changes: D extends ContactDefinition ? ContactChanges<D['fields']> : Readonly<Record<string, unknown>>
    targetState: D extends ContactDefinition ? keyof D['states'] & string : string
}
export type ContactField = DBFieldAttribute & {
    validate?: StandardSchemaV1
    resolve?: (context: ContactResolveContext) => DBPrimitive | Promise<DBPrimitive>
}
export type ContactFields = Record<string, ContactField>
export type ContactModel = {
    fields: ContactFields
    schema?: {
        modelName?: string
        fields?: Partial<
            Record<'state' | 'revision' | 'createdAt' | 'updatedAt', Pick<DBFieldAttribute, 'fieldName'>>
        > & {
            userId?: Pick<DBFieldAttribute, 'fieldName' | 'references'>
        }
    }
    list?: {
        filters?: readonly string[]
        orderBy?: readonly string[]
        search?: readonly string[]
        count?: boolean
    }
    validate?: StandardSchemaV1
    idempotency?:
        | false
        | {
              /** Optional additional restriction on receipt-only replay; receives the current record. */
              replay?: ContactPolicy
              /** Resolve a verified anonymous identity, never a raw client-selected scope. */
              anonymousScope?: (
                  context: Pick<ContactAccessContext, 'model' | 'headers'>,
              ) => string | null | Promise<string | null>
          }
    states: Record<
        string,
        {
            default?: boolean
            hooks?: {
                beforeEnter?: ContactHook
                afterEnter?: ContactHook
                beforeLeave?: ContactHook
                afterLeave?: ContactHook
            }
        }
    >
    access?: { [O in ContactOperation]?: O extends 'list' ? ContactListPolicy : ContactPolicy }
    hooks?: { [O in ContactOperation]?: { before?: ContactHook; after?: ContactHook } }
}
export type ContactModels = Record<string, ContactModel>
export type ContactDefinition = { fields: ContactFields; states: Record<string, unknown>; idempotency?: unknown }
export type ContactDefinitions = Record<string, ContactDefinition>
type ContactStateHooks = {
    beforeEnter?: ContactHook
    afterEnter?: ContactHook
    beforeLeave?: ContactHook
    afterLeave?: ContactHook
}
export type ContactModelDefaults<
    S extends Record<string, { default?: boolean; hooks?: ContactStateHooks }> = Record<
        string,
        { default?: boolean; hooks?: ContactStateHooks }
    >,
> = {
    schema?: Omit<NonNullable<ContactModel['schema']>, 'modelName'>
    list?: ContactModel['list']
    idempotency?: ContactModel['idempotency']
    states?: S
    access?: ContactModel['access']
    hooks?: ContactModel['hooks']
}
export type ContactOptions<M extends ContactModels> = {
    models: M
    defaults?: ContactModelDefaults
    limits?: { maxBytes?: number; maxBulk?: number; maxPage?: number; createsPerMinute?: number | false }
    /** Runs for HTTP and direct API creation. Use a shared atomic rate limiter in production. */
    guard?: (context: ContactAccessContext) => void | Promise<void>
    onHookError?: (event: { model: string; id: string | null; hook: string; error: unknown }) => void | Promise<void>
}

/** Adapter output, before response validators and returned-field filtering. Available only on the server. */
export type ContactStoredRecord<D extends ContactDefinition> = Pick<
    StoredRecord,
    'id' | 'userId' | 'revision' | 'createdAt' | 'updatedAt'
> & { state: keyof D['states'] & string } & {
    [K in keyof D['fields']]:
        | AdapterOutput<D['fields'][K]>
        | (D['fields'][K] extends { required: false } ? null | undefined : never)
}
type ValidatedOutput<F extends ContactField, S extends StandardSchemaV1> = F['type'] extends 'date'
    ? | Exclude<StandardSchemaV1.InferOutput<S>, string>
      | (Extract<StandardSchemaV1.InferOutput<S>, string> extends never ? never : Date)
    : StandardSchemaV1.InferOutput<S>
type PreparedValue<F extends ContactField> = F extends { validate: infer S extends StandardSchemaV1 }
    ? ValidatedOutput<F, S>
    : F extends { validator: { input: infer S extends StandardSchemaV1 } }
      ? ValidatedOutput<F, S>
      : NativeValue<F['type']>
/** Validated native values before adapter input transforms. Partial on updates and receipt replays. */
export type ContactChanges<F extends ContactFields> = Readonly<
    Partial<{
        [K in keyof F]: PreparedValue<F[K]> | (F[K] extends { required: false } ? null : never)
    }>
>
/** Validated and resolved native values available inside create lifecycle hooks. */
export type ContactCreateChanges<F extends ContactFields> = Readonly<
    {
        [K in keyof F as F[K] extends { required: false } ? never : K]: Exclude<PreparedValue<F[K]>, undefined>
    } & {
        [K in keyof F as F[K] extends { required: false } ? K : never]?: PreparedValue<F[K]> | null
    }
>
export type ContactModelContext<
    K extends string,
    D extends ContactDefinition,
    O extends ContactOperation = ContactOperation,
> = Omit<ContactAccessContext, 'model' | 'operation' | 'record' | 'changes' | 'targetState'> & {
    model: K
    operation: O
    record: Readonly<ContactStoredRecord<D>> | null
    changes: ContactChanges<D['fields']>
    targetState: (keyof D['states'] & string) | null
}
export type ContactModelHookContext<
    K extends string,
    D extends ContactDefinition,
    O extends ContactOperation = ContactOperation,
> = Omit<ContactModelContext<K, D, O>, 'changes'> & {
    changes: [O] extends ['create'] ? ContactCreateChanges<D['fields']> : ContactChanges<D['fields']>
    previous: Readonly<ContactStoredRecord<D>> | null
}
type ModelHook<K extends string, D extends ContactDefinition, O extends ContactOperation = ContactOperation> = (
    context: ContactModelHookContext<K, D, O>,
) => void | Promise<void>
type ModelAccess<K extends string, D extends ContactDefinition> = {
    [O in ContactOperation]?: (
        context: ContactModelContext<K, D, O>,
    ) => O extends 'list' ? false | ContactScope | Promise<false | ContactScope> : boolean | Promise<boolean>
}
type ModelHooks<K extends string, D extends ContactDefinition> = {
    [O in ContactOperation]?: { before?: ModelHook<K, D, O>; after?: ModelHook<K, D, O> }
}
type Definition<F extends ContactFields, S> = { fields: F; states: { [T in keyof S & string]: { default?: boolean } } }
type HasExplicitStates<T> = [T] extends [never]
    ? false
    : unknown extends T
      ? false
      : [keyof T] extends [never]
        ? false
        : Record<string, unknown> extends T
          ? false
          : [T[keyof T]] extends [never]
            ? false
            : true
type EffectiveStates<S, DS, K> = K extends keyof S ? (HasExplicitStates<S[K]> extends true ? S[K] : DS) : DS
type HasExplicitIdempotency<I, K extends PropertyKey> = string extends keyof I
    ? false
    : K extends keyof I
      ? [Exclude<I[K], undefined>] extends [never]
          ? false
          : unknown extends I[K]
            ? false
            : true
      : false
type EffectiveIdempotency<I, DI, K extends PropertyKey> =
    HasExplicitIdempotency<I, K> extends true ? I[K & keyof I] : DI
type IsIdempotencyDisabled<V> = [V] extends [never] ? false : [V] extends [false] ? true : false
export type InferredModels<
    F extends Record<string, ContactFields>,
    S extends Record<string, unknown>,
    I extends Record<string, unknown>,
    DS extends Record<string, unknown> = Record<string, never>,
    DI = undefined,
> = {
    [K in keyof F & string]: Definition<F[K], EffectiveStates<S, DS, K>> &
        (IsIdempotencyDisabled<EffectiveIdempotency<I, DI, K>> extends true ? { idempotency: false } : {})
}
/** Separate reverse mappings retain field values and state keys while contextually typing inline callbacks. */
export type InferredContactOptions<
    F extends Record<string, ContactFields>,
    S extends Record<string, unknown> = Record<string, never>,
    I extends Record<string, unknown> = Record<string, never>,
    DS extends Record<string, unknown> = Record<string, never>,
    DI extends ContactModel['idempotency'] = undefined,
> = {
    defaults?: {
        schema?: Omit<NonNullable<ContactModel['schema']>, 'modelName'>
        list?: ContactModel['list']
        idempotency?: DI & ContactModel['idempotency']
        states?: {
            [T in keyof DS]: {
                default?: boolean
                hooks?: {
                    beforeEnter?: (
                        context: ContactHookContext & { operation: 'create' | 'transition' },
                    ) => void | Promise<void>
                    afterEnter?: (
                        context: ContactHookContext & { operation: 'create' | 'transition' },
                    ) => void | Promise<void>
                    beforeLeave?: (context: ContactHookContext & { operation: 'transition' }) => void | Promise<void>
                    afterLeave?: (context: ContactHookContext & { operation: 'transition' }) => void | Promise<void>
                }
            }
        }
        access?: {
            [O in ContactOperation]?: (
                context: ContactAccessContext & { operation: O },
            ) => O extends 'list' ? false | ContactScope | Promise<false | ContactScope> : boolean | Promise<boolean>
        }
        hooks?: {
            [O in ContactOperation]?: {
                before?: (context: ContactHookContext & { operation: O }) => void | Promise<void>
                after?: (context: ContactHookContext & { operation: O }) => void | Promise<void>
            }
        }
    }
    models: Record<
        string,
        {
            fields: ContactFields
            states?: unknown
            schema?: unknown
            list?: unknown
            validate?: unknown
            access?: unknown
            hooks?: unknown
            idempotency?: unknown
        }
    > & {
        [K in keyof F]: {
            fields: F[K]
        }
    } & {
        [K in keyof NoInfer<F>]: Pick<ContactModel, 'schema' | 'list' | 'validate'> & {
            access?: ModelAccess<
                K & string,
                Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>
            >
            hooks?: ModelHooks<
                K & string,
                Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>
            >
            idempotency?:
                | false
                | {
                      replay?: (
                          context: ContactModelContext<
                              K & string,
                              Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                              'create'
                          >,
                      ) => boolean | Promise<boolean>
                      anonymousScope?: (context: {
                          model: K & string
                          headers: Headers
                      }) => string | null | Promise<string | null>
                  }
        } & (HasExplicitStates<NoInfer<DS>> extends true
                ? {}
                : { states: Record<string, { default?: boolean; hooks?: unknown }> })
    } & {
        [K in keyof I]: Pick<ContactModel, 'fields' | 'schema' | 'list' | 'validate'> & {
            idempotency?: I[K]
        }
    } & {
        [K in keyof S]: Pick<ContactModel, 'fields' | 'schema' | 'list' | 'validate'> & {
            states?: {
                [T in keyof S[K]]: {
                    default?: boolean
                    hooks?: {
                        beforeEnter?: ModelHook<
                            K & string,
                            Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                            'create' | 'transition'
                        >
                        afterEnter?: ModelHook<
                            K & string,
                            Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                            'create' | 'transition'
                        >
                        beforeLeave?: ModelHook<
                            K & string,
                            Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                            'transition'
                        >
                        afterLeave?: ModelHook<
                            K & string,
                            Definition<NoInfer<F>[K & string], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                            'transition'
                        >
                    }
                }
            }
        }
    }
} & Omit<ContactOptions<ContactModels>, 'models' | 'defaults' | 'guard' | 'onHookError'> & {
        guard?: (
            context: {
                [K in keyof NoInfer<F> & string]: ContactModelContext<
                    K,
                    Definition<NoInfer<F>[K], EffectiveStates<NoInfer<S>, NoInfer<DS>, K>>,
                    'create'
                >
            }[keyof NoInfer<F> & string],
        ) => void | Promise<void>
        onHookError?: (event: {
            model: keyof NoInfer<F> & string
            id: string | null
            hook: `${ContactOperation}.after` | 'afterEnter' | 'afterLeave'
            error: unknown
        }) => void | Promise<void>
    }
type InputValue<F extends ContactField> = F extends { validate: infer S extends StandardSchemaV1 }
    ? StandardSchemaV1.InferInput<S>
    : F extends { validator: { input: infer S extends StandardSchemaV1 } }
      ? StandardSchemaV1.InferInput<S>
      : NativeValue<F['type']>
type OutputValue<F extends ContactField> = F extends { validator: { output: infer S extends StandardSchemaV1 } }
    ? StandardSchemaV1.InferOutput<S>
    : F extends { validate: infer S extends StandardSchemaV1 }
      ? F extends { transform: { input: unknown } } | { transform: { output: unknown } }
          ? AdapterOutput<F>
          : ValidatedOutput<F, S>
      : F extends { validator: { input: infer S extends StandardSchemaV1 } }
        ? F extends { transform: { input: unknown } } | { transform: { output: unknown } }
            ? AdapterOutput<F>
            : ValidatedOutput<F, S>
        : AdapterOutput<F>
type OptionalInput<F extends ContactField> = F extends
    | { required: false }
    | { defaultValue: unknown }
    | { resolve: unknown }
    ? true
    : undefined extends InputValue<F>
      ? true
      : false
export type ContactInput<F extends ContactFields> = {
    [K in keyof F as F[K] extends { input: false } ? never : OptionalInput<F[K]> extends true ? never : K]: InputValue<
        F[K]
    >
} & {
    [K in keyof F as F[K] extends { input: false } ? never : OptionalInput<F[K]> extends true ? K : never]?:
        | InputValue<F[K]>
        | (F[K] extends { required: false } ? null : never)
}
export type ContactRecord<D extends ContactDefinition> = {
    id: string
    userId: string | null
    state: keyof D['states'] & string
    revision: number
    createdAt: Date
    updatedAt: Date
} & {
    [K in keyof D['fields'] as D['fields'][K] extends { returned: false } ? never : K]:
        | OutputValue<D['fields'][K]>
        | (D['fields'][K] extends { required: false } ? null | undefined : never)
}
export type ContactHookStatus = 'completed' | 'failed' | 'skipped'
export type ContactHookResult = { status: ContactHookStatus; failed: string[] }
export type ContactDeleteResult = { deleted: true; hooks: ContactHookResult }
export type ContactCreateBody<M extends ContactDefinitions> = {
    [K in keyof M & string]: { model: K; data: ContactInput<M[K]['fields']> } & (M[K] extends {
        idempotency: false
    }
        ? { idempotencyKey?: never }
        : { idempotencyKey: string })
}[keyof M & string]
export type ContactCreateResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]:
        | (ContactMutationResult<Pick<M, K>> & { accepted: true; replayed: false })
        | (M[K] extends { idempotency: false } ? never : { model: K; id: string; accepted: true; replayed: true })
}[keyof M & string]
export type ContactTargetBody<M extends ContactDefinitions> = { model: keyof M & string; id: string }
export type ContactUpdateBody<M extends ContactDefinitions> = {
    [K in keyof M & string]: { model: K; id: string; revision: number; data: Partial<ContactInput<M[K]['fields']>> }
}[keyof M & string]
export type ContactTransitionBody<M extends ContactDefinitions> = {
    [K in keyof M & string]: { model: K; id: string; revision: number; state: keyof M[K]['states'] & string }
}[keyof M & string]
export type ContactMutationResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]: {
        model: K
        id: string
        revision: number
        record: ContactRecord<M[K]> | null
        output: 'ok' | 'failed'
        hooks: ContactHookResult
        changed: boolean
    }
}[keyof M & string]
export type ContactListQuery = {
    cursor?: string
    limit?: number
    filters?: ContactScopeTerm[]
    orderBy?: { field: string; direction: 'asc' | 'desc' }
    search?: { field: string; term: string }
    count?: boolean
}
export type ContactListBody<M extends ContactDefinitions> = ContactListQuery & { model: keyof M & string }
export type ContactReadResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]: { model: K; record: ContactRecord<M[K]>; hooks: ContactHookResult }
}[keyof M & string]
export type ContactListResult<M extends ContactDefinitions = ContactDefinitions> = {
    [K in keyof M & string]: {
        model: K
        records: ContactRecord<M[K]>[]
        nextCursor: string | null
        hasMore: boolean
        count?: number
        hooks: ContactHookResult
    }
}[keyof M & string]
export type ContactBulkBody<M extends ContactDefinitions> = {
    items: (
        | (ContactTransitionBody<M> & { operation: 'transition' })
        | (ContactUpdateBody<M> & { operation: 'update' })
        | (ContactTargetBody<M> & { revision: number; operation: 'delete' })
    )[]
}
export type ContactBulkResult<M extends ContactDefinitions = ContactDefinitions> = {
    results: (
        | { status: 'success'; result: ContactMutationResult<M> | ContactDeleteResult }
        | { status: 'failed'; id: string; error: { code: string; message: string } }
    )[]
}

export type ContactMaintenanceBody<M extends ContactDefinitions> = {
    [K in keyof M & string]:
        | {
              operation: 'create'
              model: K
              data: {
                  [P in keyof M[K]['fields'] as OptionalInput<M[K]['fields'][P]> extends true ? never : P]: InputValue<
                      M[K]['fields'][P]
                  >
              } & {
                  [P in keyof M[K]['fields'] as OptionalInput<M[K]['fields'][P]> extends true ? P : never]?:
                      | InputValue<M[K]['fields'][P]>
                      | (M[K]['fields'][P] extends { required: false } ? null : never)
              }
              userId?: string | null
              state?: keyof M[K]['states'] & string
              idempotencyKey?: M[K] extends { idempotency: false } ? never : string
          }
        | {
              operation: 'update'
              model: K
              id: string
              revision: number
              data: Partial<{
                  [P in keyof M[K]['fields']]:
                      | InputValue<M[K]['fields'][P]>
                      | (M[K]['fields'][P] extends { required: false } ? null : never)
              }>
          }
        | (ContactTransitionBody<Pick<M, K>> & { operation: 'transition' })
        | (ContactTargetBody<Pick<M, K>> & { operation: 'delete'; revision: number })
}[keyof M & string]
