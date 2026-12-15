import { expect, it, vi } from 'vite-plus/test'

import {
    applyFeedbackBulkResult,
    createFeedbackSubmitter,
    mutateFeedbackRecord,
} from '../../packages/better-feedback/src/client-helpers'
import type { FeedbackFetchResponse } from '../../packages/better-feedback/src/client-helpers'

it('createFeedbackSubmitter manages keys, retries, edits, in-flight dedupe, normalization, and reset', async () => {
    const keys: string[] = []
    let counter = 0
    let mode: 'ok' | 'error' | 'replay' | 'output-failed' = 'error'

    type CreateMockInput = {
        data: { message: string; meta?: { a?: number; b?: number }; dueAt?: Date }
        idempotencyKey: string
    }
    type CreateMockResult =
        | {
              model: 'feedback'
              id: string
              revision: number
              record: { id: string; message: string } | null
              output: 'ok' | 'failed'
              hooks: { status: 'skipped'; failed: string[] }
              changed: boolean
              accepted: true
              replayed: false
          }
        | {
              model: 'feedback'
              id: string
              accepted: true
              replayed: true
          }

    const createFn = vi.fn<(input: CreateMockInput) => Promise<FeedbackFetchResponse<CreateMockResult>>>(
        async (input) => {
            keys.push(input.idempotencyKey)
            if (mode === 'error') {
                return { data: null, error: { code: 'NETWORK', status: 503, message: 'Unavailable' } }
            }
            if (mode === 'replay') {
                return { data: { model: 'feedback', id: 'id_1', accepted: true, replayed: true }, error: null }
            }
            if (mode === 'output-failed') {
                return {
                    data: {
                        model: 'feedback',
                        id: 'id_2',
                        revision: 0,
                        record: null,
                        output: 'failed',
                        hooks: { status: 'skipped', failed: [] },
                        changed: true,
                        accepted: true,
                        replayed: false,
                    },
                    error: null,
                }
            }
            counter++
            return {
                data: {
                    model: 'feedback',
                    id: `id_${counter}`,
                    revision: 0,
                    record: { id: `id_${counter}`, message: input.data.message },
                    output: 'ok',
                    hooks: { status: 'skipped', failed: [] },
                    changed: true,
                    accepted: true,
                    replayed: false,
                },
                error: null,
            }
        },
    )

    const submitter = createFeedbackSubmitter(createFn)
    expect(submitter.pendingKey).toBeNull()
    const dueAt = new Date('2026-10-05T01:02:03.123Z')

    // Error retains key across identical retries (even with reordered keys or omitted undefined).
    const err1 = await submitter.submit({ message: 'hi', meta: { a: 1, b: 2 }, dueAt })
    expect(err1.error?.status).toBe(503)
    expect(submitter.pendingKey).toBe(keys[0])
    const err2 = await submitter.submit({
        message: 'hi',
        meta: { b: 2, a: 1 },
        dueAt: new Date(dueAt.toISOString()),
    })
    expect(err2.error?.status).toBe(503)
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{16,128}$/u)
    expect(keys[1]).toBe(keys[0])
    expect(submitter.pendingKey).toBe(keys[0])

    // Editing any field rotates to a fresh key.
    mode = 'ok'
    const ok1 = await submitter.submit({ message: 'edited', meta: { a: 1, b: 2 }, dueAt })
    expect(ok1.error).toBeNull()
    expect(submitter.pendingKey).toBeNull()
    expect(keys[2]).not.toBe(keys[0])
    expect(ok1.data).toMatchObject({
        model: 'feedback',
        accepted: true,
        replayed: false,
        revision: 0,
        output: 'ok',
        record: { message: 'edited' },
    })

    // Success clears/rotates the key even for identical subsequent input.
    const ok2 = await submitter.submit({ message: 'edited', meta: { a: 1, b: 2 }, dueAt })
    expect(ok2.error).toBeNull()
    expect(keys[3]).not.toBe(keys[2])

    // Normalization of replayed: true and output: 'failed'.
    mode = 'replay'
    const rep = await submitter.submit({ message: 'replay-test' })
    expect(rep.data).toEqual({
        model: 'feedback',
        id: 'id_1',
        accepted: true,
        replayed: true,
        revision: null,
        record: null,
        output: null,
        hooks: null,
    })

    mode = 'output-failed'
    const failedOut = await submitter.submit({ message: 'out-fail' })
    expect(failedOut.data).toEqual({
        model: 'feedback',
        id: 'id_2',
        accepted: true,
        replayed: false,
        revision: 0,
        record: null,
        output: 'failed',
        hooks: { status: 'skipped', failed: [] },
    })

    // In-flight dedupe and concurrent modified-input conflict.
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
        release = resolve
    })
    const slowSubmitter = createFeedbackSubmitter(
        async ({ data, idempotencyKey }: { data: { message: string }; idempotencyKey: string }) => {
            await gate
            return {
                data: {
                    model: 'feedback' as const,
                    id: 'slow_1',
                    revision: 0,
                    record: { id: 'slow_1', message: data.message, key: idempotencyKey },
                    output: 'ok' as const,
                    hooks: { status: 'skipped' as const, failed: [] },
                    changed: true,
                    accepted: true as const,
                    replayed: false as const,
                },
                error: null,
            }
        },
    )
    const p1 = slowSubmitter.submit({ message: 'pending' })
    const p2 = slowSubmitter.submit({ message: 'pending' })
    expect(p1).toBe(p2)
    const pDiff = await slowSubmitter.submit({ message: 'modified' })
    expect(pDiff).toEqual({
        data: null,
        error: {
            code: 'FEEDBACK_SUBMISSION_IN_FLIGHT',
            status: 409,
            message: 'A different submission is already in progress',
        },
    })
    release()
    expect((await p1).data?.id).toBe('slow_1')

    // reset() rotates key after error and rejects invalid custom keys.
    let n = 0
    const custom = createFeedbackSubmitter(
        async ({ idempotencyKey }: { data: { message: string }; idempotencyKey: string }) => ({
            data: null,
            error: { code: 'FAIL', status: 500, message: idempotencyKey },
        }),
        { generateKey: () => `custom-key-0000000${++n}` },
    )
    const firstErr = await custom.submit({ message: 'a' })
    expect(custom.pendingKey).toBe('custom-key-00000001')
    custom.reset()
    expect(custom.pendingKey).toBeNull()
    const secondErr = await custom.submit({ message: 'a' })
    expect(firstErr.error?.message).toBe('custom-key-00000001')
    expect(secondErr.error?.message).toBe('custom-key-00000002')

    const badCustom = createFeedbackSubmitter(createFn, { generateKey: () => 'too-short' })
    await expect(async () => badCustom.submit({ message: 'x' })).rejects.toThrow(/16-128/u)

    // 409 FEEDBACK_IDEMPOTENCY_CONFLICT clears activeKey so the next submit generates a fresh key.
    let conflictSeq = 0
    const conflictSubmitter = createFeedbackSubmitter(
        async () => ({
            data: null,
            error: { code: 'FEEDBACK_IDEMPOTENCY_CONFLICT', status: 409, message: 'Conflict' },
        }),
        { generateKey: () => `conflict-key-00000${++conflictSeq}` },
    )
    const conflictRes = await conflictSubmitter.submit({ message: 'same' })
    expect(conflictRes.error?.code).toBe('FEEDBACK_IDEMPOTENCY_CONFLICT')
    expect(conflictSubmitter.pendingKey).toBeNull()
    await conflictSubmitter.submit({ message: 'same' })
    expect(conflictSeq).toBe(2)

    // Non-plain objects defining .toJSON() (e.g. URL) produce distinct canonical signatures.
    const urlSubmitter = createFeedbackSubmitter(
        async ({ data }: { data: { link: URL }; idempotencyKey: string }) => {
            void data
            return { data: null, error: { code: 'TEMP', status: 503, message: 'Retry' } }
        },
        { generateKey: () => `url-key-0000000000${++conflictSeq}` },
    )
    await urlSubmitter.submit({ link: new URL('https://a.example/one') })
    const firstUrlKey = urlSubmitter.pendingKey
    await urlSubmitter.submit({ link: new URL('https://a.example/one') })
    expect(urlSubmitter.pendingKey).toBe(firstUrlKey)
    await urlSubmitter.submit({ link: new URL('https://a.example/two') })
    expect(urlSubmitter.pendingKey).not.toBe(firstUrlKey)
})

