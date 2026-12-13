import { describe, expect, it } from 'vitest'
import { serverApp } from './app.js'

describe('GET /api/health', () => {
  it('返回 200 和健康状态', async () => {
    const res = await serverApp.request('/api/health')

    expect(res.status).toBe(200)
    const body: unknown = await res.json()
    expect(body).toEqual({ ok: true, service: 'server' })
  })
})
