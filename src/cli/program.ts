import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { groupRootHelp, warnDeprecated } from './help.js';

// Read version from package.json so `shipnode --version` stays in sync with the published
// version automatically. The dist layout puts this file at dist/cli/program.js, so the
// package.json is two levels up.
const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
const { version } = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string };

export const program = new Command();

program
  .name('shipnode')
  .description('Deploy Node.js apps to your own servers')
  .version(version, '-v, --version', 'Output the version number');

// ── Core ──────────────────────────────────────────────────────────

program
  .command('up <host>')
  .description('Create config, provision a fresh server and deploy after confirmation')
  .option('--domain <domain>', 'Domain to serve the app on')
  .action(async (host: string, opts) => (await import('./commands/init.js')).cmdInit(process.cwd(), {
    host, domain: opts.domain, nonInteractive: true, firstDeploy: true,
  }));

program
  .command('init')
  .description('Initialize a new shipnode.config.ts')
  .option('--host <ip>', "Your server's IP address or hostname")
  .option('--domain <domain>', 'Domain to serve the app on (HTTPS is automatic)')
  .option('--non-interactive', 'Generate config without prompts')
  .option('--print', 'Print config to stdout without writing file')
  .action(async (opts) => (await import('./commands/init.js')).cmdInit(process.cwd(), opts));

program
  .command('setup')
  .description('Setup a new server with required dependencies')
  .option('--no-deploy-user', 'Skip creating the deploy user (advanced)')
  .option('--on <server>', 'Provision one server instead of every server in the workspace')
  .option('--config <path>', 'Use a specific config file')
  // Commander turns `--no-deploy-user` into `deployUser: false`, not
  // `noDeployUser: true`, so passing opts straight through silently ignored the
  // flag and created the user anyway.
  .action(async (opts) => (await import('./commands/setup.js')).cmdSetup(process.cwd(), { ...opts, noDeployUser: opts.deployUser === false }));

program
  .command('deploy')
  .description('Deploy your application')
  .option('--dry-run', 'Show what would be deployed without making changes')
  .option('--json', 'Print the dry-run plan as JSON (with --dry-run)')
  .option('--skip-build', 'Skip the build step')
  .option('--app <name>', 'Deploy a specific app (default: all apps)')
  .option('--watch', 'Deploy once, then sync and reload on every local file change')
  .option('--build <where>', 'Watch mode: where each cycle builds — remote, local, or none')
  .option('--config <path>', 'Use a specific config file')
  .option('--on <server>', 'Target a specific server (default: every server the app runs on)')
  .option('--ignore-min-replicas', 'Deploy even when fewer healthy replicas than minReplicas would remain')
  .option('--verbose', 'Show the output of every command run on the server')
  .action(async (opts) => (await import('./commands/deploy.js')).cmdDeploy(process.cwd(), opts));

program
  .command('doctor')
  .description('Check local and remote configuration')
  .option('--security', 'Run security audit instead of standard checks')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/doctor.js')).cmdDoctor(process.cwd(), opts));

program
  .command('status')
  .description('Check application status')
  .option('--app <name>', 'Target a specific app')
  .option('--json', 'Print the snapshot as JSON')
  .option('--config <path>', 'Use a specific config file')
  .option('--on <server>', 'Target a specific server')
  .action(async (opts) => (await import('./commands/status.js')).cmdStatus(process.cwd(), opts));

program
  .command('graph')
  .description('Print resources, placement, edges and deploy order without connecting to servers')
  .option('--json', 'Print the graph as JSON')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/graph.js')).cmdGraph(process.cwd(), opts));

program
  .command('plan')
  .description('Print the deploy plan as structured data without connecting to servers')
  .option('--json', 'Print the plan as JSON')
  .option('--app <name>', 'Plan a specific app (default: all apps)')
  .option('--skip-build', 'Skip the build step')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/plan.js')).cmdPlan(process.cwd(), opts));

program
  .command('validate')
  .description('Validate the configuration and list its apps, servers and accessories')
  .option('--json', 'Print the validation result as JSON')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/config.js')).cmdValidate(process.cwd(), opts));

