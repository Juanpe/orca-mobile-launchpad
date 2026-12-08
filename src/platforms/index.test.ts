import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { Device } from '../types'
import { availableDevice, chooseDestination, listTargets } from './index'

const sim: Device = { platform: 'ios', kind: 'simulator', udid: 'A', name: 'iPhone 18', state: 'booted', os: '27.0' }
const shutSim: Device = { ...sim, udid: 'B', name: 'iPhone 17', state: 'shutdown' }
const phone: Device = { platform: 'ios', kind: 'device', udid: 'P', name: 'Test iPhone', state: 'connected', os: '27.0', transport: 'wifi' }
const offline: Device = { ...phone, udid: 'Q', name: 'Old iPhone', state: 'unavailable' }
const emulator: Device = { platform: 'android', kind: 'simulator', udid: 'Pixel_9', name: 'Pixel 9', state: 'booted', os: '16' }
const devices = [sim, shutSim, phone, offline, emulator]

test('a destination is available when listed, and connected if it is a phone', () => {
  assert.equal(availableDevice(shutSim, devices), shutSim)
  assert.equal(availableDevice(phone, devices), phone)
  assert.equal(availableDevice(offline, devices), undefined)
  assert.equal(availableDevice({ ...sim, udid: 'gone' }, devices), undefined)
  assert.equal(availableDevice({ ...emulator, platform: 'ios' }, devices), undefined)
})

test('the worktree destination first, then the last used one, then the first sensible one', () => {
  assert.equal(chooseDestination('ios', devices, 'web', shutSim, phone), shutSim)
  assert.equal(chooseDestination('ios', devices, 'web', undefined, phone), phone)
  assert.equal(chooseDestination('ios', devices, 'web', offline, phone), phone)
  assert.equal(chooseDestination('ios', devices, 'web', offline, offline), sim)
  assert.equal(chooseDestination('ios', devices, 'web', undefined, undefined), sim)
  // The last used device of the other platform does not count.
  assert.equal(chooseDestination('android', devices, 'web', undefined, phone), emulator)
  assert.equal(chooseDestination('android', [sim], 'web', undefined, emulator), undefined)
})

test('listTargets discovers iOS workspace schemes from disk without invoking xcodebuild', async () => {
  const root = await mkdtemp(join(tmpdir(), 'launchpad-schemes-'))
  try {
    const ws = join(root, 'Brewlog.xcworkspace')
    const iosProj = join(root, 'iOS', 'Brewlog.xcodeproj')
    await mkdir(ws, { recursive: true })
    await mkdir(join(iosProj, 'xcshareddata', 'xcschemes'), { recursive: true })
    await writeFile(
      join(ws, 'contents.xcworkspacedata'),
      `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="1.0">
  <FileRef location="group:iOS/Brewlog.xcodeproj"></FileRef>
</Workspace>`
    )
    await writeFile(
      join(iosProj, 'xcshareddata', 'xcschemes', 'Brewlog.xcscheme'),
      '<Scheme><BuildableReference BuildableName="Brewlog.app"/></Scheme>'
    )
    await writeFile(
      join(iosProj, 'xcshareddata', 'xcschemes', 'BrewlogKit.xcscheme'),
      '<Scheme><BuildableReference BuildableName="BrewlogKit.framework"/></Scheme>'
    )
    const result = await listTargets('ios', ws)
    assert.deepEqual(result, {
      schemes: ['Brewlog', 'BrewlogKit'],
      appSchemes: ['Brewlog']
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
