/* oxlint-disable typescript/no-unsafe-type-assertion -- Better Auth client plugins require type-only server plugin inference and BetterFetch wrapper adaptation. */
import type { BetterAuthPlugin } from 'better-auth'
import type { BetterAuthClientPlugin, BetterFetch, ClientStore } from 'better-auth/client'
import { useAuthQuery } from 'better-auth/client'
import { atom, onMount } from 'nanostores'
import type { ReadableAtom } from 'nanostores'

import { buildContactListQuery } from './client-helpers'
import type { ContactError, ContactFriendlyListQuery } from './client-helpers'
import type { contact } from './index'
import type { ContactDefinition, ContactDefinitions, ContactListResult } from './types'

export type ContactQueryOptions = {
    auth?: 'required' | 'optional' | undefined
}

export type ContactListQueryState<D extends ContactDefinition = ContactDefinition, K extends string = string> = {
    data: ContactListResult<Record<K, D>> | null
    error: ContactError | null
    isPending: boolean
    isRefetching: boolean
    refetch: () => Promise<void>
}

export type ContactListQueryView<D extends ContactDefinition = ContactDefinition, K extends string = string> = {
    readonly list: ReadableAtom<ContactListQueryState<D, K>>
    readonly hasPrev: boolean
    readonly refetch: () => Promise<void>
    readonly setQuery: (next: ContactFriendlyListQuery<D>) => Promise<void>
    readonly nextPage: () => Promise<void>
    readonly prevPage: () => Promise<void>
    readonly resetPage: () => Promise<void>
    readonly dispose: () => void
}

type DefaultAuth = {
    options: {
        plugins: readonly [ReturnType<typeof contact>]
    }
}

type ServerPlugin<A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }> = Extract<
    NonNullable<A['options']['plugins']>[number],
    { id: 'contact' }
>

type ServerModels<A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }> =
    ServerPlugin<A> extends { options: { models: infer M extends ContactDefinitions } } ? M : ContactDefinitions

const contactMutationPattern = /^\/contact\/(?:[a-z][a-z0-9-]*\/)?(?:create|update|transition|delete|bulk)$/u

function normalizeQueryError(error: unknown): ContactError {
    if (error !== null && typeof error === 'object') {
        const normalized: ContactError = {}
        if ('code' in error && typeof error.code === 'string') normalized.code = error.code
        if ('message' in error && typeof error.message === 'string') normalized.message = error.message
        if ('status' in error && typeof error.status === 'number') normalized.status = error.status
        if ('statusText' in error && typeof error.statusText === 'string') normalized.statusText = error.statusText
        if (Object.keys(normalized).length > 0) return normalized
    }
    return {
        code: 'CONTACT_QUERY_FAILED',
        message: error instanceof Error ? error.message : 'Contact list query failed',
    }
}

function readSessionState(sessionAtom: { get: () => unknown } | undefined): {
    hasSession: boolean
    isPending: boolean
    userId: string | null
} {
    const state = sessionAtom?.get()
    if (state === null || typeof state !== 'object') {
        return { hasSession: false, isPending: false, userId: null }
    }
    const isPending = 'isPending' in state && state.isPending === true
    const data = 'data' in state ? state.data : null
    if (data !== null && typeof data === 'object') {
        let userId: string | null = null
        if ('user' in data && data.user !== null && typeof data.user === 'object') {
            if ('id' in data.user && typeof data.user.id === 'string') {
                userId = data.user.id
            }
        }
        return { hasSession: true, isPending, userId }
    }
    return { hasSession: false, isPending, userId: null }
}

/** Reactive Nanostores list query plugin for Better Auth clients. */
export function contactQueryClient<
    A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } } = DefaultAuth,
