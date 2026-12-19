// session/children.ts - 验收用子进程设施：真实 Node 进程、IPC 放行点、不用 sleep 猜时序
// 互斥/恢复语义的验收只在进程边界上为真——同进程模拟不出内核放锁的瞬间。
// 派生方式：node --import tsx 单进程直跑（tsx CLI 会再裹一层子进程，
// 杀包装层杀不到真正持锁的 node——验收纪律要求信号直达本体）
import { type ChildProcess, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const tsxLoader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href

export type Child = {
  readonly proc: ChildProcess
  /** spawn 同步失败时为 undefined——绝不能用 -1 兜底：
      POSIX kill(-1) 会向同 UID 的几乎全部进程发信号，清理路径必须先验有效性 */
  readonly pid: number | undefined
  /** spawn 失败即拒绝（error 事件）；比 waitPhase 超时更快暴露派生问题 */
  readonly spawnError: Promise<Error>
  /** 进程收口即解决：exit（正常/被杀）或 close（spawn 失败）——
      spawn 失败只发 error/close 不发 exit，只听 exit 会永远悬挂 */
  readonly exited: Promise<void>
  stdout: string
  /** 全部已到达 IPC 消息的缓冲——waitPhase 先查缓冲再等未来，
      否则「消息先于 listen 到达」是必踩的竞态 */
  readonly messages: Record<string, unknown>[]
}

/** 派生一个 .ts 子进程入口。args 透传，ipc 决定是否带 IPC 通道 */
export function spawnChild(entryUrl: URL, args: string[], ipc: boolean): Child {
  const stdio: ('ignore' | 'pipe' | 'ipc' | 'inherit')[] = ['ignore', 'pipe', 'inherit']
  if (ipc) {stdio.push('ipc')}
  const proc = spawn(
    process.execPath,
    ['--import', tsxLoader, fileURLToPath(entryUrl), ...args],
    { stdio },
  )
  let spawned!: (err: Error) => void
  const spawnError = new Promise<Error>((resolve) => {
    spawned = resolve
  })
  spawnError.catch(() => {}) // 不消费的调用方不该被 unhandled rejection 误伤
  const child: Child = {
    proc,
    pid: proc.pid,
    spawnError,
    exited: new Promise((resolve) => {
      proc.on('exit', () => resolve())
      proc.on('close', () => resolve()) // spawn 失败的路径：error 之后只有 close
    }),
    stdout: '',
    messages: [],
  }
  proc.once('error', (err) => spawned(err))
  proc.stdout?.on('data', (d) => { child.stdout += String(d) })
  proc.on('message', (msg) => child.messages.push(msg as Record<string, unknown>))
  return child
}

/** 等子进程 IPC 报到指定阶段；超时视为验收失败（不是时序猜测，是确定性等待） */
export function waitPhase(child: Child, phase: string, timeoutMs = 15000): Promise<Record<string, unknown>> {
  const hit = child.messages.find((m) => m.phase === phase)
  if (hit) {return Promise.resolve(hit)} // 缓冲先行：先到达后监听不丢
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`子进程未在 ${timeoutMs}ms 内报到 ${phase}`)), timeoutMs)
    child.proc.on('message', (msg) => {
      const m = msg as { phase?: string }
      if (m.phase === phase) {
        clearTimeout(timer)
        resolve(m as Record<string, unknown>)
      }
    })
  })
}

/** 派一个 tryer 子进程试拿锁，返回是否拿到（进程外判定） */
export async function tryInChild(entryUrl: URL, lockPath: string): Promise<boolean> {
  const child = spawnChild(entryUrl, ['tryer', lockPath], false)
  await child.exited
  const line = child.stdout.trim().split('\n').pop() ?? '{}'
  return (JSON.parse(line) as { acquired: boolean }).acquired
}

/** 清理路径的唯一合法杀法：pid 无效（spawn 失败）则什么都不做——
    宁可漏杀一个测试子进程，也绝不对未确认的 pid 发信号 */
export async function killChild(child: Child): Promise<void> {
  if (typeof child.pid === 'number' && child.pid > 0) {
    try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退出 */ }
  }
  await child.exited
}

/** 向子进程发任意信号（SIGSTOP/SIGCONT/SIGKILL）：pid 无效则静默拒绝——
    测试流程中先经 waitPhase 确认存活的调用点，失败意味着 spawn 早已出问题 */
export function signalChild(child: Child, signal: NodeJS.Signals): void {
  if (typeof child.pid === 'number' && child.pid > 0) {
    try { process.kill(child.pid, signal) } catch { /* 已退出 */ }
  }
}