program
  .command('schema')
  .description('Print the configuration JSON Schema and composition resource catalog')
  .option('--json', 'Print the schema and catalog as JSON')
  .action(async (opts) => (await import('./commands/schema.js')).cmdSchema(opts));

// ── Release management ────────────────────────────────────────────

program
  .command('rollback')
  .description('Roll back to a previous release')
  .option('--steps <n>', 'Number of releases to go back (default: 1)')
  .option('--to <release>', 'Roll back to this release, by its timestamp')
  .option('--app <name>', 'App to roll back (needed when the config has several)')
  .option('--on <server>', 'Roll back one replica of a fleet instead of all of them')
  .option('--yes', 'Roll back without confirmation (for CI and scripts)')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/rollback.js')).cmdRollback(process.cwd(), { steps: opts.steps === undefined ? undefined : parseInt(opts.steps, 10), to: opts.to, app: opts.app, on: opts.on, yes: opts.yes, config: opts.config }));

program
  .command('migrate', { hidden: true })
  .allowUnknownOption()
  .action(() => {
    console.error('shipnode migrate was removed: it would move the apps that 3.x deploys out of their folders. Run shipnode deploy; it creates the release structure itself.');
    process.exit(1);
  });

// ── Environment ───────────────────────────────────────────────────

program
  .command('env')
  .description('Upload local .env file to the server')
  .option('--file <path>', 'Path to .env file to upload (default: .env from config)')
  .option('--no-reload', 'Upload without reloading running processes')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .option('--on <server>', 'Target a specific server')
  .action(async (opts) => (await import('./commands/env.js')).cmdEnv(process.cwd(), opts));

program
  .command('run [cmd...]')
  .description('Run a one-off command on the production server')
  .option('--tty', 'Force interactive TTY mode')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .action(async (cmdArgs: string[], opts) => (await import('./commands/run.js')).cmdRun(process.cwd(), opts, cmdArgs));

// ── Process management ────────────────────────────────────────────

program
  .command('logs')
  .description('Show application logs (add --follow to stream every server live)')
  .option('--lines <n>', 'Number of log lines to show (also the backlog for --follow)', '100')
  .option('-f, --follow', 'Stream new lines from every server until Ctrl-C')
  .option('--level <level>', 'Only this level and above: warn or error')
  .option('--grep <pattern>', 'Only lines matching text, /regex/, or !text to exclude')
  .option('--process <name>', 'Target a specific process (PM2 app or watt unit)')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .option('--on <server>', 'Target a specific server')
  .action(async (opts) => (await import('./commands/logs.js')).cmdLogs(process.cwd(), {
    lines: parseInt(opts.lines, 10),
    follow: opts.follow,
    level: opts.level,
    grep: opts.grep,
    process: opts.process,
    app: opts.app,
    config: opts.config,
    on: opts.on,
  }));

program
  .command('restart')
  .description('Restart the application')
  .option('--process <name>', 'Target a specific process (PM2 app or watt unit)')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .option('--on <server>', 'Target a specific server')
  .action(async (opts) => (await import('./commands/restart.js')).cmdRestart(process.cwd(), opts));

program
  .command('stop')
  .description('Stop the application')
  .option('--process <name>', 'Target a specific process (PM2 app or watt unit)')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .option('--on <server>', 'Target a specific server')
  .action(async (opts) => (await import('./commands/stop.js')).cmdStop(process.cwd(), opts));

program
  .command('prune')
  .description('Remove apps, balancer sites and accessories the config no longer places on a server')
  .option('--on <server>', 'Target a specific server')
  .option('--config <path>', 'Use a specific config file')
  .option('--dry-run', 'Show what would be removed without removing anything')
  .option('--yes', 'Remove without confirmation (for CI and scripts)')
  .option('--unmarked', 'Also remove items without an ownership marker')
  .option('--json', 'Print the plan as JSON and remove nothing')
  .action(async (opts) => (await import('./commands/prune.js')).cmdPrune(process.cwd(), {
    config: opts.config,
    on: opts.on,
    dryRun: opts.dryRun,
    yes: opts.yes,
    unmarked: opts.unmarked,
    json: opts.json,
  }));

