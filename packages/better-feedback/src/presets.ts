import type { FeedbackStaffListPolicyOptions } from './policy'
import { feedbackPolicy } from './policy'
import { validateStateKey } from './schema'
import type {
    FeedbackAnonymousScopeResolver,
    FeedbackChanges,
    FeedbackCreateChanges,
    FeedbackDefinition,
    FeedbackFields,
    FeedbackHookContext,
    FeedbackListPolicy,
    FeedbackModel,
    FeedbackModelContext,
    FeedbackOperation,
    FeedbackPolicy,
    FeedbackScope,
    FeedbackStoredRecord,
} from './types'

export type UserDeleteAction = 'set null' | 'cascade' | 'restrict' | 'no action'

export type DefinedStates<Keys extends readonly [string, ...string[]]> = {
    [K in Keys[number]]: { default?: boolean | undefined }
}

/** Declares model states with the first key marked `{ default: true }` and remaining keys `{}`. */
export function defineStates<const Keys extends readonly [string, ...string[]]>(keys: Keys): DefinedStates<Keys> {
    if (!Array.isArray(keys) || !keys.length) {
        throw new Error('defineStates requires at least one state key')
    }
    const seen = new Set<string>()
    const result: Record<string, { default?: boolean | undefined }> = {}
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (typeof key !== 'string' || !key.length) {
            throw new Error('defineStates requires non-empty string state keys')
        }
        validateStateKey(key)
        if (seen.has(key)) {
            throw new Error(`Duplicate state key in defineStates: ${key}`)
        }
        seen.add(key)
        Object.defineProperty(result, key, {
            value: i === 0 ? { default: true } : {},
            enumerable: true,
            configurable: true,
            writable: true,
        })
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Every key in Keys is populated above.
    return result as DefinedStates<Keys>
}

const allowedDeleteActions = new Set<UserDeleteAction>(['set null', 'cascade', 'restrict', 'no action'])

/** Builds a `schema` mapping linking `userId` to `user.id` with the chosen deletion behavior. */
export function userReference(onDelete: UserDeleteAction = 'set null'): NonNullable<FeedbackModel['schema']> {
    if (!allowedDeleteActions.has(onDelete)) {
        throw new Error(`Unsupported userReference onDelete action: ${onDelete}`)
    }
    return {
        fields: {
            userId: {
                references: {
                    model: 'user',
                    field: 'id',
                    onDelete,
                },
            },
        },
    }
}

type DefaultPublicFormStates = DefinedStates<readonly ['received']>
type DefaultInquiryStates = DefinedStates<readonly ['open', 'answered', 'closed']>
type DefaultTicketStates = DefinedStates<readonly ['open', 'in_progress', 'resolved', 'closed']>

const denyPolicy: FeedbackPolicy = () => false
const denyListPolicy: FeedbackListPolicy = () => false

const defaultUserInquiryList = {
    filters: ['state'],
    orderBy: ['createdAt', 'updatedAt'],
    count: true,
} as const

const defaultTicketWorkflowList = {
    filters: ['state', 'userId'],
    orderBy: ['createdAt', 'updatedAt'],
    count: true,
} as const

type PresetDefinition<F extends FeedbackFields, S> = {
    fields: F
    states: { [T in keyof S & string]: { default?: boolean | undefined } }
}

type HasExplicitPresetStates<S> = [S] extends [never]
    ? false
    : unknown extends S
      ? false
      : [keyof S] extends [never]
        ? false
        : Record<string, unknown> extends S
          ? false
          : [S[keyof S]] extends [never]
            ? false
            : true

type PresetEffectiveStates<S, Default> = HasExplicitPresetStates<S> extends true ? S : Default

type IsPresetIdempotencyFalse<I> = [I] extends [never]
    ? false
    : undefined extends I
      ? false
      : [I] extends [false]
        ? true
        : false

type PresetHasList<L> = [L] extends [never] ? false : undefined extends L ? false : true

type PresetDefined<T> = {
    [K in keyof T as undefined extends T[K] ? ([Exclude<T[K], undefined>] extends [never] ? never : K) : K]: Exclude<
        T[K],
        undefined
    >
}

type PresetMergeObjects<A, B> = {
    [P in keyof A | keyof B]: P extends keyof B ? B[P] : P extends keyof A ? A[P] : never
}

