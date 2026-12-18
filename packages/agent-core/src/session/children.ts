// session/children.ts - 验收用子进程设施：真实 Node 进程、IPC 放行点、不用 sleep 猜时序
// 互斥/恢复语义的验收只在进程边界上为真——同进程模拟不出内核放锁的瞬间。
// 派生方式：node --import tsx 单进程直跑（tsx CLI 会再裹一层子进程，
// 杀包装层杀不到真正持锁的 node——验收纪律要求信号直达本体）
import { type ChildProcess, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const tsxLoader = new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url).href

export type Child = {
  readonly proc: ChildProcess
  readonly pid: number
  /** 进程退出即解决（exit 事件在内核关闭全部 fd 之后触发——放锁已完成） */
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
  const child: Child = {
    proc,
    pid: proc.pid ?? -1,
    exited: new Promise((resolve) => proc.on('exit', () => resolve())),
    stdout: '',
    messages: [],
  }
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
