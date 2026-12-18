import type { DBAdapter } from '@better-auth/core/db/adapter'

import { digest } from './canonical'
import { fail, tableName } from './schema'
import type { FeedbackModel, FeedbackSession, StoredRecord } from './types'

export type FeedbackAdapter = Pick<
    DBAdapter,
    'create' | 'findOne' | 'findMany' | 'count' | 'incrementOne' | 'consumeOne'
>

export function validateIdempotencyKey(key: unknown): string {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/u.test(key))
        fail(
            'IDEMPOTENCY_KEY',
            'Use a 16–128 character submission key containing letters, numbers, hyphens or underscores',
        )
    return key
}

export async function resolveAnonymousScope(
    definition: FeedbackModel,
    actor: { session: FeedbackSession; headers?: Headers | undefined },
    model: string,
): Promise<string | null> {
    if (actor.session || !definition.idempotency || !definition.idempotency.anonymousScope) return null
    return (await definition.idempotency.anonymousScope({ model, headers: new Headers(actor.headers) })) ?? null
}

export async function submissionToken(
    actor: { session: FeedbackSession },
    model: string,
    key: string,
    anonymousScope: string | null,
    managed = false,
    userId?: string | null,
) {
    if (managed) return 'v1:' + (await digest(['feedback-token-v1', model, 'managed', userId ?? null, key]))
    const identity = actor.session?.user.id ?? anonymousScope
    if (typeof identity !== 'string' || !identity.length || identity.length > 512)
        fail(
            'IDEMPOTENCY_SCOPE',
            'Protected anonymous creation requires a configured, verified application identity',
            'FORBIDDEN',
        )
    return 'v1:' + (await digest(['feedback-token-v1', model, actor.session ? 'user' : 'anonymous', identity, key]))
}

export async function lookupSubmission(adapter: Pick<DBAdapter, 'findOne'>, model: string, token: string) {
    return adapter.findOne<StoredRecord>({
        model: tableName(model),
        where: [{ field: 'submissionToken', value: token }],
    })
}
