
import { Hono } from 'hono'
import type { HealthStatus } from '@tiny-agent/shared'

export const serverApp = new Hono()

serverApp.get('/api/health', (c) => {
  const body: HealthStatus = { ok: true, service: 'server' }
  return c.json(body)
})
