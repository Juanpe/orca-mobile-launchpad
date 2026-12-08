import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { RUN_SCRIPT } from './ios'

test('iOS RUN_SCRIPT is valid bash and opens the simulator only after simctl install', () => {
  execFileSync('/bin/bash', ['-n'], { input: RUN_SCRIPT })
  const installIdx = RUN_SCRIPT.indexOf('xcrun simctl install')
  const attachIdx = RUN_SCRIPT.indexOf('emulator attach')
  assert.ok(installIdx > 0 && attachIdx > installIdx)
})

test('iOS RUN_SCRIPT surfaces simctl bootstatus failure details in status and build log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'launchpad-bootfail-'))
  try {
    const fakeBin = join(dir, 'bin')
    const scriptPath = join(dir, 'ios-run.sh')
    const statusFile = join(dir, 'status.txt')
    const logFile = join(dir, 'build.log')
    await writeFile(scriptPath, RUN_SCRIPT, 'utf8')
    await chmod(scriptPath, 0o755)
    await writeFile(join(dir, 'fake-xcrun'), `#!/bin/bash\necho "Unable to boot device in current state: Shutting Down" >&2\nexit 1\n`, 'utf8')
    await chmod(join(dir, 'fake-xcrun'), 0o755)
    execFileSync('/bin/mkdir', ['-p', fakeBin])
    execFileSync('/bin/mv', [join(dir, 'fake-xcrun'), join(fakeBin, 'xcrun')])

    const res = spawnSync(
      '/bin/bash',
      [scriptPath, statusFile, 'simulator', 'SIM-UDID', '-project', join(dir, 'App.xcodeproj'), 'App', 'Debug', '0', logFile],
      { env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` }, encoding: 'utf8' }
    )
    assert.equal(res.status, 1)
    const status = (await readFile(statusFile, 'utf8')).trim()
    const log = await readFile(logFile, 'utf8')
    assert.equal(status, 'failed:Could not boot the simulator: Unable to boot device in current state: Shutting Down')
    assert.match(log, /Unable to boot device in current state: Shutting Down/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
