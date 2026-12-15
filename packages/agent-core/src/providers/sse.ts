// providers/sse.ts - SSE 帧增量解析：字节流 → {event, data} 帧
// 只实现转发所需子集：event/data 字段、冒号注释（保活）跳过、跨 chunk 拼行
export type SseFrame = {
  /** 事件名；无名帧（如超时的 error data 帧）为 null */
  event: string | null
  data: string
}

/** 增量解析器：feed 字节，取回完整帧；流结束 flush 出尾巴 */
export class SseParser {
  private buffer = ''
  private readonly decoder = new TextDecoder()

  feed(chunk: Uint8Array): SseFrame[] {
    this.buffer += this.decoder.decode(chunk, { stream: true })
    return this.drain(false)
  }

  flush(): SseFrame[] {
    this.buffer += this.decoder.decode()
    return this.drain(true)
  }

  private drain(eof: boolean): SseFrame[] {
    // 帧界是空行；行尾兼容 \r\n / \n
    const out: SseFrame[] = []
    for (;;) {
      const match = /\r\n\r\n|\n\n/.exec(this.buffer)
      if (!match) {
        if (eof && this.buffer.trim() !== '') {
          const frame = parseBlock(this.buffer)
          this.buffer = ''
          if (frame) {out.push(frame)}
        }
        return out
      }
      const block = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      const frame = parseBlock(block)
      if (frame) {out.push(frame)}
    }
  }
}

function parseBlock(block: string): SseFrame | null {
  let event: string | null = null
  const dataLines: string[] = []
  for (const line of block.split(/\r\n|\n/)) {
    if (line.startsWith(':')) {continue} // 保活注释
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''))
    }
  }
  if (dataLines.length === 0) {return null}
  return { event, data: dataLines.join('\n') }
}
