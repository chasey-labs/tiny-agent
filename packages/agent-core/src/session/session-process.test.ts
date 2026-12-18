// session-process.test.ts - #26 跨进程验收：真实 Node 子进程、IPC 放行点、进程外调用计数器
// 不用 sleep 猜时序：同步全靠 IPC 报到/放行令；「未发生」的否定性证明用有界竞速窗
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type Child, spawnChild, waitPhase } from './children.js'

const childEntry = new URL('./session.child.ts', import.meta.url)

const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '55555555-5555-4555-8555-555555555555'
const T1 = '22222222-2222-4222-8222-222222222222'
const T2 = '33333333-3333-4333-8333-333333333333'

type ProbeResult = { kind: string; outcomeStatus?: string; modelCalls: number; message?: string }

const dirs: string[] = []
const children: Child[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'session-xproc-'))
  dirs.push(dir)
  return dir
}

function spawnHolder(dir: string, sessionId: string, turnId: string): Child {
  const child = spawnChild(childEntry, ['holder', dir, sessionId, turnId, '跨进程问题'], true)
  children.push(child)
  return child
}

function spawnProbe(dir: string, sessionId: string, turnId: string): Child {
  const child = spawnChild(childEntry, ['probe', dir, sessionId, turnId, '探测问题'], false)
  children.push(child)
  return child
}

async function probeResult(child: Child): Promise<ProbeResult> {
  await child.exited
  const line = child.stdout.trim().split('\n').pop() ?? '{}'
  return JSON.parse(line) as ProbeResult
}

const sendRelease = (child: Child) => child.proc.send?.({ cmd: 'release' })

/** 否定性证明窗：确认事件在窗口内未发生（同步不靠它，只证「没有」） */
const pendingFor = async (promise: Promise<unknown>, ms = 150): Promise<boolean> =>
  (await Promise.race([promise.then(() => 'done'), new Promise((r) => setTimeout(() => r('pending'), ms))])) === 'pending'

afterEach(async () => {
  for (const child of children.splice(0)) {
    try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退出 */ }
    await child.exited
  }
  for (const dir of dirs.splice(0)) {await rm(dir, { recursive: true, force: true })}
})

describe('session 跨进程：关键并发用例', () => {
  it('卡住首次同步：同号只等接收判定，异号立即 busy，另一会话能跑完', async () => {
    const dir = await tempDir()
    const holder = spawnHolder(dir, S1, T1)
    await waitPhase(holder, 'first-sync-held') // A 拿锁后、首次同步前卡住

    // 同号探测：等待接收判定——窗口内无结果（不提前确认也不 busy 误导）
    const sameProbe = spawnProbe(dir, S1, T1)
    expect(await pendingFor(probeResult(sameProbe))).toBe(true)

    // 异号探测：立即 busy 不排队
    const otherProbe = spawnProbe(dir, S1, T2)
    expect((await probeResult(otherProbe))).toMatchObject({ kind: 'busy', modelCalls: 0 })

    // 另一会话：正常跑完
    const otherSession = spawnProbe(dir, S2, T1)
    expect((await probeResult(otherSession))).toMatchObject({ kind: 'accepted', outcomeStatus: 'completed', modelCalls: 1 })

    // 放行 A：同号探测收敛为 duplicate_turn，且 probe 进程模型零调用
    sendRelease(holder)
    expect((await probeResult(sameProbe))).toMatchObject({ kind: 'duplicate_turn', modelCalls: 0 })
    await waitPhase(holder, 'outcome')
  }, 30000)

  it('SIGSTOP 暂停持锁进程：同号等待者不能接管；恢复后判定照常收敛', async () => {
    const dir = await tempDir()
    const holder = spawnHolder(dir, S1, T1)
    await waitPhase(holder, 'first-sync-held')
    process.kill(holder.pid, 'SIGSTOP')

    const probe = spawnProbe(dir, S1, T1)
    expect(await pendingFor(probeResult(probe))).toBe(true) // 暂停期间无人能接管

    process.kill(holder.pid, 'SIGCONT')
    sendRelease(holder)
    expect((await probeResult(probe))).toMatchObject({ kind: 'duplicate_turn', modelCalls: 0 })
    await waitPhase(holder, 'outcome')
  }, 30000)
})

describe('session 跨进程：死亡与重验', () => {
  it('接收在飞时 SIGKILL：write 字节已在但 fsync 未果——重验保守判 duplicate，零重复执行', async () => {
    const dir = await tempDir()
    const holder = spawnHolder(dir, S1, T1)
    await waitPhase(holder, 'first-sync-held') // write 已完成、fsync 卡住
    process.kill(holder.pid, 'SIGKILL')
    await holder.exited

    // 新进程同号重发：完整 turn/start 可读——不能反推 fsync 结局，保守不重复执行
    const probe = spawnProbe(dir, S1, T1)
    expect((await probeResult(probe))).toMatchObject({ kind: 'duplicate_turn', modelCalls: 0 })
  }, 30000)

  it('完成后重发历史轮次：duplicate_turn，模型/工具新增调用为零', async () => {
    const dir = await tempDir()
    const first = spawnProbe(dir, S1, T1)
    expect((await probeResult(first))).toMatchObject({ kind: 'accepted', outcomeStatus: 'completed', modelCalls: 1 })

    // 「重启」= 全新进程重发原号
    const again = spawnProbe(dir, S1, T1)
    expect((await probeResult(again))).toMatchObject({ kind: 'duplicate_turn', modelCalls: 0 })
  }, 30000)

  it('T2 运行时重发已完成的 T1：duplicate_turn 各查各的原轮，零新增调用', async () => {
    const dir = await tempDir()
    const first = spawnProbe(dir, S1, T1)
    expect((await probeResult(first))).toMatchObject({ kind: 'accepted', outcomeStatus: 'completed' })

    // T2 卡住运行中（写权在握）
    const holder = spawnHolder(dir, S1, T2)
    await waitPhase(holder, 'first-sync-held')

    // 运行中重发 T1：不执行、不覆盖——duplicate_turn
    const redoT1 = spawnProbe(dir, S1, T1)
    expect((await probeResult(redoT1))).toMatchObject({ kind: 'duplicate_turn', modelCalls: 0 })

    // 换 T3 新号则 busy
    const t3 = spawnProbe(dir, S1, '44444444-4444-4444-8444-444444444444')
    expect((await probeResult(t3))).toMatchObject({ kind: 'busy', modelCalls: 0 })

    process.kill(holder.pid, 'SIGKILL')
    await holder.exited
  }, 30000)
})
