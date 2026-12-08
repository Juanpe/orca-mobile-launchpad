import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { DIAGNOSE_DEVICE_ERR_SH, PRODUCT_LOOKUP_AWK, RUN_SCRIPT } from './ios'

test('iOS RUN_SCRIPT has valid bash syntax', () => {
  execFileSync('/bin/bash', ['-n'], { input: RUN_SCRIPT })
})

test('PRODUCT_LOOKUP_AWK picks the .app target over Pods frameworks', () => {
  const sampleSettings = [
    'Build settings for action build and target Pods_Barista:',
    '    TARGET_BUILD_DIR = /Users/me/Build/Products/Debug-iphonesimulator',
    '    FULL_PRODUCT_NAME = Pods_Barista.framework',
    '    WRAPPER_EXTENSION = framework',
    '    PRODUCT_TYPE = com.apple.product-type.framework',
    '    PRODUCT_NAME = Pods_Barista',
    '',
    'Build settings for action build and target Barista:',
    '    TARGET_BUILD_DIR = /Users/me/Build/Products/Debug-iphonesimulator',
    '    FULL_PRODUCT_NAME = Barista.app',
    '    PRODUCT_NAME = Barista',
    '    PRODUCT_TYPE = com.apple.product-type.application',
    '    WRAPPER_EXTENSION = app'
  ].join('\n')
  const out = execFileSync('/usr/bin/awk', ['-v', 'scheme=Barista', PRODUCT_LOOKUP_AWK], {
    input: sampleSettings,
    encoding: 'utf8'
  }).trim()
  assert.equal(out, '/Users/me/Build/Products/Debug-iphonesimulator\tBarista.app')
})

test('DIAGNOSE_DEVICE_ERR_SH maps devicectl errors to actionable messages', () => {
  const runCase = (sample: string) =>
    execFileSync(
      '/bin/bash',
      ['-c', `${DIAGNOSE_DEVICE_ERR_SH}\ntmp=$(mktemp)\nprintf '%s' "$1" > "$tmp"\ndiagnose_device_err "$tmp" "Fallback"\nrm -f "$tmp"`, '--', sample],
      { encoding: 'utf8' }
    ).trim()
  assert.match(runCase('ERROR: The operation couldn’t be completed. Device is locked.'), /unlock your device/i)
  assert.match(runCase('ERROR: Developer Mode is disabled on this device.'), /Developer Mode is off/i)
  assert.match(runCase('ERROR: The application could not be verified. Untrusted developer.'), /signing or developer certificate/i)
  assert.match(runCase('ERROR: Command timeout of 180.0 seconds exceeded.'), /Could not reach the device/i)
})
