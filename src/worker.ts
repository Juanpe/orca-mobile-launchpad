// Mobile Launchpad's worker: follows the focused workspace, keeps each workspace's run config, drives
// the status bar item, and runs builds in an Orca terminal of that workspace.
import { progressOf } from './progress'
import { createHash } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { exec, shellQuote } from './exec'
import { CLI_SCRIPT, launchWarning, parseRequest, type CliRequest } from './cli'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { createSimulator } from './platforms/ios'
import {
  DEFAULT_CONFIGURATION,
  chooseDestination,
  defaultDestination,
  defaultTarget,
  findProjects,
  listConfigurations,
  listDevices,
  listTargets,
  platformOf,
  showDevice,
  startRun,
  summarizeCrashFile
} from './platforms'
import { followCommand, isAlive, stopProcessGroup, stopRunnersOf, workDir } from './platforms/runner'
import { extractBuildErrors, logTail } from './platforms/ios-parse'
import {
  isActive,
  worktreeSimulatorName,
  type Destination,
  type Device,
  type LaunchOptions,
  type LaunchpadState,
  type OtherRun,
  type PlatformChoice,
  type PlatformRuns,
  type ProjectRef,
  type RunPhase,
  type RunState,
  type WorkspaceConfig,
  type WorkspaceInfo,
  type Platform
} from './types'

const STATUS_ITEM = 'run'
const POLL_MS = 1000
const SPIN_MS = 250
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const DEFAULT_CONFIG: WorkspaceConfig = { configuration: 'Debug' }

type Context = { workspaceId?: string; branch: string; displayName: string } | null

/** Timers the worker owns; `deactivate` clears them so a disabled plugin leaves nothing running. */
const timers = new Set<ReturnType<typeof setInterval>>()

function every(ms: number, fn: () => void): ReturnType<typeof setInterval> {
  const timer = setInterval(fn, ms)
  ;(timer as { unref?: () => void }).unref?.() // Orca keeps the worker alive, not its timers
  timers.add(timer)
  return timer
}

function cancel(timer: ReturnType<typeof setInterval> | undefined): void {
  if (!timer) return
  clearInterval(timer)
  timers.delete(timer)
}

export function deactivate(): void {
  for (const timer of timers) clearInterval(timer)
  timers.clear()
}