it('mutateFeedbackRecord handles conflicts with reload and conditional single retry', async () => {
    const initial = { id: 'r1', revision: 0, state: 'open', message: 'v0' }
    const latest = { id: 'r1', revision: 3, state: 'open', message: 'v3' }

    const nonConflict = await mutateFeedbackRecord(initial, async () => ({
        data: null,
        error: { code: 'FEEDBACK_VALIDATION', status: 400, message: 'bad' },
    }))
    expect(nonConflict).toEqual({
        data: null,
        error: { code: 'FEEDBACK_VALIDATION', status: 400, message: 'bad' },
        conflict: false,
        latest: null,
    })

    const reloadOutcome = await mutateFeedbackRecord(
        initial,
        async () => ({ data: null, error: { code: 'FEEDBACK_CONFLICT', status: 409, message: 'conflict' } }),
        {
            onConflict: 'reload',
            read: async () => ({ data: { record: latest }, error: null }),
        },
    )
    expect(reloadOutcome).toEqual({
        data: null,
        error: { code: 'FEEDBACK_CONFLICT', status: 409, message: 'conflict' },
        conflict: true,
        latest,
    })

    const declinedRetry = await mutateFeedbackRecord(
        initial,
        async () => ({ data: null, error: { code: 'FEEDBACK_CONFLICT', status: 409, message: 'conflict' } }),
        {
            onConflict: 'retry',
            read: async () => ({ data: { record: { ...latest, state: 'closed' } }, error: null }),
            retryIf: (row) => row.state === 'open',
        },
    )
    expect(declinedRetry.conflict).toBe(true)
    expect(declinedRetry.latest?.state).toBe('closed')
    expect(declinedRetry.data).toBeNull()

    const revisions: number[] = []
    const retriedSuccess = await mutateFeedbackRecord(
        initial,
        async ({ revision }) => {
            revisions.push(revision)
            if (revision === 0) {
                return { data: null, error: { code: 'FEEDBACK_CONFLICT', status: 409, message: 'conflict' } }
            }
            return { data: { id: 'r1', revision: 4 }, error: null }
        },
        {
            onConflict: 'retry',
            read: async () => ({ data: { record: latest }, error: null }),
            retryIf: (row) => row.state === 'open',
        },
    )
    expect(revisions).toEqual([0, 3])
    expect(retriedSuccess).toEqual({
        data: { id: 'r1', revision: 4 },
        error: null,
        conflict: false,
        latest,
    })

    const updatedRecord = { id: 'r1', revision: 4, state: 'resolved', message: 'v4' }
    const retriedWithRecord = await mutateFeedbackRecord(
        initial,
        async ({ revision }) =>
            revision === 0
                ? { data: null, error: { code: 'FEEDBACK_CONFLICT', status: 409, message: 'conflict' } }
                : { data: { record: updatedRecord }, error: null },
        {
            onConflict: 'retry',
            read: async () => ({ data: { record: latest }, error: null }),
        },
    )
    expect(retriedWithRecord).toEqual({
        data: { record: updatedRecord },
        error: null,
        conflict: false,
        latest: updatedRecord,
    })
})

