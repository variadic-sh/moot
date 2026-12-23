import { betterAuth } from 'better-auth'
import type { Context } from 'hono'
import type { Pool } from 'pg'
import { mail, mailing } from './mail.ts'

// Limits are counted per visitor. Railway reports the address that reached it, which behind Cloudflare
// is Cloudflare's own, so Cloudflare's report counts when the request really came that way.
export function address(c: Context) {
  const key = process.env.EDGE_KEY
  return (
    (key && c.req.header('x-openken-edge') === key && c.req.header('cf-connecting-ip')) ||
    c.req.header('x-real-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0].trim() ||
    ''
  )
}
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
  const site = new URL(baseURL).origin
  return {
    database,
    baseURL,
    secret,
    ...(trustedOrigins.length ? { trustedOrigins } : {}),
    advanced: { ipAddress: { ipAddressHeaders: ['x-real-ip'] } },
    rateLimit: { enabled: process.env.NODE_ENV === 'production' },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      maxPasswordLength: 256,
      requireEmailVerification: mailing(),
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, token }: { user: { email: string }; token: string }) =>
        mail(
          user.email,
          'Reset your OpenKen password',
          'Choose a new password for your OpenKen account. The link works for one hour.',
          'Choose a new password',
          site + '/reset?token=' + encodeURIComponent(token),
        ),
      onExistingUserSignUp: ({ user }: { user: { email: string } }) =>
        mail(
          user.email,
          'You already have an OpenKen account',
          'Someone tried to sign up with this email, which already has an account. If you forgot your password, you can reset it.',
          'Reset password',
          site + '/forgot',
        ),
    },
    emailVerification: {
      autoSignInAfterVerification: true,
      sendOnSignIn: true,
      expiresIn: 86400,
      sendVerificationEmail: ({ user, token }: { user: { email: string }; token: string }) =>
        mail(
          user.email,
          'Confirm your email for OpenKen',
          'Confirm this email to finish signing up. The link works for one day.',
          'Confirm email',
          site + '/confirm?token=' + encodeURIComponent(token),
        ),
    },
    socialProviders: github
      ? {
          github: {
            clientId: process.env.GITHUB_CLIENT_ID!,
            clientSecret: process.env.GITHUB_CLIENT_SECRET!,
            // A new member's handle comes from this name, and a GitHub login is always a valid one.
            mapProfileToUser: ({ login }: { login: string }) => ({ name: login }),
          },
        }
      : {},
  }
}
export function authentication(pool: Pool) {
  return betterAuth(options(pool))
}
