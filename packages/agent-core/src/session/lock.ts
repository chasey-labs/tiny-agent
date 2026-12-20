// session/lock.ts - 跨进程独占写权：内核 flock 的封装（#26）
//
// 语义事实（macOS flock(2) / Linux fcntl F_OFD_SETLK 探针实证，两者同为 OFD 语义）：
// - 锁关联 open file description，生命周期 = fd 生命周期：进程退出（含崩溃、SIGKILL）
//   内核自动释放——所以"文件存在即占用"是错误语义：文件只是个载体，锁在 inode 上
// - SIGSTOP 暂停的持有者不放锁：心跳超时式接管排除在外
// - 同一进程两个独立 open 的 fd 同样互斥：比经典 POSIX 进程锁更严，测试无需多进程也能验互斥
// - Node spawn 的子进程不继承非 stdio fd（libuv close-on-exec）：锁不会泄漏给后代
//
// 因此锁文件永不删除、永不替换：删除重建换 inode，老持有者的锁在新文件上无效，
// 两个进程各锁各的等于没锁。文件堆积是刻意的——删锁文件恰恰是错误语义
import fs from 'node:fs'
import { join } from 'node:path'
import fsx from 'fs-native-extensions'

export const locksDirOf = (dir: string) => join(dir, 'sessions', 'locks')
export const writeLockPath = (dir: string, sessionId: string) => join(locksDirOf(dir), `${sessionId}.write.lock`)
export const acceptLockPath = (dir: string, sessionId: string, turnId: string) =>
  join(locksDirOf(dir), `${sessionId}.${turnId}.accept.lock`)

/** 一把已取得的独占写锁。释放 = 关闭 fd（内核随 fd 关闭放锁） */
export type WriteLock = {
  /** 释放写权。幂等——重复调用安全（收尾路径的 finally 不区分是否已释放） */
  release: () => void
}

/** 非阻塞尝试取得 path 的独占写锁。
    他人持有 → null（竞争，调用方自行决定 busy/等待）；
    系统错误（权限、I/O、平台不支持可靠互斥）→ 抛出——
    竞争与系统错误必须分开：后者意味着"无法保证互斥"，此时一切写入都必须拒绝。
    文件不存在则创建（O_CREAT），已存在不截断——内容无语义，锁在 inode 上 */
export function tryAcquireWriteLock(path: string): WriteLock | null {
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o666)
  let granted: boolean
  try {
    granted = fsx.tryLock(fd)
  } catch (err) {
    fs.closeSync(fd)
    throw err
  }
  if (!granted) {
    fs.closeSync(fd)
    return null
  }
  let released = false
  return {
    release() {
      if (released) {return}
      released = true
      fs.closeSync(fd) // close 即放锁：无需显式 unlock，也少一条失败路径
    },
  }
}
