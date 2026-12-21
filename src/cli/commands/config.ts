import { resolve } from 'path';
import { pathExists } from 'fs-extra';
import { runLocalCommand } from '../runner.js';
import { ui } from '../ui.js';
import { importConfigModule, loadConfig } from '../../config/loader.js';
import { isComposition, runCompose } from '../../compose/compile.js';
import { readProviderState } from '../../config/provider-state.js';
import { describeCompositionIssues, type CompositionIssue } from '../../compose/errors.js';
import { configErrorIssues, inspectComposition } from '../../compose/inspect.js';
import { getActiveApp } from '../../domain/workspace.js';
import { maskSecret } from '../../shared/secrets.js';
import type { ShipnodeApp, ShipnodeConfig } from '../../shared/types.js';

export type ValidateResult =
  | { ok: true; apps: string[]; servers: string[]; accessories: string[] }
  | { ok: false; issues: CompositionIssue[] };

export async function validateWorkspace(cwd: string, configPath?: string): Promise<ValidateResult> {
  let config: ShipnodeConfig;
  try {
    const raw = await importConfigModule(cwd, configPath);
    if (isComposition(raw)) {
      // A fleet with a provider takes its servers from .shipnode/servers.json.
      const providerServers = (await readProviderState(cwd)).fleets;
      const view = inspectComposition(raw, { providerServers });
      if (!view.ok) {
        return { ok: false, issues: [...view.issues] };
      }
      config = runCompose(raw, { providerServers });
    } else {
      config = await loadConfig(cwd, configPath);
    }
  } catch (error) {
    return { ok: false, issues: configErrorIssues(error) };
  }

  return {
    ok: true,
    apps: config.apps.map((app) => app.name),
    servers: Object.keys(config.servers),
    accessories: Object.keys(config.accessories ?? {}),
  };
}

function printValidateIssues(issues: CompositionIssue[]): void {
  if (issues.length === 1) {
    const [issue] = issues;
    if (issue !== undefined) {
      ui.error(issue.hint.trim() === '' ? issue.message : describeCompositionIssues([issue]));
    }
    return;
  }
  ui.error(describeCompositionIssues(issues));
}

function showValue(key: string, value: string, reveal: boolean): string {
  return reveal ? value : maskSecret(key, value);
}

function showApp(app: ShipnodeApp, nodeVersion: string, reveal: boolean): void {
  ui.section(`App: ${app.name}`, [
    ['type', app.appType],
    ['nodeVersion', nodeVersion],
    ['appRoot', app.appRoot ?? '(repo root)'],
    ['envFile', app.envFile],
    ['keepReleases', String(app.keepReleases)],
  ]);

  if (app.runtime === 'watt' && app.watt) {
    ui.section('Runtime: watt (wattpm)', [
      ['main', app.watt.main],
      ['module', app.watt.module ?? '@platformatic/node'],
      ['maxHeapUsed', app.watt.maxHeapUsed ?? '(from maxMemory)'],
    ]);
  }

  if (app.pm2) {
    const watt = app.runtime === 'watt';
    for (const pm2App of app.pm2.apps) {
      const rows: [string, string][] = [['name', pm2App.name]];
      if (pm2App.command) rows.push(['command', pm2App.command]);
      if (pm2App.port !== undefined) rows.push(['port', String(pm2App.port)]);
      if (pm2App.instances !== undefined) rows.push([watt && pm2App.port !== undefined ? 'threads' : 'instances', String(pm2App.instances)]);
      if (pm2App.maxMemory !== undefined) rows.push(['maxMemory', pm2App.maxMemory]);
      if (pm2App.env) {
        for (const [k, v] of Object.entries(pm2App.env)) rows.push([`env.${k}`, showValue(k, v, reveal)]);
      }
      const label = watt ? 'Process' : 'PM2 process';
      ui.section(pm2App.port !== undefined ? `${label}: ${pm2App.name} (web)` : `${label}: ${pm2App.name}`, rows);
    }
  }

  if (app.domain) {
    ui.section('Domain', [['domain', app.domain]]);
  }

  if (app.appType === 'backend') {
    ui.section('Health Check', [
      ['enabled', String(app.healthCheck.enabled)],
      ['path', app.healthCheck.strict === false ? `${app.healthCheck.path} (any response below 500)` : app.healthCheck.path],
      ['timeout', String(app.healthCheck.timeout)],
      ['retries', String(app.healthCheck.retries)],
      ['startupDelay', String(app.healthCheck.startupDelay)],
    ]);
  }

  if (app.sharedDirs && app.sharedDirs.length > 0) {
    ui.section('Shared Dirs', app.sharedDirs.map((d, i) => [`[${i}]`, d]));
  }

  if (app.sharedFiles && app.sharedFiles.length > 0) {
    ui.section('Shared Files', app.sharedFiles.map((f, i) => [`[${i}]`, f]));
  }
}

export async function cmdConfigShow(
  cwd: string,
  options: { config?: string; app?: string; reveal?: boolean },
): Promise<void> {
  const reveal = options.reveal === true;
  await runLocalCommand(
    cwd,
    async (config) => {
      ui.heading('Shipnode Configuration');

      ui.section('Workspace', [
        ['ssh', `${config.ssh.user}@${config.ssh.host}:${config.ssh.port}`],
        ['remotePath', config.remotePath],
        ['nodeVersion', config.nodeVersion],
        ['apps', config.apps.map((a) => a.name).join(', ')],
      ]);

      if (config.database) {
        const db = config.database;
        const rows: [string, string][] = [['type', db.type], ['name', db.name]];
        if (db.type !== 'sqlite') {
          rows.push(['host', db.host], ['port', String(db.port)], ['user', db.user]);
        }
        ui.section('Database', rows);
      }

      if (config.redis) {
        ui.section('Redis', [
          ['host', config.redis.host],
          ['port', String(config.redis.port)],
        ]);
      }

      if (config.cloudflare) {
        ui.section('Cloudflare', [
          ['zone', config.cloudflare.zone],
          ['tunnelName', config.cloudflare.tunnelName ?? '(default)'],
          ['lockdownFirewall', String(config.cloudflare.lockdownFirewall ?? false)],
        ]);
      }

      const apps = options.app
        ? [getActiveApp(config, options.app)]
        : config.apps;

      for (const app of apps) {
        showApp(app, config.nodeVersion, reveal);
      }
    },
    { configPath: options.config, secrets: 'optional' },
  );
}

export async function cmdValidate(
  cwd: string,
  options: { config?: string; json?: boolean },
): Promise<void> {
  const result = await validateWorkspace(cwd, options.config);

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (result.ok) {
    ui.success('Configuration is valid');
    return;
  }
  printValidateIssues(result.issues);
  process.exitCode = 1;
}

export async function cmdConfigValidate(
  cwd: string,
  options: { config?: string; json?: boolean },
): Promise<void> {
  await cmdValidate(cwd, options);
}

export async function cmdConfigPath(cwd: string, options: { config?: string }): Promise<void> {
  if (options.config) {
    const exists = await pathExists(options.config);
    if (exists) {
      console.log(options.config);
    } else {
      ui.error(`Config file not found: ${options.config}`);
      process.exit(1);
    }
    return;
  }

  const tsPath = resolve(cwd, 'shipnode.config.ts');
  const jsPath = resolve(cwd, 'shipnode.config.js');

  if (await pathExists(tsPath)) {
    console.log(tsPath);
  } else if (await pathExists(jsPath)) {
    console.log(jsPath);
  } else {
    ui.error(`No shipnode.config.ts or shipnode.config.js found in ${cwd}`);
    process.exit(1);
  }
}
