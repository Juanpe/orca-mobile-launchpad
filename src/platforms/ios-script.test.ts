import { execFileSync } from 'node:child_process'
import { test } from 'orca/testing'
import { RUN_SCRIPT } from './ios'

test('iOS RUN_SCRIPT has valid bash syntax', () => {
  execFileSync('/bin/bash', ['-n'], { input: RUN_SCRIPT })
})