it('applyFeedbackBulkResult reconciles records positionally without mutating input', () => {
    const records = [
        { id: '1', revision: 0, state: 'open', text: 'one' },
        { id: '2', revision: 1, state: 'open', text: 'two' },
        { id: '3', revision: 0, state: 'open', text: 'three' },
    ]
    const items = [
        { operation: 'update' as const, id: '1' },
        { operation: 'transition' as const, id: '2', state: 'closed' },
        { operation: 'delete' as const, id: '3' },
        { operation: 'update' as const, id: 'missing' },
    ]
    const applied = applyFeedbackBulkResult(records, items, {
        results: [
            {
                status: 'success',
                result: {
                    id: '1',
                    revision: 1,
                    record: { id: '1', revision: 1, state: 'open', text: 'one-v2' },
                    output: 'ok',
                },
            },
            {
                status: 'success',
                result: { id: '2', revision: 2, record: null, output: 'failed' },
            },
            {
                status: 'success',
                result: { deleted: true },
            },
            {
                status: 'failed',
                id: 'missing',
                error: { code: 'FEEDBACK_CONFLICT', message: 'Stale revision' },
            },
        ],
    })

    expect(records[0]?.text).toBe('one')
    expect(applied.records).toEqual([
        { id: '1', revision: 1, state: 'open', text: 'one-v2' },
        { id: '2', revision: 2, state: 'closed', text: 'two' },
    ])
    expect(applied.failures).toEqual([{ id: 'missing', code: 'FEEDBACK_CONFLICT', message: 'Stale revision' }])
    expect(applied.conflictIds).toEqual(['missing'])
    expect(applied.outputFailedIds).toEqual(['2'])

    expect(() => applyFeedbackBulkResult(records, items, { results: [] })).toThrow(RangeError)
    expect(() =>
        applyFeedbackBulkResult(records, [{ operation: 'update', id: '1' }], {
            results: [{ status: 'failed', id: '2', error: { code: 'ERR', message: 'm' } }],
        }),
    ).toThrow(RangeError)
    expect(() =>
        applyFeedbackBulkResult(records, [{ operation: 'update', id: '1' }], {
            results: [{ status: 'success', result: { id: '2', revision: 1, record: null, output: 'failed' } }],
        }),
    ).toThrow(RangeError)
    expect(() =>
        applyFeedbackBulkResult(records, [{ operation: 'update', id: '1' }], {
            results: [{ status: 'success', result: { deleted: true } }],
        }),
    ).toThrow(RangeError)
    expect(() =>
        applyFeedbackBulkResult(records, [{ operation: 'delete', id: '1' }], {
            results: [{ status: 'success', result: { id: '1', revision: 1, record: null, output: 'ok' } }],
        }),
    ).toThrow(RangeError)
})
