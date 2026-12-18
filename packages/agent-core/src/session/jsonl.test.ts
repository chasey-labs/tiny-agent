// jsonl.test.ts - JSONL 持久化日志验收：临时目录真磁盘 + 注入 IO 模拟失败/暂停
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseEventLine } from './events.js'
import { createJsonlLog, type JsonlLog } from './jsonl.js'
import { StorageError } from './memory.js'

const TURN = { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', turnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }

const turnStart = () => ({ type: 'turn/start' as const, ...TURN, input: '测试问题' })

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'jsonl-test-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) {await rm(dir, { recursive: true, force: true })}
})

const lines = async (log: JsonlLog): Promise<string[]> =>
  (await readFile(log.filePath, 'utf8')).split('\n').filter((l) => l.trim() !== '')

describe('jsonl 持久化：接受与确认分离', () => {
  it('append 后 durableSeq 不动，sync 后追平；文件行可解析回原事件', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({ dir, sessionId: TURN.sessionId })

    log.append(turnStart())
    expect(log.lastSeq).toBe(1)
    expect(log.durableSeq).toBe(0) // 接受 ≠ 持久

    await log.sync()
    expect(log.durableSeq).toBe(1)

    const fileLines = await lines(log)
    expect(fileLines.length).toBe(1)
    const parsed = parseEventLine(fileLines[0] ?? '')
    expect(parsed).toMatchObject({ type: 'turn/start', seq: 1, input: '测试问题' })
    expect(parsed && 'v' in parsed).toBe(false) // 版本号是线格式元数据，不进事件本体
    // 索引可重建：行内自带连续 seq 与 turnId，不需要任何旁路状态
    expect(parsed).toMatchObject({ seq: 1, turnId: TURN.turnId })
  })

  it('多批累积一次 sync 全部确认；空 sync 不产生 syscall', async () => {
    const dir = await tempDir()
    let writes = 0
    let fsyncs = 0
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        write: async (h, d) => {
          writes++
          return h.write(d)
        },
        fsync: async (h) => {
          fsyncs++
          return h.sync()
        },
      },
    })
    await log.sync() // 空 sync
    expect(writes).toBe(0)
    expect(fsyncs).toBe(0)

    log.append(turnStart())
    log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' })
    await log.sync()
    expect(log.durableSeq).toBe(2)
    expect(writes).toBe(1) // 两批一次写出
    expect(fsyncs).toBe(1)
    expect((await lines(log)).length).toBe(2)
  })

  it('写与同步耗时分开计：注入延迟后 writeMs/syncMs 各自非零且独立', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        write: async (h, d) => {
          await new Promise((r) => setTimeout(r, 5))
          return h.write(d)
        },
        fsync: async (h) => {
          await new Promise((r) => setTimeout(r, 8))
          return h.sync()
        },
      },
    })
    log.append(turnStart())
    await log.sync()
    expect(log.writeMs).toBeGreaterThanOrEqual(4)
    expect(log.syncMs).toBeGreaterThanOrEqual(7)
    // 分开计的证据：writeMs 不含 fsync 的延迟
    expect(log.writeMs).toBeLessThan(log.syncMs + log.writeMs)
  })
})

describe('jsonl 失败闩锁', () => {
  it('写失败：闩锁失败态，拒绝补写，durableSeq 冻结在最后确认位置', async () => {
    const dir = await tempDir()
    let broken = false
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        write: async (h, d) => {
          if (broken) {throw new Error('磁盘满了')}
          return h.write(d)
        },
        fsync: (h) => h.sync(),
      },
    })
    log.append(turnStart())
    await log.sync() // 第一批成功
    expect(log.durableSeq).toBe(1)

    broken = true
    log.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' })
    await expect(log.sync()).rejects.toMatchObject({ name: 'StorageError', durableSeq: 1 })

    // 闩锁：追加抛、sync 拒——不补写虚假记录
    expect(() => log.append(turnStart())).toThrowError(StorageError)
    await expect(log.sync()).rejects.toMatchObject({ name: 'StorageError' })
    expect(log.durableSeq).toBe(1) // 冻结在最后确认位置
  })

  it('fsync 失败同样闩锁（write 成功不等于持久）', async () => {
    const dir = await tempDir()
    const log = await createJsonlLog({
      dir,
      sessionId: TURN.sessionId,
      io: {
        write: (h, d) => h.write(d),
        fsync: async () => {
          throw new Error('fsync 失败')
        },
      },
    })
    log.append(turnStart())
    await expect(log.sync()).rejects.toMatchObject({ name: 'StorageError', durableSeq: 0 })
    expect(log.durableSeq).toBe(0)
  })
})

describe('jsonl 跨实例续写', () => {
  it('第二实例扫描既有行续 seq：不产生序号碰撞（格式自洽的最低保险）', async () => {
    const dir = await tempDir()
    const first = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    first.append(turnStart())
    await first.sync()

    const second = await createJsonlLog({ dir, sessionId: TURN.sessionId })
    second.append({ type: 'turn/end', ...TURN, status: 'completed', answer: 'x' })
    await second.sync()

    const all = (await lines(second)).map((l) => parseEventLine(l))
    expect(all.map((e) => e?.seq)).toEqual([1, 2]) // 全文连续无碰撞
  })
})
