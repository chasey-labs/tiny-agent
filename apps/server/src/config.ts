// config.ts - 启动配置：从环境变量读 Key 和端口，缺配置时给出清楚报错
export type ServerConfig = {
  apiKey: string
  port: number
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export const MISSING_KEY_MESSAGE =
  '缺少 DEEPSEEK_API_KEY：请复制 .env.example 为 .env，填入你的 DeepSeek API Key 后重启'

const DEFAULT_PORT = 8100

/** 从给定的环境变量表读出启动配置；缺 Key、Key 只有空白、端口非法都会抛 ConfigError */
export function loadConfig(env: Record<string, string | undefined>): ServerConfig {
  const apiKey = env.DEEPSEEK_API_KEY
  if (apiKey === undefined || apiKey.trim() === '') {
    throw new ConfigError(MISSING_KEY_MESSAGE)
  }

  const rawPort = env.PORT ?? String(DEFAULT_PORT)
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ConfigError(`PORT 必须是 1-65535 的整数，当前值: ${rawPort}`)
  }

  return { apiKey, port }
}
