import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vite-plus/test'

const root = fileURLToPath(new URL('../../', import.meta.url))
function run(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string {
    if (process.platform === 'win32' && program === 'npm')
        return run(
            process.execPath,
            [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args],
            cwd,
            env,
        )
    if (program === 'pnpm')
        return run('npm', ['exec', '--yes', '--package=pnpm@10.25.0', '--', 'pnpm', ...args], cwd, env)
    try {
        return execFileSync(program, args, { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 240_000 })
    } catch (error) {
        if (error instanceof Error && 'stdout' in error)
            throw new Error(`${error.message}\n${String(error.stdout)}`, { cause: error })
        throw error
    }
}

it('verifies one exact MIT-licensed tarball with real auth, CLI, types and browser consumers under npm/pnpm/Bun', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'feedback-consumer-'))
    try {
        let tarball = process.env.FEEDBACK_TARBALL
        if (!tarball) {
            run(process.execPath, [join(root, 'node_modules/vite-plus/dist/bin.js'), 'run', 'build'], root)
            const pack = join(directory, 'pack')
            await mkdir(pack)
            run(
                'bun',
                ['pm', 'pack', '--destination', pack, '--ignore-scripts'],
                join(root, 'packages/better-feedback'),
            )
            const archives = (await readdir(pack)).filter((name) => name.endsWith('.tgz'))
            assert.equal(archives.length, 1)
            tarball = join(pack, archives[0]!)
        }
        const hash = () => readFile(tarball).then((bytes) => createHash('sha256').update(bytes).digest('hex'))
        const before = await hash()
        const entries = run('tar', ['-tzf', tarball], directory).trim().split(/\r?\n/u)
        expect(
            entries.every((entry) => /^package\/(?:dist(?:\/.*)?|package.json|README.md|LICENSE)$/u.test(entry)),
        ).toBe(true)
        expect(entries).toContain('package/LICENSE')
        expect(entries.some((entry) => entry.endsWith('.map'))).toBe(false)
        for (const entry of entries.filter((name) => /\.(?:m?js|d\.m?ts)$/u.test(name))) {
            expect(run('tar', ['-xOf', tarball, entry], directory)).not.toMatch(/sourceMappingURL|declarationMap/u)
        }
        expect(run('tar', ['-xOf', tarball, 'package/LICENSE'], directory)).toBe(
            await readFile(join(root, 'LICENSE'), 'utf8'),
        )
        const packedManifest = JSON.parse(run('tar', ['-xOf', tarball, 'package/package.json'], directory)) as {
            name: string
            version: string
            license: string
        }
        expect(packedManifest.license).toBe('MIT')
        expect(packedManifest.name).toBe('better-feedback')
        const archiveName = `better-feedback-${before}.tgz`
        const managers = process.env.FEEDBACK_PACKAGE_MANAGER
            ? [process.env.FEEDBACK_PACKAGE_MANAGER]
            : ['bun', 'npm', 'pnpm']
        const versions = process.env.FEEDBACK_BETTER_AUTH_VERSION
            ? [process.env.FEEDBACK_BETTER_AUTH_VERSION]
            : ['1.7.29', '^1.7.29']
        for (const { manager, version } of managers.flatMap((packageManager) =>
            versions.map((authVersion) => ({ manager: packageManager, version: authVersion })),
        )) {
            assert(['bun', 'npm', 'pnpm'].includes(manager))
            const consumer = join(directory, `${manager}-${encodeURIComponent(version)}`)
            await mkdir(consumer)
            await copyFile(tarball, join(consumer, archiveName))
            await writeFile(
                join(consumer, 'package.json'),
                JSON.stringify({
                    name: 'feedback-consumer',
                    private: true,
                    type: 'module',
                    dependencies: {
                        'better-feedback': `file:./${archiveName}`,
                        'better-auth': version,
                        '@better-auth/core': version,
                        zod: '^4.5.4',
                        valibot: '^1.5.0',
                    },
                    devDependencies: { typescript: '^7.0.2', '@types/node': '^26.6.3', auth: version },
                }),
            )
            // Bun caches relative file tarballs across projects. Keep concurrent package checks isolated.
            run(
                manager,
                [
                    'install',
                    '--ignore-scripts',
                    ...(manager === 'pnpm' ? ['--store-dir', join(consumer, '.pnpm-store')] : []),
                ],
                consumer,
                {
                    ...process.env,
                    BUN_INSTALL_CACHE_DIR: join(consumer, '.bun-cache'),
                    npm_config_cache: join(consumer, '.npm-cache'),
                    npm_config_engine_strict: 'true',
                },
            )
            const installed = join(consumer, 'node_modules/better-feedback')
            expect(JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))).toMatchObject({
                name: packedManifest.name,
                version: packedManifest.version,
            })
            const installedAuth = JSON.parse(
                await readFile(join(consumer, 'node_modules/better-auth/package.json'), 'utf8'),
            ) as { version: string }
            const installedCore = JSON.parse(
                await readFile(join(consumer, 'node_modules/@better-auth/core/package.json'), 'utf8'),
            ) as { version: string }
            expect(installedAuth.version).toBe(installedCore.version)
            expect(version === '1.7.29' ? installedAuth.version : installedCore.version).toBe(
                version === '1.7.29' ? '1.7.29' : installedAuth.version,
            )
            for (const entry of entries.filter((name) => name.startsWith('package/dist/') && !name.endsWith('/'))) {
                expect(await readFile(join(installed, entry.slice('package/'.length)), 'utf8')).toBe(
                    run('tar', ['-xOf', tarball, entry], directory),
                )
            }
            expect(
                createHash('sha256')
                    .update(await readFile(join(consumer, archiveName)))
                    .digest('hex'),
            ).toBe(before)
            await writeFile(
                join(consumer, 'tsconfig.json'),
                JSON.stringify({
                    compilerOptions: {
                        module: 'NodeNext',
                        moduleResolution: 'NodeNext',
                        target: 'ES2022',
                        types: ['node'],
                        strict: true,
                        exactOptionalPropertyTypes: true,
                        noUncheckedIndexedAccess: true,
                        skipLibCheck: true,
                        noEmit: true,
                        allowImportingTsExtensions: true,
                    },
                    include: [
                        'consumer.ts',
                        'client.ts',
                        'client-only.ts',
                        'client-query-bundle.ts',
                        'type-soundness.ts',
                        'transport.ts',
                    ],
                }),
            )
            await writeFile(
                join(consumer, 'consumer.ts'),
                `import assert from 'node:assert/strict'
import { verifyTransport } from './transport.ts'
import { DatabaseSync } from 'node:sqlite'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { feedback, feedbackDateHeader, feedbackPolicy, defineStates, hmacAnonymousScope, mergeModelDefaults, publicForm, ticketWorkflow, userInquiry, type FeedbackAnonymousScopeResolver, type FeedbackCreateChanges, type FeedbackJsonValue, type FeedbackModelDefaults, type FeedbackResolveContext, type FeedbackSession } from 'better-feedback'
import { buildFeedbackListQuery, feedbackClient, feedbackDateHeader as clientDateHeader, createFeedbackSubmitter, type FeedbackCreateChanges as ClientFeedbackCreateChanges } from 'better-feedback/client'
import { feedbackQueryClient } from 'better-feedback/client/query'
import { createAuthClient } from 'better-auth/client'
import * as z from 'zod'
import * as v from 'valibot'
assert.equal(feedbackDateHeader, 'x-better-feedback-date-paths')
assert.equal(clientDateHeader, feedbackDateHeader)
const anonResolver: FeedbackAnonymousScopeResolver = hmacAnonymousScope({ secret: 'consumer-hmac-secret-16b', ipHeader: 'x-ip' })
const presetPublic = publicForm({ fields: { msg: { type: 'string' } }, anonymousScope: anonResolver })
const presetInquiry = userInquiry({ fields: { title: { type: 'string' } }, staffRoles: ['staff'] })
const presetTicket = ticketWorkflow({ staffRoles: ['staff'], fields: { subject: { type: 'string' } }, list: { filters: ['state'], orderBy: ['createdAt'] } })
assert.equal(defineStates(['a', 'b']).a.default, true)
assert.equal(typeof feedbackPolicy.anyone(), 'function')
assert.equal(typeof presetPublic.access?.create, 'function')
assert.equal(typeof presetInquiry.access?.read, 'function')
assert.equal(typeof presetTicket.access?.list, 'function')
assert.deepEqual(buildFeedbackListQuery({ filters: { state: 'received' }, search: { field: 'label', term: ' %hi_ ' } }), { filters: [{ field: 'state', value: 'received' }], search: { field: 'label', term: 'hi' } })
const database = new DatabaseSync(':memory:')
let allowCreate = true
export const plugin = feedback({models: {
  feedback: { fields: {score:{type:'number', validator:{input:z.string().transform(Number)}}, label:{type:'string',validate:v.pipe(v.string(),v.trim())}, priority:{type:'number',input:false,defaultValue:0}, resolved:{type:'string',input:false,resolve:({model,changes}:FeedbackResolveContext)=>\`\${model}:\${String(changes.label)}\`}}, states: {received:{default:true},reviewed:{}}, list:{filters:['state'],orderBy:['createdAt'],search:['label'],count:true}, idempotency:{replay:()=>true,anonymousScope:()=> 'server-verified-test-visitor'}, access: {
create: ()=>allowCreate,
list: ()=>({where:[]}),
transition: ()=>true
} },
}})
export const auth = betterAuth({ database, baseURL: 'http://localhost:3000', secret: 'packed-feedback-secret-more-than-thirty-two-characters', advanced: { disableOriginCheck: false, disableCSRFCheck: false }, plugins: [plugin], logger:{disabled:true} })
await (await getMigrations(auth.options)).runMigrations()
const body={model:'feedback' as const,data:{score:'4',label:' hi '},idempotencyKey:crypto.randomUUID()}
const first=await auth.api.createFeedback({body})
assert.equal(first.replayed,false); if(first.replayed) throw new Error("Expected new submission")
assert.deepEqual(first.hooks,{status:'skipped',failed:[]})
assert.equal(first.record?.resolved,'feedback:hi')
assert.equal((await auth.api.createFeedback({body})).id,first.id)
assert.equal((await auth.api.feedbackCreateFeedback({body:{data:body.data,idempotencyKey:body.idempotencyKey}})).id,first.id)
const browser = createAuthClient({baseURL:'http://localhost:3000',plugins:[feedbackClient<typeof auth>(), feedbackQueryClient<typeof auth>()],fetchOptions:{customFetchImpl:(input,init)=>auth.handler(new Request(input,init))}})
const submitter = createFeedbackSubmitter(browser.feedback.feedback.create)
assert.equal(typeof submitter.submit, 'function')
const listView = browser.feedbackQuery.createListQuery('feedback', { limit: 10 }, { auth: 'optional' })
await listView.refetch()
assert.equal(listView.list.get().data?.records.length, 1)
listView.dispose()
assert.equal((await browser.feedback.feedback.create({data:body.data,idempotencyKey:body.idempotencyKey})).data?.id,first.id)
assert.equal((await browser.feedback.create(body)).data?.id,first.id)
assert.equal((await browser.feedback.feedback.list({})).data?.records.length,1)
assert.equal((await browser.feedback.feedback.list({})).data?.hasMore,false)
assert.equal((await browser.feedback.list({model:'feedback'})).data?.records.length,1)
assert.equal(first.record?.score,4); assert.equal(first.record?.label,'hi')
assert.equal(database.prepare('SELECT score FROM feedback_feedback').get()?.score,4)
const managed=await auth.api.maintainFeedback({body:{operation:'create',model:'feedback',state:'reviewed',data:{score:'9',label:' ops '}}})
if(!('replayed' in managed)||managed.replayed) throw new Error('Expected created')
assert.equal(managed.replayed,false)
assert.equal(managed.record?.state,'reviewed'); assert.equal(managed.record?.resolved,'feedback:ops')
allowCreate=false
await assert.rejects(()=>auth.api.createFeedback({body:{model:'feedback',data:{score:'1',label:'blocked'},idempotencyKey:crypto.randomUUID()}}),(err:unknown)=>(err as {body?:{code?:string}})?.body?.code==='FEEDBACK_ACCESS_DENIED')
allowCreate=true
const bulkMiss=await auth.api.bulkFeedback({body:{items:[{operation:'transition',model:'feedback',id:'missing-id',revision:0,state:'reviewed'}]}})
assert.equal(bulkMiss.results[0]?.status,'failed')
if(bulkMiss.results[0]?.status==='failed') assert.equal(bulkMiss.results[0].error.code,'FEEDBACK_NOT_FOUND')
const next=await auth.api.transitionFeedback({body:{model:'feedback',id:first.id,revision:first.revision,state:'reviewed'}})
assert.equal(next.record?.state,'reviewed')
const page=await auth.api.listFeedback({body:{model:'feedback',count:true,orderBy:{field:'createdAt',direction:'desc'},filters:[{field:'state',value:'reviewed'}],search:{field:'label',term:'hi'}}})
assert.equal(page.count,1)
assert.equal(page.hasMore,false)
const response=await auth.handler(new Request('http://localhost:3000/api/auth/feedback/list',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'feedback'})}))
assert.equal(response.status,200)
const dateHeaderValue=response.headers.get('x-better-feedback-date-paths')
assert.ok(dateHeaderValue)
assert.deepEqual(JSON.parse(dateHeaderValue),{v:1,paths:[['records','*','createdAt'],['records','*','updatedAt']]})
assert.equal((await response.json()).records.length,2)
assert.equal((await auth.handler(new Request('http://localhost:3000/api/auth/feedback/maintain',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}))).status,404)
if(false){
  // @ts-expect-error transformed field takes schema input
  await auth.api.createFeedback({body:{...body,data:{score:4,label:'hi'}}})
  // @ts-expect-error managed field cannot be supplied
  await auth.api.createFeedback({body:{...body,data:{score:'4',label:'hi',priority:1}}})
  // @ts-expect-error keyed models require a submission key
  await auth.api.createFeedback({body:{model:'feedback',data:{score:'4',label:'hi'}}})
}
database.close()
const defaultsDb = new DatabaseSync(':memory:')
const readCustomRole = (session: FeedbackSession): unknown => session?.user.customRole
const sharedDefaults: FeedbackModelDefaults = {
  idempotency: false,
  states: { queued: { default: true }, done: {} },
  access: { create: ({ session }) => { void readCustomRole(session); return true }, update: () => true },
}
const mergedDefaultsCheck = mergeModelDefaults(sharedDefaults, { note: { fields: { title: { type: 'string' } } } })
assert.equal(mergedDefaultsCheck.note?.idempotency, false)
type PackedCreateChanges = FeedbackCreateChanges<{ title: { type: 'string' }; tag: { type: 'string'; required: true; input: false } }>
type ClientPackedCreateChanges = ClientFeedbackCreateChanges<{ title: { type: 'string' }; tag: { type: 'string'; required: true; input: false } }>
const packedChangesCheck: ClientPackedCreateChanges = { title: 'ok', tag: 'web' }
const packedChangesCheck2: PackedCreateChanges = packedChangesCheck
void packedChangesCheck2
export const defaultsAuth = betterAuth({
  database: defaultsDb,
  baseURL: 'http://localhost:3000',
  secret: 'packed-defaults-secret-more-than-thirty-two-characters',
  advanced: { disableOriginCheck: false, disableCSRFCheck: false },
  logger: { disabled: true },
  plugins: [
    feedback({
      defaults: {
        idempotency: false,
        states: { queued: { default: true }, done: {} },
        access: { create: () => true, update: () => true, transition: () => true },
      },
      models: {
        issue: {
          fields: {
            title: { type: 'string' },
            kind: { type: 'string', validate: z.enum(['bug', 'idea']) },
            severity: { type: 'string', required: false },
            payload: { type: 'json' },
            tag: { type: 'string', required: true, input: false, resolve: ({ headers }) => headers.get('x-tag') ?? 'packed' },
          },
          validate: z.object({ title: z.string(), kind: z.enum(['bug', 'idea']), severity: z.string().nullable().optional(), payload: z.record(z.string(), z.unknown()), tag: z.string() }).refine((v) => v.kind !== 'bug' || !!v.severity, 'Severity required for bugs'),
        },
        keyed_issue: {
          idempotency: { replay: () => true, anonymousScope: () => 'packed-keyed-scope' },
          fields: { payload: { type: 'json' } },
        },
      },
    }),
  ],
})
await (await getMigrations(defaultsAuth.options)).runMigrations()
const payloadWithUndef = { a: 1, b: undefined } as unknown as { [key: string]: FeedbackJsonValue }
const issueCreated = await defaultsAuth.api.createFeedback({ body: { model: 'issue', data: { title: 'Works', kind: 'idea', payload: payloadWithUndef } } })
if (issueCreated.model !== 'issue' || issueCreated.replayed || !issueCreated.record) throw new Error('Expected issue record')
assert.equal(issueCreated.record.state, 'queued')
assert.equal(issueCreated.record.tag, 'packed')
assert.deepEqual(issueCreated.record.payload, { a: 1 })
assert.equal('b' in (issueCreated.record.payload as Record<string, unknown>), false)
await assert.rejects(
  () => defaultsAuth.api.updateFeedback({ body: { model: 'issue', id: issueCreated.id, revision: issueCreated.record!.revision, data: { kind: 'bug' } } }),
  (err: unknown) => (err as { body?: { code?: string; message?: string } })?.body?.code === 'FEEDBACK_VALIDATION',
)
const keyedKey = crypto.randomUUID()
const keyedFirst = await defaultsAuth.api.createFeedback({ body: { model: 'keyed_issue', data: { payload: payloadWithUndef }, idempotencyKey: keyedKey } })
const keyedReplay = await defaultsAuth.api.createFeedback({ body: { model: 'keyed_issue', data: { payload: { a: 1 } }, idempotencyKey: keyedKey } })
assert.equal(keyedReplay.replayed, true)
assert.equal(keyedReplay.id, keyedFirst.id)
defaultsDb.close()
const transportDatabase = new DatabaseSync(':memory:')
try { await verifyTransport(transportDatabase) } finally { transportDatabase.close() }
`,
            )
            await writeFile(
                join(consumer, 'client.ts'),
                `import {createAuthClient} from 'better-auth/client'
import {feedbackClient, type FeedbackBulkResult, type FeedbackCreateChanges, type FeedbackHookStatus, type FeedbackListResult} from 'better-feedback/client'
import type {auth, defaultsAuth, plugin} from './consumer.ts'
export const client=createAuthClient({plugins:[feedbackClient<typeof auth>()]})
export const defaultsClient=createAuthClient({plugins:[feedbackClient<typeof defaultsAuth>()]})
type ReadonlyTupleAuth = { options: { plugins?: readonly [typeof plugin] | undefined } }
export const readonlyClient=createAuthClient({plugins:[feedbackClient<ReadonlyTupleAuth>()]})
export const unparameterizedClient=createAuthClient({plugins:[feedbackClient()]})
void defaultsClient.feedback.issue.create({data:{title:'ok',kind:'idea',payload:{ok:true}}})
void defaultsClient.feedback.issue.transition({id:'x',revision:0,state:'done'})
const checkClientCreateChanges: FeedbackCreateChanges<{ title: { type: 'string' } }> = { title: 'ok' }
void checkClientCreateChanges
// @ts-expect-error inherited defaults.idempotency: false rejects idempotencyKey
void defaultsClient.feedback.issue.create({data:{title:'ok',kind:'idea',payload:{ok:true}},idempotencyKey:'no'})
// @ts-expect-error inherited defaults.states only permits queued or done
void defaultsClient.feedback.issue.transition({id:'x',revision:0,state:'closed'})
void client.feedback.create({model:'feedback',data:{score:'4',label:'hi'},idempotencyKey:crypto.randomUUID()}).then(({data})=>{
  if(data && !data.replayed && data.record){ const n:number=data.record.score; const r:string=data.record.resolved; const s:FeedbackHookStatus=data.hooks.status; void n; void r; void s
    // @ts-expect-error output is a number
    const bad:string=data.record.score; void bad
  }
})
void readonlyClient.feedback.feedback.list({}).then(({data})=>{ if(data){ const hasMore:boolean=data.hasMore; void hasMore } })
type FeedbackPage=FeedbackListResult<{ feedback: { fields: { score: { type: 'number' } }; states: { received: unknown } } }>
type BulkOut=FeedbackBulkResult
const checkListHasMore = (page: FeedbackPage): boolean => page.hasMore
const checkBulkOut = (out: BulkOut) => out.results
void checkListHasMore; void checkBulkOut
// @ts-expect-error state keys are literal
void client.feedback.transition({model:'feedback',id:'x',revision:0,state:'closed'})
// @ts-expect-error management method is server-only
void client.maintainFeedback({})
`,
            )
            await writeFile(
                join(consumer, 'transport.ts'),
                (await readFile(join(root, 'test/fixtures/transport.ts'), 'utf8'))
                    .replaceAll('../../packages/better-feedback/src/index', 'better-feedback')
                    .replaceAll('../../packages/better-feedback/src/client', 'better-feedback/client'),
            )
            await writeFile(
                join(consumer, 'type-soundness.ts'),
                (await readFile(join(root, 'test/type-soundness.ts'), 'utf8'))
                    .replaceAll('../packages/better-feedback/src/index', 'better-feedback')
                    .replaceAll('../packages/better-feedback/src/client-query', 'better-feedback/client/query')
                    .replaceAll('../packages/better-feedback/src/client', 'better-feedback/client'),
            )
            await writeFile(
                join(consumer, 'client-only.ts'),
                `export { feedbackClient } from 'better-feedback/client'
`,
            )
            await writeFile(
                join(consumer, 'client-query-bundle.ts'),
                `import { createAuthClient } from 'better-auth/client'
import { feedbackClient } from 'better-feedback/client'
import { feedbackQueryClient } from 'better-feedback/client/query'
import type { auth } from './consumer.ts'
export const queryClient = createAuthClient({ plugins: [feedbackClient<typeof auth>(), feedbackQueryClient<typeof auth>()] })
`,
            )
            run(process.execPath, [join(consumer, 'node_modules/typescript/bin/tsc'), '--noEmit'], consumer)
            run(process.execPath, ['consumer.ts'], consumer)
            await writeFile(
                join(consumer, 'auth.ts'),
                `import {betterAuth} from 'better-auth'
import {feedback} from 'better-feedback'
export const auth=betterAuth({plugins:[feedback({models:{report:{schema:{modelName:'moderation_reports',fields:{userId:{fieldName:'author_id',references:{model:'user',field:'id',onDelete:'set null'}}}},idempotency:{replay:()=>true},fields:{targetId:{type:'string'},rating:{type:'number',required:false}},states:{received:{default:true}}}}})]})
`,
            )
            run(
                process.execPath,
                [
                    join(consumer, 'node_modules/auth/dist/index.mjs'),
                    'generate',
                    '--config',
                    './auth.ts',
                    '--adapter',
                    'drizzle',
                    '--dialect',
                    'sqlite',
                    '--output',
                    './generated-schema.ts',
                    '--yes',
                ],
                consumer,
            )
            const schema = await readFile(join(consumer, 'generated-schema.ts'), 'utf8')
            expect(schema).toMatch(/moderation_reports/u)
            expect(schema).toMatch(/author_id/u)
            expect(schema).toMatch(/set null/u)
            expect(schema).not.toMatch(/feedback__receipt/u)
            expect(schema).toMatch(/submissionToken:[^\n]*unique/u)
            expect(schema).toMatch(/submissionFingerprint/u)
            expect(schema).toMatch(/targetId:\s*text\(["']target_id["']\)\.notNull\(\)/u)
            expect(schema).toMatch(/rating:\s*(?:integer|real|numeric)\(["']rating["']\)/u)
            expect(schema).not.toMatch(/rating:[^\n]*notNull/u)
            await writeFile(
                join(consumer, 'auth.ts'),
                (await readFile(join(consumer, 'auth.ts'), 'utf8')).replace(
                    'idempotency:{replay:()=>true}',
                    'idempotency:false',
                ),
            )
            run(
                process.execPath,
                [
                    join(consumer, 'node_modules/auth/dist/index.mjs'),
                    'generate',
                    '--config',
                    './auth.ts',
                    '--adapter',
                    'drizzle',
                    '--dialect',
                    'sqlite',
                    '--output',
                    './disabled-schema.ts',
                    '--yes',
                ],
                consumer,
            )
            expect(await readFile(join(consumer, 'disabled-schema.ts'), 'utf8')).not.toMatch(
                /submissionToken|submissionFingerprint|submission_token|submission_fingerprint|feedback__receipt/u,
            )
            run('bun', ['build', 'client-only.ts', '--target', 'browser', '--outdir', 'bundle-only'], consumer)
            const bundledClientOnly = await readFile(join(consumer, 'bundle-only/client-only.js'), 'utf8')
            expect(bundledClientOnly).not.toMatch(
                /createAuthEndpoint|node:sqlite|createService|nanostores|useAuthQuery|feedbackQueryClient|client-query|createFeedbackSubmitter|mutateFeedbackRecord|applyFeedbackBulkResult|buildFeedbackListQuery/u,
            )
            run('bun', ['build', 'client.ts', '--target', 'browser', '--outdir', 'bundle'], consumer)
            const bundledClient = await readFile(join(consumer, 'bundle/client.js'), 'utf8')
            expect(bundledClient).not.toMatch(
                /createAuthEndpoint|node:sqlite|createService|packed-feedback-secret|feedbackQueryClient|client-query|createFeedbackSubmitter|mutateFeedbackRecord|applyFeedbackBulkResult|buildFeedbackListQuery/u,
            )
            run('bun', ['build', 'client-query-bundle.ts', '--target', 'browser', '--outdir', 'bundle-query'], consumer)
            const bundledQuery = await readFile(join(consumer, 'bundle-query/client-query-bundle.js'), 'utf8')
            expect(bundledQuery).not.toMatch(/createAuthEndpoint|node:sqlite|createService|packed-feedback-secret/u)
            expect(bundledQuery).toMatch(/feedback-query/u)
            expect(await hash()).toBe(before)
            process.stdout.write(
                `PASS consumer Node ${process.version}, ${manager}, Better Auth ${installedAuth.version}, artifact ${before}\n`,
            )
        }
    } finally {
        assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
        assert(directory.startsWith(join(tmpdir(), 'feedback-consumer-')))
        await rm(directory, { recursive: true, force: true })
    }
}, 900_000)