type PresetMergedList<Default, Override> = [Override] extends [never]
    ? Default
    : undefined extends Override
      ? [Exclude<Override, undefined>] extends [never]
          ? Default
          : PresetMergeObjects<Default, PresetDefined<Exclude<Override, undefined>>>
      : PresetMergeObjects<Default, PresetDefined<Override>>

type PresetAccess<D extends FeedbackDefinition> = {
    [O in FeedbackOperation]?:
        | ((
              context: Omit<FeedbackModelContext<string, D, O>, 'record' | 'changes' | 'targetState'> & {
                  record: Readonly<FeedbackStoredRecord<D>> | null
                  changes: FeedbackChanges<D['fields']>
                  targetState: (keyof D['states'] & string) | null
              },
          ) => O extends 'list' ? false | FeedbackScope | Promise<false | FeedbackScope> : boolean | Promise<boolean>)
        | undefined
}

type PresetHook<D extends FeedbackDefinition, O extends FeedbackOperation> = (
    context: Omit<FeedbackHookContext, 'model' | 'operation' | 'record' | 'changes' | 'targetState'> & {
        model: string
        operation: O
        record: Readonly<FeedbackStoredRecord<D>> | null
        changes: [O] extends ['create'] ? FeedbackCreateChanges<D['fields']> : FeedbackChanges<D['fields']>
        targetState: (keyof D['states'] & string) | null
    },
) => void | Promise<void>

type PresetStateHooks<D extends FeedbackDefinition> = {
    beforeEnter?: PresetHook<D, 'create' | 'transition'> | undefined
    afterEnter?: PresetHook<D, 'create' | 'transition'> | undefined
    beforeLeave?: PresetHook<D, 'transition'> | undefined
    afterLeave?: PresetHook<D, 'transition'> | undefined
}

type PresetHooks<D extends FeedbackDefinition> = {
    [O in FeedbackOperation]?:
        | { before?: PresetHook<D, O> | undefined; after?: PresetHook<D, O> | undefined }
        | undefined
}

type PresetBaseListField = 'id' | 'userId' | 'state' | 'revision' | 'createdAt' | 'updatedAt'
type PresetListField<F extends FeedbackFields> = (keyof F & string) | PresetBaseListField
type PresetListConfig<Field extends string = string> = {
    filters?: readonly Field[] | undefined
    orderBy?: readonly Field[] | undefined
    search?: readonly Field[] | undefined
    count?: boolean | undefined
}

type PresetSharedOptions<F extends FeedbackFields, S, D extends FeedbackDefinition, L> = {
    fields: F
    states?:
        | {
              [T in keyof S]: {
                  default?: boolean | undefined
                  hooks?: PresetStateHooks<D> | undefined
              }
          }
        | undefined
    schema?: FeedbackModel['schema'] | undefined
    list?: L | undefined
    validate?: FeedbackModel['validate'] | undefined
    access?: PresetAccess<D> | undefined
    hooks?: PresetHooks<D> | undefined
}

function mergeAccess(
    defaults: NonNullable<FeedbackModel['access']>,
    overrides?: Record<string, unknown>,
): FeedbackModel['access'] {
    if (!overrides) return defaults
    return {
        ...defaults,
        ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
    }
}

function mergePresetList<Default extends Record<string, unknown>, Override>(
    defaults: Default,
    override?: Override,
): PresetMergedList<Default, Override> {
    if (!override || typeof override !== 'object') {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Default list object matches PresetMergedList when override is omitted.
        return { ...defaults } as unknown as PresetMergedList<Default, Override>
    }
    const cleaned = Object.fromEntries(Object.entries(override).filter(([, value]) => value !== undefined))
    return { ...defaults, ...cleaned }
}

function mergeUserSchema(
    onUserDelete: UserDeleteAction | undefined,
    schema?: FeedbackModel['schema'],
): NonNullable<FeedbackModel['schema']> {
    const base = userReference(onUserDelete ?? 'set null')
    if (!schema) return base
    const mergedUserId =
        schema.fields?.userId !== undefined ? { ...base.fields?.userId, ...schema.fields.userId } : base.fields?.userId
    return {
        ...(schema.modelName !== undefined ? { modelName: schema.modelName } : {}),
        fields: {
            ...base.fields,
            ...schema.fields,
            ...(mergedUserId !== undefined ? { userId: mergedUserId } : {}),
        },
    }
}

