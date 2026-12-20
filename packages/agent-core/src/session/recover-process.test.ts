// session/recover-process.test.ts - #27 验收③跨进程层：真实 SIGKILL 的崩溃现场恢复
// 与单元层的分工：单元层手工打造现场钉补缺分类学（not_started/unknown 的形状），
// 本层钉「时点的真实性」——崩溃发生在工具效果前/后、恢复半截再崩，
// 进程外计数文件是效果证据：进程死了它还在，恢复绝不能把它变多或变没。
// 不用 sleep 猜时序：崩溃时点全靠子进程闸门报到点 + SIGKILL 的精确合奏
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type Child, killChild, signalChild, spawnChild, waitPhase } from './children.js'
import { scanJsonl } from './jsonl.js'

const childEntry = new URL('./recover.child.ts', import.meta.url)

const S1 = '11111111-1111-4111-8111-111111111111'
const T1 = '22222222-2222-4222-8222-222222222222'
const T3 = '44444444-4444-4444-8444-444444444444'

const dirs: string[] = []
const children: Child[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'recover-xproc-'))
  dirs.push(dir)
  return dir
}

function spawn(dir: string, mode: string, sessionId: string, turnId: string, counter: string, ipc: boolean): Child {
  const child = spawnChild(childEntry, [mode, dir, sessionId, turnId, counter], ipc)
  children.push(child)
  return child
}

async function counterLines(path: string): Promise<number> {
  const content = await readFile(path, 'utf8').catch(() => '')
  return content.split('\n').filter(Boolean).length
}

async function eventsOf(dir: string, sessionId: string) {
  const scan = await scanJsonl(join(dir, 'sessions', `${sessionId}.jsonl`), sessionId)
  if (scan.kind === 'untrusted') {throw new Error(`untrusted: ${scan.reason}`)}
  return scan.events
}

async function recoverOnce(dir: string, sessionId: string, counter: string): Promise<Record<string, unknown>> {
  const runner = spawn(dir, 'recover-runner', sessionId, '-', counter, false)
  await runner.exited
  const line = runner.stdout.trim().split('\n').pop() ?? '{}'
  return JSON.parse(line) as Record<string, unknown>
}

afterEach(async () => {
  for (const child of children.splice(0)) {await killChild(child)}
  for (const dir of dirs.splice(0)) {await rm(dir, { recursive: true, force: true })}
})

