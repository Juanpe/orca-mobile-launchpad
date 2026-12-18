// Shapes shared by the worker, the panel and the platform adapters. Plain JSON only: they cross
// the panel <-> worker bridge and live in orca.storage.

/** Platforms Launchpad knows how to build. */
export type Platform = 'ios' | 'android'

/** `simulator` is an iOS simulator or an Android emulator. */
export type DestinationKind = 'simulator' | 'device'

/** What a workspace remembers as "run here". */
export type Destination = {
  platform: Platform
  kind: DestinationKind
  /** iOS: the UDID. Android: the AVD name for an emulator, the adb serial for a device. */
  udid: string
  name: string
}

export type Device = Destination & {
  /** `booted`/`shutdown` for simulators, `connected`/`unavailable` for physical devices. */
  state: 'booted' | 'shutdown' | 'connected' | 'unavailable'
  /** Physical devices only. */
  transport?: 'wifi' | 'cable'
  /** Human-readable hardware model when reported (e.g. `iPhone 18 Pro`, `iPad Air 11-inch`). */
  model?: string
  /** Actionable reason why a physical device cannot be run on yet (e.g. `Enable Developer Mode`). */
  unavailableReason?: string
  os: string
  /** Simulators only: what `simctl create` needs to make a sibling. */
  deviceTypeId?: string
  runtimeId?: string
}

/** An Xcode workspace or project, or a Gradle build, found in the worktree. `path` is absolute:
 *  the .xcworkspace/.xcodeproj, or the folder with settings.gradle(.kts). */
export type ProjectRef = {
  platform: Platform
  kind: 'workspace' | 'project' | 'gradle'
  path: string
  /** Path relative to the worktree, for display. */
  label: string
  /** Gradle's rootProject.name, the app's name on Android. */
  name?: string
}

/** Only for the current launch. Never part of WorkspaceConfig or a stored run. */
export type LaunchOptions = {
  launchArgs?: string[]
  env?: [string, string][]
  extras?: [string, string][]
}

export type WorkspaceConfig = {
  project?: string
  /** iOS: the Xcode scheme. Android: the app module, such as `:app`. */
  scheme?: string
  /** iOS: Debug or Release. Android: the build variant, such as `debug`. */
  configuration: string
  destination?: Destination
  /** The other platform's choices, kept while its tab is not selected so switching back restores them. */
  byPlatform?: Partial<Record<Platform, PlatformChoice>>
}

/** What a worktree chose for one platform. */
export type PlatformChoice = Pick<WorkspaceConfig, 'project' | 'scheme' | 'configuration' | 'destination'>

export type RunPhase =
  | 'idle'
  | 'preparing'
  | 'building'
  | 'installing'
  | 'launching'
  | 'running'
  | 'exited'
  | 'stopped'
  | 'failed'
  | 'crashed'

export type RunState = {
  phase: RunPhase
  message?: string
  startedAt?: number
  /** When the current phase began: drives the panel's progress animation. */
  phaseStartedAt?: number
  finishedAt?: number
  /** The previous successful build of this worktree took this long; null while unknown. */
  estimatedBuildMs?: number
  /** Full build log on disk, and what the panel shows of it after a failure. */
  logPath?: string
  errors?: string[]
  logTail?: string
  /** Crash report on disk, and its summary, when the app crashed after launching. */
  crashPath?: string
  crashTitle?: string
  crashSummary?: string
  /** The Orca terminal that follows the run's output; closing it does not stop the run. */
  terminalId?: string
  /** A separate Orca terminal that follows only the app's console output. */
  consoleTerminalId?: string
  /** The runner's process group, the file it writes its phase to, and the file its output goes to. */
  pid?: number
  statusPath?: string
  outPath?: string
  consolePath?: string
  destinationName?: string
  scheme?: string
  /** Which app ran: older saved runs lack it. */
  platform?: Platform
}

/** Runs of the focused worktree by platform: iOS and Android can run side by side. */
export type PlatformRuns = Partial<Record<Platform, RunState>>

export type WorkspaceInfo = {
  /** The id Orca's terminal and workspace calls take. */
  id: string
  name: string
  branch: string
  path: string
}

/** A run in a worktree other than the focused one. */
export type OtherRun = { workspace: WorkspaceInfo; run: RunState }

export type LaunchpadState = {
  workspace: WorkspaceInfo | null
  projects: ProjectRef[]
  config: WorkspaceConfig
  /** The run of the selected platform (the project chosen in `config`). */
  run: RunState
  /** Every platform's run in this worktree, the selected one included. */
  platformRuns: PlatformRuns
  /** Runs in other worktrees that are in progress, running, or ended badly a moment ago. */
  otherRuns: OtherRun[]
  /** Whether Orca lets the plugin switch worktrees and focus terminals (`workspace:write`). */
  canNavigate: boolean
}

export const ACTIVE_PHASES: readonly RunPhase[] = [
  'preparing',
  'building',
  'installing',
  'launching'
]

export function isActive(phase: RunPhase): boolean {
  return ACTIVE_PHASES.includes(phase)
}

/** The simulator name Launchpad gives a worktree, matching "<worktree> iPhone". */
export function worktreeSimulatorName(workspaceName: string): string {
  return `${workspaceName} iPhone`
}
