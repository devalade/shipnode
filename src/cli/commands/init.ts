import { writeFile } from 'node:fs/promises';
import { ensureDir, pathExists } from 'fs-extra';
import { resolve } from 'path';
import { text, select, confirm, isCancel } from '@clack/prompts';
import { detectFramework, detectPkgManager } from '../../domain/framework/detector.js';
import { isValidIpOrHostname, isValidPort } from '../../domain/validation/ip.js';
import { ui } from '../ui.js';
import { readProjectName } from '../../config/project-name.js';
import type { DatabaseType } from '../../shared/types.js';

function cancelIfNeeded(v: unknown): asserts v is string | boolean | number {
  if (isCancel(v)) {
    ui.warn('Cancelled.');
    process.exit(0);
  }
}

interface InitOptions {
  nonInteractive?: boolean;
  firstDeploy?: boolean;
  print?: boolean;
  host?: string;
  domain?: string;
}

/**
 * Ask only what shipnode cannot work out by itself: where the server is, and
 * the domain if there is one. Everything else — app type, port, package
 * manager — is detected, and the rest takes a default the developer can change
 * in the generated file. Power-user options (workers, watt, fleets, users) live
 * in the config, not in a questionnaire every newcomer has to sit through.
 */
export async function cmdInit(cwd: string, options: InitOptions): Promise<void> {
  const configPath = resolve(cwd, 'shipnode.config.ts');
  if (!options.print && (await pathExists(configPath))) {
    if (options.firstDeploy) {
      ui.error('Config already exists. Check the host, then run shipnode setup if needed and shipnode deploy.');
      process.exitCode = 1;
      return;
    }
    ui.warn('shipnode.config.ts already exists — edit it, or delete it to start over.');
    return;
  }

  const detection = await detectFramework(cwd);
  const pkgManager = await detectPkgManager(cwd);
  const appName = await readProjectName(cwd);
  const defaultPort = detection.port ?? 3000;

  if (options.host !== undefined && !isValidIpOrHostname(options.host)) {
    ui.error('Invalid --host. Must be an IP address or hostname.');
    process.exit(1);
  }

  // The domain is written into the generated TypeScript as a string literal.
  if (options.domain !== undefined && options.domain.trim() !== '' && !isValidIpOrHostname(options.domain.trim())) {
    ui.error('Invalid --domain. Must be a hostname, like api.example.com.');
    process.exit(1);
  }

  if (options.nonInteractive || options.print) {
    let firstDeployKey: string | undefined;
    if (options.firstDeploy) {
      if (!options.host || detection.appType === 'unknown') {
        ui.error('Could not detect a supported app. Run shipnode init to choose the app type.');
        process.exitCode = 1;
        return;
      }
      const { defaultIdentityFile } = await import('../../infrastructure/ssh/connection.js');
      firstDeployKey = defaultIdentityFile();
      if (!firstDeployKey || !(await pathExists(`${firstDeployKey}.pub`))) {
        ui.error('A local SSH key pair is required. Run ssh-keygen or configure an identityFile with shipnode init.');
        process.exitCode = 1;
        return;
      }
      const accepted = await confirm({
        message: `Deploy ${appName} (${detection.name}, ${detection.appType}) to ${options.host}${options.domain ? ' for ' + options.domain : ''}? Setup may log in as root, grants deploy passwordless sudo with ${firstDeployKey}.pub and uploads local .env if needed.`,
        initialValue: false,
      });
      if (accepted !== true) {
        ui.warn('Cancelled.');
        return;
      }
    }
    const config = generateConfig({
      app: detection.appType === 'backend' ? 'backend' : 'frontend',
      appName,
      sshHost: options.host,
      backendPort: defaultPort,
      domain: options.domain,
      pkgManager: pkgManager ?? undefined,
    });

    if (options.print) {
      console.log(config);
      return;
    }

    await writeFile(configPath, config, { encoding: 'utf-8', flag: 'wx' });
    ui.success('Created shipnode.config.ts');
    if (!options.host) ui.warn('Replace YOUR_SERVER_IP in shipnode.config.ts with your server address before running shipnode setup.');
    await generateShipnodeDir(cwd);
    if (firstDeployKey) {
      const { cmdSetup } = await import('./setup.js');
      await cmdSetup(cwd, { firstDeployKey });
      const { cmdDeploy } = await import('./deploy.js');
      await cmdDeploy(cwd, {});
    }
    return;
  }

  ui.banner();
  ui.note(
    `Detected: ${detection.name} (${detection.appType})` +
    (detection.orm ? `\nORM: ${detection.orm}` : ''),
    'Project',
  );

  const appTypeVal = await select({
    message: 'What are you deploying?',
    initialValue: detection.appType === 'backend' ? 'backend' : 'frontend',
    options: [
      { value: 'backend', label: 'A Node.js server', hint: 'API, SSR, Express, Fastify, Nest…' },
      { value: 'frontend', label: 'A static site', hint: 'Vite, SPA, docs — built locally, served by Caddy' },
    ],
  });
  cancelIfNeeded(appTypeVal);
  const appType = appTypeVal as 'backend' | 'frontend';

  const sshHost = options.host ?? await text({
    message: "Server IP address",
    placeholder: '1.2.3.4',
    validate: (value) => (isValidIpOrHostname(value ?? '') ? undefined : 'Enter an IP address or hostname'),
  });
  cancelIfNeeded(sshHost);

  let backendPort = defaultPort;
  if (appType === 'backend') {
    const portVal = await text({
      message: 'Which port does your app listen on?',
      initialValue: String(defaultPort),
      validate: (value) => (isValidPort(parseInt(value ?? '', 10)) ? undefined : 'Enter a port number'),
    });
    cancelIfNeeded(portVal);
    backendPort = parseInt(portVal as string, 10);
  }

  const domainVal = options.domain ?? await text({
    message: 'Domain (leave empty to skip — you get HTTPS automatically when set)',
    placeholder: appType === 'backend' ? 'api.example.com' : 'example.com',
    validate: (value) => (!value?.trim() || isValidIpOrHostname(value.trim()) ? undefined : 'Enter a hostname, like api.example.com'),
  });
  cancelIfNeeded(domainVal);
  const domain = (domainVal as string | undefined)?.trim() || undefined;

  let dbType: DatabaseType | undefined;
  let hasRedis = false;
  if (appType === 'backend') {
    const dbVal = await select({
      message: 'Install a database on the server?',
      initialValue: 'none',
      options: [
        { value: 'none', label: 'No' },
        { value: 'postgres', label: 'PostgreSQL' },
        { value: 'mysql', label: 'MySQL' },
        { value: 'mongodb', label: 'MongoDB' },
        { value: 'sqlite', label: 'SQLite', hint: 'a file, nothing to install' },
      ],
    });
    cancelIfNeeded(dbVal);
    dbType = dbVal === 'none' ? undefined : (dbVal as DatabaseType);

    const redisVal = await confirm({ message: 'Install Redis on the server?', initialValue: false });
    cancelIfNeeded(redisVal);
    hasRedis = redisVal as boolean;
  }

  const config = generateConfig({
    app: appType,
    appName,
    sshHost: sshHost as string,
    backendPort,
    domain,
    pkgManager: pkgManager ?? undefined,
    dbType,
    redis: hasRedis,
  });

  await writeFile(configPath, config, 'utf-8');
  ui.success('Created shipnode.config.ts');
  await generateShipnodeDir(cwd);

  ui.note(
    [
      'shipnode setup    # once: installs Node, PM2, Caddy… on the server',
      'shipnode deploy   # every time you ship',
    ].join('\n'),
    'Next',
  );
  if (domain) ui.info(`Point ${domain}'s DNS A record at ${sshHost as string} before deploying.`);
  ui.outro('Ready!');
}

