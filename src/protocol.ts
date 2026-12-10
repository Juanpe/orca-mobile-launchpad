// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Device, LaunchpadState, Platform, WorkspaceConfig } from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel draws for the focused workspace. */
    'state.get': { output: LaunchpadState }
    /** Schemes of the selected project (cached unless `refresh`). */
    'schemes.list': {
      input: { refresh?: boolean }
      output: { schemes: string[]; appSchemes: string[]; configurations?: string[]; error?: string }
    }
    /** Simulators and physical devices for the selected project's platform. */
    'devices.list': { output: { devices: Device[]; error?: string } }
    /** Merges into the focused workspace's config and answers the new state. */
    'config.update': { input: Partial<WorkspaceConfig>; output: LaunchpadState }
    /** Build & run the focused workspace with its config. */
    run: { output: LaunchpadState }
    /** Stop a run: the focused worktree's selected platform by default; with `path`, that worktree's
     *  runs (only `platform`'s when given). */
    stop: { input: { path?: string; platform?: Platform }; output: LaunchpadState }
    /** Shows the worktree at `path` in Orca, or a run's terminal (`platform`'s, else its latest run). */
    'worktree.show': { input: { path: string; platform?: Platform; terminal?: boolean; console?: boolean }; output: { shown: boolean } }
    /** Shows the focused worktree's simulator or emulator in Orca's emulator pane. */
    'device.show': { output: { shown: boolean } }
    /** Opens the last run's build log or crash report in Console. */
    'log.open': { input: { kind: 'build' | 'crash' }; output: { opened: boolean } }
    /** Create (or reuse) the "<worktree> iPhone" simulator from `baseUdid`'s model and OS, and
     *  select it. */
    'simulator.createForWorktree': {
      input: { baseUdid: string }
      output: { state: LaunchpadState; device: Device }
    }
  }
  interface PluginPanelEvents {
    /** Posted after the focused workspace, its config or its run changes. */
    'state.changed': LaunchpadState
  }
}
