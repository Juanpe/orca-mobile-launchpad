// The iOS adapter: finding Xcode projects, listing destinations, and the script a run executes.
// An Android adapter would offer the same functions over Gradle and adb.
import { readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { exec } from '../exec'
import { spawnRunner, workDir, writeScript } from './runner'
import type { Destination, Device, LaunchOptions, ProjectRef } from '../types'
import { parseDevicectlDevices, parseSchemes, parseSimctlDevices, schemeBuildsApp } from './ios-parse'

/** Where a repository keeps its iOS app: the root, or a conventional mobile folder. Only these
 *  are searched, so a folder that merely contains other repositories (say "Side Projects") does
 *  not count as an iOS project. */
// Case matters on case-sensitive volumes only; findProjects drops the duplicates elsewhere.
const IOS_DIRS = [
  '',
  'ios',
  'iOS',
  'iosApp',
  'iOSApp',
  'apple',
  'app',
  'App',
  'mobile/ios',
  'apps/ios',
  'app/ios',
  'client/ios'
]

/** Xcode workspaces and projects in the worktree root or a conventional iOS folder. A workspace
 *  beside a project (CocoaPods, Tuist) comes first, since that is the one to build. */
export async function findProjects(root: string): Promise<ProjectRef[]> {
  const found: ProjectRef[] = []
  const seen = new Set<string>()
  for (const sub of IOS_DIRS) {
    const dir = sub ? join(root, sub) : root
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = entry.name
      if (!entry.isDirectory() || !(name.endsWith('.xcworkspace') || name.endsWith('.xcodeproj'))) continue
      const path = join(dir, name)
      if (seen.has(path.toLowerCase())) continue // ios/ and iOS/ on a case-insensitive disk
      seen.add(path.toLowerCase())
      found.push({
        platform: 'ios',
        kind: name.endsWith('.xcworkspace') ? 'workspace' : 'project',
        path,
        label: relative(root, path)
      })
    }
  }
  const depthOf = (p: ProjectRef) => p.label.split('/').length
  return found.sort(
    (a, b) =>
      depthOf(a) - depthOf(b) ||
      Number(b.kind === 'workspace') - Number(a.kind === 'workspace') ||
      a.label.localeCompare(b.label)
  )
}

export function containerFlag(projectPath: string): '-workspace' | '-project' {
  return projectPath.endsWith('.xcworkspace') ? '-workspace' : '-project'
}

export async function listSchemes(projectPath: string): Promise<string[]> {
  const { stdout } = await exec(
    'xcrun',
    ['xcodebuild', '-list', '-json', containerFlag(projectPath), projectPath],
    { timeoutMs: 90_000 }
  )
  return parseSchemes(stdout)
}

/** Schemes whose `.xcscheme` builds an `.app`: the ones worth running. Looks in the workspace,
 *  the projects it references (or sits beside) and each project's shared and user schemes.
 *  Swift package schemes Xcode generates have no file, so they never count. */
export async function listAppSchemes(projectPath: string): Promise<string[]> {
  const projects = new Set<string>()
  const containers = [projectPath]
  if (projectPath.endsWith('.xcworkspace')) {
    const data = await readFile(join(projectPath, 'contents.xcworkspacedata'), 'utf8').catch(() => '')
    for (const [, location] of data.matchAll(/location\s*=\s*"(?:group|container):([^"]+\.xcodeproj)"/g)) {
      projects.add(join(dirname(projectPath), location!))
    }
  } else {
    projects.add(projectPath)
  }
  containers.push(...projects)
  const schemeDirs: string[] = []
  for (const container of containers) {
    schemeDirs.push(join(container, 'xcshareddata', 'xcschemes'))
    const users = await readdir(join(container, 'xcuserdata')).catch(() => [] as string[])
    for (const user of users) schemeDirs.push(join(container, 'xcuserdata', user, 'xcschemes'))
  }
  const apps = new Set<string>()
  for (const dir of schemeDirs) {
    const files = await readdir(dir).catch(() => [] as string[])
    for (const file of files.filter((f) => f.endsWith('.xcscheme'))) {
      const xml = await readFile(join(dir, file), 'utf8').catch(() => '')
      if (schemeBuildsApp(xml)) apps.add(file.replace(/\.xcscheme$/, ''))
    }
  }
  return [...apps].sort()
}

export async function listDevices(): Promise<{ devices: Device[]; error?: string }> {
  const errors: string[] = []
  const simulators = exec('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
    timeoutMs: 30_000
  })
    .then((r) => parseSimctlDevices(r.stdout))
    .catch((e: Error) => {
      errors.push(e.message)
      return [] as Device[]
    })
  const physical = (async () => {
    const dir = await workDir()
    const file = join(dir, `devicectl-${process.pid}.json`)
    try {
      await exec('xcrun', ['devicectl', 'list', 'devices', '--json-output', file, '-q'], {
        timeoutMs: 30_000
      })
      return parseDevicectlDevices(await readFile(file, 'utf8'))
    } catch (e) {
      errors.push((e as Error).message)
      return [] as Device[]
    } finally {
      await rm(file, { force: true })
    }
  })()
  const [sims, devices] = await Promise.all([simulators, physical])
  const all = [...devices, ...sims]
  // Plain JSON for the panel bridge: no `undefined` values.
  return errors.length ? { devices: all, error: errors.join('\n') } : { devices: all }
}