export type PublicFormOptions<
    F extends FeedbackFields = FeedbackFields,
    S extends Record<string, unknown> = Record<string, never>,
    I extends false | undefined = undefined,
    L extends PresetListConfig<PresetListField<NoInfer<F>>> | undefined = undefined,
> = PresetSharedOptions<
    F,
    S,
    PresetDefinition<NoInfer<F>, PresetEffectiveStates<NoInfer<S>, DefaultPublicFormStates>>,
    L
> &
    (
        | {
              anonymousScope: FeedbackAnonymousScopeResolver
              replay?: FeedbackPolicy | undefined
              rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
              idempotency?: undefined
          }
        | {
              idempotency: false
              anonymousScope?: never
              replay?: never
              rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
          }
    ) & {
        idempotency?: I
    }

/** Preset for unauthenticated/public submission forms requiring explicit idempotency or rate-limit protection. */
export function publicForm<
    const F extends FeedbackFields,
    const S extends Record<string, unknown> = Record<string, never>,
    const I extends false | undefined = undefined,
    const L extends PresetListConfig<PresetListField<NoInfer<F>>> | undefined = undefined,
>(
    options: PublicFormOptions<F, S, I, L>,
): {
    fields: F
    states: PresetEffectiveStates<NoInfer<S>, DefaultPublicFormStates>
    access: FeedbackModel['access']
    schema?: FeedbackModel['schema'] | undefined
    validate?: FeedbackModel['validate'] | undefined
    hooks?: FeedbackModel['hooks'] | undefined
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
} & (IsPresetIdempotencyFalse<I> extends true
    ? { idempotency: false }
    : {
          idempotency: {
              anonymousScope: FeedbackAnonymousScopeResolver
              replay?: FeedbackPolicy | undefined
          }
      }) &
    (PresetHasList<NoInfer<L>> extends true ? { list: NoInfer<L> } : {}) {
    const hasIdempotencyFalse = options.idempotency === false
    const hasAnonymousScope = options.anonymousScope !== undefined
    if (hasIdempotencyFalse && hasAnonymousScope) {
        throw new Error('publicForm cannot combine idempotency: false with anonymousScope')
    }
    if (!hasIdempotencyFalse && !hasAnonymousScope) {
        throw new Error('publicForm requires either anonymousScope or idempotency: false')
    }
    if (hasIdempotencyFalse && options.replay !== undefined) {
        throw new Error('publicForm cannot combine idempotency: false with replay')
    }
    if (hasAnonymousScope && typeof options.anonymousScope !== 'function') {
        throw new Error('publicForm anonymousScope must be a function')
    }
    if (options.replay !== undefined && typeof options.replay !== 'function') {
        throw new Error('publicForm replay must be a function')
    }

    const states = options.states ?? defineStates(['received'])
    const idempotency = hasIdempotencyFalse
        ? (false as const)
        : {
              anonymousScope: options.anonymousScope!,
              ...(options.replay !== undefined ? { replay: options.replay } : {}),
          }
    const baseAccess: NonNullable<FeedbackModel['access']> = {
        create: feedbackPolicy.anyone(),
        read: denyPolicy,
        list: denyListPolicy,
        update: denyPolicy,
        transition: denyPolicy,
        delete: denyPolicy,
    }
    const result = {
        fields: options.fields,
        states,
        idempotency,
        access: mergeAccess(baseAccess, options.access),
        ...(options.schema !== undefined ? { schema: options.schema } : {}),
        ...(options.list !== undefined ? { list: options.list } : {}),
        ...(options.validate !== undefined ? { validate: options.validate } : {}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Contravariant hook context narrows identically per model.
        ...(options.hooks !== undefined ? { hooks: options.hooks as FeedbackModel['hooks'] } : {}),
        ...(options.rateLimitScope !== undefined ? { rateLimitScope: options.rateLimitScope } : {}),
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional preset branches preserve F, S, I, L inference.
    return result as unknown as ReturnType<typeof publicForm<F, S, I, L>>
}

export type UserInquiryOptions<
    F extends FeedbackFields = FeedbackFields,
    S extends Record<string, unknown> = Record<string, never>,
    I extends FeedbackModel['idempotency'] | undefined = undefined,
    L extends PresetListConfig<PresetListField<NoInfer<F>>> | undefined = undefined,
> = PresetSharedOptions<
    F,
    S,
    PresetDefinition<NoInfer<F>, PresetEffectiveStates<NoInfer<S>, DefaultInquiryStates>>,
    L
> & {
    idempotency?: I | undefined
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
    onUserDelete?: UserDeleteAction | undefined
    ownerField?: string | undefined
    staffRoles?: string | readonly string[] | undefined
    roleOptions?: FeedbackStaffListPolicyOptions | undefined
    editableInStates?: readonly (keyof PresetEffectiveStates<NoInfer<S>, DefaultInquiryStates> & string)[] | undefined
}

/** Preset for authenticated user inquiries with optional staff moderation and state-gated owner edits. */
export function userInquiry<
    const F extends FeedbackFields,
    const S extends Record<string, unknown> = Record<string, never>,
    const I extends FeedbackModel['idempotency'] | undefined = undefined,
    const L extends PresetListConfig<PresetListField<NoInfer<F>>> | undefined = undefined,
>(
    options: UserInquiryOptions<F, S, I, L>,
): {
    fields: F
    states: PresetEffectiveStates<NoInfer<S>, DefaultInquiryStates>
    schema: NonNullable<FeedbackModel['schema']>
    list: PresetMergedList<typeof defaultUserInquiryList, NoInfer<L>>
    access: FeedbackModel['access']
    validate?: FeedbackModel['validate'] | undefined
    hooks?: FeedbackModel['hooks'] | undefined
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
} & (IsPresetIdempotencyFalse<I> extends true ? { idempotency: false } : { idempotency?: I | undefined }) {
    const ownerField = options.ownerField ?? options.roleOptions?.ownerField ?? 'userId'
    const owner = feedbackPolicy.owner(ownerField)
    const staff = options.staffRoles !== undefined ? feedbackPolicy.role(options.staffRoles, options.roleOptions) : null
    const states = options.states ?? defineStates(['open', 'answered', 'closed'])
    if (options.editableInStates !== undefined) {
        for (const state of options.editableInStates) {
            if (!Object.hasOwn(states, state)) {
                throw new Error(`userInquiry editableInStates state is not defined: ${state}`)
            }
        }
    }
    const ownerEditable =
        options.editableInStates !== undefined
            ? feedbackPolicy.all(owner, feedbackPolicy.whenState(options.editableInStates))
            : null

    const baseAccess: NonNullable<FeedbackModel['access']> = {
        create: feedbackPolicy.authenticated(),
        read: staff ? feedbackPolicy.any(staff, owner) : owner,
        list: staff
            ? feedbackPolicy.staffOrOwnList(options.staffRoles!, { ...options.roleOptions, ownerField })
            : feedbackPolicy.ownList(ownerField),
        update:
            staff && ownerEditable
                ? feedbackPolicy.any(staff, ownerEditable)
                : staff
                  ? staff
                  : ownerEditable
                    ? ownerEditable
                    : denyPolicy,
        transition: staff ?? denyPolicy,
        delete: denyPolicy,
    }

    const result = {
        fields: options.fields,
        states,
        schema: mergeUserSchema(options.onUserDelete, options.schema),
        list: mergePresetList(defaultUserInquiryList, options.list),
        access: mergeAccess(baseAccess, options.access),
        ...(options.idempotency !== undefined ? { idempotency: options.idempotency } : {}),
        ...(options.validate !== undefined ? { validate: options.validate } : {}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Contravariant hook context narrows identically per model.
        ...(options.hooks !== undefined ? { hooks: options.hooks as FeedbackModel['hooks'] } : {}),
        ...(options.rateLimitScope !== undefined ? { rateLimitScope: options.rateLimitScope } : {}),
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional preset branches preserve F, S, I, L inference.
    return result as unknown as ReturnType<typeof userInquiry<F, S, I, L>>
}

export type TicketWorkflowOptions<
    F extends FeedbackFields = FeedbackFields,
    S extends Record<string, unknown> = Record<string, never>,
    I extends FeedbackModel['idempotency'] | undefined = undefined,
    L extends PresetListConfig<PresetListField<NoInfer<F>>> | undefined = undefined,
> = PresetSharedOptions<
    F,
    S,
    PresetDefinition<NoInfer<F>, PresetEffectiveStates<NoInfer<S>, DefaultTicketStates>>,
    L
> & {
    staffRoles: string | readonly string[]
    adminRoles?: string | readonly string[] | undefined
    roleOptions?: FeedbackStaffListPolicyOptions | undefined
    ownerField?: string | undefined
    onUserDelete?: UserDeleteAction | undefined
    transitions?:
        | Partial<
              Record<
                  keyof PresetEffectiveStates<NoInfer<S>, DefaultTicketStates> & string,
                  readonly (keyof PresetEffectiveStates<NoInfer<S>, DefaultTicketStates> & string)[]
              >
          >
        | undefined
    allowNoopTransition?: boolean | undefined
    idempotency?: I | undefined
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
}

/** Preset for staff-triaged support workflows with optional transition map and admin-only delete. */
export function ticketWorkflow<
    const F extends FeedbackFields,
    const S extends Record<string, unknown> = Record<string, never>,
    const I extends FeedbackModel['idempotency'] | undefined = undefined,
    const L extends PresetListConfig<PresetListField<NoInfer<F>>> | undefined = undefined,
>(
    options: TicketWorkflowOptions<F, S, I, L>,
): {
    fields: F
    states: PresetEffectiveStates<NoInfer<S>, DefaultTicketStates>
    schema: NonNullable<FeedbackModel['schema']>
    list: PresetMergedList<typeof defaultTicketWorkflowList, NoInfer<L>>
    access: FeedbackModel['access']
    validate?: FeedbackModel['validate'] | undefined
    hooks?: FeedbackModel['hooks'] | undefined
    rateLimitScope?: FeedbackAnonymousScopeResolver | undefined
} & (IsPresetIdempotencyFalse<I> extends true ? { idempotency: false } : { idempotency?: I | undefined }) {
    const ownerField = options.ownerField ?? options.roleOptions?.ownerField ?? 'userId'
    const staff = feedbackPolicy.role(options.staffRoles, options.roleOptions)
    const owner = feedbackPolicy.owner(ownerField)
    const states = options.states ?? defineStates(['open', 'in_progress', 'resolved', 'closed'])

    let transitionPolicy: FeedbackPolicy = staff
    if (options.transitions !== undefined) {
        for (const [from, targets] of Object.entries(options.transitions)) {
            if (!Object.hasOwn(states, from)) {
                throw new Error(`ticketWorkflow transition source state is not defined: ${from}`)
            }
            if (!Array.isArray(targets)) continue
            for (const target of targets) {
                if (!Object.hasOwn(states, target)) {
                    throw new Error(`ticketWorkflow transition target state is not defined: ${String(target)}`)
                }
            }
        }
        transitionPolicy = feedbackPolicy.all(
            staff,
            feedbackPolicy.transitionMap(
                options.transitions,
                options.allowNoopTransition !== undefined ? { allowNoop: options.allowNoopTransition } : undefined,
            ),
        )
    }

    const baseAccess: NonNullable<FeedbackModel['access']> = {
        create: feedbackPolicy.authenticated(),
        read: feedbackPolicy.any(staff, owner),
        list: feedbackPolicy.staffOrOwnList(options.staffRoles, { ...options.roleOptions, ownerField }),
        update: staff,
        transition: transitionPolicy,
        delete:
            options.adminRoles !== undefined
                ? feedbackPolicy.role(options.adminRoles, options.roleOptions)
                : denyPolicy,
    }

    const result = {
        fields: options.fields,
        states,
        schema: mergeUserSchema(options.onUserDelete, options.schema),
        list: mergePresetList(defaultTicketWorkflowList, options.list),
        access: mergeAccess(baseAccess, options.access),
        ...(options.idempotency !== undefined ? { idempotency: options.idempotency } : {}),
        ...(options.validate !== undefined ? { validate: options.validate } : {}),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Contravariant hook context narrows identically per model.
        ...(options.hooks !== undefined ? { hooks: options.hooks as FeedbackModel['hooks'] } : {}),
        ...(options.rateLimitScope !== undefined ? { rateLimitScope: options.rateLimitScope } : {}),
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional preset branches preserve F, S, I, L inference.
    return result as unknown as ReturnType<typeof ticketWorkflow<F, S, I, L>>
}
