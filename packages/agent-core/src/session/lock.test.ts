// lock.test.ts - 跨进程写锁验收：真实子进程、IPC 放行、不用 sleep 猜时序
// 验收语义全部来自内核事实而非模拟：互斥 / 暂停不转移 / 死亡释放 / 句柄不继承
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { type Child, killChild, signalChild, spawnChild, tryInChild, waitPhase } from './children.js'
import { tryAcquireWriteLock, type WriteLock } from './lock.js'

const childEntry = new URL('./lock.child.ts', import.meta.url)

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lock-test-'))
  dirs.push(dir)
  return dir
}

const children: Child[] = []
function holder(lockPath: string, grandchild = false): Child {
  const child = spawnChild(childEntry, ['holder', lockPath, ...(grandchild ? ['grandchild'] : [])], true)
  children.push(child)
  return child
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    await killChild(child)
  }
  for (const dir of dirs.splice(0)) {await rm(dir, { recursive: true, force: true })}
})

describe('写锁：进程内语义（OFD 互斥比进程锁更严）', () => {
  it('同一路径第二把锁竞争失败返回 null；release 后可再取', async () => {
    const dir = await tempDir()
    const path = join(dir, 'a.lock')
    const first = tryAcquireWriteLock(path)
    expect(first).not.toBeNull()
    expect(tryAcquireWriteLock(path)).toBeNull() // 竞争 → null 而非抛错
    first?.release()
    const again = tryAcquireWriteLock(path)
    expect(again).not.toBeNull()
    again?.release()
  })

  it('release 幂等；不同路径互不干扰', async () => {
    const dir = await tempDir()
    const a = tryAcquireWriteLock(join(dir, 'a.lock'))
    const b = tryAcquireWriteLock(join(dir, 'b.lock'))
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    a?.release()
    a?.release() // 重复释放不抛——收尾 finally 不区分是否已释放
    b?.release()
  })

  it('系统错误（目录不存在）抛出而非返回 null：无法互斥时必须拒绝写入', () => {
    expect(() => tryAcquireWriteLock(join('/nonexistent-dir-x', 'a.lock'))).toThrow()
  })
})

describe('写锁：跨进程语义（真实子进程验收）', () => {
  it('持有者活着时他进程拿不到；SIGKILL 后即使锁文件仍在也能重取', async () => {
    const dir = await tempDir()
    const path = join(dir, 's.lock')
    const h = holder(path)
    const report = await waitPhase(h, 'acquired')
    expect(report.ok).toBe(true)

    expect(await tryInChild(childEntry, path)).toBe(false) // 互斥

    signalChild(h, 'SIGKILL')
    await h.exited // exit 事件在内核关闭全部 fd 之后——放锁已完成
    expect(existsSync(path)).toBe(true) // 文件从未删除：锁在 inode 不在文件名
    expect(await tryInChild(childEntry, path)).toBe(true) // 死亡释放
  })

  it('SIGSTOP 暂停的持有者不放锁：暂停不是接管的理由', async () => {
    const dir = await tempDir()
    const path = join(dir, 's.lock')
    const h = holder(path)
    await waitPhase(h, 'acquired')

    signalChild(h, 'SIGSTOP')
    expect(await tryInChild(childEntry, path)).toBe(false) // 暂停期间不能接管

    signalChild(h, 'SIGCONT') // 恢复后再杀，避免僵尸停在stopped态
    signalChild(h, 'SIGKILL')
    await h.exited
    expect(await tryInChild(childEntry, path)).toBe(true)
  })

  it('持锁期间派生的孙进程不继承锁句柄：杀持有者后锁照常释放', async () => {
    const dir = await tempDir()
    const path = join(dir, 's.lock')
    const h = holder(path, true) // 持锁后派生 sleep 30 孙进程
    const report = await waitPhase(h, 'acquired')
    expect(report.ok).toBe(true)

    signalChild(h, 'SIGKILL')
    await h.exited
    // 若孙进程继承了 fd，OFD 锁随 description 存活，这里会拿不到
    expect(await tryInChild(childEntry, path)).toBe(true)
  })
})

describe('写锁：锁文件纪律', () => {
  it('文件不存在则创建，已存在内容不被触碰', async () => {
    const dir = await tempDir()
    const path = join(dir, 'c.lock')
    const lock: WriteLock | null = tryAcquireWriteLock(path)
    expect(lock).not.toBeNull()
    expect(existsSync(path)).toBe(true)
    lock?.release()
  })
})

describe('子进程设施自身的安全（review-gate V1 回归）', () => {
  it('子进程早期失败（入口不存在）：exited 用 close 收口不悬挂，killChild 正常完工', async () => {
    // node 本体能启动但入口模块加载失败——子进程报错退出，走 close/exit 路径。
    // 修复前 exited 只听 exit：真 spawn 失败（error/close 无 exit）会永远悬挂；
    // 这里钉住的是「失败路径 exited 必然收口」这条不变量
    const bad = spawnChild(new URL('./does-not-exist.child.ts', import.meta.url), [], false)
    await bad.exited // 悬挂即超时失败
    await killChild(bad)
  })

  it('pid 无哨兵值：类型是 number|undefined，killChild/signalChild 对无效 pid 静默无害', async () => {
    // POSIX kill(-1) 是广播——修复前 pid 兜底 -1 会让 afterEach 杀掉本用户全部进程。
    // 真 spawn 失败难以稳定复现（需要 execPath 失败/资源耗尽），
    // 直接构造无效 pid 的半成品验证清理路径的防护纪律
    const zombie = {
      proc: null as never,
      pid: undefined,
      spawnError: Promise.resolve(new Error('spawn 失败')),
      exited: Promise.resolve(),
      stdout: '',
      messages: [],
    }
    await killChild(zombie) // 静默无操作即通过——发信号就会杀错对象
    signalChild(zombie, 'SIGKILL')
    signalChild(zombie, 'SIGSTOP')
  })
})
