import { createAuthClient } from 'better-auth/client'
import { afterEach, expect, it, vi } from 'vite-plus/test'

import { feedbackClient } from '../../packages/better-feedback/src/client'
import { feedbackQueryClient } from '../../packages/better-feedback/src/client-query'
import { feedbackPolicy, defineStates, userReference } from '../../packages/better-feedback/src/index'
import { setup } from '../utils'

afterEach(() => {
    vi.unstubAllGlobals()
})

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
    const start = Date.now()
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for reactive query state')
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}

it('supports auth: optional and auth: required list queries, pagination, atomListeners, stale cancellation, and disposal', async () => {
    const app = await setup({
        models: {
            board: {
                idempotency: false,
                fields: {
                    title: { type: 'string' },
                    category: { type: 'string' },
                },
                states: defineStates(['open', 'archived']),
                list: {
                    filters: ['state', 'category'],
                    orderBy: ['createdAt'],
                    search: ['title'],
                    count: true,
                },
                access: {
                    create: feedbackPolicy.anyone(),
                    list: () => ({ where: [] }),
                    transition: feedbackPolicy.anyone(),
                },
            },
            inbox: {
                idempotency: false,
                schema: userReference('set null'),
                fields: { body: { type: 'string' } },
                states: defineStates(['unread', 'read']),
                list: {
                    filters: ['state'],
                    orderBy: ['createdAt'],
                    count: true,
                },
                access: {
                    create: feedbackPolicy.authenticated(),
                    list: feedbackPolicy.ownList(),
                    transition: feedbackPolicy.owner(),
                },
            },
        },
    })

    try {
        // Seed 3 board rows so pagination has 2 pages at limit=2.
        await app.auth.api.createFeedback({ body: { model: 'board', data: { title: 'first', category: 'bug' } } })
        await app.auth.api.createFeedback({ body: { model: 'board', data: { title: 'second', category: 'bug' } } })
        await app.auth.api.createFeedback({ body: { model: 'board', data: { title: 'third', category: 'idea' } } })

        // 1. auth: 'optional' works immediately when unauthenticated/anonymous.
        let listCalls = 0
        let delayFirst = false
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve
        })

        const anonClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [feedbackClient<typeof app.auth>(), feedbackQueryClient<typeof app.auth>()],
            fetchOptions: {
                customFetchImpl: async (input, init) => {
                    const req = new Request(input, init)
                    if (new URL(req.url).pathname.endsWith('/feedback/list')) {
                        listCalls++
                        if (delayFirst && listCalls === 1) {
                            await firstGate
                        }
                    }
                    return app.auth.handler(req)
                },
            },
        })

        const boardQuery = anonClient.feedbackQuery.createListQuery(
            'board',
            { limit: 2, count: true, orderBy: { field: 'createdAt', direction: 'asc' } },
            { auth: 'optional' },
        )
        const unsubBoard = boardQuery.list.listen(() => {})
        await waitFor(() => !boardQuery.list.get().isPending && boardQuery.list.get().data !== null)
        expect(boardQuery.list.get().data?.records).toHaveLength(2)
        expect(boardQuery.list.get().data?.hasMore).toBe(true)
        expect(boardQuery.list.get().data?.count).toBe(3)
        expect(boardQuery.list.get().data?.records[0]?.createdAt).toBeInstanceOf(Date)

        // nextPage and resetPage work cleanly; setQuery resets cursor unless explicitly supplied.
        await boardQuery.nextPage()
        expect(boardQuery.list.get().data?.records).toHaveLength(1)
        expect(boardQuery.list.get().data?.hasMore).toBe(false)

        await boardQuery.resetPage()
        expect(boardQuery.list.get().data?.records).toHaveLength(2)

        // Out-of-order stale response cancellation on rapid setQuery calls.
        listCalls = 0
        delayFirst = true
        const pSlow = boardQuery.setQuery({ filters: { category: 'bug' }, limit: 10 })
        const pFast = boardQuery.setQuery({ filters: { category: 'idea' }, limit: 10 })
        await pFast
        releaseFirst()
        await pSlow
        expect(boardQuery.list.get().data?.records.map((r) => r.category)).toEqual(['idea'])

        // Mutation via feedbackClient triggers atomListeners invalidation and refetches boardQuery.
        await anonClient.feedback.board.create({ data: { title: 'fourth', category: 'idea' } })
        await waitFor(() => (boardQuery.list.get().data?.records.length ?? 0) === 2)
        expect(boardQuery.list.get().data?.records.map((r) => r.title)).toContain('fourth')

        boardQuery.dispose()
        unsubBoard()

        // 2. auth: 'required' waits for authenticated session before sending setQuery/refetch requests.
        const user = await app.user()
        await app.auth.api.createFeedback({
            headers: user.headers,
            body: { model: 'inbox', data: { body: 'secret message' } },
        })
        let authListRequests = 0
        const authClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [feedbackClient<typeof app.auth>(), feedbackQueryClient<typeof app.auth>()],
            fetchOptions: {
                headers: user.headers,
                customFetchImpl: (input, init) => {
                    const req = new Request(input, init)
                    if (new URL(req.url).pathname.endsWith('/feedback/list')) {
                        authListRequests++
                    }
                    return app.auth.handler(req)
                },
            },
        })

        const inboxQuery = authClient.feedbackQuery.createListQuery('inbox', { count: true }, { auth: 'required' })
        const unsubInbox = inboxQuery.list.listen(() => {})

        // While session is null/pending, setQuery must NOT send an unauthenticated /feedback/list request.
        await inboxQuery.setQuery({ filters: { state: 'unread' } })
        expect(authListRequests).toBe(0)

        // Once session becomes authenticated, listener fetches with the updated setQuery parameters!
        authClient.$store.atoms.session?.set({
            data: {
                user: {
                    id: user.id,
                    email: 'u@example.com',
                    name: 'U',
                    emailVerified: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                session: {
                    id: 's1',
                    userId: user.id,
                    token: 't1',
                    expiresAt: new Date(Date.now() + 60_000),
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            },
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })
        await waitFor(() => authListRequests === 1 && !inboxQuery.list.get().isPending)
        expect(inboxQuery.list.get().data?.records).toHaveLength(1)
        expect(inboxQuery.list.get().data?.records[0]?.body).toBe('secret message')

        // Signing out clears data without errors.
        authClient.$store.atoms.session?.set({
            data: null,
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })
        expect(inboxQuery.list.get().data).toBeNull()
        expect(inboxQuery.list.get().isPending).toBe(false)

        inboxQuery.dispose()
        unsubInbox()

        // 3. prevPage/hasPrev cursor history across 3 pages.
        const pageView = anonClient.feedbackQuery.createListQuery(
            'board',
            { limit: 1, orderBy: { field: 'createdAt', direction: 'asc' } },
            { auth: 'optional' },
        )
        const unsubPageView = pageView.list.listen(() => {})
        await waitFor(() => !pageView.list.get().isPending && pageView.list.get().data !== null)
        expect(pageView.hasPrev).toBe(false)
        const page1Id = pageView.list.get().data?.records[0]?.id
        await pageView.nextPage()
        expect(pageView.hasPrev).toBe(true)
        const page2Id = pageView.list.get().data?.records[0]?.id
        await pageView.nextPage()
        expect(pageView.hasPrev).toBe(true)
        const page3Id = pageView.list.get().data?.records[0]?.id
        expect(new Set([page1Id, page2Id, page3Id]).size).toBe(3)

        await pageView.prevPage()
        expect(pageView.list.get().data?.records[0]?.id).toBe(page2Id)
        expect(pageView.hasPrev).toBe(true)
        await pageView.prevPage()
        expect(pageView.list.get().data?.records[0]?.id).toBe(page1Id)
        expect(pageView.hasPrev).toBe(false)

        await pageView.nextPage()
        expect(pageView.hasPrev).toBe(true)
        await pageView.resetPage()
        expect(pageView.hasPrev).toBe(false)
        expect(pageView.list.get().data?.records[0]?.id).toBe(page1Id)
        pageView.dispose()
        unsubPageView()

        // 4. Signing out or directly switching accounts after nextPage() resets cursor and never leaks previous user's records on error.
        const userA = await app.user()
        const userB = await app.user()
        for (let i = 0; i < 3; i++) {
            await app.auth.api.createFeedback({
                headers: userA.headers,
                body: { model: 'inbox', data: { body: `user-a-${i}` } },
            })
        }
        await app.auth.api.createFeedback({
            headers: userB.headers,
            body: { model: 'inbox', data: { body: 'user-b-0' } },
        })

        let currentHeaders = userA.headers
        let failUserBRequests = false
        const switchedClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [feedbackClient<typeof app.auth>(), feedbackQueryClient<typeof app.auth>()],
            fetchOptions: {
                customFetchImpl: async (input, init) => {
                    if (
                        failUserBRequests &&
                        new URL(new Request(input, init).url).pathname.endsWith('/feedback/list')
                    ) {
                        return Response.json({ code: 'FEEDBACK_ACCESS_DENIED', message: 'Forbidden' }, { status: 403 })
                    }
                    const req = new Request(input, init)
                    for (const [k, v] of currentHeaders.entries()) {
                        req.headers.set(k, v)
                    }
                    return app.auth.handler(req)
                },
            },
        })
        switchedClient.$store.atoms.session?.set({
            data: {
                user: {
                    id: userA.id,
                    email: 'a@example.com',
                    name: 'A',
                    emailVerified: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                session: {
                    id: 'sa',
                    userId: userA.id,
                    token: 'ta',
                    expiresAt: new Date(Date.now() + 60_000),
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            },
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })

        const switchQuery = switchedClient.feedbackQuery.createListQuery('inbox', { limit: 2 }, { auth: 'required' })
        const unsubSwitch = switchQuery.list.listen(() => {})
        await waitFor(() => !switchQuery.list.get().isPending && switchQuery.list.get().data !== null)
        expect(switchQuery.list.get().data?.records).toHaveLength(2)
        await switchQuery.nextPage()
        expect(switchQuery.hasPrev).toBe(true)
        expect(switchQuery.list.get().data?.records).toHaveLength(1)

        // Direct user A -> user B switch clears user A data & cursor immediately and fetches user B cleanly.
        currentHeaders = userB.headers
        switchedClient.$store.atoms.session?.set({
            data: {
                user: {
                    id: userB.id,
                    email: 'b@example.com',
                    name: 'B',
                    emailVerified: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                session: {
                    id: 'sb',
                    userId: userB.id,
                    token: 'tb',
                    expiresAt: new Date(Date.now() + 60_000),
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            },
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })
        expect(switchQuery.hasPrev).toBe(false)
        expect(switchQuery.list.get().data).toBeNull()
        await waitFor(() => !switchQuery.list.get().isPending && switchQuery.list.get().data !== null)
        expect(switchQuery.list.get().error).toBeNull()
        expect(switchQuery.list.get().data?.records.map((r) => r.body)).toEqual(['user-b-0'])

        // Switching to a third failing session keeps data as null in onError (never leaks User B data).
        failUserBRequests = true
        switchedClient.$store.atoms.session?.set({
            data: {
                user: {
                    id: 'user-c',
                    email: 'c@example.com',
                    name: 'C',
                    emailVerified: true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                session: {
                    id: 'sc',
                    userId: 'user-c',
                    token: 'tc',
                    expiresAt: new Date(Date.now() + 60_000),
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            },
            error: null,
            isPending: false,
            isRefetching: false,
            refetch: async () => {},
        })
        await waitFor(() => !switchQuery.list.get().isPending && switchQuery.list.get().error !== null)
        expect(switchQuery.list.get().data).toBeNull()

        switchQuery.dispose()
        unsubSwitch()

        // 5. Unmounted delayed refetch / setQuery in a browser-like environment sends 1 request without self-abort.
        vi.stubGlobal('window', {})
        let unmountedFetches = 0
        const delayedClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [feedbackClient<typeof app.auth>(), feedbackQueryClient<typeof app.auth>()],
            fetchOptions: {
                customFetchImpl: async (input, init) => {
                    const req = new Request(input, init)
                    if (new URL(req.url).pathname.endsWith('/feedback/list')) {
                        unmountedFetches++
                        await new Promise((resolve) => setTimeout(resolve, 15))
                    }
                    return app.auth.handler(req)
                },
            },
        })
        const unmountedView = delayedClient.feedbackQuery.createListQuery('board', { limit: 2 }, { auth: 'optional' })
        // Accessing .get() while unmounted must not start a background mount fetch.
        expect(unmountedView.list.get().data).toBeNull()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(unmountedFetches).toBe(0)

        await unmountedView.refetch()
        expect(unmountedFetches).toBe(1)
        expect(unmountedView.list.get().data?.records).toHaveLength(2)
        expect(unmountedView.list.get().isPending).toBe(false)
        expect(unmountedView.list.get().isRefetching).toBe(false)

        await unmountedView.setQuery({ filters: { category: 'idea' }, limit: 10 })
        expect(unmountedFetches).toBe(2)
        expect(unmountedView.list.get().data?.records.map((r) => r.category)).toEqual(['idea', 'idea'])
        expect(unmountedView.list.get().isPending).toBe(false)
        unmountedView.dispose()

        // 6. Unmounted session transitions (logout, user switch, same-user new sessionId, $sessionSignal) clear stale data immediately.
        const unmountedSessionClient = createAuthClient({
            baseURL: 'http://localhost:3000',
            plugins: [feedbackClient<typeof app.auth>(), feedbackQueryClient<typeof app.auth>()],
            fetchOptions: {
                customFetchImpl: async (input, init) => {
                    const req = new Request(input, init)
                    for (const [k, v] of currentHeaders.entries()) {
                        req.headers.set(k, v)
                    }
                    return app.auth.handler(req)
                },
            },
        })
        currentHeaders = userA.headers
        const setSess = (userId: string | null, sessionId: string | null) => {
            unmountedSessionClient.$store.atoms.session?.set({
                data: userId
                    ? {
                          user: {
                              id: userId,
                              email: `${userId}@example.com`,
                              name: userId,
                              emailVerified: true,
                              createdAt: new Date(),
                              updatedAt: new Date(),
                          },
                          session: {
                              id: sessionId ?? 's-default',
                              userId,
                              token: `tok-${sessionId ?? 'default'}`,
                              expiresAt: new Date(Date.now() + 60_000),
                              createdAt: new Date(),
                              updatedAt: new Date(),
                          },
                      }
                    : null,
                error: null,
                isPending: false,
                isRefetching: false,
                refetch: async () => {},
            })
        }
        setSess(userA.id, 'sa-1')
        const sessionView = unmountedSessionClient.feedbackQuery.createListQuery(
            'inbox',
            { limit: 2 },
            { auth: 'required' },
        )
        await sessionView.refetch()
        expect(sessionView.list.get().data?.records).toHaveLength(2)
        await sessionView.nextPage()
        expect(sessionView.hasPrev).toBe(true)

        // Same userId, new session.id clears cached records and pagination immediately even while unmounted.
        setSess(userA.id, 'sa-2')
        expect(sessionView.list.get().data).toBeNull()
        expect(sessionView.hasPrev).toBe(false)
        await sessionView.refetch()
        expect(sessionView.list.get().data?.records).toHaveLength(2)

        // $sessionSignal while unmounted resets cached records immediately.
        unmountedSessionClient.$store.notify('$sessionSignal')
        expect(sessionView.list.get().data).toBeNull()
        await sessionView.refetch()
        expect(sessionView.list.get().data?.records).toHaveLength(2)

        // Switching userId or signing out while unmounted clears data immediately.
        currentHeaders = userB.headers
        setSess(userB.id, 'sb-1')
        expect(sessionView.list.get().data).toBeNull()
        await sessionView.refetch()
        expect(sessionView.list.get().data?.records.map((r) => r.body)).toEqual(['user-b-0'])

        setSess(null, null)
        expect(sessionView.list.get().data).toBeNull()
        expect(sessionView.list.get().isPending).toBe(false)
        sessionView.dispose()
    } finally {
        app.close()
    }
})