describe('recover 跨进程：三时点强杀', () => {
  it('时点 A：tool/start 落盘后、效果前杀——计数 0，补 unknown 收官 interrupted', async () => {
    const dir = await tempDir()
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '')
    const holder = spawn(dir, 'tool-holder', S1, T1, counter, true)
    await waitPhase(holder, 'tool-reached') // tool/start 已 sync 落盘（#25 门控），效果未发生
    signalChild(holder, 'SIGKILL')
    await holder.exited

    expect(await counterLines(counter)).toBe(0) // 效果从未发生——进程外证据

    const verdict = await recoverOnce(dir, S1, counter)
    expect(verdict).toMatchObject({ kind: 'ready' })

    const events = await eventsOf(dir, S1)
    const fills = events.filter((e) => e.type === 'tool/result')
    // tool/start 在盘上 ⟹ 不可区分「没来得及」与「执行完没存上」——诚实补 unknown。
    // 计数 0 是幸运不是知识：日志证据只够排除「确定成功」
    expect(fills.length).toBe(1)
    expect(fills[0]).toMatchObject({ state: 'unknown', isError: true })
    const ends = events.filter((e) => e.type === 'turn/end')
    expect(ends.length).toBe(1)
    expect(ends[0]).toMatchObject({ status: 'interrupted', error: { kind: 'process_interrupted' } })
    expect(await counterLines(counter)).toBe(0) // 恢复过程没有产生任何工具效果
  }, 30000)

  it('时点 B：效果后、结果落盘前杀——计数 1，补 unknown，恢复不多不少', async () => {
    const dir = await tempDir()
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '')
    const holder = spawn(dir, 'tool-holder', S1, T1, counter, true)
    await waitPhase(holder, 'tool-reached')
    holder.proc.send?.({ cmd: 'release', gate: 1 })
    await waitPhase(holder, 'tool-effect-done') // 效果已发生，结果永远回不去（闸 2 不放行）
    signalChild(holder, 'SIGKILL')
    await holder.exited

    expect(await counterLines(counter)).toBe(1) // 效果真实发生过

    const verdict = await recoverOnce(dir, S1, counter)
    expect(verdict).toMatchObject({ kind: 'ready' })

    const events = await eventsOf(dir, S1)
    const fills = events.filter((e) => e.type === 'tool/result')
    expect(fills.length).toBe(1)
    expect(fills[0]).toMatchObject({ state: 'unknown', isError: true })
    expect(await counterLines(counter)).toBe(1) // 恢复绝不重复执行——计数不多不少
  }, 30000)

  it('时点 C：结果落盘后、收官前杀——已落盘不动，只补收官不补缺', async () => {
    const dir = await tempDir()
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '')
    const holder = spawn(dir, 'tool-holder', S1, T1, counter, true)
    await waitPhase(holder, 'tool-reached')
    holder.proc.send?.({ cmd: 'release', gate: 1 })
    await waitPhase(holder, 'tool-effect-done')
    holder.proc.send?.({ cmd: 'release', gate: 2 }) // 工具正常返回——结果批落盘
    await waitPhase(holder, 'model-step-2') // 结果已 sync（loop 次序）、收官未至
    signalChild(holder, 'SIGKILL')
    await holder.exited

    expect(await counterLines(counter)).toBe(1)

    expect(await recoverOnce(dir, S1, counter)).toMatchObject({ kind: 'ready' })
    const events = await eventsOf(dir, S1)
    // 原结果就是事实：有且只有一条结果，且是原版——内容是工具真返回的 tool-ok，
    // 无 state 配平标记（state 仅存在于补缺结果）——恢复一个字节都没动它
    const results = events.filter((e) => e.type === 'tool/result')
    expect(results.length).toBe(1)
    expect(results[0]).toMatchObject({ content: 'tool-ok', isError: false })
    expect((results[0] as { state?: string }).state).toBeUndefined()
    expect(events.filter((e) => e.type === 'turn/end').length).toBe(1)
  }, 30000)


  it('写入前强杀（评审点名回归）：C1 结果后、C2 tool/start 写入前——C1 原样、C2 not_started', async () => {
    const dir = await tempDir()
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '')
    const holder = spawn(dir, 'dual-tool-holder', S1, T1, counter, true)
    await waitPhase(holder, 'c2-start-write-held') // C1 结果已 sync 落盘；C2 连一个字节都没写出去
    signalChild(holder, 'SIGKILL')
    await holder.exited

    expect(await counterLines(counter)).toBe(1) // 只有 C1 的效果真实发生

    expect(await recoverOnce(dir, S1, counter)).toMatchObject({ kind: 'ready' })
    const events = await eventsOf(dir, S1)
    const results = events.filter((e) => e.type === 'tool/result')
    expect(results.length).toBe(2)
    const byCall = (id: string) => results.find((e) => (e as { callId?: string }).callId === id)
    // C1 原样保留：内容、无配平标记——恢复一个字节没动它
    expect(byCall('c-one')).toMatchObject({ content: 'tool-ok', isError: false })
    expect((byCall('c-one') as { state?: string })?.state).toBeUndefined()
    // C2 补 not_started——无 tool/start 是门控定理：绝未执行
    expect(byCall('c-two')).toMatchObject({ state: 'not_started', isError: true })
    // 恢复期间模型/工具新增调用均为 0——计数器不多不少
    expect(await counterLines(counter)).toBe(1)
    expect(events.filter((e) => e.type === 'turn/end').length).toBe(1)

    // 二次恢复字节不变
    const onceBytes = await readFile(join(dir, 'sessions', `${S1}.jsonl`))
    expect(await recoverOnce(dir, S1, counter)).toMatchObject({ kind: 'ready' })
    expect(await readFile(join(dir, 'sessions', `${S1}.jsonl`))).toEqual(onceBytes)
  }, 30000)

  it('恢复一半再杀：补缺 sync 在途崩——重入恢复恰好一次收官', async () => {
    const dir = await tempDir()
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '')
    // 先造一个崩溃现场
    const holder = spawn(dir, 'tool-holder', S1, T1, counter, true)
    await waitPhase(holder, 'tool-reached')
    signalChild(holder, 'SIGKILL')
    await holder.exited

    // 第一次恢复：recover-holder 卡在补缺批的 fsync——write 已发生、sync 未果时被杀
    const half = spawn(dir, 'recover-holder', S1, '-', counter, true)
    await waitPhase(half, 'recover-sync-held')
    signalChild(half, 'SIGKILL')
    await half.exited

    // 重入恢复：前任的半截现场（字节可见未确认的补缺）必须被正确吸收
    const verdict = await recoverOnce(dir, S1, counter)
    expect(verdict).toMatchObject({ kind: 'ready' })

    const events = await eventsOf(dir, S1)
    // 恰好一次：turn/end 一条、补缺结果一条——重入不多写
    expect(events.filter((e) => e.type === 'turn/end').length).toBe(1)
    expect(events.filter((e) => e.type === 'tool/result').length).toBe(1)

    // 再恢复一次：完全幂等——字节级不再变化
    const onceBytes = await readFile(join(dir, 'sessions', `${S1}.jsonl`))
    expect(await recoverOnce(dir, S1, counter)).toMatchObject({ kind: 'ready' })
    expect(await readFile(join(dir, 'sessions', `${S1}.jsonl`))).toEqual(onceBytes)
  }, 30000)

  it('恢复后新轮可提交：ready 是「可用」的兑现——新轮看到前轮半截历史继续任务', async () => {
    const dir = await tempDir()
    const counter = join(dir, 'counter.txt')
    await writeFile(counter, '')
    const holder = spawn(dir, 'tool-holder', S1, T1, counter, true)
    await waitPhase(holder, 'tool-reached')
    signalChild(holder, 'SIGKILL')
    await holder.exited

    expect(await recoverOnce(dir, S1, counter)).toMatchObject({ kind: 'ready' })

    // 新轮提交：unfinished_history 拒绝已解除——这才是恢复的目的
    const probe = spawn(dir, 'tool-holder', S1, T3, counter, true)
    const submission = await waitPhase(probe, 'submission')
    expect(submission).toMatchObject({ kind: 'accepted' })
    // 工具的闸门又卡住了——本测试不关心结局，杀掉即可（会话已证可用）
    await waitPhase(probe, 'tool-reached')
    signalChild(probe, 'SIGKILL')
    await probe.exited
  }, 30000)
})
