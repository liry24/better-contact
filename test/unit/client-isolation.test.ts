import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import { expect, it } from 'vite-plus/test'

import { feedbackClient } from '../../packages/better-feedback/src/client'
import { feedback } from '../../packages/better-feedback/src/index'
import { dateHeader } from '../../packages/better-feedback/src/wire'

it('keeps other auth routes and error parsers unchanged, and fails honestly on missing success metadata', async () => {
    const auth = betterAuth({
        plugins: [
            feedback({
                models: {
                    feedback: {
                        idempotency: false,
                        fields: { message: { type: 'string' } },
                        states: { received: { default: true } },
                    },
                },
            }),
        ],
    })
    const iso = '2026-10-05T01:02:03.123Z'
    let broken = false,
        customParses = 0
    const client = createAuthClient({
        baseURL: 'http://localhost:3000/custom/auth',
        plugins: [feedbackClient<typeof auth>()],
        fetchOptions: {
            jsonParser: (text) => {
                customParses++
                return JSON.parse(text) as unknown
            },
            customFetchImpl: (input) => {
                const url = new URL(input instanceof Request ? input.url : input)
                if (url.pathname.endsWith('/get-session'))
                    return Promise.resolve(Response.json({ user: { name: iso }, session: { expiresAt: iso } }))
                if (!broken)
                    return Promise.resolve(Response.json({ message: iso, code: 'TEST_DENIED' }, { status: 403 }))
                return Promise.resolve(
                    Response.json({
                        model: 'feedback',
                        id: 'saved',
                        accepted: true,
                        replayed: false,
                        record: { message: iso },
                    }),
                )
            },
        },
    })
    const session = await client.getSession()
    expect(session.data?.user.name).toBe(iso)
    expect(customParses).toBe(1)
    const denied = await client.feedback.feedback.create({ data: { message: iso } })
    expect(denied.error).toMatchObject({ message: iso, code: 'TEST_DENIED', status: 403 })
    expect(customParses).toBe(2)
    broken = true
    await expect(client.feedback.feedback.create({ data: { message: iso } })).rejects.toThrow(/feedback date metadata/u)
    expect(customParses).toBe(2)
})

it('works with omitted and explicit baseURL on client requests and Date parsing', async () => {
    const iso = '2026-10-05T01:02:03.123Z'
    for (const baseURL of [undefined, 'http://localhost:3000/custom/auth']) {
        const requests: { url: string; method: string }[] = []
        const client = createAuthClient({
            ...(baseURL !== undefined ? { baseURL } : {}),
            plugins: [feedbackClient()],
            fetchOptions: {
                customFetchImpl: (input, init) => {
                    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
                    requests.push({ url, method: init?.method ?? 'GET' })
                    return Promise.resolve(
                        new Response(
                            JSON.stringify({
                                model: 'feedback',
                                records: [{ id: '1', createdAt: iso, updatedAt: iso }],
                                nextCursor: null,
                                hasMore: false,
                                hooks: { status: 'skipped', failed: [] },
                            }),
                            {
                                status: 200,
                                headers: {
                                    'content-type': 'application/json',
                                    [dateHeader]: JSON.stringify({
                                        v: 1,
                                        paths: [
                                            ['records', '*', 'createdAt'],
                                            ['records', '*', 'updatedAt'],
                                        ],
                                    }),
                                },
                            },
                        ),
                    )
                },
            },
        })
        const res = await client.feedback.feedback?.list({})
        expect(res?.error).toBeNull()
        expect(res?.data?.records[0]?.createdAt).toBeInstanceOf(Date)
        expect(requests[0]).toEqual({
            url: `${baseURL ?? '/api/auth'}/feedback/feedback/list`,
            method: 'POST',
        })
    }
})