/** Creates a simulator with `base`'s model and OS; answers its UDID. */
export async function createSimulator(name: string, base: Device): Promise<string> {
  if (!base.deviceTypeId || !base.runtimeId) throw new Error(`${base.name} is not a simulator`)
  const { stdout } = await exec('xcrun', ['simctl', 'create', name, base.deviceTypeId, base.runtimeId])
  return stdout.trim()
}

export type RunRequest = Pick<LaunchOptions, 'launchArgs' | 'env'> & {
  projectPath: string
  scheme: string
  configuration: string
  destination: Destination
  statusFile: string
  /** The build's full output; also gets the runner's own step lines. */
  logFile: string
  /** The app's console only: stdout/stderr and, on a simulator, its os_log messages. */
  consoleFile: string
  /** The worktree whose emulator pane shows the simulator. */
  worktreePath: string
  openSimulatorApp: boolean
}

/**
 * Starts the runner as its own process group, apart from any terminal: opening, closing or
 * interrupting a terminal never stops a build. Its output goes to `outFile`, which an Orca
 * terminal follows (`followCommand`). Answers the group's pid for `stopProcessGroup`.
 */
export async function startRun(request: RunRequest, outFile: string): Promise<number> {
  const script = await writeScript('ios-run.sh', RUN_SCRIPT)
  const args = [
    request.statusFile,
    request.destination.kind,
    request.destination.udid,
    containerFlag(request.projectPath),
    request.projectPath,
    request.scheme,
    request.configuration,
    request.openSimulatorApp ? '1' : '0',
    request.logFile,
    request.consoleFile,
    request.worktreePath,
    String(request.env?.length ?? 0),
    ...(request.env ?? []).map(([key, value]) => `${key}=${value}`),
    ...(request.launchArgs ?? [])
  ]
  return spawnRunner(script, args, dirname(request.projectPath), outFile)
}

export const IOS_LAUNCH = String.raw`
# Called inside console's pipeline so only the launch sees these variables.
launch_app() {
  local count="$1" prefix=SIMCTL_CHILD_
  shift
  if [ "$KIND" = device ]; then
    prefix=DEVICECTL_CHILD_
    # Mirror os_log/Logger messages to stderr unless the caller overrides the default.
    export DEVICECTL_CHILD_OS_ACTIVITY_DT_MODE=YES
  fi
  while [ "$count" -gt 0 ]; do
    export "$prefix$1"
    shift
    ((count--))
  done
  if [ "$KIND" = simulator ]; then
    xcrun simctl launch --console --terminate-running-process "$UDID" "$BUNDLE_ID" "$@"
  else
    xcrun devicectl device process launch --device "$UDID" --terminate-existing --console "$BUNDLE_ID" -- "$@"
  fi
}
`

/**
 * The runner. It writes its phase to the status file (one word, `failed:<reason>` or
 * `crashed:<report path>`), which the worker polls to drive the status bar and the panel, keeps
 * the build's output in the log file, and prints the build and the app's console to the terminal.
 * SIGTERM to its process group (Stop) ends the app and marks the run `stopped`.
 */
