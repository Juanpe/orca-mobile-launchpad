import { spawnSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { CLI_SCRIPT, parseRequest } from './cli'

test('the inbox preserves repeated options, tabs, spaces, empty values and additional equals signs', () => {
  const request = parseRequest([
    'cmd\trun', '--launch-arg\t--ios', '--env\tLANGUAGE=es', '--extra\tcom.example.id=a=b',
    '--launch-arg\t two\twords ', '--env\tURL= a=b=c ', '--extra\tk-2=', '--env\tLANGUAGE=', '--launch-arg\t'
  ].join('\n'))
  assert.deepEqual(request, {
    cmd: 'run',
    launchArgs: ['--ios', ' two\twords ', ''],
    env: [['LANGUAGE', 'es'], ['URL', ' a=b=c '], ['LANGUAGE', '']],
    extras: [['com.example.id', 'a=b'], ['k-2', '']]
  })
  assert.deepEqual(parseRequest('cmd\trun\n'), { cmd: 'run' })
  for (const field of ['--env\t=bad', '--extra\tbad key=x', '--env\tX', '--launch-arg\tone\ntwo']) {
    assert.equal(parseRequest('cmd\trun\n' + field), null)
  }
})

test('the CLI rejects bad launch options before contacting the worker', () => {
  for (const args of [
    ['run', '--launch-arg'], ['run', '--env'], ['run', '--extra'], ['status', '--env', 'X=1'],
    ['run', '--env', 'K'], ['run', '--env', '1K=x'], ['run', '--env', 'A-B=x'],
    ['run', '--extra', '=x'], ['run', '--extra', 'bad key=x'], ['run', '--extra', 'a;b=x'],
    ['run', '--env', 'A=x\ny'], ['run', '--launch-arg', 'a\rb'], ['run', '--extra', 'foo=a\ncmd\tstop']
  ]) {
    const result = spawnSync('/bin/bash', ['-c', CLI_SCRIPT, 'launchpad', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 4, result.stderr)
    assert.match(result.stderr, /needs|only valid for run|line breaks/)
  }
})
