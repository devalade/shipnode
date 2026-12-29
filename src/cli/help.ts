import type { Command, Help } from 'commander';

/** Every visible command, in the order `shipnode help` prints them. A test fails when one is missing. */
export const COMMAND_GROUPS: readonly { title: string; commands: readonly string[] }[] = [
  { title: 'Start', commands: ['up', 'init', 'setup', 'deploy'] },
  { title: 'Check before you deploy', commands: ['validate', 'graph', 'plan', 'doctor'] },
  { title: 'Run', commands: ['dashboard', 'status', 'logs', 'monitor', 'run', 'restart', 'stop', 'rollback', 'unlock'] },
  { title: 'Environment and secrets', commands: ['env', 'secret', 'registry'] },
  { title: 'Servers', commands: ['scale', 'autoscale', 'prune', 'harden', 'user'] },
  { title: 'Databases and backups', commands: ['accessory', 'backup', 'db'] },
  { title: 'Integrations', commands: ['ci', 'cloudflare'] },
  { title: 'Configuration and tooling', commands: ['config', 'schema', 'eject', 'upgrade', 'help'] },
];

function formatRootHelp(command: Command, helper: Help): string {
  const visible = new Map(helper.visibleCommands(command).map((item) => [item.name(), item]));
  const width = helper.padWidth(command, helper);
  const row = (term: string, description: string): string => `  ${term.padEnd(width)}  ${description}`;
  const lines = [helper.commandDescription(command), '', `Usage: ${helper.commandUsage(command)}`];
  for (const group of COMMAND_GROUPS) {
    lines.push('', `${group.title}:`);
    for (const name of group.commands) {
      const item = visible.get(name);
      if (item !== undefined) {
        lines.push(row(helper.subcommandTerm(item), helper.subcommandDescription(item)));
      }
    }
  }
  lines.push('', 'Options:');
  for (const option of helper.visibleOptions(command)) {
    lines.push(row(helper.optionTerm(option), helper.optionDescription(option)));
  }
  lines.push('', "Run 'shipnode help <command>' for the options of one command.", 'Docs: https://shipnode.dev/docs/', '');
  return lines.join('\n');
}

/** Call after every command is added: commander copies the help settings to commands added later. */
export function groupRootHelp(program: Command): void {
  program.configureHelp({ subcommandTerm: (command) => [command.name(), ...command.registeredArguments.map((argument) => {
    const name = argument.variadic ? `${argument.name()}...` : argument.name();
    return argument.required ? `<${name}>` : `[${name}]`;
  })].join(' '), formatHelp: formatRootHelp });
}

/** One line on stderr, so `--json` output on stdout stays clean. */
export function warnDeprecated(command: string, replacement: string): void {
  console.error(`shipnode ${command} is deprecated and will be removed in the next major version. Use: shipnode ${replacement}`);
}