program
  .command('scale [fleet]')
  .description('Create or delete servers at the provider so a fleet matches the replicas the config asks for')
  .option('--dry-run', 'Show what would be created or deleted without changing anything')
  .option('--yes', 'Delete servers without asking (for CI and scripts)')
  .option('--keep-servers', 'Take servers out of the fleet without deleting them at the provider')
  .option('--sync', 'Only rebuild .shipnode/servers.json from the servers at the provider')
  .option('--no-deploy', 'Create and delete servers without setting them up or deploying')
  .option('--json', 'Print the plan as JSON and change nothing')
  .option('--config <path>', 'Use a specific config file')
  .action(async (fleet, opts) => (await import('./commands/scale.js')).cmdScale(process.cwd(), fleet, {
    config: opts.config,
    dryRun: opts.dryRun,
    yes: opts.yes,
    keepServers: opts.keepServers,
    sync: opts.sync,
    deploy: opts.deploy,
    json: opts.json,
  }));

program
  .command('autoscale [fleet]')
  .description('Measure load on a provider fleet and add or remove servers between the limits the config sets')
  .option('--dry-run', 'Show the measurement and the decision without changing anything')
  .option('--json', 'Print the decision as JSON and change nothing')
  .option('--no-deploy', 'Create and delete servers without setting them up or deploying')
  .option('--config <path>', 'Use a specific config file')
  .action(async (fleet, opts) => (await import('./commands/autoscale.js')).cmdAutoscale(process.cwd(), fleet, {
    config: opts.config,
    dryRun: opts.dryRun,
    json: opts.json,
    deploy: opts.deploy,
  }));

program
  .command('metrics', { hidden: true })
  .description('Open PM2 monit (or systemctl status for watt apps) over SSH')
  .option('--app <name>', 'Target a specific app')
  .option('--on <server>', 'Target a specific replica of a fleet')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => {
    warnDeprecated('metrics', 'monitor');
    return (await import('./commands/metrics.js')).cmdMetrics(process.cwd(), opts);
  });

program
  .command('monitor')
  .description('Live dashboard across every server: fleet overview, per-replica detail, and filterable streaming logs')
  .option('--interval <seconds>', 'Polling interval in seconds (default: 2)', '2')
  .option('--app <name>', 'Watch a specific app')
  .option('--on <server>', 'Watch one server instead of the whole fleet')
  .option('--once', 'Collect one snapshot and exit')
  .option('--json', 'Print one snapshot as JSON (implies --once)')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/monitor.js')).cmdMonitor(process.cwd(), opts));

program
  .command('dashboard')
  .description('Deploy, roll back, restart and read logs by clicking, in the terminal')
  .option('--app <name>', 'Open one app')
  .option('--interval <seconds>', 'Polling interval in seconds (default: 3)')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/dashboard.js')).cmdDashboard(process.cwd(), opts));

// ── Security & maintenance ────────────────────────────────────────

program
  .command('harden')
  .description('Apply server security hardening (SSH, firewall, fail2ban)')
  .option('--on <server>', 'Harden one server instead of every server in the workspace')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/harden.js')).cmdHarden(process.cwd(), opts));

program
  .command('unlock')
  .description('Clear a stuck deployment lock')
  .option('--config <path>', 'Use a specific config file')
  .option('--yes', 'Clear without confirmation (for CI and scripts)')
  .option('--on <server>', 'Target a specific server')
  .action(async (opts) => (await import('./commands/unlock.js')).cmdUnlock(process.cwd(), opts));

// ── CI/CD ─────────────────────────────────────────────────────────

const ci = program.command('ci').description('CI/CD integration');

ci.command('github')
  .description('Generate GitHub Actions deploy workflow')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .option('--environment <name>', 'GitHub Environment name', 'production')
  .option('--sync-env', 'Upload an environment-scoped dotenv secret before deploying')
  .action(async (opts) => (await import('./commands/ci.js')).cmdCiGithub(process.cwd(), opts));

