import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { ANDROID_LAUNCH, intentExtras } from './android'
import { IOS_LAUNCH } from './ios'

const value = '  It\'s "quoted" $HOME; $(echo bad) \\ * a=b\t '
const args = ['--help', '-AppleLanguages', '(es)', '', value]

// Exercise the actual Bash launch commands with stand-ins that print each word.
function words(script: string, argv: string[]): string[] {
  return execFileSync('/bin/bash', ['-c', script, 'test', ...argv], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin' } })
    .split('\0').slice(0, -1)
}

function ios(kind: string) {
  return words(String.raw`
    KIND="$1"; shift; UDID=ABC; BUNDLE_ID=com.example.app
    xcrun() {
      printf '%s\0' "$SIMCTL_CHILD_GREETING" "$DEVICECTL_CHILD_GREETING" "$DEVICECTL_CHILD_OS_ACTIVITY_DT_MODE" "$@"
    }
    ${IOS_LAUNCH}
    launch_app "$@"
  `, [kind, '2', 'GREETING=first', 'GREETING=' + value, ...args])
}

test('simctl receives prefixed environment and argv immediately after the bundle', () => {
  assert.deepEqual(ios('simulator'), [
    value, '', '', 'simctl', 'launch', '--console', '--terminate-running-process', 'ABC', 'com.example.app', ...args
  ])
})

test('devicectl keeps logging enabled and separates app arguments from its own flags', () => {
  assert.deepEqual(ios('device'), [
    '', value, 'YES', 'devicectl', 'device', 'process', 'launch', '--device', 'ABC',
    '--terminate-existing', '--console', 'com.example.app', '--', ...args
  ])
})

test('adb shell am start passes literal string extras through the remote shell, including empty ones', () => {
  const script = String.raw`
    ADB=adb; SERIAL=emulator-5554; ACTIVITY=com.example/.Main
    adb() {
      printf '%s\0' "$1" "$2" "$3"; shift 3
      # adb joins the words after "shell" before the device parses them.
      /bin/sh -c "printf '%s\\0' $*"
    }
    ${ANDROID_LAUNCH}
  `
  const base = ['-s', 'emulator-5554', 'shell', 'am', 'start', '-W', '-n', 'com.example/.Main']
  assert.deepEqual(words(script, intentExtras()), base)
  assert.deepEqual(words(script, intentExtras([['com.example.key', value], ['empty', '']])), [
    ...base, '--es', 'com.example.key', value, '--es', 'empty', ''
  ])
})
