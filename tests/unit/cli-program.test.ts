import { describe, expect, it } from 'vitest';
import { COMMAND_GROUPS } from '../../src/cli/help.js';
import { program } from '../../src/cli/program.js';

const visible = (): string[] => program.createHelp().visibleCommands(program).map((command) => command.name());

describe('shipnode help', () => {
  it('lists every visible command exactly once', () => {
    expect(COMMAND_GROUPS.flatMap((group) => group.commands).sort()).toEqual(visible().sort());
    const help = program.helpInformation();
    for (const name of visible()) {
      expect(help).toMatch(new RegExp(`^  ${name}\\b`, 'm'));
    }
  });

  it('hides the deprecated and removed commands, which still parse', () => {
    expect(visible()).not.toContain('metrics');
    expect(visible()).not.toContain('migrate');
    const names = program.commands.map((command) => command.name());
    expect(names).toEqual(expect.arrayContaining(['metrics', 'migrate']));
    const config = program.commands.find((command) => command.name() === 'config');
    expect(config?.commands.map((command) => command.name())).toContain('validate');
    expect(config?.helpInformation()).not.toContain('validate');
  });

  it('keeps the normal help for one command', () => {
    const deploy = program.commands.find((command) => command.name() === 'deploy');
    expect(deploy?.helpInformation()).toContain('--skip-build');
  });
});