ci.command('env-sync')
  .description('Sync a complete dotenv file to a GitHub Environment secret')
  .option('--all', 'Skip confirmation')
  .option('--app <name>', 'Target a specific app')
  .option('--config <path>', 'Use a specific config file')
  .option('--environment <name>', 'GitHub Environment name', 'production')
  .option('--file <path>', 'Path to the dotenv file (default: app envFile)')
  .option('--dry-run', 'Show the target without changing GitHub secrets')
  .action(async (opts) => (await import('./commands/ci.js')).cmdCiEnvSync(process.cwd(), opts));

// ── Config ────────────────────────────────────────────────────────

const config = program.command('config').description('Show the resolved configuration or its path');

config.command('show')
  .description('Show resolved configuration')
  .option('--app <name>', 'Show only a specific app (default: all)')
  .option('--reveal', 'Print secret values')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/config.js')).cmdConfigShow(process.cwd(), opts));

config.command('validate', { hidden: true })
  .description('Validate configuration file')
  .option('--json', 'Print the validation result as JSON')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => {
    warnDeprecated('config validate', 'validate');
    return (await import('./commands/config.js')).cmdConfigValidate(process.cwd(), opts);
  });

config.command('path')
  .description('Print path to config file')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/config.js')).cmdConfigPath(process.cwd(), opts));

// ── Users ─────────────────────────────────────────────────────────

const user = program.command('user').description('Manage server users');

user.command('add <username>')
  .description('Add a user to .shipnode/users.yml and sync to server')
  .option('--key <path>', 'Public key file (default: ssh.identityFile + .pub)')
  .option('--sudo', 'Grant sudo privileges')
  .option('--no-sync', 'Only write to users.yml, do not sync to server')
  .option('--config <path>', 'Use a specific config file')
  .action(async (username: string, opts) => (await import('./commands/user.js')).cmdUserAdd(process.cwd(), username, opts));

user.command('sync')
  .description('Sync users from .shipnode/users.yml to server')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/user.js')).cmdUserSync(process.cwd(), opts));

user.command('list')
  .description('List non-system users on server')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/user.js')).cmdUserList(process.cwd(), opts));

user.command('remove <username>')
  .description('Remove a user from the server')
  .option('--config <path>', 'Use a specific config file')
  .action(async (username: string, opts) => (await import('./commands/user.js')).cmdUserRemove(process.cwd(), username, opts));

// ── Backup ────────────────────────────────────────────────────────

const backup = program.command('backup').description('Database & file backups to S3');

backup.command('setup')
  .description('Install backup script and systemd timer on server')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/backup.js')).cmdBackupSetup(process.cwd(), opts));

backup.command('run')
  .description('Run a backup immediately')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/backup.js')).cmdBackupRun(process.cwd(), opts));

backup.command('status')
  .description('Show backup timer and last run status')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/backup.js')).cmdBackupStatus(process.cwd(), opts));

backup.command('list')
  .description('List recent backups in S3')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/backup.js')).cmdBackupList(process.cwd(), opts));

backup.command('restore [snapshot]')
  .description('Restore a restic snapshot to a target directory (default: latest)')
  .option('--target <path>', 'Where to restore files (default: /tmp/shipnode-restore-<ts>)')
  .option('--tag <tag>', 'Filter by tag (db | files)')
  .option('--host <host>', 'Filter by hostname')
  .option('--config <path>', 'Use a specific config file')
  .action(async (snapshot: string | undefined, opts) => (await import('./commands/backup.js')).cmdBackupRestore(process.cwd(), snapshot, opts));

// ── Accessories ──────────────────────────────────────────────────

const db = program.command('db').description('A database with a replica: status and failover');

db.command('status [name]')
  .description('Show which node is the primary and whether the replica keeps up')
  .option('--config <path>', 'Path to config file')
  .action(async (name: string | undefined, opts) => (await import('./commands/db.js')).cmdDbStatus(process.cwd(), { ...opts, name }));

db.command('promote [name]')
  .description('Failover: shut out the primary and make the replica the primary')
  .option('--config <path>', 'Path to config file')
  .option('--force', 'Promote even when the old primary cannot be reached to be shut out')
  .option('--yes', 'Do not ask for confirmation')
  .action(async (name: string | undefined, opts) => (await import('./commands/db.js')).cmdDbPromote(process.cwd(), { ...opts, name }));

