// main.ts - 只负责进程入口，其他逻辑放在 app.ts 中
/* oxlint-disable no-console -- 进程入口需要向终端输出启动信息 */
import { serve } from '@hono/node-server'
import { serverApp } from './app.js'

const hostname = process.env.HOSTNAME ?? '0.0.0.0'
const port = Number(process.env.PORT ?? 8100)

if (!Number.isFinite(port) || port <= 0){
    throw new Error(`Invalid port: ${process.env.PORT}`)
} 

console.log(`Server is running on http://${hostname}:${port}`)

serve({ fetch: serverApp.fetch, hostname, port }, (info) => {
    console.log(`Server listening on http://localhost:${info.port}`)
})
