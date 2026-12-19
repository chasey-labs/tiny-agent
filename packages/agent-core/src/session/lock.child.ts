// session/lock.child.ts - lock 验收的子进程入口：在真实独立进程里取得/尝试写锁
// 由 lock.test.ts 经 tsx 派生（项目 ts 链用 .js 说明符，需 tsx 重映射；Node strip 模式不认）
// 模式：
//   holder <path> [grandchild]  取得后 IPC 报告并挂住等死；可选先派生长命孙进程验证句柄继承
//   tryer <path>                非阻塞试一把，stdout 打印 JSON 结果后退出
import { spawn } from 'node:child_process'
import { tryAcquireWriteLock } from './lock.js'

const [mode, lockPath, flag] = process.argv.slice(2)

if (mode === 'holder') {
  try {
    const lock = tryAcquireWriteLock(lockPath)
    if (lock && flag === 'grandchild') {
      // 持锁期间派生长命孙进程：若 fd 被继承，杀死本进程后锁仍不释放
      spawn('sleep', ['30'], { stdio: 'ignore' }).unref()
    }
    process.send?.({ phase: 'acquired', ok: lock !== null })
  } catch (err) {
    process.send?.({ phase: 'error', message: String(err) })
  }
  setInterval(() => {}, 1000) // 挂住：何时死、怎么死由父进程决定
} else if (mode === 'tryer') {
  const lock = tryAcquireWriteLock(lockPath)
  process.stdout.write(`${JSON.stringify({ acquired: lock !== null })}\n`)
  lock?.release()
} else {
  throw new Error(`未知模式: ${mode}`)
}