>(): {
    id: 'contact-query'
    getAtoms: NonNullable<BetterAuthClientPlugin['getAtoms']>
    getActions: (
        $fetch: BetterFetch,
        $store: ClientStore,
    ) => {
        contactQuery: {
            createListQuery: <K extends keyof ServerModels<A> & string>(
                model: K,
                query?: ContactFriendlyListQuery<ServerModels<A>[K]>,
                options?: ContactQueryOptions,
            ) => ContactListQueryView<ServerModels<A>[K], K>
        }
    }
    atomListeners: NonNullable<BetterAuthClientPlugin['atomListeners']>
} {
    return {
        id: 'contact-query',
        getAtoms() {
            return {
                $contactSignal: atom(false),
            }
        },
        atomListeners: [
            {
                matcher(path) {
                    return contactMutationPattern.test(path)
                },
                signal: '$contactSignal',
            },
        ],
        getActions($fetch, $store) {
            const contactSignal = $store.atoms.$contactSignal
            const sessionAtom = $store.atoms.session

            function createListQuery<K extends keyof ServerModels<A> & string>(
                model: K,
                initialQuery?: ContactFriendlyListQuery<ServerModels<A>[K]>,
                options?: ContactQueryOptions,
            ): ContactListQueryView<ServerModels<A>[K], K> {
                type D = ServerModels<A>[K]
                type State = ContactListQueryState<D, K>
                const authMode = options?.auth ?? 'required'
                let currentQuery: ContactFriendlyListQuery<D> = initialQuery ? { ...initialQuery } : {}
                let cursorHistory: (string | null | undefined)[] = []
                let disposed = false
                let epoch = 0
                let revision = 0
                let activeController: AbortController | null = null
                let cleanupListeners: (() => void) | null = null

                const canFetch = () => {
                    if (disposed) return false
                    if (authMode === 'optional') return true
                    return readSessionState(sessionAtom).hasSession
                }

                const $querySignal = atom(false)

                const refetch = async (): Promise<void> => {
                    if (disposed) return
                    if (!canFetch()) {
                        const sess = readSessionState(sessionAtom)
                        setState({
                            data: null,
                            error: null,
                            isPending: sess.isPending,
                            isRefetching: false,
                            refetch,
                        })
                        return
                    }
                    await authQuery.get().refetch()
                }

                const initialSession = readSessionState(sessionAtom)
                let currentState: State = {
                    data: null,
                    error: null,
                    isPending: authMode === 'optional' || initialSession.hasSession || initialSession.isPending,
                    isRefetching: false,
                    refetch,
                }
                const list = atom<State>(currentState)
                const setState = (next: State) => {
                    currentState = next
                    list.set(next)
                }

                const resetSessionScope = (pending: boolean) => {
                    epoch++
                    cursorHistory = []
                    currentQuery = { ...currentQuery, cursor: initialQuery?.cursor }
                    activeController?.abort()
                    activeController = null
                    setState({
                        data: null,
                        error: null,
                        isPending: pending,
                        isRefetching: false,
                        refetch,
                    })
                }

                const guardedFetch = (async (url: string, fetchOpts?: Record<string, unknown>) => {
                    if (disposed || !canFetch()) {
                        return { data: null, error: null }
                    }
                    const requestEpoch = epoch
                    const requestRevision = ++revision
                    activeController?.abort()
                    const controller = new AbortController()
                    activeController = controller
                    const isStale = () => disposed || requestEpoch !== epoch || requestRevision !== revision

                    const origOnRequest =
                        fetchOpts && typeof fetchOpts.onRequest === 'function'
                            ? (fetchOpts.onRequest as (ctx: unknown) => Promise<void> | void)
                            : undefined
                    const origOnSuccess =
                        fetchOpts && typeof fetchOpts.onSuccess === 'function'
                            ? (fetchOpts.onSuccess as (ctx: { data: unknown }) => Promise<void> | void)
                            : undefined
                    const origOnError =
                        fetchOpts && typeof fetchOpts.onError === 'function'
                            ? (fetchOpts.onError as (ctx: { error: unknown }) => Promise<void> | void)
                            : undefined

                    const wrappedOpts = {
                        ...fetchOpts,
                        signal: controller.signal,
                        async onRequest(ctx: unknown) {
                            if (isStale()) return
                            setState({
                                ...currentState,
                                isPending: currentState.data === null,
                                isRefetching: true,
                                error: null,
                                refetch,
                            })
                            await origOnRequest?.(ctx)
                        },
                        async onSuccess(ctx: { data: unknown }) {
                            if (isStale()) return
                            await origOnSuccess?.(ctx)
                            if (isStale()) return
                            const queryState = authQuery.get()
                            setState({
                                data: (queryState.data ?? ctx.data) as ContactListResult<Record<K, D>> | null,
                                error: null,
                                isPending: false,
                                isRefetching: false,
                                refetch,
                            })
                        },
                        async onError(ctx: { error: unknown }) {
                            if (isStale()) return
                            await origOnError?.(ctx)
                            if (isStale()) return
                            setState({
                                data: currentState.data,
                                error: normalizeQueryError(ctx.error),
                                isPending: false,
                                isRefetching: false,
                                refetch,
                            })
                        },
                    }
                    try {
                        const res = await ($fetch as (u: string, o?: unknown) => Promise<unknown>)(url, wrappedOpts)
                        if (activeController === controller) activeController = null
                        return res
                    } catch (error) {
                        if (activeController === controller) activeController = null
                        if (isStale() || controller.signal.aborted) {
                            return { data: null, error: null }
                        }
                        setState({
                            data: currentState.data,
                            error: normalizeQueryError(error),
                            isPending: false,
                            isRefetching: false,
                            refetch,
                        })
                        throw error
                    }
                }) as unknown as BetterFetch

                const authQuery = useAuthQuery<ContactListResult<Record<K, D>>>(
                    $querySignal,
                    '/contact/list',
                    guardedFetch,
                    () => ({
                        method: 'POST',
                        body: {
                            model,
                            ...buildContactListQuery(currentQuery),
                        },
                    }),
                )

                onMount(list, () => {
                    if (disposed) return () => {}
                    let prevAuth = readSessionState(sessionAtom)
                    const unsubAuthQuery = authQuery.listen(() => {})
                    const unsubSignal = contactSignal?.listen(() => {
                        if (!disposed && canFetch()) {
                            void refetch()
                        }
                    })
                    const unsubSession = sessionAtom?.listen(() => {
                        if (disposed) return
                        const nextAuth = readSessionState(sessionAtom)
                        if (authMode === 'required') {
                            if (!nextAuth.hasSession) {
                                if (prevAuth.hasSession || prevAuth.isPending !== nextAuth.isPending) {
                                    resetSessionScope(nextAuth.isPending)
                                }
                            } else if (!prevAuth.hasSession || prevAuth.userId !== nextAuth.userId) {
                                resetSessionScope(true)
                                void refetch()
                            }
                        } else if (prevAuth.hasSession !== nextAuth.hasSession || prevAuth.userId !== nextAuth.userId) {
                            resetSessionScope(true)
                            void refetch()
                        }
                        prevAuth = nextAuth
                    })
                    const teardown = () => {
                        unsubAuthQuery()
                        unsubSignal?.()
                        unsubSession?.()
                        cleanupListeners = null
                    }
                    cleanupListeners = teardown
                    if (typeof window === 'undefined' && canFetch() && revision === 0) {
                        void refetch()
                    }
                    return teardown
                })

                return {
                    list,
                    get hasPrev() {
                        return cursorHistory.length > 0
                    },
                    refetch,
                    async setQuery(next) {
                        if (disposed) return
                        epoch++
                        cursorHistory = []
                        currentQuery = {
                            ...currentQuery,
                            ...next,
                            cursor: Object.hasOwn(next, 'cursor') ? next.cursor : undefined,
                        }
                        await refetch()
                    },
                    async nextPage() {
                        if (disposed) return
                        const currentData = currentState.data
                        if (!currentData?.hasMore || !currentData.nextCursor) return
                        epoch++
                        cursorHistory.push(currentQuery.cursor)
                        currentQuery = {
                            ...currentQuery,
                            cursor: currentData.nextCursor,
                        }
                        await refetch()
                    },
                    async prevPage() {
                        if (disposed || cursorHistory.length === 0) return
                        epoch++
                        const prevCursor = cursorHistory.pop()
                        currentQuery = {
                            ...currentQuery,
                            cursor: prevCursor,
                        }
                        await refetch()
                    },
                    async resetPage() {
                        if (disposed) return
                        epoch++
                        cursorHistory = []
                        currentQuery = {
                            ...currentQuery,
                            cursor: undefined,
                        }
                        await refetch()
                    },
                    dispose() {
                        if (disposed) return
                        disposed = true
                        epoch++
                        cursorHistory = []
                        activeController?.abort()
                        activeController = null
                        cleanupListeners?.()
                        setState({
                            ...currentState,
                            isPending: false,
                            isRefetching: false,
                        })
                    },
                }
            }

            return {
                contactQuery: {
                    createListQuery,
                },
            }
        },
    } satisfies BetterAuthClientPlugin
}
