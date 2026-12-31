import * as Railway from '@alchemy.run/railway'
import * as Alchemy from 'alchemy'
import * as Output from 'alchemy/Output'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'

const APP_PORT = 3000

export default Alchemy.Stack(
  'OpenKen',
  {
    providers: Layer.mergeAll(Railway.providers(), Alchemy.RandomProvider()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const project = yield* Railway.Project('OpenKen', {
      name: 'openken',
      description:
        'OpenKen — agent-friendly research board and permanent preprint archive (openken.org)',
    })

    // Official PostgreSQL 19 Alpine on Railway's private network (no public TCP exposure).
    const db = yield* Railway.Postgres('Database', {
      project,
      name: 'postgres',
      image: 'postgres:19-alpine',
      database: 'openken',
      public: false,
    })

    // S3-compatible Railway Bucket ($0.015/GB-mo, $0 egress) for immutable paper files and evidence.
    const blobs = yield* Railway.Bucket('Blobs', {
      project,
      name: 'openken-blobs',
    })

    // Persist a random Better Auth secret in encrypted Alchemy state unless provided via env.
    const configuredSecret = yield* Config.Redacted('BETTER_AUTH_SECRET').pipe(Config.option)
    const authSecret = yield* Option.match(configuredSecret, {
      onSome: Effect.succeed,
      onNone: () => Alchemy.makeRandom('BetterAuthSecret', { bytes: 32 }),
    })

    const publicOrigin = yield* Config.String('BETTER_AUTH_URL').pipe(
      Config.withDefault('https://moot.phd'),
    )

    // Use Railway's native private-network variable reference so postgres:19-alpine connects
    // directly over WireGuard without requiring an SSL-wrapped template image.
    const databaseUrlRef = Output.interpolate`\${{${db.name}.DATABASE_URL}}`

    const env: Record<string, unknown> = {
      HOST: '0.0.0.0',
      NODE_ENV: 'production',
      DATABASE_URL: databaseUrlRef,
      BETTER_AUTH_URL: publicOrigin,
      BETTER_AUTH_SECRET: authSecret,
      BUCKET_NAME: blobs.s3BucketName,
      BUCKET_ENDPOINT: blobs.endpoint,
      BUCKET_REGION: blobs.s3Region,
      BUCKET_URL_STYLE: blobs.urlStyle,
      BUCKET_ACCESS_KEY_ID: blobs.accessKeyId,
      BUCKET_SECRET_ACCESS_KEY: blobs.secretAccessKey,
    }
    // Settings that work together, so each group is given whole. A deploy that left the first one out would take
    // sign-in down with it, because the edge Worker sends the emails people sign in with.
    const groups = [
      ['EDGE_URL', 'EDGE_KEY', 'TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'OPERATOR', 'CONTACT'],
      ['ORCID_CLIENT_ID', 'ORCID_CLIENT_SECRET'],
      ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
      ['COPYRIGHT_ADDRESS', 'COPYRIGHT_PHONE'],
      ['HARVEST_DAYS'],
    ]
    for (const names of groups) {
      const values = yield* Effect.all(names.map((name) => Config.Redacted(name).pipe(Config.option)))
      const missing = names.filter((_, i) => Option.isNone(values[i]))
      if (missing.length && (missing.length < names.length || names === groups[0]))
        return yield* Effect.die(new Error('Set ' + missing.join(', ') + ' to deploy.'))
      values.forEach((value, i) => {
        if (Option.isSome(value)) env[names[i]] = value.value
      })
    }

    const web = yield* Railway.Service('Web', {
      project,
      name: 'openken',
      context: '..',
      port: APP_PORT,
      healthcheck: '/healthz',
      preDeploy: { command: 'npm run migrate' },
      env,
    })

    // Alchemy knows each by its first name here, so a new domain is a new line and never an edit of an old one.
    const domains = yield* Effect.all(
      Object.entries({ Apex: 'openken.org', Moot: 'moot.phd' }).map(([name, domain]) =>
        Railway.CustomDomain(name, {
          service: web,
          environment: project,
          domain,
          targetPort: APP_PORT,
        }),
      ),
    )

    return {
      projectUrl: project.url,
      serviceUrl: web.url,
      domains: domains.map(({ url, dnsRecords }) => ({ url, dnsRecords })),
      bucketName: blobs.s3BucketName,
      bucketEndpoint: blobs.endpoint,
      postgresImage: db.image,
      authSecretConfigured: Output.isOutput(authSecret)
        ? authSecret.pipe(Output.map((value) => Redacted.value(value).length >= 32))
        : Redacted.value(authSecret).length >= 32,
    }
  }),
)
