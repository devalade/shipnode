import { describe, expect, it } from 'vitest';
import { deployProgress, wantsVerbose } from '../../src/cli/deploy-progress.js';

const plain = (line: string): string => line.replace(/\u001b\[[0-9;]*m/g, '');

describe('deployProgress', () => {
  it('prints one line per finished step with its duration', () => {
    const lines: string[] = [];
    const report = deployProgress((line) => lines.push(plain(line)));
    report({ type: 'app:start', app: 'api', at: 0 });
    report({ type: 'stage', app: 'api', at: 0 });
    report({ type: 'start', app: 'api', color: 'green', at: 12_300 });
    report({ type: 'health', app: 'api', at: 14_000 });
    report({ type: 'record', app: 'api', at: 15_000 });
    report({ type: 'app:finish', app: 'api', at: 15_500 });
    expect(lines).toEqual([
      '  ✓ Uploading the release 12.3s',
      '  ✓ Starting the app (green) 1.7s',
      '  ✓ Checking health 1.5s',
      '  ✓ api deployed 15.5s',
    ]);
  });

  it('marks the step that failed', () => {
    const lines: string[] = [];
    const report = deployProgress((line) => lines.push(plain(line)));
    report({ type: 'app:start', app: 'api', at: 0 });
    report({ type: 'stage', app: 'api', at: 0 });
    report({ type: 'app:fail', app: 'api', message: 'build failed', at: 4_000 });
    expect(lines).toEqual(['  ✗ Uploading the release 4.0s']);
  });
});

describe('wantsVerbose', () => {
  it('follows the flag, then SHIPNODE_VERBOSE', () => {
    expect(wantsVerbose(true, {})).toBe(true);
    expect(wantsVerbose(undefined, {})).toBe(false);
    expect(wantsVerbose(undefined, { SHIPNODE_VERBOSE: '1' })).toBe(true);
    expect(wantsVerbose(undefined, { SHIPNODE_VERBOSE: '0' })).toBe(false);
  });
});
