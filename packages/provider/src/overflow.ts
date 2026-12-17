// overflow.ts - 上下文超限的检测证据库
// 模式集参照 pi-ai utils/overflow.ts 的证据列表（20 家 provider 的实测形态），
// 只取与 anthropic 兼容端点相关的部分——不抄全表：其余 provider 的形态我们没有，抄来是死知识。
//
// 分层说明：严格讲溢出消息的措辞是【厂商】知识（每家服务端实现自己生成），
// 不是方言规范的一部分。但证据天然跨厂商汇聚（pi 也是全局证据库），
// 所以独立成文件共享；方言层引用它做归一。第二个厂商出现时若形态分歧，再下沉到厂商层。
//
// 刻意不收宽模式（如裸 /too many tokens/）：pi 的证据里 Bedrock 限流错误
// 「Too many tokens, please wait before trying again」是速率问题不是超窗，
// 宽模式会把重试能解决的限流误报成绝症。误报的代价是用户被错误引导去开新会话。
// 同为 400/422 的参数错误、输出顶到 max_tokens 同理不得误报。
const OVERFLOW_PATTERNS = [
  /prompt (?:is )?too long/i, // Anthropic 协议系（本端点的协议族）
  /request_too_large/i, // Anthropic 字节超限错误码
  /exceeds the context window/i, // OpenAI 系通用形态
  /maximum context length/i, // OpenAI 兼容代理系
  /input token count.*exceeds the maximum/i, // Google 系
]

/** 消息文本是否明确指出 token/上下文超限。拿不准就 false——保守方向不可逆 */
export function isContextLimitMessage(message: string): boolean {
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(message))
}

/** HTTP 413 = 请求字节超限，与 token 超窗同族（pi 证据：多家 provider 字节限用 413） */
export function isContextLimit(status: number, message: string): boolean {
  return status === 413 || isContextLimitMessage(message)
}