export default function activate(orca: OrcaWorkerApi): void {
  let focused: WorkspaceInfo | null = null
  let focusedProjects: ProjectRef[] = []
  // A worktree runs its iOS and its Android app side by side: runs are keyed by both (`runKey`).
  const runs = new Map<string, RunState>()
  const runWorkspaces = new Map<string, WorkspaceInfo>() // the worktree each run belongs to
  const pollers = new Map<string, ReturnType<typeof setInterval>>()
  const PLATFORMS: Platform[] = ['ios', 'android']
  const runKey = (path: string, platform: Platform) => `${platform}:${path}`
  /** A worktree's runs, by platform. */
  function runsAt(path: string): PlatformRuns {
    const out: PlatformRuns = {}
    for (const platform of PLATFORMS) {
      const run = runs.get(runKey(path, platform))
      if (run) out[platform] = run
    }
    return out
  }
  /** The platform of the worktree's selected project. */
  async function selectedPlatform(path: string, projects?: ProjectRef[]): Promise<Platform> {
    const { project } = await readConfig(path)
    return project ? platformOf(project, projects) : projects?.[0]?.platform ?? 'ios'
  }
  const schemeCache = new Map<string, { schemes: string[]; appSchemes: string[] }>()
  let spinTimer: ReturnType<typeof setInterval> | undefined
  let spinFrame = 0
  let spinBackoff = 0

  const configKey = (path: string) => `config:${path}`
  /** A run's files. iOS keeps the names from before runs were per platform, so do older runs. */
  const fileFor = async (path: string, kind: 'status' | 'build' | 'out' | 'console', platform: Platform | 'legacy') =>
    join(await workDir(), `${kind}-${createHash('sha1').update(platform === 'android' ? `${path}#android` : path).digest('hex').slice(0, 12)}.${kind === 'status' ? 'txt' : 'log'}`)
  const statusFileOf = async (path: string, run: RunState) => run.statusPath ?? (await fileFor(path, 'status', 'legacy'))
  const buildTimeKey = (path: string, platform: Platform) => (platform === 'android' ? `buildMs:${path}#android` : `buildMs:${path}`)
  const consoleOutputPath = (run: RunState) => run.consolePath ?? run.outPath
  /** The device the latest run of the platform used, in any worktree. */
  const lastDestinationKey = (platform: Platform) => `lastDestination:${platform}`
  async function lastDestination(platform: Platform): Promise<Destination | undefined> {
    const stored = (await orca.storage.get(lastDestinationKey(platform)).catch(() => null)) as Destination | null
    return stored?.platform === platform ? stored : undefined
  }

  async function readConfig(path: string): Promise<WorkspaceConfig> {
    const stored = await orca.storage.get(configKey(path))
    return { ...DEFAULT_CONFIG, ...((stored as WorkspaceConfig | null) ?? {}) }
  }

  async function writeConfig(path: string, patch: Partial<WorkspaceConfig>): Promise<WorkspaceConfig> {
    const next = { ...(await readConfig(path)), ...patch }
    // Storage takes JSON only: drop the keys a patch cleared with `undefined`.
    const json = JSON.parse(JSON.stringify(next)) as WorkspaceConfig
    await orca.storage.set(configKey(path), json)
    return json
  }

  /** Maps Orca's focused-workspace context to the workspace's path. */
  async function resolveWorkspace(context: Context): Promise<WorkspaceInfo | null> {
    if (!context?.workspaceId) return null
    const { workspaces } = await orca.host.call('workspace.list')
    const row =
      workspaces.find((w) => w.id === context.workspaceId) ??
      workspaces.find((w) => context.workspaceId!.endsWith(w.id) || w.id.endsWith(context.workspaceId!))
    if (!row) {
      orca.log(`workspace ${context.workspaceId} not found in workspace.list`)
      return null
    }
    return { id: context.workspaceId, name: context.displayName || row.name, branch: context.branch, path: row.path }
  }

  const canNavigate = () => orca.grantedCapabilities.includes('workspace:write')
  const RECENT_MS = 15 * 60_000

  /** Runs outside the focused worktree worth showing: in progress, running, or a failure or crash
   *  from the last few minutes. */
  function otherRuns(): OtherRun[] {
    const now = Date.now()
    const out: OtherRun[] = []
    for (const [key, run] of runs) {
      const workspace = runWorkspaces.get(key)
      // The focused worktree's runs show in its own card, one per platform tab.
      if (!workspace || workspace.path === focused?.path) continue
      const recentBadEnd = (run.phase === 'failed' || run.phase === 'crashed') && now - (run.finishedAt ?? 0) < RECENT_MS
      if (isActive(run.phase) || run.phase === 'running' || recentBadEnd) out.push({ workspace, run })
    }
    return out.sort((a, b) => (b.run.startedAt ?? 0) - (a.run.startedAt ?? 0))
  }

  async function state(): Promise<LaunchpadState> {
    if (!focused) {
      return toJson({
        workspace: null,
        projects: [],
        config: DEFAULT_CONFIG,
        run: { phase: 'idle' as const },
        platformRuns: {},
        otherRuns: otherRuns(),
        canNavigate: canNavigate()
      })
    }
    let config = await readConfig(focused.path)
    if (!config.project || !focusedProjects.some((p) => p.path === config.project)) {
      if (focusedProjects[0]) config = await writeConfig(focused.path, { project: focusedProjects[0].path, scheme: undefined })
    }
    const platform = config.project ? platformOf(config.project, focusedProjects) : focusedProjects[0]?.platform ?? 'ios'
    return toJson({
      workspace: focused,
      projects: focusedProjects,
      config,
      run: runs.get(runKey(focused.path, platform)) ?? { phase: 'idle' },
      platformRuns: runsAt(focused.path),
      otherRuns: otherRuns(),
      canNavigate: canNavigate()
    })
  }

  let lastState: LaunchpadState | null = null

  async function publish(): Promise<LaunchpadState> {
    const s = await state()
    lastState = s
    orca.panels.post('state.changed', s)
    await updateStatusBar(s).catch((e) => orca.log(`statusBar.update: ${(e as Error).message}`))
    animateStatusBar(s)
    return s
  }

  /** Spins the status bar item while the focused workspace builds. */
  function animateStatusBar(s: LaunchpadState): void {
    const active = [...runs.values()].some((r) => isActive(r.phase))
    if (active && !spinTimer) {
      spinTimer = every(SPIN_MS, () => {
        if (spinBackoff > 0) return void spinBackoff--
        spinFrame = (spinFrame + 1) % SPINNER.length
        if (lastState) {
          updateStatusBar(lastState).catch((e: Error & { code?: string }) => {
            spinBackoff = e.code === 'rate_limited' ? 8 : 0
          })
        }
      })
    } else if (!active && spinTimer) {
      cancel(spinTimer)
      spinTimer = undefined
    }
  }

  /** Orca refuses status bar text over 64 characters: shorten the middle (the device name). */
  function fitStatusText(text: string): string {
    const MAX = 64
    if (text.length <= MAX) return text
    return `${text.slice(0, MAX - 1)}…`
  }

  async function updateStatusBar(s: LaunchpadState): Promise<void> {
    const elsewhere = s.otherRuns.filter((o) => isActive(o.run.phase)).length
    // Short: it is appended to the focused worktree's own text.
    const elsewhereText = elsewhere ? `${SPINNER[spinFrame]} +${elsewhere} elsewhere` : ''
    if (!s.workspace || s.projects.length === 0) {
      // Nothing to run here, but keep showing builds that go on in other worktrees.
      await orca.host.call(
        'statusBar.update',
        elsewhere
          ? { id: STATUS_ITEM, visible: true, text: `${SPINNER[spinFrame]} ${elsewhere} building elsewhere`, icon: 'hammer', tone: 'accent', tooltip: s.otherRuns.map((o) => `${o.run.scheme} · ${o.workspace.name}`).join('\n') }
          : { id: STATUS_ITEM, visible: false }
      )
      return
    }
    // "Alex’s iPhone 18 Pro" → "iPhone 18 Pro": the owner's name costs status bar room.
    const target = (s.config.destination?.name ?? 'choose a destination').replace(/^.*?[’']s\s+/, '')
    const scheme = s.config.scheme ?? s.projects[0]?.label.split('/').pop()?.replace(/\.\w+$/, '')
    const run = s.run
    const labels: Partial<Record<RunPhase, string>> = {
      preparing: 'Preparing',
      building: 'Building',
      installing: 'Installing',
      launching: 'Launching'
    }
    let item: { text: string; icon: 'rocket' | 'hammer' | 'play' | 'error' | 'stop'; tone: 'neutral' | 'accent' | 'success' | 'danger'; tooltip: string }
    if (isActive(run.phase)) {
      item = { text: `${SPINNER[spinFrame]} ${labels[run.phase]} ${progressOf(run, Date.now())}% · ${target}`, icon: 'hammer', tone: 'accent', tooltip: `${run.scheme} → ${target}. Click to restart.` }
    } else if (run.phase === 'running') {
      item = { text: `${run.scheme} · ${target}`, icon: 'play', tone: 'success', tooltip: `Running on ${target}. Click to rebuild and relaunch.` }
    } else if (run.phase === 'failed') {
      item = { text: `Failed · ${target}`, icon: 'error', tone: 'danger', tooltip: `${run.message ?? 'Build failed'}. Click to retry.` }
    } else if (run.phase === 'crashed') {
      item = { text: `Crashed · ${target}`, icon: 'error', tone: 'danger', tooltip: `${run.scheme} crashed: ${run.crashTitle ?? 'see the crash report'}. Click to relaunch.` }
    } else {
      item = { text: `${scheme ?? 'Run'} · ${target}`, icon: 'rocket', tone: 'neutral', tooltip: `Build & Run ${s.workspace.name} on ${target}` }
    }
    // The worktree's other platform, building or running alongside.
    const selected = platformOf(s.config.project, s.projects)
    for (const [platform, other] of Object.entries(s.platformRuns) as [Platform, RunState][]) {
      if (platform === selected || !(isActive(other.phase) || other.phase === 'running')) continue
      const name = platform === 'ios' ? 'iOS' : 'Android'
      item.text = `${item.text}  ·  ${name} ${isActive(other.phase) ? `${SPINNER[spinFrame]} ${progressOf(other, Date.now())}%` : 'running'}`
      item.tooltip = `${item.tooltip}\n${name}: ${other.scheme} → ${other.destinationName} (${other.phase})`
    }
    if (elsewhereText) {
      item.text = `${item.text}  ·  ${elsewhereText}`
      item.tooltip = `${item.tooltip}\nAlso: ${s.otherRuns.map((o) => `${o.run.scheme} · ${o.workspace.name}`).join(', ')}`
    }
    await orca.host.call('statusBar.update', { id: STATUS_ITEM, visible: true, ...item, text: fitStatusText(item.text) })
  }

  // Focus changes are serialized: the first workspace.changed and a panel's state.get arrive
  // together, and a second focus must not publish before the first has found the projects.
  let focusChain: Promise<void> = Promise.resolve()
  function focus(context: Context): Promise<void> {
    focusChain = focusChain.then(() => applyFocus(context)).catch((e) => orca.log(`focus: ${(e as Error).message}`))
    return focusChain
  }

  async function applyFocus(context: Context): Promise<void> {
    const next = await resolveWorkspace(context).catch((e) => {
      orca.log(`resolveWorkspace: ${(e as Error).message}`)
      return null
    })
    if (next?.path !== focused?.path) {
      focusedProjects = next ? await findProjects(next.path) : []
      // Read every project's schemes ahead: switching platform then shows them at once.
      for (const project of focusedProjects) void schemesFor(project.path).catch(() => undefined)
    }
    focused = next // name and branch may change while the path stays
    await publish()
  }

  async function ensureFocused(): Promise<WorkspaceInfo> {
    if (!focused) await focus(await orca.host.call('workspace.readContext'))
    if (!focused) throw Object.assign(new Error('No active workspace'), { code: 'action_failed' })
    return focused
  }

  // Reading an Xcode workspace's schemes takes seconds (`xcodebuild -list` resolves packages):
  // they are kept in storage, so a restarted worker answers at once and reads them again behind.
  const schemesKey = (project: string) => `schemes:${project}`
  const schemeReads = new Map<string, Promise<{ schemes: string[]; appSchemes: string[] }>>()
  function readSchemes(project: string): Promise<{ schemes: string[]; appSchemes: string[] }> {
    let read = schemeReads.get(project)
    if (!read) {
      read = listTargets(platformOf(project), project)
        .then(async (entry) => {
          schemeCache.set(project, entry)
          await orca.storage.set(schemesKey(project), toJson(entry)).catch(() => undefined)
          return entry
        })
        .finally(() => schemeReads.delete(project))
      schemeReads.set(project, read)
    }
    return read
  }

  async function schemesFor(project: string, refresh = false): Promise<{ schemes: string[]; appSchemes: string[] }> {
    if (refresh) return readSchemes(project)
    if (schemeCache.has(project)) return schemeCache.get(project)!
    const stored = (await orca.storage.get(schemesKey(project)).catch(() => null)) as { schemes: string[]; appSchemes: string[] } | null
    if (stored?.schemes) {
      schemeCache.set(project, stored)
      void readSchemes(project).catch(() => undefined) // once per worker: picks up schemes added since
      return stored
    }
    return readSchemes(project)
  }

  function setRun(key: string, run: RunState): void {
    runs.set(key, toJson(run))
    if (!isActive(run.phase) && run.phase !== 'running') stopPolling(key)
    saveRuns()
    settleWaiters(key, run)
  }

  // Runs outlive the worker (a reinstall, a reload): keep them in storage to pick them up again.
  const RUNS_KEY = 'runs'
  let saving: Promise<unknown> = Promise.resolve()
  function saveRuns(): void {
    const entries = [...runs].flatMap(([key, run]) => {
      const workspace = runWorkspaces.get(key)
      return workspace ? [{ path: workspace.path, run, workspace }] : []
    })
    saving = saving.then(() => orca.storage.set(RUNS_KEY, toJson(entries))).catch((e) => orca.log(`save runs: ${(e as Error).message}`))
  }

  /** Brings back the runs of an earlier worker: those still alive resume, the rest get their last phase. */
  async function restoreRuns(): Promise<void> {
    const stored = (await orca.storage.get(RUNS_KEY).catch(() => null)) as { path: string; run: RunState; workspace: WorkspaceInfo }[] | null
    for (const { path, run: saved, workspace } of stored ?? []) {
      // Runs saved before 0.7.2 lack their platform: the worktree's chosen project tells it.
      const project = saved.platform ? undefined : (await readConfig(path)).project
      const run: RunState = project ? { ...saved, platform: platformOf(project) } : saved
      const key = runKey(path, run.platform ?? 'ios')
      if (runs.has(key)) continue
      runWorkspaces.set(key, workspace)
      const statusFile = await statusFileOf(path, run)
      const ongoing = isActive(run.phase) || run.phase === 'running'
      if (ongoing && run.pid && isAlive(run.pid)) {
        runs.set(key, run)
        startPolling(key, workspace, statusFile)
        continue
      }
      if (ongoing) {
        // It ended while no worker watched: its status file says how.
        const raw = (await readFile(statusFile, 'utf8').catch(() => '')).trim()
        const word = raw.split(':')[0] as RunPhase
        const ended = ['failed', 'exited', 'crashed', 'stopped'].includes(word) ? word : 'stopped'
        runs.set(key, { ...run, phase: ended, finishedAt: run.finishedAt ?? Date.now() })
      } else {
        runs.set(key, run)
      }
    }
    saveRuns()
  }

  function stopPolling(key: string): void {
    cancel(pollers.get(key))
    pollers.delete(key)
  }

  /** What the panel shows after a failed build: the errors and the end of the log. */
  async function failureDetails(logPath: string): Promise<Partial<RunState>> {
    const log = await readFile(logPath, 'utf8').catch(() => '')
    if (!log) return {}
    return { errors: extractBuildErrors(log), logTail: logTail(log) }
  }

  async function crashDetails(crashPath: string): Promise<Partial<RunState>> {
    try {
      const { title, summary } = summarizeCrashFile(crashPath, await readFile(crashPath, 'utf8'))
      return { crashPath, crashTitle: title, crashSummary: summary.slice(0, 12_000) }
    } catch (e) {
      orca.log(`crash report ${crashPath}: ${(e as Error).message}`)
      return { crashPath }
    }
  }

  function startPolling(key: string, workspace: WorkspaceInfo, statusFile: string): void {
    stopPolling(key)
    let ticks = 0
    let last = ''
    const timer = every(POLL_MS, async () => {
      ticks++
      const run = runs.get(key)
      if (!run) return stopPolling(key)
      const raw = (await readFile(statusFile, 'utf8').catch(() => '')).trim()
      // A runner killed outside Mobile Launchpad (say SIGKILL) never writes its last phase.
      if (ticks % 3 === 0 && run.pid && !isAlive(run.pid) && raw === last) {
        if (isActive(run.phase) || run.phase === 'running') {
          setRun(key, { ...run, phase: 'stopped', finishedAt: Date.now() })
          await publish()
        }
        return
      }
      if (!raw || raw === last) return
      last = raw
      const [word, ...rest] = raw.split(':')
      const phase = word as RunPhase
      const detail = rest.join(':') || undefined
      const now = Date.now()
      const finished = phase === 'failed' || phase === 'exited' || phase === 'stopped' || phase === 'crashed'
      if (run.phase === 'building' && phase !== 'building' && phase !== 'failed' && run.phaseStartedAt) {
        await orca.storage.set(buildTimeKey(workspace.path, run.platform ?? 'ios'), now - run.phaseStartedAt)
      }
      let extra: Partial<RunState> = {}
      if (phase === 'failed' && run.logPath) extra = await failureDetails(run.logPath)
      if (phase === 'crashed' && detail) extra = await crashDetails(detail)
      setRun(key, {
        ...run,
        phase,
        message: phase === 'crashed' ? undefined : detail,
        phaseStartedAt: now,
        finishedAt: finished ? now : undefined,
        ...extra
      })
      if (phase === 'failed') {
        void notify(`${run.scheme}: ${detail ?? 'failed'}`, workspace.name)
      } else if (phase === 'crashed') {
        void notify(`${run.scheme} crashed: ${extra.crashTitle ?? 'see the crash report'}`, workspace.name)
      } else if (phase === 'running') {
        void notify(`${run.scheme} is running on ${run.destinationName}`, workspace.name)
      }
      await publish()
    })
    pollers.set(key, timer)
  }

  async function notify(body: string, title: string): Promise<void> {
    await orca.host.call('notifications.show', { title: `Mobile Launchpad · ${title}`, body }).catch(() => undefined)
  }

  /** Ends a run (its whole process group) and closes the terminals that follow it. */
  async function endRun(key: string): Promise<void> {
    const run = runs.get(key)
    if (run?.pid) stopProcessGroup(run.pid)
    if (run?.terminalId) {
      await orca.host.call('terminal.close', { terminalId: run.terminalId }).catch(() => undefined)
    }
    if (run?.consoleTerminalId && run.consoleTerminalId !== run.terminalId) {
      await orca.host.call('terminal.close', { terminalId: run.consoleTerminalId }).catch(() => undefined)
    }
  }

  /** A terminal in the run's worktree that follows its output; made again if it was closed. */
  async function showRunTerminal(key: string, appConsole = false): Promise<boolean> {
    const run = runs.get(key)
    const workspace = runWorkspaces.get(key)
    const outputPath = appConsole ? (run && consoleOutputPath(run)) : run?.outPath
    if (!run || !outputPath || !workspace) return false
    const currentTerminalId = appConsole ? run.consoleTerminalId : run.terminalId
    const open = currentTerminalId
      ? await orca.host
          .call('terminal.list', { workspaceId: workspace.id })
          .then((r) => r.terminals.some((t) => t.id === currentTerminalId))
          .catch(() => false)
      : false
    let terminalId = currentTerminalId
    if (!open) {
      terminalId = (
        await orca.host.call('terminal.create', {
          workspaceId: workspace.id,
          title: appConsole ? `Logs · ${run.scheme}` : runTerminalTitle(run.scheme ?? '', run.platform),
          command: await followCommand(outputPath, run.pid ?? 0)
        })
      ).terminalId
      setRun(key, appConsole ? { ...run, consoleTerminalId: terminalId } : { ...run, terminalId })
    }
    return (await orca.host.call('terminal.focus', { terminalId: terminalId! })).focused
  }

  type Overrides = LaunchOptions & { destination?: Device; scheme?: string; configuration?: string; platform?: Platform }

  /** Makes `project` the worktree's project. Another project of the same platform keeps the variant
   *  and destination; switching platform puts the current choices aside and brings back those the
   *  worktree last made for the other one (or its defaults). */
  async function switchProject(path: string, project: ProjectRef): Promise<WorkspaceConfig> {
    const current = await readConfig(path)
    const from = current.project ? platformOf(current.project) : undefined
    if (from === project.platform) return writeConfig(path, { project: project.path, scheme: undefined })
    const kept: PlatformChoice = { project: current.project, scheme: current.scheme, configuration: current.configuration, destination: current.destination }
    const byPlatform = { ...current.byPlatform, ...(from ? { [from]: kept } : {}) }
    const back = byPlatform[project.platform]
    delete byPlatform[project.platform]
    return writeConfig(path, {
      project: project.path,
      // A scheme or module belongs to its project; the variant and device suit any of the platform's.
      scheme: back?.project === project.path ? back.scheme : undefined,
      configuration: back?.configuration ?? DEFAULT_CONFIGURATION[project.platform],
      destination: back?.destination,
      byPlatform
    })
  }

  /** The config a worktree runs with: its saved one, its first project, and the scheme and
   *  destination picked automatically when none is chosen; `overrides` are saved as well. */
  async function runConfig(workspace: WorkspaceInfo, projects: ProjectRef[], overrides: Overrides = {}): Promise<WorkspaceConfig> {
    let config = await readConfig(workspace.path)
    if (overrides.platform) {
      const wanted = projects.find((p) => p.platform === overrides.platform)
      if (!wanted) throw Object.assign(new Error(`No ${overrides.platform === 'ios' ? 'iOS' : 'Android'} project in this worktree`), { code: 'action_failed' })
      if (platformOf(config.project, projects) !== overrides.platform) config = await switchProject(workspace.path, wanted)
    }
    if (!config.project || !projects.some((p) => p.path === config.project)) {
      if (!projects[0]) throw Object.assign(new Error('No iOS or Android project found in this worktree'), { code: 'action_failed' })
      config = await switchProject(workspace.path, projects[0])
    }
    const platform = platformOf(config.project, projects)
    const patch: Partial<WorkspaceConfig> = {}
    if (overrides.scheme) patch.scheme = overrides.scheme
    if (overrides.configuration) patch.configuration = overrides.configuration
    if (overrides.destination) patch.destination = pickDestination(overrides.destination)
    if (Object.keys(patch).length) config = await writeConfig(workspace.path, patch)
    if (!config.scheme) {
      const scheme = defaultTarget(platform, config.project!, await schemesFor(config.project!))
      if (!scheme) {
        throw Object.assign(new Error(platform === 'android' ? 'The Gradle build has no app module' : 'The project has no shared schemes'), { code: 'action_failed' })
      }
      config = await writeConfig(workspace.path, { scheme })
    }
    // A variant or destination from the other platform (or another build) does not apply.
    const configurations = await listConfigurations(platform, config.project!, config.scheme)
    if (!configurations.includes(config.configuration)) {
      config = await writeConfig(workspace.path, { configuration: configurations.includes(DEFAULT_CONFIGURATION[platform]) ? DEFAULT_CONFIGURATION[platform] : configurations[0]! })
    }
    // A destination asked for now is used as is; otherwise the worktree's own one while it is
    // available, then the last device run on, then the first sensible one.
    if (!overrides.destination) {
      const { devices } = await listDevices()
      const saved = config.destination?.platform === platform ? config.destination : undefined
      const device = chooseDestination(platform, devices, workspace.name, saved, await lastDestination(platform))
      if (device) {
        if (device.udid !== saved?.udid || device.name !== saved.name) config = await writeConfig(workspace.path, { destination: pickDestination(device) })
      } else if (!saved) {
        // Nothing listed (the tools may have failed): a saved destination still gets its try.
        throw Object.assign(new Error(platform === 'android' ? 'No Android emulators or phones (create an AVD in Android Studio)' : 'No simulators or devices available'), { code: 'action_failed' })
      }
    }
    return config
  }

  /** Builds and runs a worktree's app: the panel's Build & Run, the status bar and `launchpad run`. */
  async function launch(workspace: WorkspaceInfo, projects: ProjectRef[], overrides: Overrides = {}): Promise<RunState> {
    const config = await runConfig(workspace, projects, overrides)
    const platform = platformOf(config.project, projects)
    const key = runKey(workspace.path, platform)
    await orca.storage.set(lastDestinationKey(config.destination!.platform), toJson(config.destination!))
    // Only this platform's run is replaced: the worktree's other app keeps building or running.
    const previous = runs.get(key)
    if (previous) settleWaiters(key, { ...previous, phase: 'stopped', message: 'A new run replaced it' })
    await endRun(key)
    const statusFile = await fileFor(workspace.path, 'status', platform)
    await stopRunnersOf(statusFile)
    const logFile = await fileFor(workspace.path, 'build', platform)
    const outFile = await fileFor(workspace.path, 'out', platform)
    const consoleFile = await fileFor(workspace.path, 'console', platform)
    await writeFile(consoleFile, '', 'utf8')
    await writeFile(statusFile, 'preparing\n', 'utf8')
    const estimate = await orca.storage.get(buildTimeKey(workspace.path, platform))
    const pid = await startRun(
      {
        platform,
        config: { project: config.project!, scheme: config.scheme!, configuration: config.configuration, destination: config.destination! },
        launchArgs: overrides.launchArgs,
        env: overrides.env,
        extras: overrides.extras,
        statusFile,
        logFile,
        consoleFile,
        worktreePath: workspace.path
      },
      outFile
    )
    // The terminal only follows the output: closing it does not touch the build.
    const { terminalId } = await orca.host.call('terminal.create', {
      workspaceId: workspace.id,
      title: runTerminalTitle(displayTarget(config.scheme!), platform),
      command: await followCommand(outFile, pid)
    })
    const now = Date.now()
    runWorkspaces.set(key, workspace)
    setRun(key, {
      phase: 'preparing',
      startedAt: now,
      phaseStartedAt: now,
      estimatedBuildMs: typeof estimate === 'number' ? estimate : undefined,
      logPath: logFile,
      outPath: outFile,
      consolePath: consoleFile,
      statusPath: statusFile,
      pid,
      terminalId,
      scheme: displayTarget(config.scheme!, projects.find((p) => p.path === config.project)),
      platform,
      destinationName: config.destination!.name
    })
    startPolling(key, workspace, statusFile)
    return runs.get(key)!
  }

  async function runFocused(): Promise<LaunchpadState> {
    const workspace = await ensureFocused()
    await launch(workspace, focusedProjects)
    return publish()
  }

  /** Stops the focused worktree's selected platform, or with `path` that worktree's runs (only
   *  `platform`'s when given). */
  async function stopRun(path?: string, platform?: Platform): Promise<LaunchpadState> {
    let target = path
    let platforms = platform ? [platform] : PLATFORMS
    if (!target) {
      const workspace = await ensureFocused()
      target = workspace.path
      if (!platform) platforms = [await selectedPlatform(target, focusedProjects)]
    }
    for (const p of platforms) {
      const key = runKey(target, p)
      const run = runs.get(key)
      if (run?.pid) stopProcessGroup(run.pid)
      // Keep the terminal: it shows how the run ended.
      if (run && (isActive(run.phase) || run.phase === 'running')) {
        setRun(key, { ...run, phase: 'stopped', finishedAt: Date.now() })
      }
    }
    return publish()
  }

  // Status bar press, palette and shortcut.
  orca.commands.register('launchpad.run', async () => {
    try {
      const s = await runFocused()
      return `Build & Run: ${s.config.scheme} → ${s.config.destination?.name}`
    } catch (e) {
      const message = (e as Error).message
      await notify(message, focused?.name ?? 'Mobile Launchpad')
      return message
    }
  })
  orca.commands.register('launchpad.stop', async () => {
    await stopRun()
    return 'Stopped'
  })

  orca.events.on('workspace.changed', ({ context }) => focus(context))

  orca.panels.handle('state.get', async () => {
    if (!focused) await focus(await orca.host.call('workspace.readContext'))
    return state()
  })

  orca.panels.handle('schemes.list', async ({ refresh }) => {
    const s = await state()
    if (!s.config.project) return { schemes: [], appSchemes: [], configurations: [] }
    const platform = platformOf(s.config.project, s.projects)
    try {
      const targets = await schemesFor(s.config.project, refresh)
      const target = s.config.scheme ?? defaultTarget(platform, s.config.project, targets)
      return { ...targets, configurations: await listConfigurations(platform, s.config.project, target) }
    } catch (e) {
      return { schemes: [], appSchemes: [], configurations: [], error: (e as Error).message }
    }
  })

  orca.panels.handle('devices.list', () => listDevices())

  orca.panels.handle('config.update', async (patch) => {
    const workspace = await ensureFocused()
    // `null` clears a field; a new project invalidates the scheme picked for the old one.
    const cleared = Object.fromEntries(
      Object.entries(patch).map(([k, v]) => [k, v === null ? undefined : v])
    ) as Partial<WorkspaceConfig>
    if (cleared.project !== undefined && !('scheme' in patch)) {
      const project = focusedProjects.find((p) => p.path === cleared.project)
      if (project) {
        await switchProject(workspace.path, project)
        delete cleared.project
      } else {
        cleared.scheme = undefined
      }
    }
    await writeConfig(workspace.path, cleared)
    return publish()
  })

  orca.panels.handle('log.open', async ({ kind }) => {
    const workspace = await ensureFocused()
    const run = runs.get(runKey(workspace.path, await selectedPlatform(workspace.path, focusedProjects)))
    const path = kind === 'crash' ? run?.crashPath : run?.logPath
    if (!path) return { opened: false }
    // Console reads both build logs and .ips crash reports.
    await exec('open', ['-a', 'Console', path]).catch(() => exec('open', [path]))
    return { opened: true }
  })

  orca.panels.handle('device.show', async () => {
    const workspace = await ensureFocused()
    const { destination } = await readConfig(workspace.path)
    if (!destination) throw Object.assign(new Error('Choose a simulator or emulator first'), { code: 'action_failed' })
    await showDevice(destination, workspace.path).catch((e: Error) => {
      throw Object.assign(e, { code: 'action_failed' })
    })
    return { shown: true }
  })

  orca.panels.handle('run', () => runFocused())
  orca.panels.handle('stop', ({ path, platform }) => stopRun(path, platform))

  orca.panels.handle('worktree.show', async ({ path, platform, terminal, console: appConsole }) => {
    // The platform asked for, else the worktree's latest run.
    const candidates = (Object.entries(runsAt(path)) as [Platform, RunState][])
      .filter(([p]) => !platform || p === platform)
      .sort(([, a], [, b]) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    const key = candidates[0] ? runKey(path, candidates[0][0]) : undefined
    const workspace = key ? runWorkspaces.get(key) : undefined
    if (!key || !workspace || !canNavigate()) return { shown: false }
    if (terminal || appConsole) return { shown: await showRunTerminal(key, appConsole) }
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    return { shown: true }
  })

  // ── The `launchpad` command ─────────────────────────────────────────────────────────────────
  // Requests arrive as files in a private folder; see src/cli.ts.

  const waiters = new Map<string, string[]>() // run key → requests waiting for the run's outcome
  const ENDINGS: RunPhase[] = ['running', 'exited', 'failed', 'crashed', 'stopped']
  const inboxDir = async () => join(await workDir(), 'requests')

  /** Writes a file of shell assignments the command sources; renamed into place whole. */
  async function answer(file: string, values: Record<string, string | number | undefined>): Promise<void> {
    const dir = await inboxDir()
    const body = Object.entries(values)
      .map(([key, value]) => `${key}=${shellQuote(String(value ?? ''))}`)
      .join('\n')
    await writeFile(join(dir, `.${file}`), `${body}\n`, { mode: 0o600 })
    await rename(join(dir, `.${file}`), join(dir, file))
  }

  function settleWaiters(key: string, run: RunState): void {
    const ids = waiters.get(key)
    if (!ids?.length || !ENDINGS.includes(run.phase)) return
    waiters.delete(key)
    for (const id of ids) {
      void answer(`done-${id}.sh`, {
        PHASE: run.phase,
        MESSAGE: run.message,
        ERRORS: (run.errors ?? []).join('\n'),
        CRASH_TITLE: run.crashTitle,
        CRASH_PATH: run.crashPath,
        LOG_FILE: run.logPath
      }).catch((e) => orca.log(`launchpad answer: ${(e as Error).message}`))
    }
  }

  /** The Orca worktree that holds `cwd`: the deepest one, so a nested worktree wins. */
  async function worktreeAt(cwd: string): Promise<WorkspaceInfo> {
    const real = await realpath(cwd).catch(() => cwd)
    const { workspaces } = await orca.host.call('workspace.list')
    let best: { id: string; name: string; branch?: string | null; path: string } | undefined
    for (const w of workspaces) {
      for (const p of [w.path, await realpath(w.path).catch(() => w.path)]) {
        if ((real === p || real.startsWith(`${p}/`)) && (!best || p.length > best.path.length)) best = { ...w, path: w.path }
      }
    }
    if (!best) throw new Error(`${cwd} is not inside an Orca worktree`)
    return { id: best.id, name: best.name, branch: best.branch ?? '', path: best.path }
  }

  /** The device `--device NAME` / `--simulator NAME` means. */
  function destinationFor(all: Device[], platform: Platform, workspace: WorkspaceInfo, request: CliRequest): Device | undefined {
    const devices = all.filter((d) => d.platform === platform)
    const phone = platform === 'ios' ? 'iPhone' : 'Android phone'
    if (request.device !== undefined) {
      const query = request.device.toLowerCase()
      const phones = devices.filter((d) => d.kind === 'device' && d.name.toLowerCase().includes(query))
      const pick = phones.find((d) => d.state === 'connected') ?? phones[0]
      if (!pick) {
        const names = devices.filter((d) => d.kind === 'device').map((d) => d.name)
        throw new Error(`No ${phone} matches "${request.device}"${names.length ? ` (known: ${names.join(', ')})` : ''}`)
      }
      if (pick.state !== 'connected') throw new Error(`${pick.name} is not connected (plug it in, or join its Wi-Fi)`)
      return pick
    }
    if (request.simulator !== undefined) {
      const query = request.simulator.toLowerCase()
      const sims = devices.filter((d) => d.kind === 'simulator' && d.name.toLowerCase().includes(query))
      const pick = query ? sims.find((d) => d.state === 'booted') ?? sims[0] : defaultDestination(platform, sims, workspace.name)
      if (!pick) throw new Error(`No ${platform === 'ios' ? 'simulator' : 'emulator'} matches "${request.simulator}"`)
      return pick
    }
    return undefined
  }

  const PHASE_WORDS: Record<RunPhase, string> = {
    idle: 'no run yet',
    preparing: 'preparing',
    building: 'building',
    installing: 'installing',
    launching: 'launching',
    running: 'running',
    exited: 'the app exited',
    stopped: 'stopped',
    failed: 'failed',
    crashed: 'crashed'
  }

  async function handleRequest(id: string, request: CliRequest): Promise<void> {
    try {
      if (request.cmd === 'devices') {
        const { devices, error } = await listDevices()
        const kindOf = (d: Device) => (d.platform === 'ios' ? (d.kind === 'device' ? 'iPhone' : 'simulator') : d.kind === 'device' ? 'Android' : 'emulator')
        const osOf = (d: Device) => (d.platform === 'ios' ? `iOS ${d.os}` : /^API /.test(d.os) || !d.os ? d.os || 'Android' : `Android ${d.os}`)
        const rows = devices.map((d) => {
          const where =
            d.kind === 'device'
              ? d.state === 'connected' ? `${osOf(d)} · ${d.transport === 'cable' ? 'cable' : 'Wi-Fi'}` : `not connected${d.platform === 'android' && d.os ? ` (${d.os})` : ''}`
              : `${osOf(d)}${d.state === 'booted' ? ' · running' : ''}`
          return `${kindOf(d).padEnd(9)}  ${d.name} · ${where}`
        })
        await answer(`res-${id}.sh`, { OK: 1, DEVICES: rows.join('\n') || error || 'No simulators or devices' })
        return
      }
      const workspace = await worktreeAt(request.cwd ?? '/')
      const here = runsAt(workspace.path)
      if (request.cmd === 'status') {
        // The platform asked for; else every platform that ran here, or the selected one.
        const asked: Platform[] = request.platform
          ? [request.platform]
          : (Object.keys(here) as Platform[]).length ? (Object.keys(here) as Platform[]) : [await selectedPlatform(workspace.path)]
        const both = asked.length > 1
        const lines = asked.map((p) => {
          const run = here[p] ?? { phase: 'idle' as const }
          const detail =
            run.phase === 'failed' ? [run.message, ...(run.errors ?? [])].filter(Boolean).join('\n')
            : run.phase === 'crashed' ? run.crashTitle
            : run.scheme ? `${run.scheme} → ${run.destinationName}` : ''
          return { label: `${both ? `${p === 'ios' ? 'iOS' : 'Android'} ` : ''}${PHASE_WORDS[run.phase]}`, detail }
        })
        await answer(`res-${id}.sh`, {
          OK: 1,
          WORKSPACE: workspace.name,
          PHASE_LABEL: lines.map((l) => l.label).join(' · '),
          DETAIL: lines.map((l) => l.detail).filter(Boolean).join('\n')
        })
        return
      }
      if (request.cmd === 'stop') {
        const live = (Object.entries(here) as [Platform, RunState][]).filter(
          ([p, run]) => (!request.platform || p === request.platform) && (isActive(run.phase) || run.phase === 'running')
        )
        await stopRun(workspace.path, request.platform)
        await answer(`res-${id}.sh`, {
          OK: 1,
          MESSAGE: live.length ? `Stopped ${live.map(([, run]) => run.scheme).join(' and ')} in ${workspace.name}` : `Nothing runs in ${workspace.name}`
        })
        return
      }
      const projects = workspace.path === focused?.path ? focusedProjects : await findProjects(workspace.path)
      const saved = await readConfig(workspace.path)
      const platform: Platform =
        request.platform ?? (saved.project && projects.some((p) => p.path === saved.project) ? platformOf(saved.project, projects) : projects[0]?.platform ?? 'ios')
      const wantsDevice = request.device !== undefined || request.simulator !== undefined
      const destination = wantsDevice ? destinationFor((await listDevices()).devices, platform, workspace, request) : undefined
      const { scheme, configuration, launchArgs, env, extras } = request
      const run = await launch(workspace, projects, { destination, scheme, configuration, platform, launchArgs, env, extras })
      const key = runKey(workspace.path, run.platform ?? platform)
      waiters.set(key, [...(waiters.get(key) ?? []), id])
      const config = await readConfig(workspace.path)
      await publish()
      await answer(`res-${id}.sh`, {
        OK: 1,
        WARNING: launchWarning(run.platform ?? platform, request),
        WORKSPACE: workspace.name,
        SCHEME: run.scheme,
        CONFIGURATION: config.configuration,
        DESTINATION: run.destinationName,
        STATUS_FILE: run.statusPath,
        OUT_FILE: run.outPath,
        LOG_FILE: run.logPath
      })
    } catch (e) {
      await answer(`res-${id}.sh`, { OK: 0, ERROR: (e as Error).message })
    }
  }

  /** Writes the command, then looks for requests every second and marks itself alive. */
  async function startInbox(): Promise<void> {
    const dir = await inboxDir()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    const cli = join(await workDir(), 'launchpad')
    await writeFile(cli, `#!/bin/bash\n# launchpad: written by the Mobile Launchpad Orca plugin each time it starts.\nREQ_DIR=${shellQuote(dir)}\n${CLI_SCRIPT}`, 'utf8')
    await chmod(cli, 0o755)
    const alive = join(dir, '.alive')
    let busy = false
    every(POLL_MS, async () => {
      if (busy) return
      busy = true
      try {
        const now = new Date()
        await utimes(alive, now, now).catch(() => writeFile(alive, ''))
        for (const name of await readdir(dir)) {
          const match = /^req-([\w-]+)\.txt$/.exec(name)
          if (!match) continue
          const file = join(dir, name)
          const text = await readFile(file, 'utf8').catch(() => '')
          await rm(file, { force: true })
          const request = parseRequest(text)
          if (request) void handleRequest(match[1]!, request)
          else await answer(`res-${match[1]}.sh`, { OK: 0, ERROR: 'Unreadable request' })
        }
      } catch (e) {
        orca.log(`launchpad inbox: ${(e as Error).message}`)
      } finally {
        busy = false
      }
    })
  }

  void restoreRuns()
    .then(() => publish())
    .catch((e) => orca.log(`restore runs: ${(e as Error).message}`))
  void startInbox().catch((e) => orca.log(`launchpad inbox: ${(e as Error).message}`))

  orca.panels.handle('simulator.createForWorktree', async ({ baseUdid }) => {
    const workspace = await ensureFocused()
    const name = worktreeSimulatorName(workspace.name)
    const { devices } = await listDevices()
    let device = devices.find((d) => d.kind === 'simulator' && d.name === name)
    if (!device) {
      const base = devices.find((d) => d.udid === baseUdid)
      if (!base) throw Object.assign(new Error('Base simulator not found'), { code: 'invalid_params' })
      const udid = await createSimulator(name, base)
      device = { ...base, udid, name, state: 'shutdown' }
    }
    await writeConfig(workspace.path, { destination: pickDestination(device) })
    return { state: await publish(), device }
  })
}

/** What a run is called: the scheme, or for Android the app's name (`:app` → Brewlog). */
function displayTarget(target: string, project?: ProjectRef): string {
  if (!target.startsWith(':')) return target
  return target === ':app' && project?.name ? project.name : target.slice(1)
}

/** The run terminal's tab: the scheme, and the platform so iOS and Android runs tell apart. */
function runTerminalTitle(scheme: string, platform?: Platform): string {
  return `▶ ${scheme}${platform ? ` · ${platform === 'ios' ? 'iOS' : 'Android'}` : ''}`
}

/** Answers and posts must be plain JSON: drops keys whose value is `undefined`. */
function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function pickDestination(device: Device) {
  return { platform: device.platform, kind: device.kind, udid: device.udid, name: device.name }
}
