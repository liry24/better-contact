/* oxlint-disable typescript/no-unsafe-type-assertion -- Better Auth requires a type-only server plugin inference marker. */
import type { BetterAuthClientPlugin, BetterAuthPlugin } from 'better-auth'

import { isContactRequest, parseContactResponse } from './client-response'
import type { contact } from './index'
import { dateHeader } from './wire'

export {
    applyContactBulkResult,
    buildContactListQuery,
    createContactSubmitter,
    mutateContactRecord,
} from './client-helpers'
export type {
    ContactBulkApplyResult,
    ContactBulkEntryResult,
    ContactBulkItemInput,
    ContactConflictPolicy,
    ContactError,
    ContactFetchResponse,
    ContactFilterMapValue,
    ContactFriendlyListQuery,
    ContactFriendlyScopeTerm,
    ContactMutateOutcome,
    ContactSubmitter,
    ContactSubmitterOptions,
    NormalizedCreateResult,
} from './client-helpers'
export { contactDateHeader } from './wire'
export type {
    ContactBulkBody,
    ContactBulkResult,
    ContactCreateBody,
    ContactCreateChanges,
    ContactCreateResult,
    ContactDefinition,
    ContactDefinitions,
    ContactDeleteResult,
    ContactField,
    ContactFields,
    ContactHookResult,
    ContactHookStatus,
    ContactInput,
    ContactJsonValue,
    ContactListBody,
    ContactListQuery,
    ContactListResult,
    ContactMutationResult,
    ContactOperation,
    ContactReadResult,
    ContactRecord,
    ContactScopeTerm,
    ContactTargetBody,
    ContactTransitionBody,
    ContactUpdateBody,
} from './types'

type DefaultAuth = {
    options: {
        plugins: readonly [ReturnType<typeof contact>]
    }
}

type ServerPlugin<A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } }> = Extract<
    NonNullable<A['options']['plugins']>[number],
    { id: 'contact' }
>

/** Pass typeof auth through a type-only import. This module contains no server runtime imports. */
export function contactClient<
    A extends { options: { plugins?: readonly BetterAuthPlugin[] | undefined } } = DefaultAuth,
>(): {
    id: 'contact'
    $InferServerPlugin: ServerPlugin<A>
} & Pick<BetterAuthClientPlugin, 'pathMethods' | 'fetchPlugins'> {
    return {
        id: 'contact',
        $InferServerPlugin: {} as ServerPlugin<A>,
        pathMethods: {
            '/contact/create': 'POST',
            '/contact/read': 'POST',
            '/contact/list': 'POST',
            '/contact/update': 'POST',
            '/contact/transition': 'POST',
            '/contact/delete': 'POST',
            '/contact/bulk': 'POST',
        },
        // Model names exist only in the server type. Native routes need POST even for list({}).
        fetchPlugins: [
            {
                id: 'contact-methods',
                name: 'Contact endpoint transport',
                hooks: {
                    onRequest(request) {
                        if (!isContactRequest(request.url, request.baseURL)) return
                        request.method = 'POST'
                        if (request.body == null) {
                            request.body = '{}'
                            request.headers.set('content-type', 'application/json')
                        }
                    },
                    onResponse({ request, response }) {
                        if (response.ok && isContactRequest(request.url, request.baseURL)) {
                            const metadata = response.headers.get(dateHeader)
                            request.jsonParser = (text) => parseContactResponse(text, metadata)
                        }
                    },
                },
            },
        ],
    } satisfies BetterAuthClientPlugin
}
