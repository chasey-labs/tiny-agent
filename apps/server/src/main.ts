// main.ts - 只负责进程入口，其他逻辑放在 app.ts 中
/* oxlint-disable no-console -- 进程入口需要向终端输出启动信息 */
import 'dotenv/config'
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { ConfigError, loadConfig } from './config.js'

let config
try {
  config = loadConfig(process.env)
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`启动失败：${err.message}`)
    process.exit(1)
  }
  throw err
}

const hostname = process.env.HOSTNAME ?? '0.0.0.0'
const { port } = config

console.log(`Server is running on http://${hostname}:${port}`)

const app = createApp({ getApiKey: () => config.apiKey, dialect: config.dialect })

serve({ fetch: app.fetch, hostname, port }, (info) => {
  console.log(`Server listening on http://localhost:${info.port}`)
})
