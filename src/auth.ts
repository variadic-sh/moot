import { betterAuth } from 'better-auth'
import type { Pool } from 'pg'
export function options(database: Pool) {
  const baseURL = process.env.BETTER_AUTH_URL
  const secret = process.env.BETTER_AUTH_SECRET
  if (!baseURL || !secret || secret.length < 32)
    throw new Error('Set a trusted BETTER_AUTH_URL and BETTER_AUTH_SECRET.')
  const github = process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
  const trustedOrigins = (process.env.BETTER_AUTH_TRUSTED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
  return {
    database,
    baseURL,
    secret,
    ...(trustedOrigins.length ? { trustedOrigins } : {}),
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    socialProviders: github
      ? {
          github: {
            clientId: process.env.GITHUB_CLIENT_ID!,
            clientSecret: process.env.GITHUB_CLIENT_SECRET!,
          },
        }
      : {},
  }
}
export function authentication(pool: Pool) {
  return betterAuth(options(pool))
}
