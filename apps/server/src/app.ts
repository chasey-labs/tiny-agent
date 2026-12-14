import { Hono } from 'hono'
import type { HealthStatus } from '@tiny-agent/shared'
import { chatProxy, type ChatDeps } from './chat.js'

export type AppDeps = ChatDeps

/** 工厂函数：依赖注入，测试可替换 fetch / Key 来源 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono()

  app.get('/api/health', (c) => {
    const body: HealthStatus = { ok: true, service: 'server' }
    return c.json(body)
  })

  app.post('/api/chat', chatProxy(deps))

  return app
}
