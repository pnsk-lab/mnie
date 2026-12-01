import { marketDataStreamChannels } from '@mnie/types'
import { and, eq } from 'drizzle-orm'
import { apiKeyVirtualAccounts } from '../db/schema'
import { Hono } from 'hono'
import { z } from 'zod'
import type { AppBindings } from '../context'
import { MarketStreamHub, MarketStreamUnsupportedError } from '../market-stream-hub'
import { assertProfileAccess } from '../profile-service'
import type { ProviderRegistry } from '../providers/registry'
import { assertApiKeyMethodAllowed } from '../security/trade-limits'
import { getVirtualAccountTarget } from '../virtual-accounts'

const filters = z
  .object({
    instruments: z.array(z.string().min(1)).optional(),
    channels: z.array(z.enum(marketDataStreamChannels)).optional(),
    venues: z.array(z.string()).optional(),
  })
  .refine(
    ({ instruments, venues }) => venues === undefined || venues.length === instruments?.length,
  )

const csv = (value: string | undefined) =>
  value === undefined ? undefined : value === '' ? [] : value.split(',')

export const createMarketStreamRoutes = (providers: Pick<ProviderRegistry, 'open' | 'profile'>) => {
  const app = new Hono<AppBindings>()
  const hub = new MarketStreamHub((id) => providers.open(id))

  for (const namespace of ['accounts', 'profiles'] as const) {
    app.get(`/${namespace}/:id/market/stream`, async (c) => {
      const auth = c.get('auth')
      if (!auth.authenticated) return c.json({ error: 'unauthorized' }, 401)
      const db = c.get('db')
      const selector = c.req.param('id')
      const access =
        auth.type === 'session' ? { owner: true } : { owner: false, apiKeyId: auth.apiKeyId }

      if (auth.type === 'apiKey') {
        if (!auth.scopes.includes('read'))
          return c.json({ error: 'missing OAuth scope: read' }, 403)
        try {
          if (namespace === 'accounts') {
            const binding = db
              .select()
              .from(apiKeyVirtualAccounts)
              .where(
                and(
                  eq(apiKeyVirtualAccounts.apiKeyId, auth.apiKeyId),
                  eq(apiKeyVirtualAccounts.virtualAccountId, selector),
                ),
              )
              .get()
            if (
              !binding ||
              (binding.allowedMethods !== null &&
                !binding.allowedMethods.includes('account.investments.market.stream'))
            ) {
              return c.json({ error: 'market stream is not allowed' }, 403)
            }
          } else
            await assertApiKeyMethodAllowed(db, auth.apiKeyId, 'profile.investments.market.stream')
        } catch {
          return c.json({ error: 'market stream is not allowed' }, 403)
        }
      }

      let profile: Awaited<ReturnType<ProviderRegistry['profile']>>
      try {
        let profileId: string
        if (namespace === 'accounts') {
          profileId = (await getVirtualAccountTarget(db, selector, access)).profileId
        } else {
          await assertProfileAccess(db, selector, access)
          profileId = selector
        }
        profile = await providers.profile(profileId)
      } catch (error) {
        if (
          error instanceof Error &&
          ['account not found', 'profile is not accessible', 'profile not found'].includes(
            error.message,
          )
        ) {
          return c.json({ error: 'account or profile not found' }, 404)
        }
        throw error
      }
      // Only SBI advertises market streaming today. Avoid opening a session for other connectors.
      if (profile.provider !== 'sbisec') return c.json({ error: 'OPERATION_UNSUPPORTED' }, 501)

      const parsed = filters.safeParse({
        instruments: csv(c.req.query('instruments')),
        channels: csv(c.req.query('channels')),
        venues: csv(c.req.query('venues')),
      })
      if (!parsed.success) return c.json({ error: 'invalid market stream filters' }, 400)
      const { instruments, channels, venues } = parsed.data
      try {
        c.env?.server?.timeout(c.req.raw, 0)
        const stream = await hub.subscribe(
          profile.id,
          {
            instruments: instruments?.map((instrumentId, index) => ({
              instrumentId,
              venue: venues?.[index] || undefined,
            })),
            channels,
          },
          c.req.raw.signal,
        )
        return c.body(stream, 200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'X-Accel-Buffering': 'no',
        })
      } catch (error) {
        if (error instanceof MarketStreamUnsupportedError)
          return c.json({ error: 'OPERATION_UNSUPPORTED' }, 501)
        throw error
      }
    })
  }

  return Object.assign(app, { closeMarketStreams: () => hub.close() })
}
