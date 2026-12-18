import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Keep this harness runnable at the published Node floor, independently of development tooling.
const root = fileURLToPath(new URL('../../', import.meta.url))
const directory = await mkdtemp(join(tmpdir(), 'feedback-runtime-'))
const version = process.env.FEEDBACK_BETTER_AUTH_VERSION ?? '^1.7.29'
const env = { ...process.env, npm_config_cache: join(directory, '.npm-cache'), npm_config_engine_strict: 'true' }
function run(program, args, cwd = directory) {
    return execFileSync(program, args, { cwd, env, encoding: 'utf8', timeout: 240_000 })
}
function npm(args) {
    return process.platform === 'win32'
        ? run(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args])
        : run('npm', args)
}
try {
    let tarball = process.env.FEEDBACK_TARBALL ? resolve(process.env.FEEDBACK_TARBALL) : undefined
    if (!tarball) {
        assert(!process.env.CI, 'FEEDBACK_TARBALL must identify the already-built artifact')
        const packDir = join(directory, 'pack')
        await mkdir(packDir)
        try {
            run(process.execPath, [join(root, 'node_modules/vite-plus/dist/bin.js'), 'run', 'build'], root)
            run(
                'bun',
                ['pm', 'pack', '--destination', packDir, '--ignore-scripts'],
                join(root, 'packages/better-feedback'),
            )
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new Error(
                `Failed to build local tarball; run with FEEDBACK_TARBALL=<path> vp run test:runtime (${detail})`,
                { cause: error },
            )
        }
        const archives = (await readdir(packDir)).filter((name) => name.endsWith('.tgz'))
        assert.equal(archives.length, 1)
        tarball = join(packDir, archives[0])
    }
    const hash = async () =>
        createHash('sha256')
            .update(await readFile(tarball))
            .digest('hex')
    const before = await hash()
    const archiveName = `better-feedback-${before}.tgz`
    const entries = run('tar', ['-tzf', tarball]).trim().split(/\r?\n/u)
    assert(entries.every((entry) => /^package\/(?:dist(?:\/.*)?|package.json|README.md|LICENSE)$/u.test(entry)))
    assert(!entries.some((entry) => entry.endsWith('.map')))
    for (const entry of entries.filter((name) => /\.(?:m?js|d\.m?ts)$/u.test(name)))
        assert(!/sourceMappingURL|declarationMap/u.test(run('tar', ['-xOf', tarball, entry])))
    assert.equal(run('tar', ['-xOf', tarball, 'package/LICENSE']), await readFile(join(root, 'LICENSE'), 'utf8'))
    const manifest = JSON.parse(run('tar', ['-xOf', tarball, 'package/package.json']))
    assert.equal(manifest.engines.node, '>=22.0.0')
    await copyFile(tarball, join(directory, archiveName))
    await writeFile(
        join(directory, 'package.json'),
        JSON.stringify({
            name: 'feedback-runtime-consumer',
            private: true,
            type: 'module',
            dependencies: {
                'better-feedback': `file:./${archiveName}`,
                'better-auth': version,
                '@better-auth/core': version,
                'better-sqlite3': '12.11.1',
                zod: '^4.5.4',
                valibot: '^1.5.0',
            },
        }),
    )
    npm(['install', '--ignore-scripts', '--no-audit', '--no-fund'])
    // Only this explicit test driver needs a native install script; never enable other package scripts.
    npm(['rebuild', 'better-sqlite3'])
    const installed = join(directory, 'node_modules/better-feedback')
    assert.deepEqual(JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')), manifest)
    await Promise.all(
        entries
            .filter((name) => name.startsWith('package/dist/') && !name.endsWith('/'))
            .map(async (entry) => {
                assert.equal(
                    await readFile(join(installed, entry.slice('package/'.length)), 'utf8'),
                    run('tar', ['-xOf', tarball, entry]),
                )
            }),
    )
    const authVersion = JSON.parse(
        await readFile(join(directory, 'node_modules/better-auth/package.json'), 'utf8'),
    ).version
    assert.equal(
        authVersion,
        JSON.parse(await readFile(join(directory, 'node_modules/@better-auth/core/package.json'), 'utf8')).version,
    )
    if (version === '1.7.29') assert.equal(authVersion, version)
    await writeFile(
        join(directory, 'consumer.mjs'),
        `import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { feedback, publicForm, hmacAnonymousScope, feedbackDateHeader } from 'better-feedback'
import { feedbackClient, feedbackDateHeader as clientDateHeader, buildFeedbackListQuery } from 'better-feedback/client'
import { feedbackQueryClient } from 'better-feedback/client/query'
import { createAuthClient } from 'better-auth/client'
import * as z from 'zod'
import * as v from 'valibot'
const database = new Database(':memory:')
let allowCreate = true
const auth = betterAuth({database, baseURL:'http://localhost:3000',secret:'runtime-feedback-secret-more-than-thirty-two-characters',advanced:{disableOriginCheck:false,disableCSRFCheck:false},logger:{disabled:true},plugins:[feedback({models:{
  feedback:{idempotency:{anonymousScope:()=> 'server-verified-runtime-visitor'},fields:{score:{type:'number',validator:{input:z.string().transform(Number)}},label:{type:'string',validate:v.pipe(v.string(),v.trim())},priority:{type:'number',input:false,defaultValue:0},resolved:{type:'string',input:false,resolve:({model,changes})=>\`\${model}:\${changes.label}\`},text:{type:'string'},labels:{type:'string[]'},payload:{type:'json'},happenedAt:{type:'date'}},states:{received:{default:true},reviewed:{}},access: {
create: ()=>allowCreate,
update: ()=>true,
transition: ()=>true,
list: ()=>({where:[]})
},list:{filters:['state'],orderBy:['createdAt'],search:['label'],count:true}}
}})]})
await (await getMigrations(auth.options)).runMigrations()
const iso = '2026-10-05T01:02:03.123Z'
const body = {model:'feedback',data:{score:'4',label:' hi ',text:iso,labels:[iso],payload:{at:iso,nested:[{at:iso}]},happenedAt:new Date(iso)},idempotencyKey:crypto.randomUUID()}
const first = await auth.api.createFeedback({body})
assert.equal(first.replayed,false)
assert.deepEqual(first.hooks,{status:'skipped',failed:[]})
assert.deepEqual(await auth.api.createFeedback({body}),{model:'feedback',id:first.id,accepted:true,replayed:true})
assert.equal(first.record.score,4)
assert.equal(first.record.label,'hi')
assert.equal(first.record.priority,0)
assert.equal(first.record.resolved,'feedback:hi')
assert.equal(database.prepare('SELECT score FROM feedback_feedback').get().score,4)
await assert.rejects(auth.api.readFeedback({body:{model:'feedback',id:first.id}}))
await assert.rejects(auth.api.createFeedback({body:{...body,data:{score:'4',label:'hi',priority:1}}}))
allowCreate = false
await assert.rejects(()=>auth.api.createFeedback({body:{...body,idempotencyKey:crypto.randomUUID()}}),(err)=>err?.body?.code==='FEEDBACK_ACCESS_DENIED')
allowCreate = true
const bulkMiss = await auth.api.bulkFeedback({body:{items:[{operation:'transition',model:'feedback',id:'missing',revision:0,state:'reviewed'}]}})
assert.deepEqual(bulkMiss.results,[{status:'failed',id:'missing',error:{code:'FEEDBACK_NOT_FOUND',message:'Feedback record unavailable'}}])
const changed = await auth.api.updateFeedback({body:{model:'feedback',id:first.id,revision:first.revision,data:{label:' changed '}}})
assert.equal(changed.record.label,'changed')
const next = await auth.api.transitionFeedback({body:{model:'feedback',id:first.id,revision:changed.revision,state:'reviewed'}})
assert.equal(next.record.state,'reviewed')
const managed = await auth.api.maintainFeedback({body:{operation:'create',model:'feedback',state:'reviewed',data:{score:'7',label:' ops ',text:iso,labels:[iso],payload:{},happenedAt:new Date(iso)}}})
assert.equal(managed.replayed,false)
assert.equal(managed.record.state,'reviewed')
assert.equal(managed.record.resolved,'feedback:ops')
const page = await auth.api.listFeedback({body:{model:'feedback',limit:1,count:true,orderBy:{field:'createdAt',direction:'desc'},filters:[{field:'state',value:'reviewed'}],search:{field:'label',term:'changed'}}})
assert.equal(page.count,1)
assert.equal(page.hasMore,false)
assert.equal(page.records[0].id,first.id)
const response = await auth.handler(new Request('http://localhost:3000/api/auth/feedback/list',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'feedback'})}))
assert.equal(response.status,200)
const dateHeaderValue = response.headers.get('x-better-feedback-date-paths')
assert.ok(dateHeaderValue)
assert.deepEqual(JSON.parse(dateHeaderValue),{v:1,paths:[['records','*','createdAt'],['records','*','updatedAt'],['records','*','happenedAt']]})
assert.equal((await response.json()).records.length,2)
assert.equal((await auth.handler(new Request('http://localhost:3000/api/auth/feedback/maintain',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}))).status,404)
assert.equal(feedbackDateHeader, 'x-better-feedback-date-paths')
assert.equal(clientDateHeader, feedbackDateHeader)
assert.equal(typeof publicForm, 'function')
assert.equal(typeof hmacAnonymousScope, 'function')
assert.deepEqual(buildFeedbackListQuery({ filters: { state: 'received' }, search: { field: 'label', term: ' %a_ ' } }), { filters: [{ field: 'state', value: 'received' }], search: { field: 'label', term: 'a' } })
assert.equal(feedbackClient().id,'feedback')
assert.equal(feedbackQueryClient().id,'feedback-query')
const resolveFetch = (input,init) => input instanceof Request ? auth.handler(input) : auth.handler(new Request(String(input).startsWith('http') ? input : new URL(String(input), 'http://localhost:3000'), init))
const client = createAuthClient({plugins:[feedbackClient(), feedbackQueryClient()],fetchOptions:{customFetchImpl:resolveFetch}})
const qView = client.feedbackQuery.createListQuery('feedback', { limit: 1 }, { auth: 'optional' })
await qView.refetch()
assert.equal(qView.list.get().data.records.length, 1)
qView.dispose()
for (const listed of [await client.feedback.feedback.list({limit:1}), await client.feedback.list({model:'feedback',limit:1})]) {
  assert.equal(listed.data.records.length,1)
  assert.equal(listed.data.hasMore,true)
  assert.match(listed.data.nextCursor,/^[A-Za-z0-9_-]+$/)
  const record = listed.data.records[0]
  assert.equal(record.text,iso)
  assert.deepEqual(record.labels,[iso])
  assert.deepEqual(record.payload, record.id === first.id ? body.data.payload : {})
  assert(record.happenedAt instanceof Date)
  assert.equal(record.happenedAt.toISOString(),iso)
}
assert.equal((await client.feedback.feedback.create({data:body.data,idempotencyKey:body.idempotencyKey})).data.id,first.id)
assert.equal((await client.feedback.create(body)).data.id,first.id)
for (const created of [await client.feedback.feedback.create({data:body.data,idempotencyKey:crypto.randomUUID()}), await client.feedback.create({...body,idempotencyKey:crypto.randomUUID()})]) {
  assert.equal(created.error,null)
  assert.deepEqual(created.data.hooks,{status:'skipped',failed:[]})
  assert.equal(created.data.record.text,iso)
  assert.deepEqual(created.data.record.payload,body.data.payload)
  assert(created.data.record.happenedAt instanceof Date)
}
database.close()
`,
    )
    run(process.execPath, ['consumer.mjs'])
    assert.equal(await hash(), before)
    process.stdout.write(`PASS Node ${process.version}, Better Auth ${authVersion}, SQLite, artifact ${before}\n`)
} finally {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()))
    assert(directory.startsWith(join(tmpdir(), 'feedback-runtime-')))
    await rm(directory, { recursive: true, force: true })
}
