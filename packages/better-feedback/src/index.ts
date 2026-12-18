/* oxlint-disable no-await-in-loop -- Bulk items are ordered independent mutations, including repeated record IDs. */
/* oxlint-disable typescript/no-unsafe-type-assertion -- Runtime schemas and shared service validate dynamic model records; generic endpoint declarations preserve model inference. */
import type { DBFieldAttribute } from '@better-auth/core/db'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthEndpoint, getAuthoritativeSessionFromCtx } from 'better-auth/api'
import * as z from 'zod'

import { feedbackResponse } from './response'
import { baseFields, buildSchema, mergeModelDefaults, submissionFields } from './schema'
import { createService } from './service'
import type {
    FeedbackBulkBody,
    FeedbackBulkResult,
    FeedbackCreateBody,
    FeedbackCreateResult,
    FeedbackDeleteResult,
    FeedbackFields,
    FeedbackListBody,
    FeedbackListResult,
    FeedbackMaintenanceBody,
    FeedbackModel,
    FeedbackModels,
    FeedbackMutationResult,
    FeedbackOptions,
    FeedbackReadResult,
    FeedbackSession,
    FeedbackTargetBody,
    FeedbackTransitionBody,
    FeedbackUpdateBody,
    InferredFeedbackOptions,
    InferredModels,
} from './types'

export { composeGuards, hmacAnonymousScope, turnstileGuard } from './guards'
export type { HmacAnonymousScopeOptions, TurnstileGuardOptions } from './guards'
export { allowAllScope, feedbackPolicy, scopeIn } from './policy'
export type { FeedbackRolePolicyOptions, FeedbackStaffListPolicyOptions } from './policy'
export { defineStates, publicForm, ticketWorkflow, userInquiry, userReference } from './presets'
export type {
    DefinedStates,
    PublicFormOptions,
    TicketWorkflowOptions,
    UserDeleteAction,
    UserInquiryOptions,
} from './presets'
export { mergeModelDefaults } from './schema'
export { feedbackDateHeader } from './wire'
export type {
    FeedbackAccessContext,
    FeedbackAfterHook,
    FeedbackAnonymousScopeResolver,
    FeedbackBulkBody,
    FeedbackBulkResult,
    FeedbackChanges,
    FeedbackCreateBody,
    FeedbackCreateChanges,
    FeedbackCreateResult,
    FeedbackDefinition,
    FeedbackDefinitions,
    FeedbackDeleteResult,
    FeedbackField,
    FeedbackFields,
    FeedbackFieldTransform,
    FeedbackHook,
    FeedbackHookContext,
    FeedbackHookResult,
    FeedbackHookStatus,
    FeedbackInput,
    FeedbackJsonValue,
    FeedbackListBody,
    FeedbackListPolicy,
    FeedbackListQuery,
    FeedbackListResult,
    FeedbackMaintenanceBody,
    FeedbackModel,
    FeedbackModelContext,
    FeedbackModelDefaults,
    FeedbackModelHookContext,
    FeedbackModels,
    FeedbackMutationResult,
    FeedbackOperation,
    FeedbackOptions,
    FeedbackPolicy,
    FeedbackReadResult,
    FeedbackRecord,
    FeedbackResolveContext,
    FeedbackScope,
    FeedbackScopeTerm,
    FeedbackSession,
    FeedbackStoredRecord,
    FeedbackTargetBody,
    FeedbackTransitionBody,
    FeedbackUpdateBody,
    InferredFeedbackOptions,
} from './types'

const identifier = z.string().min(1).max(128)
const target = z.strictObject({ model: identifier, id: identifier })
const revision = z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1)
const update = target.extend({ revision, data: z.unknown() })
const transition = target.extend({ revision, state: identifier })
const deletion = target.extend({ revision })
const creation = z.strictObject({
    model: identifier,
    data: z.unknown(),
    userId: identifier.nullable().optional(),
    state: identifier.optional(),
    idempotencyKey: z.string().optional(),
})
function typed<T>(schema: z.ZodType) {
    return z.custom<T>((value) => schema.safeParse(value).success)
}

async function resolveActor(
    ctx: Parameters<typeof getAuthoritativeSessionFromCtx>[0],
): Promise<{ session: FeedbackSession; headers: Headers }> {
    return {
        session: await getAuthoritativeSessionFromCtx<Record<string, unknown>, Record<string, unknown>>(ctx),
        headers: new Headers(ctx.headers),
    }
}

function respond<T extends object>(
    ctx: { request?: Request | undefined; setHeader: (name: string, value: string) => void; responseHeaders: Headers },
    value: T,
): T {
    return ctx.request ? feedbackResponse(ctx, value) : value
}