export const RUN_SCRIPT = String.raw`#!/bin/bash
# Mobile Launchpad iOS runner. Written by the Mobile Launchpad Orca plugin; rewritten on every run.
set -o pipefail
STATUS="$1"; KIND="$2"; UDID="$3"; CONTAINER_FLAG="$4"; CONTAINER="$5"
SCHEME="$6"; CONFIG="$7"; OPEN_SIM="$8"; LOG="$9"
shift 9
CONSOLE_LOG="$1"; [ -n "$CONSOLE_LOG" ] || CONSOLE_LOG=/dev/null
WORKTREE="$2"
shift 2 # Remaining arguments: environment count, KEY=VALUE pairs, then the app's argv.
: > "$LOG"

# Shows the simulator in the run's worktree's emulator pane: without --worktree Orca would put it in
# whichever worktree is active, as the runner is not in an Orca terminal.
attach_pane() {
  if [ -n "$WORKTREE" ]; then orca emulator attach "$1" --worktree "path:$WORKTREE" --json > /dev/null 2>&1
  else orca emulator attach "$1" --json > /dev/null 2>&1; fi
}
status() { printf '%s\n' "$*" > "$STATUS"; }
step() { printf '\n\033[1;36m▸ %s\033[0m\n' "$*"; printf '▸ %s\n' "$*" >> "$LOG"; }
fail() { printf '✗ %s\n' "$*" >> "$LOG"; status "failed:$*"; printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; exit 1; }
LAUNCH_OUT="$LOG.launch"
# Runs the app's console, keeping a copy of its output to tell a failed launch from an app that ended.
console() {
  : > "$LAUNCH_OUT"
  (set -o pipefail; "$@" 2>&1 | tee "$LAUNCH_OUT" | tee -a "$CONSOLE_LOG")
}

${IOS_LAUNCH}

trap 'status stopped; printf "\n\033[33m■ Stopped\033[0m\n"; exit 130' INT TERM

SIGNING=""
[ "$KIND" = device ] && SIGNING="-allowProvisioningUpdates"
# $SIGNING is unquoted on purpose: empty for simulators, one flag for devices.
xcb() { xcrun xcodebuild "$CONTAINER_FLAG" "$CONTAINER" -scheme "$SCHEME" -configuration "$CONFIG" -destination "id=$UDID" $SIGNING "$@"; }

if [ "$KIND" = simulator ]; then
  status preparing
  step "Booting simulator"
  xcrun simctl bootstatus "$UDID" -b > /dev/null || fail "Could not boot the simulator"
  if [ "$OPEN_SIM" = 1 ]; then
    # Orca's emulator pane, in the run's worktree (else Orca picks the active one); else Simulator.app.
    if command -v orca > /dev/null && attach_pane "$UDID"; then
      printf "  Simulator shown in Orca's emulator pane\n"
    else
      open -g -b com.apple.iphonesimulator --args -CurrentDeviceUDID "$UDID" 2> /dev/null || true
    fi
  fi
fi

status building
step "Building $SCHEME ($CONFIG)"
# The log gets xcodebuild's raw output; the terminal gets it through xcbeautify when it runs.
# A version-manager shim (mise, asdf) can exist without a working xcbeautify: run it to be sure.
if xcbeautify --version > /dev/null 2>&1; then
  xcb build 2>&1 | tee -a "$LOG" | xcbeautify --disable-logging || fail "Build failed"
else
  xcb -quiet build 2>&1 | tee -a "$LOG" || fail "Build failed"
fi

PRODUCTS=$(xcb -showBuildSettings 2> /dev/null | awk -F ' = ' '/^ *TARGET_BUILD_DIR = /{print $2; exit}')
[ -d "$PRODUCTS" ] || fail "Scheme $SCHEME builds no app (is it a library or package scheme?). Pick an app scheme under Build."
APP="$PRODUCTS/$SCHEME.app"
[ -d "$APP" ] || APP=$(ls -td "$PRODUCTS"/*.app 2> /dev/null | head -1)
[ -d "$APP" ] || fail "Scheme $SCHEME builds no .app in $PRODUCTS. Pick an app scheme under Build."
BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist" 2> /dev/null)
EXECUTABLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Info.plist" 2> /dev/null)
[ -n "$BUNDLE_ID" ] || fail "Could not read the bundle id of $APP"

status installing
step "Installing $(basename "$APP") ($BUNDLE_ID)"
MARK="$LOG.launched"
if [ "$KIND" = simulator ]; then
  xcrun simctl install "$UDID" "$APP" || fail "Could not install on the simulator"
  status launching
  step "Launching (Stop in Mobile Launchpad ends the app)"
  touch "$MARK"
  status running
  : > "$CONSOLE_LOG"
  # simctl --console captures stdout/stderr; the unified log stream captures os_log messages.
  xcrun simctl spawn "$UDID" log stream --style compact --level debug \
    --predicate "process == \"$EXECUTABLE\"" >> "$CONSOLE_LOG" 2>&1 &
  LOG_STREAM_PID=$!
  LAUNCH_STATUS=0
  console launch_app "$@" || LAUNCH_STATUS=$?
  kill "$LOG_STREAM_PID" 2> /dev/null || true
  wait "$LOG_STREAM_PID" 2> /dev/null || true
  if [ "$LAUNCH_STATUS" -ne 0 ] && ! grep -q "$BUNDLE_ID: [0-9]" "$LAUNCH_OUT"; then
    fail "Could not launch the app"
  fi
else
  xcrun devicectl device install app --device "$UDID" "$APP" || fail "Could not install on the device"
  status launching
  step "Launching (Stop in Mobile Launchpad ends the app)"
  touch "$MARK"
  status running
  : > "$CONSOLE_LOG"
  # The console ends with an error too when the app is closed on the iPhone or another worktree
  # launches it: it only failed to launch if devicectl never said it launched it.
  console launch_app "$@" \
    || grep -q "Launched application" "$LAUNCH_OUT" || fail "Could not launch the app (is the iPhone locked?)"
fi

# The app's console ended: a crash on the simulator leaves a report on this Mac.
sleep 1
CRASH=$(find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 1 -name "$EXECUTABLE-*.ips" -newer "$MARK" 2> /dev/null | sort | tail -1)
if [ -n "$CRASH" ]; then
  status "crashed:$CRASH"
  printf '\n\033[1;31m💥 %s crashed\033[0m  %s\n' "$EXECUTABLE" "$CRASH"
  exit 1
fi
status exited
printf '\n\033[2m● The app exited\033[0m\n'
`
