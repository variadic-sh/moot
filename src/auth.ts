import { betterAuth, type BetterAuthPlugin } from 'better-auth'
import { createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { emailOTP } from 'better-auth/plugins'
import type { Context } from 'hono'
import type { Pool } from 'pg'
import { mail } from './mail.ts'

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
// Signs in someone who proved who they are in a way of our own. Nothing but this server can ask for it.
const metadata = { $Infer: { body: {} as { account: string } } }
const admission = () =>
  ({
    id: 'admission',
    endpoints: {
      admit: createAuthEndpoint.serverOnly({ method: 'POST', metadata }, async (ctx) => {
        const { internalAdapter } = ctx.context
        const user = await internalAdapter.findUserById(ctx.body.account)
        if (!user) throw Error('There is no such account.')
        await setSessionCookie(ctx, { session: await internalAdapter.createSession(user.id), user })
        return ctx.json({ ok: true })
      }),
    },
  }) satisfies BetterAuthPlugin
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
    advanced: { ipAddress: { ipAddressHeaders: ['x-real-ip'] } },
    rateLimit: { enabled: process.env.NODE_ENV === 'production' },
    // Reading a new email costs more than typing a password, so a sign-in lasts longer than the usual week.
    session: { expiresIn: 30 * 86400, updateAge: 86400 },
    plugins: [
      admission(),
      emailOTP({
        expiresIn: 15 * 60,
        allowedAttempts: 5,
        storeOTP: 'encrypted',
        rateLimit: { window: 60, max: 10 },
        changeEmail: { enabled: true },
        // Signing in sends its own message, from accounts.ts, which knows the page to come back to.
        sendVerificationOTP: ({ email, otp }) =>
          mail({
            to: email,
            subject: otp + ' is your OpenKen code',
            about:
              'Enter this code in your OpenKen settings to use this email there. It works for 15 minutes.',
            code: otp,
          }),
      }),
    ],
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