type Bound<T, B extends boolean> = T extends unknown ? (B extends true ? Omit<T, 'model'> : T) : never
function endpointSet<M extends FeedbackModels, P extends string, B extends boolean>(
    service: ReturnType<typeof createService>,
    prefix: P,
    bound: B,
    model?: string,
) {
    const shape = <T extends z.ZodRawShape>(value: z.ZodObject<T>) =>
        bound
            ? z.strictObject(Object.fromEntries(Object.entries(value.shape).filter(([key]) => key !== 'model')))
            : value
    const body = <T>(value: T) => ({ ...value, ...(bound ? { model } : {}) })
    return {
        createFeedback: createAuthEndpoint(
            `${prefix}/create` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<Bound<FeedbackCreateBody<M>, B>>(
                    shape(
                        z.strictObject({ model: identifier, data: z.unknown(), idempotencyKey: z.string().optional() }),
                    ),
                ),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                return respond(
                    ctx,
                    (await service.create(
                        ctx.context.adapter,
                        actor,
                        body(ctx.body) as FeedbackCreateBody<M>,
                        false,
                        ctx.context.logger,
                    )) as FeedbackCreateResult<M>,
                )
            },
        ),
        readFeedback: createAuthEndpoint(
            `${prefix}/read` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<Bound<FeedbackTargetBody<M>, B>>(shape(target)),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                return respond(
                    ctx,
                    (await service.read(
                        ctx.context.adapter,
                        actor,
                        body(ctx.body) as FeedbackTargetBody<M>,
                        ctx.context.logger,
                    )) as FeedbackReadResult<M>,
                )
            },
        ),
        listFeedback: createAuthEndpoint(
            `${prefix}/list` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<Bound<FeedbackListBody<M>, B>>(
                    shape(
                        z.strictObject({
                            model: identifier,
                            cursor: z.string().min(1).max(8_192).optional(),
                            limit: z.number().int().positive().optional(),
                            filters: z
                                .array(
                                    z.strictObject({
                                        field: identifier,
                                        operator: z.enum(['eq', 'ne', 'in', 'lt', 'lte', 'gt', 'gte']).optional(),
                                        value: z.union([
                                            z.string().max(1_024),
                                            z.number().finite(),
                                            z.boolean(),
                                            z.date(),
                                            z.null(),
                                            z.array(z.string().max(1_024)).max(100),
                                            z.array(z.number().finite()).max(100),
                                        ]),
                                    }),
                                )
                                .max(20)
                                .optional(),
                            orderBy: z
                                .strictObject({ field: identifier, direction: z.enum(['asc', 'desc']) })
                                .optional(),
                            search: z.strictObject({ field: identifier, term: z.string().min(1).max(200) }).optional(),
                            count: z.boolean().optional(),
                        }),
                    ),
                ),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                return respond(
                    ctx,
                    (await service.list(
                        ctx.context.adapter,
                        actor,
                        body(ctx.body) as FeedbackListBody<M>,
                        ctx.context.options.advanced?.database?.generateId === 'serial',
                        ctx.context.logger,
                    )) as FeedbackListResult<M>,
                )
            },
        ),
        updateFeedback: createAuthEndpoint(
            `${prefix}/update` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<Bound<FeedbackUpdateBody<M>, B>>(shape(update)),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                return respond(
                    ctx,
                    (await service.mutate(
                        ctx.context.adapter,
                        actor,
                        'update',
                        body(ctx.body) as FeedbackUpdateBody<M>,
                        false,
                        ctx.context.logger,
                    )) as FeedbackMutationResult<M>,
                )
            },
        ),
        transitionFeedback: createAuthEndpoint(
            `${prefix}/transition` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<Bound<FeedbackTransitionBody<M>, B>>(shape(transition)),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                return respond(
                    ctx,
                    (await service.mutate(
                        ctx.context.adapter,
                        actor,
                        'transition',
                        body(ctx.body) as FeedbackTransitionBody<M>,
                        false,
                        ctx.context.logger,
                    )) as FeedbackMutationResult<M>,
                )
            },
        ),
        deleteFeedback: createAuthEndpoint(
            `${prefix}/delete` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<Bound<FeedbackTargetBody<M> & { revision: number }, B>>(shape(deletion)),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                return respond(
                    ctx,
                    (await service.mutate(
                        ctx.context.adapter,
                        actor,
                        'delete',
                        body(ctx.body) as FeedbackTargetBody<M> & { revision: number },
                        false,
                        ctx.context.logger,
                    )) as FeedbackDeleteResult,
                )
            },
        ),
        bulkFeedback: createAuthEndpoint(
            `${prefix}/bulk` as const,
            {
                method: 'POST',
                metadata: { noStore: true },
                body: typed<{ items: Bound<FeedbackBulkBody<M>['items'][number], B>[] }>(
                    z.strictObject({
                        items: z
                            .array(
                                z.discriminatedUnion('operation', [
                                    shape(update).extend({ operation: z.literal('update') }),
                                    shape(transition).extend({ operation: z.literal('transition') }),
                                    shape(deletion).extend({ operation: z.literal('delete') }),
                                ]),
                            )
                            .min(1)
                            .max(service.maxBulk),
                    }),
                ),
            },
            async (ctx) => {
                const actor = await resolveActor(ctx)
                const results: FeedbackBulkResult<M>['results'] = []
                // Each item is independently authorized and conditionally persisted. This is intentionally not atomic.
                for (const item of ctx.body.items) {
                    try {
                        results.push({
                            status: 'success',
                            result: (await service.mutate(
                                ctx.context.adapter,
                                actor,
                                item.operation,
                                body(item) as FeedbackBulkBody<M>['items'][number],
                                false,
                                ctx.context.logger,
                            )) as FeedbackMutationResult<M> | FeedbackDeleteResult,
                        })
                    } catch (error) {
                        results.push({
                            status: 'failed',
                            id: item.id,
                            error: {
                                code:
                                    error instanceof APIError
                                        ? (error.body?.code ?? 'FEEDBACK_FAILED')
                                        : 'FEEDBACK_FAILED',
                                message:
                                    error instanceof APIError
                                        ? (error.body?.message ?? 'Feedback operation failed')
                                        : 'Feedback operation failed',
                            },
                        })
                    }
                }
                return respond(ctx, { results })
            },
        ),
        // An explicit trusted boundary. No path, client action, or request-derived bypass flag.
        maintainFeedback: createAuthEndpoint.serverOnly(
            {
                method: 'POST',
                body: typed<FeedbackMaintenanceBody<M>>(
                    z.discriminatedUnion('operation', [
                        creation.extend({ operation: z.literal('create') }),
                        update.extend({ operation: z.literal('update') }),
                        transition.extend({ operation: z.literal('transition') }),
                        deletion.extend({ operation: z.literal('delete') }),
                    ]),
                ),
            },
            async (ctx) => {
                const actor = { session: null, headers: new Headers() }
                if (ctx.body.operation === 'create') {
                    return (await service.create(
                        ctx.context.adapter,
                        actor,
                        ctx.body,
                        true,
                        ctx.context.logger,
                    )) as FeedbackCreateResult<M>
                }
                return (await service.mutate(
                    ctx.context.adapter,
                    actor,
                    ctx.body.operation,
                    ctx.body,
                    true,
                    ctx.context.logger,
                )) as FeedbackMutationResult<M> | FeedbackDeleteResult
            },
        ),
    }
}

