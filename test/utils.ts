import { DatabaseSync } from 'node:sqlite'

import type { BetterAuthOptions } from 'better-auth'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { testUtils } from 'better-auth/plugins'

import { feedback } from '../packages/better-feedback/src/index'
import type { FeedbackFields, FeedbackModel, InferredFeedbackOptions } from '../packages/better-feedback/src/index'

export async function setup<
    const F extends Record<string, FeedbackFields>,
    const S extends Record<string, unknown> = Record<string, never>,
    const I extends Record<string, unknown> = Record<string, never>,
    const DS extends Record<string, unknown> = Record<string, never>,
    const DI extends FeedbackModel['idempotency'] = undefined,
    const L extends Record<string, unknown> = Record<string, never>,
    const DL extends FeedbackModel['list'] | undefined = undefined,
>(
    options: InferredFeedbackOptions<F, S, I, DS, DI, L, DL>,
    filename = ':memory:',
    advanced?: BetterAuthOptions['advanced'],
) {
    const fixtures = testUtils()
    const database = new DatabaseSync(filename)
    database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
    const auth = betterAuth({
        database,
        baseURL: 'http://localhost:3000',
        secret: 'test-feedback-secret-at-least-thirty-two-characters',
        emailAndPassword: { enabled: true },
        advanced: { disableOriginCheck: false, disableCSRFCheck: false, ...advanced },
        plugins: [
            feedback(options),
            {
                ...fixtures,
                init: (context: Parameters<typeof fixtures.init>[0]) => {
                    const initialized = fixtures.init(context)
                    // The public helper returns options: undefined; normalize the optional property for exactOptionalPropertyTypes.
                    return { ...initialized, options: initialized.options ?? {} }
                },
            },
        ],
        logger: { disabled: true },
    })
    await (await getMigrations(auth.options)).runMigrations()
    async function user(name = crypto.randomUUID()) {
        const { test } = await auth.$context
        const saved = await test.saveUser(test.createUser({ name, email: `${name}@example.com` }))
        const { headers } = await test.login({ userId: saved.id })
        headers.set('origin', 'http://localhost:3000')
        return { id: saved.id, headers }
    }
    async function signup(name = crypto.randomUUID()) {
        const response = await auth.handler(
            new Request('http://localhost:3000/api/auth/sign-up/email', {
                method: 'POST',
                headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
                body: JSON.stringify({ name, email: `${name}@example.com`, password: 'a-long-feedback-password' }),
            }),
        )
        if (!response.ok) throw new Error(await response.text())
        const data = (await response.json()) as { user: { id: string } }
        const headers = new Headers({
            origin: 'http://localhost:3000',
            cookie: response.headers
                .getSetCookie()
                .map((value) => value.split(';')[0])
                .join('; '),
        })
        return { id: data.user.id, headers }
    }
    function request(path: string, body: unknown, headers = new Headers()) {
        const requestHeaders = new Headers(headers)
        requestHeaders.set('content-type', 'application/json')
        return auth.handler(
            new Request(`http://localhost:3000/api/auth/feedback/${path}`, {
                method: 'POST',
                headers: requestHeaders,
                body: JSON.stringify(body),
            }),
        )
    }
    return {
        auth,
        database,
        user,
        signup,
        request,
        close: () => {
            if (database.isOpen) database.close()
        },
    }
}