interface ConfigOptions {
  app: 'backend' | 'frontend';
  appName: string;
  sshHost?: string;
  backendPort?: number;
  domain?: string;
  pkgManager?: string;
  dbType?: DatabaseType;
  redis?: boolean;
}

async function generateShipnodeDir(cwd: string): Promise<void> {
  await ensureDir(resolve(cwd, '.shipnode'));

  const ignorePath = resolve(cwd, '.shipnodeignore');
  if (!(await pathExists(ignorePath))) {
    await writeFile(ignorePath, generateShipnodeIgnore(), 'utf-8');
    ui.success('Generated .shipnodeignore');
  }
}

function generateShipnodeIgnore(): string {
  return `# .shipnodeignore — files excluded from rsync (same syntax as .gitignore)
node_modules/
.env
.env.*
.git/
*.log
dist/
build/
coverage/
.DS_Store
`;
}

export function generateConfig(opts: ConfigOptions): string {
  const used = new Set<string>([
    opts.app === 'backend' ? 'backend' : 'frontend',
    'defineConfig',
    'server',
  ]);
  if (opts.dbType === 'mysql' || opts.dbType === 'mongodb') {
    used.add('accessory');
  }
  if (opts.dbType === 'postgres') {
    used.add('postgres');
  }
  if (opts.redis === true) {
    used.add('redis');
  }

  const connected: string[] = [];
  if (opts.dbType === 'postgres') {
    // Pinned so a later change of ShipNode's default never moves an existing database.
    connected.push("postgres().version('18')");
  } else if (opts.dbType === 'mysql') {
    connected.push(
      "accessory('mysql').image('mysql:8').port(3306)" +
      `.env({ MYSQL_ROOT_PASSWORD: process.env.DB_PASSWORD ?? '', MYSQL_DATABASE: '${opts.appName}' })` +
      ".volumes(['shipnode-mysql-data:/var/lib/mysql'])",
    );
  } else if (opts.dbType === 'mongodb') {
    connected.push(
      "accessory('mongodb').image('mongo:7').port(27017)" +
      ".env({ MONGO_INITDB_ROOT_USERNAME: 'root', MONGO_INITDB_ROOT_PASSWORD: process.env.DB_PASSWORD ?? '' })" +
      ".volumes(['shipnode-mongodb-data:/data/db'])",
    );
  }
  if (opts.redis === true) {
    connected.push('redis()');
  }

  const chains: string[] = [];
  if (opts.app === 'backend') {
    chains.push(`.port(${opts.backendPort ?? 3000})`);
  }
  if (opts.domain) {
    chains.push(`.domain('${opts.domain}')`);
  }
  if (opts.dbType === 'sqlite') {
    chains.push(".sharedDirs(['data'])");
  }
  if (connected.length > 0) {
    chains.push(`.connect(${connected.join(', ')})`);
  }

  const serverLine = opts.sshHost === undefined
    ? "server('production').ssh('YOUR_SERVER_IP')"
    : `server('${opts.sshHost}')`;
  const lines = [
    `import { ${[...used].sort().join(', ')} } from '@devalade/shipnode';`,
    '',
    'export default defineConfig([',
    // `shipnode setup` creates the 'deploy' user. Setup itself logs in as root
    // the first time, while that user does not exist yet.
    "  // `shipnode setup` creates the 'deploy' user this logs in as.",
    `  ${serverLine},`,
  ];

  if (opts.dbType === 'mysql' || opts.dbType === 'mongodb') {
    lines.push('  // Set DB_PASSWORD in .env before running shipnode deploy.');
  } else if (opts.dbType === 'sqlite') {
    lines.push('  // Keep the SQLite file in ./data: that folder is shared across releases.');
  }

  const appCall = `${opts.app}('${opts.appName}')`;
  if (chains.length <= 1) {
    lines.push(`  ${appCall}${chains[0] ?? ''},`);
  } else {
    lines.push(`  ${appCall}`);
    for (const [index, chain] of chains.entries()) {
      const suffix = index === chains.length - 1 ? ',' : '';
      lines.push(`    ${chain}${suffix}`);
    }
  }

  if (opts.pkgManager) {
    lines.push(`], { pkgManager: '${opts.pkgManager}' });`);
  } else {
    lines.push(']);');
  }
  lines.push('');
  return lines.join('\n');
}
