// stream/pump.ts - pull 泵：把 async generator 泵成 ReadableStream
// 两跳复用同一个机制：下游要数据才向 generator 拉（背压天然正确）；
// 下游 cancel 时级联 generator.return() + 触发 onCancel（上游 fetch 的 abort）
export function pumpEvents<T>(
  gen: AsyncGenerator<T, void, void>,
  encode: (value: T) => Uint8Array,
  onCancel?: () => void
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await gen.next()
        if (done) {
          controller.close()
        } else {
          controller.enqueue(encode(value))
        }
      } catch (err) {
        controller.error(err)
      }
    },
    async cancel() {
      onCancel?.()
      await gen.return(undefined)
    },
  })
}

/** AgentEvent 的 SSE 帧编码：event 名即 type，data 为完整 JSON */
export function encodeSse(event: { type: string }): Uint8Array {
  return new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}