db.command('rejoin [name]')
  .description('Delete the data of the node that is not the primary and make it the replica again')
  .option('--config <path>', 'Path to config file')
  .option('--yes', 'Do not ask for confirmation')
  .action(async (name: string | undefined, opts) => (await import('./commands/db.js')).cmdDbRejoin(process.cwd(), { ...opts, name }));

const accessory = program.command('accessory').description('Manage Docker accessories');

accessory.command('status [name]')
  .description('Show accessory container status')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string | undefined, opts) => (await import('./commands/accessory.js')).cmdAccessoryStatus(process.cwd(), { ...opts, name }));

accessory.command('logs <name>')
  .description('Show accessory logs')
  .option('--lines <n>', 'Number of log lines to show', '100')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string, opts) => (await import('./commands/accessory.js')).cmdAccessoryLogs(process.cwd(), name, { ...opts, lines: parseInt(opts.lines, 10) }));

accessory.command('restart <name>')
  .description('Restart an accessory')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string, opts) => (await import('./commands/accessory.js')).cmdAccessoryRestart(process.cwd(), name, opts));

accessory.command('stop <name>')
  .description('Stop an accessory')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string, opts) => (await import('./commands/accessory.js')).cmdAccessoryStop(process.cwd(), name, opts));

accessory.command('queries <name>')
  .description('List the queries a postgres() spent the most time on')
  .option('--limit <n>', 'How many queries to list', '10')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string, opts) => (await import('./commands/accessory.js')).cmdAccessoryQueries(process.cwd(), name, opts));

accessory.command('health <name>')
  .description('Run an accessory health check')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string, opts) => (await import('./commands/accessory.js')).cmdAccessoryHealth(process.cwd(), name, opts));

// ── Secrets / Registry ───────────────────────────────────────────

const secret = program.command('secret').description('Manage remote secrets');

secret.command('set <name> [value]')
  .description('Set a remote secret from an explicit value or local environment variable')
  .option('--on <target>', 'Server target name')
  .option('--config <path>', 'Use a specific config file')
  .action(async (name: string, value: string | undefined, opts) => (await import('./commands/secrets.js')).cmdSecretSet(process.cwd(), name, value, opts));

const registry = program.command('registry').description('Manage Docker registry auth');

registry.command('login')
  .description('Store configured registry token on the target and run docker login')
  .option('--on <target>', 'Server target name')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/secrets.js')).cmdRegistryLogin(process.cwd(), opts));

// ── Cloudflare ────────────────────────────────────────────────────

const cloudflare = program.command('cloudflare').description('Cloudflare Tunnel integration');

cloudflare.command('init')
  .description('Install cloudflared and configure tunnel/DNS/Access')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/cloudflare.js')).cmdCloudflareInit(process.cwd(), opts));

cloudflare.command('audit')
  .description('Verify Cloudflare DNS and tunnel configuration')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/cloudflare.js')).cmdCloudflareAudit(process.cwd(), opts));

cloudflare.command('status')
  .description('Show cloudflared service and tunnel status')
  .option('--config <path>', 'Use a specific config file')
  .action(async (opts) => (await import('./commands/cloudflare.js')).cmdCloudflareStatus(process.cwd(), opts));

// ── Self-update ───────────────────────────────────────────────────

program
  .command('upgrade')
  .description('Upgrade shipnode to the latest version')
  .action(async () => (await import('./commands/upgrade.js')).cmdUpgrade());

// ── Customization ─────────────────────────────────────────────────

program
  .command('eject [target]')
  .description('Eject PM2/Caddy templates for customization (pm2, caddy, all)')
  .action(async (target: string = 'all') => {
    const valid = ['pm2', 'caddy', 'all'];
    if (!valid.includes(target)) {
      console.error(`Unknown eject target: ${target}. Use: pm2, caddy, all`);
      process.exit(1);
    }
    return (await import('./commands/eject.js')).cmdEject(process.cwd(), target as 'pm2' | 'caddy' | 'all');
  });

// ── Help ──────────────────────────────────────────────────────────

groupRootHelp(program);
