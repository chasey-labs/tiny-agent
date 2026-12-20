import { open, unlink, type FileHandle } from 'node:fs/promises'

/** write 允许短写。必须按字节补齐，不能按字符切分，也不能让零进展进入死循环。 */
export async function writeFully(
  write: (bytes: Buffer) => Promise<{ bytesWritten: number }>,
  bytes: Buffer,
): Promise<void> {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await write(bytes.subarray(offset))
    if (bytesWritten === 0) {throw new Error('写入零进展')}
    if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 0 || bytesWritten > bytes.length - offset) {
      throw new Error(`写入返回了非法字节数：${bytesWritten}`)
    }
    offset += bytesWritten
  }
}

async function rethrowAfterCleanup(cause: unknown, cleanup: () => Promise<void>): Promise<never> {
  try {
    await cleanup()
  } catch (cleanupError) {
    throw new AggregateError([cause, cleanupError], '文件操作与清理均失败', { cause })
  }
  throw cause
}

export async function withFile(
  handle: FileHandle,
  use: (handle: FileHandle) => Promise<unknown>,
): Promise<void> {
  try {
    await use(handle)
  } catch (cause) {
    return rethrowAfterCleanup(cause, () => handle.close())
  }
  await handle.close()
}

/** 写入、同步、关闭都成功才发布。独占打开失败时，不能清理不属于这次操作的文件。 */
export async function writeThenPublish(
  temp: string,
  flags: 'w' | 'wx',
  writeAndSync: (handle: FileHandle) => Promise<void>,
  publish: () => Promise<void>,
): Promise<void> {
  const handle = await open(temp, flags, 0o600)
  try {
    await withFile(handle, writeAndSync)
    await publish()
  } catch (cause) {
    return rethrowAfterCleanup(cause, () => unlink(temp))
  }
}