type ModelPath<S extends string> = S extends `${infer H}_${infer T}` ? `${H}-${ModelPath<T>}` : S
type Camel<S extends string> = S extends `${infer H}_${infer T}` ? `${H}${Capitalize<Camel<T>>}` : S
type ModelEndpointMap<M extends FeedbackModels> = {
    [K in keyof M & string]: {
        [
            E in keyof Omit<
                ReturnType<typeof endpointSet<Pick<M, K>, `/feedback/${ModelPath<K>}`, true>>,
                'maintainFeedback'
            > as `${Camel<K>}${Capitalize<E & string>}`
        ]: ReturnType<typeof endpointSet<Pick<M, K>, `/feedback/${ModelPath<K>}`, true>>[E]
    }
}[keyof M & string]
type Intersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never

/** Native endpoints for both fixed-model and discriminated generic operations. */
export function feedback<
    const F extends Record<string, FeedbackFields>,
    const S extends Record<string, unknown> = Record<string, never>,
    const I extends Record<string, unknown> = Record<string, never>,
    const DS extends Record<string, unknown> = Record<string, never>,
    const DI extends FeedbackModel['idempotency'] = undefined,
    const L extends Record<string, unknown> = Record<string, never>,
    const DL extends FeedbackModel['list'] | undefined = undefined,
>(configuration: InferredFeedbackOptions<F, S, I, DS, DI, L, DL>) {
    type M = InferredModels<F, S, I, DS, DI, L, DL>
    const raw = configuration as unknown as FeedbackOptions<M>
    const mergedModels = mergeModelDefaults(raw.defaults, raw.models) as unknown as M
    const options: FeedbackOptions<M> = { ...raw, models: mergedModels }
    const schema = buildSchema(options.models) as {
        [K in keyof M & string as `feedback_${K}`]: {
            modelName: string
            fields: {
                [P in keyof M[K]['fields']]: Omit<M[K]['fields'][P], 'transform'> & {
                    transform?: DBFieldAttribute['transform']
                }
            } & typeof baseFields &
                (M[K] extends { idempotency: false } ? {} : typeof submissionFields)
        }
    }
    const service = createService(options)
    const models: Record<string, unknown> = {}
    for (const name of Object.keys(options.models)) {
        const endpoints = endpointSet(service, `/feedback/${name.replaceAll('_', '-')}`, true, name)
        for (const [key, endpoint] of Object.entries(endpoints)) {
            if (key === 'maintainFeedback') continue
            const camel = name.replace(/_([a-z0-9])/gu, (_, letter: string) => letter.toUpperCase())
            models[camel + key[0]!.toUpperCase() + key.slice(1)] = endpoint
        }
    }
    return {
        id: 'feedback',
        options: { ...configuration, models: mergedModels } as unknown as Omit<
            InferredFeedbackOptions<F, S, I, DS, DI, L, DL>,
            'models'
        > & { models: M },
        schema,
        endpoints: {
            ...endpointSet<M, '/feedback', false>(service, '/feedback', false),
            ...(models as Intersection<ModelEndpointMap<M>> & {}),
        },
    } satisfies BetterAuthPlugin
}

declare module '@better-auth/core' {
    interface BetterAuthPluginRegistry<AuthOptions, Options> {
        feedback: { creator: typeof feedback }
    }
}
