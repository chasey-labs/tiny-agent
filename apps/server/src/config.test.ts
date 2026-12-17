import { describe, expect, it } from 'vitest'
import { ConfigError, MISSING_KEY_MESSAGE, loadConfig } from './config.js'

describe('loadConfig', () => {
  it('DEEPSEEK_API_KEY 缺失时抛 ConfigError，带固定提示', () => {
    expect(() => loadConfig({})).toThrowError(ConfigError)
    expect(() => loadConfig({})).toThrowError(MISSING_KEY_MESSAGE)
  })

  it('DEEPSEEK_API_KEY 只有空白时抛同样的错', () => {
    for (const blank of ['', '   ', '\t\n']) {
      expect(() => loadConfig({ DEEPSEEK_API_KEY: blank })).toThrowError(MISSING_KEY_MESSAGE)
    }
  })

  it('Key 正常时返回配置，PORT 缺省用 8100，方言缺省 anthropic', () => {
    expect(loadConfig({ DEEPSEEK_API_KEY: 'sk-test' })).toEqual({
      apiKey: 'sk-test',
      port: 8100,
      dialect: 'anthropic',
    })
  })

  it('PORT 合法时按值生效', () => {
    expect(loadConfig({ DEEPSEEK_API_KEY: 'sk-test', PORT: '9000' }).port).toBe(9000)
  })

  it('PORT 非法时抛 ConfigError', () => {
    for (const bad of ['abc', '0', '-1', '65536', '1.5']) {
      expect(() => loadConfig({ DEEPSEEK_API_KEY: 'sk-test', PORT: bad })).toThrowError(ConfigError)
    }
  })

  it('DEEPSEEK_DIALECT 两个合法值都接受，选择是部署行为', () => {
    expect(loadConfig({ DEEPSEEK_API_KEY: 'sk-test', DEEPSEEK_DIALECT: 'openai' }).dialect).toBe('openai')
    expect(loadConfig({ DEEPSEEK_API_KEY: 'sk-test', DEEPSEEK_DIALECT: 'anthropic' }).dialect).toBe('anthropic')
  })

  it('DEEPSEEK_DIALECT 非法值抛 ConfigError——不说方言名以外的词', () => {
    for (const bad of ['openAi', 'OPENAI', 'gpt', '']) {
      expect(() => loadConfig({ DEEPSEEK_API_KEY: 'sk-test', DEEPSEEK_DIALECT: bad })).toThrowError(ConfigError)
    }
  })
})
