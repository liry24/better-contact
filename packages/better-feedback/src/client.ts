/* oxlint-disable typescript/no-unsafe-type-assertion -- Better Auth requires a type-only server plugin inference marker. */
import type { BetterAuthClientPlugin, BetterAuthPlugin } from 'better-auth'

import { isFeedbackRequest, parseFeedbackResponse } from './client-response'
import type { feedback } from './index'
import { dateHeader } from './wire'

export {
    applyFeedbackBulkResult,
    buildFeedbackListQuery,
    createFeedbackSubmitter,
    mutateFeedbackRecord,
} from './client-helpers'
export type {
    FeedbackBulkApplyResult,
    FeedbackBulkEntryResult,
    FeedbackBulkItemInput,
    FeedbackConflictPolicy,
    FeedbackError,
    FeedbackFetchResponse,
    FeedbackFilterMapValue,
    FeedbackFriendlyListQuery,
    FeedbackFriendlyScopeTerm,
    FeedbackMutateOutcome,
    FeedbackSubmitter,
    FeedbackSubmitterOptions,
    NormalizedCreateResult,
} from './client-helpers'
export { feedbackDateHeader } from './wire'
export type {
    FeedbackBulkBody,
    FeedbackBulkResult,
    FeedbackCreateBody,
    FeedbackCreateChanges,
    FeedbackCreateResult,
    FeedbackDefinition,
    FeedbackDefinitions,
    FeedbackDeleteResult,
    FeedbackField,
    FeedbackFields,
    FeedbackFieldTransform,
    FeedbackHookResult,
    FeedbackHookStatus,
    FeedbackInput,
    FeedbackJsonValue,
    FeedbackListBody,
    FeedbackListQuery,
    FeedbackListResult,
    FeedbackMutationResult,
    FeedbackOperation,
    FeedbackReadResult,
    FeedbackRecord,
    FeedbackScopeTerm,
    FeedbackTargetBody,
    FeedbackTransitionBody,
    FeedbackUpdateBody,
} from './types'

type DefaultAuth = {
    options: {
        plugins: readonly [ReturnType<typeof feedback>]
    }
}

type ServerPlugin<A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }> = Extract<
    NonNullable<A['options']['plugins']>[number],
    { id: 'feedback' }
>

/** Pass typeof auth through a type-only import. This module contains no server runtime imports. */
export function feedbackClient<
    A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } } = DefaultAuth,
>(): {
    id: 'feedback'
    $InferServerPlugin: ServerPlugin<A>
} & Pick<BetterAuthClientPlugin, 'pathMethods' | 'fetchPlugins'> {
    return {
        id: 'feedback',
        $InferServerPlugin: {} as ServerPlugin<A>,
        pathMethods: {
            '/feedback/create': 'POST',
            '/feedback/read': 'POST',
            '/feedback/list': 'POST',
            '/feedback/update': 'POST',
            '/feedback/transition': 'POST',
            '/feedback/delete': 'POST',
            '/feedback/bulk': 'POST',
        },
        // Model names exist only in the server type. Native routes need POST even for list({}).
        fetchPlugins: [
            {
                id: 'feedback-methods',
                name: 'Feedback endpoint transport',
                hooks: {
                    onRequest(request) {
                        if (!isFeedbackRequest(request.url, request.baseURL)) return
                        request.method = 'POST'
                        if (request.body == null) {
                            request.body = '{}'
                            request.headers.set('content-type', 'application/json')
                        }
                    },
                    onResponse({ request, response }) {
                        if (response.ok && isFeedbackRequest(request.url, request.baseURL)) {
                            const metadata = response.headers.get(dateHeader)
                            request.jsonParser = (text) => parseFeedbackResponse(text, metadata)
                        }
                    },
                },
            },
        ],
    } satisfies BetterAuthClientPlugin
}
