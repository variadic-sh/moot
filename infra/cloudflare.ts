// Sets moot.phd up on Cloudflare: DNS in front of Railway, file storage, sign-in mail, the bot check
// and rate limits. Every step looks before it writes, so running it again changes only what differs.
//   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   a short-lived sign-in
//   EDGE_KEY                                      the key the server and the edge Worker share
//   ORIGIN                                        the Railway host behind the domain
//   RAILWAY_VERIFY                                Railway's proof of ownership
//   CONTACT                                       where mail to contact@moot.phd goes (optional)
//   SAVE_TURNSTILE                                a command that stores the bot check's secret from stdin
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw Error('Set ' + name)
  return value
}
const token = need('CLOUDFLARE_API_TOKEN'),
  account = need('CLOUDFLARE_ACCOUNT_ID'),
  key = need('EDGE_KEY'),
  origin = need('ORIGIN'),
  domain = 'moot.phd',
  // The name the site had before. Its zone stays as it is, and so does the bucket.
  former = 'openken.org',
  bucket = 'openken-files'
type Reply = { ok: boolean; result: any; errors: { code: number; message: string }[] }
async function api(method: string, path: string, body?: unknown): Promise<Reply> {
  const res = await fetch(
    (process.env.CLOUDFLARE_API_BASE_URL ?? 'https://api.cloudflare.com/client/v4') + path,
    {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  )
  const reply = (await res
    .json()
    .catch(() => ({ errors: [{ code: res.status, message: 'no JSON' }] }))) as {
    success?: boolean
    result?: unknown
    errors?: Reply['errors']
  }
  return { ok: !!reply.success, result: reply.result, errors: reply.errors ?? [] }
}
let failed = 0
// Turning mail on adds its records, which Cloudflare then refuses to add again.
const there = (reply: Reply) => reply.errors.some(({ code }) => code === 81058 || code === 890190)
const say = (what: string, reply?: Reply) => {
  const refused = reply && !reply.ok && !there(reply)
  if (refused) failed++
  console.log((refused ? 'NO  ' : 'ok  ') + what + (refused ? ' ' + JSON.stringify(reply.errors) : ''))
  return reply
}
const wait = (seconds: number) => new Promise((done) => setTimeout(done, seconds * 1000))
async function until(what: string, minutes: number, ready: () => Promise<boolean>) {
  for (const end = Date.now() + minutes * 60000; Date.now() < end; await wait(10))
    if (await ready()) return (say(what), true)
  failed++
  console.log(`NO  ${what}: not after ${minutes} minutes`)
  return false
}

// The zone
let zone = (await api('GET', `/zones?name=${domain}`)).result?.[0]
if (!zone) {
  const made = say(
    'zone',
    await api('POST', '/zones', { name: domain, account: { id: account }, type: 'full' }),
  )!
  if (!made.ok) process.exit(1)
  zone = made.result
} else say('zone was there: ' + zone.status)
if (zone.account.id !== account) throw Error('The zone is in another account.')
const at = '/zones/' + zone.id

// DNS: straight to Railway until the certificate is ready, so the site never goes dark
type Dns = { type: string; name: string; content: string; proxied?: boolean; priority?: number }
async function record({ type, name, content, proxied, priority }: Dns, replace = true) {
  const found =
    (await api('GET', `${at}/dns_records?type=${type}&name=${name}&per_page=50`)).result ?? []
  const plain = (text: string) => text.replace(/^"|"$/g, '')
  const same = found.find((r: Dns) => plain(r.content) === plain(content))
  const want = { type, name, content, ttl: 1, ...(proxied === undefined ? {} : { proxied }), priority }
  if (same && (proxied === undefined || same.proxied === proxied))
    return say(`${type} ${name} was there`)
  const old = same ?? (replace && type === 'CNAME' ? found[0] : undefined)
  return old
    ? say(`${type} ${name} updated`, await api('PATCH', `${at}/dns_records/${old.id}`, want))
    : say(`${type} ${name}`, await api('POST', `${at}/dns_records`, want))
}
const active = zone.status === 'active'
const live = (await api('GET', `${at}/dns_records?type=CNAME&name=${domain}`)).result?.[0]?.proxied
await record({ type: 'CNAME', name: domain, content: origin, proxied: !!live })
await record({ type: 'CNAME', name: 'www.' + domain, content: domain, proxied: true })
await record({ type: 'TXT', name: '_railway-verify.' + domain, content: `"${need('RAILWAY_VERIFY')}"` })

const settings = {
  ssl: 'full',
  always_use_https: 'on',
  min_tls_version: '1.2',
  // Agents are readers here. Neither check may stand between them and a page, nor rewrite one.
  browser_check: 'off',
  email_obfuscation: 'off',
}
for (const [id, value] of Object.entries(settings))
  say(id + ' ' + value, await api('PATCH', `${at}/settings/${id}`, { value }))
const bots = {
  fight_mode: false,
  ai_training: 'disabled',
  ai_search: 'disabled',
  ai_user: 'disabled',
  crawler_protection: 'disabled',
  content_bots_protection: 'disabled',
  bot_preference_sync_enabled: false,
}
const open = await api('PUT', `${at}/bot_management`, bots)
if (open.ok) say('AI agents and crawlers allowed')
else {
  // An account without one of the newer switches refuses the whole list, so each goes alone.
  for (const [name, value] of Object.entries(bots))
    say(name, await api('PUT', `${at}/bot_management`, { [name]: value }))
  say(
    'is_robots_txt_managed',
    await api('PUT', `${at}/bot_management`, { is_robots_txt_managed: false }),
  )
}
const rules = (phase: string, rule: object) =>
  api('PUT', `${at}/rulesets/phases/${phase}/entrypoint`, { rules: [rule] })
say(
  'www goes to the apex',
  await rules('http_request_dynamic_redirect', {
    description: 'www to apex',
    expression: `(http.host eq "www.${domain}")`,
    action: 'redirect',
    action_parameters: {
      from_value: {
        status_code: 301,
        target_url: { expression: `concat("https://${domain}", http.request.uri.path)` },
        preserve_query_string: true,
      },
    },
  }),
)
say(
  'the server can tell requests that came through here',
  await rules('http_request_late_transform', {
    description: 'Mark requests from the edge',
    expression: `(http.host eq "${domain}")`,
    action: 'rewrite',
    action_parameters: { headers: { 'x-openken-edge': { operation: 'set', value: key } } },
  }),
)
say(
  'rate limit',
  await rules('http_ratelimit', {
    description: 'One address, 200 requests in 10 seconds',
    expression: `(http.host eq "${domain}" and not starts_with(http.request.uri.path, "/static/"))`,
    action: 'block',
    ratelimit: {
      characteristics: ['ip.src', 'cf.colo.id'],
      period: 10,
      requests_per_period: 200,
      mitigation_timeout: 10,
    },
  }),
)

// Files are kept until the site erases them, and then for 30 days in the trash. Zips can be made again, and database
// dumps are only needed for a while.
if (!(await api('GET', `/accounts/${account}/r2/buckets`)).ok) {
  console.log('... waiting for R2 to be turned on for this account')
  await until('R2 is on', 45, async () => (await api('GET', `/accounts/${account}/r2/buckets`)).ok)
}
const buckets = await api('GET', `/accounts/${account}/r2/buckets/${bucket}`)
if (buckets.ok) say('bucket was there')
else say('bucket', await api('POST', `/accounts/${account}/r2/buckets`, { name: bucket }))
say(
  'dumps and what is in the trash cannot be deleted for 30 days',
  await api('PUT', `/accounts/${account}/r2/buckets/${bucket}/lock`, {
    rules: [
      ...['dumps', 'trash'].map((id) => ({
        id,
        enabled: true,
        prefix: id + '/',
        condition: { type: 'Age', maxAgeSeconds: 2592000 },
      })),
    ],
  }),
)
const expire = (id: string, prefix: string, days: number) => ({
  id,
  enabled: true,
  conditions: { prefix },
  deleteObjectsTransition: { condition: { type: 'Age', maxAge: days * 86400 } },
})
say(
  'zips go after 30 days, and dumps and the trash after 35',
  await api('PUT', `/accounts/${account}/r2/buckets/${bucket}/lifecycle`, {
    rules: [expire('zips', 'zips/', 30), expire('dumps', 'dumps/', 35), expire('trash', 'trash/', 35)],
  }),
)

// The bot check on sign-in
const widgets = (await api('GET', `/accounts/${account}/challenges/widgets?per_page=50`)).result ?? []
let widget = widgets.find((w: { name: string }) => /^(Moot|OpenKen) sign-in$/.test(w.name))
const check = { name: 'Moot sign-in', domains: [domain, former], mode: 'managed' }
if (widget)
  say('bot check', await api('PUT', `/accounts/${account}/challenges/widgets/${widget.sitekey}`, check))
else {
  const made = say('bot check', await api('POST', `/accounts/${account}/challenges/widgets`, check))!
  widget = made.result
  if (made.ok)
    execFileSync('sh', ['-c', need('SAVE_TURNSTILE')], {
      input: widget.secret,
      stdio: ['pipe', 'ignore', 'inherit'],
    })
}

const state = {
  zone: zone.id,
  nameservers: zone.name_servers,
  turnstile: widget?.sitekey,
  status: zone.status,
}
writeFileSync(need('STATE'), JSON.stringify(state, null, 2) + '\n')
console.log('nameservers ' + zone.name_servers.join(' '))

// Everything below needs the domain to answer from Cloudflare.
if (!active) {
  if (process.env.SET_NAMESERVERS)
    execFileSync('sh', ['-c', process.env.SET_NAMESERVERS], {
      env: { ...process.env, NAMESERVERS: JSON.stringify({ nameservers: zone.name_servers }) },
      stdio: ['ignore', 'inherit', 'inherit'],
    })
  let checks = 0
  await until('Cloudflare answers for the domain', 25, async () => {
    if (checks++ % 30 === 5) await api('PUT', `${at}/activation_check`)
    return (await api('GET', at)).result?.status === 'active'
  })
}

const sending = (await api('GET', `${at}/email/sending/subdomains`)).result ?? []
let mail = sending.find((s: { name: string }) => s.name === domain)
if (mail) say('mail domain was there')
else
  mail = say(
    'mail domain',
    await api('POST', `${at}/email/sending/subdomains`, { name: domain }),
  )!.result
if (mail) {
  const id = mail.tag ?? mail.id
  const wanted = await api('GET', `${at}/email/sending/subdomains/${id}/dns`)
  say('mail records read', wanted)
  const list: Dns[] = Array.isArray(wanted.result)
    ? wanted.result
    : (wanted.result?.records ?? wanted.result?.record ?? [])
  for (const r of list)
    await record({ type: r.type, name: r.name, content: r.content, priority: r.priority }, false)
}
if (process.env.CONTACT) {
  const routing = await api('GET', `${at}/email/routing`)
  if (!routing.result?.enabled) say('mail routing', await api('POST', `${at}/email/routing/enable`, {}))
  const known =
    (await api('GET', `/accounts/${account}/email/routing/addresses?per_page=50`)).result ?? []
  let to = known.find((a: { email: string }) => a.email === process.env.CONTACT)
  if (!to)
    to = say(
      'forwarding address: Cloudflare has mailed it a link to click',
      await api('POST', `/accounts/${account}/email/routing/addresses`, { email: process.env.CONTACT }),
    )!.result
  await until('forwarding address confirmed', to?.verified ? 1 : 12, async () => {
    const all =
      (await api('GET', `/accounts/${account}/email/routing/addresses?per_page=50`)).result ?? []
    return !!all.find((a: { email: string }) => a.email === process.env.CONTACT)?.verified
  })
  say(
    'contact mail is forwarded',
    await api('PUT', `${at}/email/routing/rules/catch_all`, {
      name: 'Everything to the maintainer',
      enabled: true,
      matchers: [{ type: 'all' }],
      actions: [{ type: 'forward', value: [process.env.CONTACT] }],
    }),
  )
}

// The Worker, with its own address, then its key
for (const [args, input] of [
  [['deploy', '--config', 'edge/wrangler.jsonc'], undefined],
  [['secret', 'put', 'KEY', '--config', 'edge/wrangler.jsonc'], key],
] as const) {
  try {
    const out = execFileSync('wrangler', args, {
      input,
      encoding: 'utf8',
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    })
    say('wrangler ' + args[0] + '\n' + out.trim().split('\n').slice(-6).join('\n'))
  } catch (e) {
    failed++
    const { stdout, stderr } = e as { stdout?: string; stderr?: string }
    console.log('NO  wrangler ' + args[0] + '\n' + (stdout ?? '') + (stderr ?? ''))
  }
}

// Only once visitors would get a valid certificate does the site itself go through Cloudflare.
const certified = await until('certificate', 20, async () => {
  const packs = (await api('GET', `${at}/ssl/certificate_packs?status=all`)).result ?? []
  return packs.some((p: { status: string }) => p.status === 'active')
})
if (certified) await record({ type: 'CNAME', name: domain, content: origin, proxied: true })
console.log(failed ? `${failed} steps need another look` : 'all done')
process.exit(failed ? 1 : 0)
