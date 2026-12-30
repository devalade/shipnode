import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cliLauncher, CommandRun, type Launch } from '../../src/cli/dashboard/command-run.js';
import { Dashboard } from '../../src/cli/dashboard/dashboard.js';
import { compareEnvironment, parseEnvironment } from '../../src/cli/dashboard/environment.js';
import { gitFolder } from '../../src/cli/dashboard/folder.js';
import { releaseTime, timeAgo } from '../../src/cli/dashboard/project.js';
import { connectedTo } from '../../src/cli/dashboard/topology.js';
import type { ShipnodeApp } from '../../src/shared/types.js';
import { createTestApp } from '../../src/vendor/tui.js';
import { fakeApp, fakeFleet, fakeProcess, fakeServer, FollowingExecutor, type FakeHost } from '../testing/fake-fleet.js';

const NEW = '20261229101500';
const OLD = '20261227090102';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

interface Setup {
  app?: Partial<ShipnodeApp>;
  columns?: number;
  rows?: number;
  open?: string;
  /** Contents of the folder's .env. */
  env?: string;
  configPath?: string;
  /** What the config says about an accessory. */
  accessories?: (name: string) => object;
}

/** The dashboard on a screen in memory, after one poll. Commands wait for `finish`. */
async function show(hosts: readonly FakeHost[], setup: Setup = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'shipnode-dashboard-'));
  cleanups.push(() => rm(cwd, { recursive: true }));
  if (setup.env !== undefined) {
    await writeFile(join(cwd, '.env'), setup.env);
  }
  const fleet = fakeFleet(hosts);
  for (const host of fleet.hosts) {
    const { accessories } = setup;
    if (accessories !== undefined) {
      host.config = { ...host.config, accessories: Object.fromEntries(host.accessoryNames.map((name) => [name, accessories(name)])) as never };
    }
    for (const app of host.apps) {
      Object.assign(app, { envFile: '.env', keepReleases: 5, zeroDowntime: false, blueGreenRetention: 'warm', domain: `${app.name}.example.com` }, setup.app);
    }
  }
  const commands: string[] = [];
  const opened: string[] = [];
  let quits = 0;
  let finish: (code: number) => void = () => {};
  const launch: Launch = (args, onOutput) => {
    commands.push(args.join(' '));
    onOutput('\u001b[32m✓\u001b[39m Uploading the release 2.1s\n');
    return new Promise((resolve) => { finish = resolve; });
  };
  const dashboard = new Dashboard({
    fleet, interval: 2, cwd, app: setup.open, configPath: setup.configPath, backups: false, launch,
    folder: {
      state: () => Promise.resolve({ branch: 'main', commit: '6994390', subject: 'Round the totals', uncommitted: 3 }),
      commit: (id) => Promise.resolve(id.startsWith('8760d06') ? { subject: 'Add the cart', author: 'Aïcha' } : null),
      commitsSince: () => Promise.resolve(4),
    },
    openUrl: (url) => { opened.push(url); },
    redraw: () => app.frame.redraw(),
    quit: () => { quits += 1; },
  });
  cleanups.push(() => dashboard.stop());
  const app = createTestApp({
    columns: setup.columns ?? 120, rows: setup.rows ?? 40, mouse: true,
    view: (frame) => dashboard.draw(frame),
    keys: (key) => dashboard.keys(key),
  });
  await dashboard.refresh();
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const text = (): string => { app.settle(); return app.screen().join('\n'); };
  const click = (label: string): void => {
    app.settle();
    // The last one: a question is drawn below the button that asked it.
    const lines = app.screen();
    const y = lines.findLastIndex((line) => line.includes(label));
    if (y === -1) {
      throw new Error(`"${label}" is not on screen:\n${text()}`);
    }
    app.click(lines[y].lastIndexOf(label) + label.search(/\S/), y);
    app.settle();
  };
  return { app, dashboard, text, click, commands, opened, quits: () => quits, finish: (code: number) => finish(code) };
}

const web = (name: string, release = NEW, executor = new FollowingExecutor()): FakeHost => ({
  snapshot: () => fakeServer(name, [fakeApp('api', release)]),
  executor,
});
const two: FakeHost = { snapshot: () => fakeServer('web-1', [fakeApp('api', NEW), fakeApp('docs', NEW)]) };

describe('projects', () => {
  it('shows a card per app with its commit and what is new in the folder', async () => {
    const { text } = await show([two]);
    expect(text()).toContain('Your folder  main  6994390 Round the totals  +3 uncommitted');
    expect(text()).toMatch(/api +● Ready/);
    expect(text()).toContain('8760d06 Add the cart');
    expect(text()).toContain('↑ 4 new commits');
  });

  it('opens a project by clicking its card, and its address by clicking the link', async () => {
    const { text, click, opened } = await show([two]);
    click('docs.example.com');
    expect(opened).toEqual(['https://docs.example.com']);
    expect(text()).toContain('Your folder');
    click('4 new commits');
    expect(text()).toMatch(/● Ready +docs.example.com ↗/);
  });

  it('opens the only project directly', async () => {
    const { text } = await show([web('web-1')]);
    expect(text()).toMatch(/● Ready +api.example.com ↗/);
  });

  it('keeps an app on screen when its server cannot be reached', async () => {
    const { text } = await show([two, {
      snapshot: () => fakeServer('web-9', [], { error: 'connect ECONNREFUSED', plannedApps: [{ app: 'shop', appType: 'backend' }] }),
      executor: null,
    }]);
    expect(text()).toMatch(/shop +(◐ )?Unreachable/);
  });

  it('reaches every button with the keyboard', async () => {
    const { app, dashboard, text } = await show([two]);
    text();
    for (let press = 0; press < 20 && dashboard.controls.activeId !== 'deploy:docs'; press += 1) {
      app.press('tab');
    }
    app.press('enter');
    expect(text()).toContain('$ shipnode deploy --app docs');
  });
});

describe('the sidebar', () => {
  const many = Array.from({ length: 30 }, (_, index) => fakeApp(`app-${index + 1}`, NEW));
  const fleet: FakeHost = { snapshot: () => fakeServer('web-1', [...many, fakeApp('quiz', NEW, { health: { status: 'fail', httpCode: 502, responseMs: 0 } } as never)]) };

  it('puts what needs a person first, and scrolls on its own under the wheel', async () => {
    const { app, text } = await show([fleet]);
    const rail = (): string[] => text().split('\n').map((line) => line.slice(0, 30));
    const names = (): string[] => rail().flatMap((line) => /(quiz|app-\d+)/.exec(line)?.[1] ?? []);
    expect(names()[0]).toBe('quiz');
    expect(rail().join('\n')).toMatch(/↓ \d+ more/);
    app.input('\x1b[<65;5;20M'.repeat(5));
    expect(names()[0]).not.toBe('quiz');
    expect(text()).toMatch(/quiz +Degraded/);
  });

  it('finds an app by typing, with letters that are shortcuts elsewhere', async () => {
    const { app, text, quits } = await show([fleet]);
    app.press('/');
    app.type('q');
    expect(quits()).toBe(0);
    expect(text()).not.toContain('app-1');
    expect(text()).not.toContain('Deploy everything');
    app.press('enter');
    expect(text()).toContain('quiz.example.com ↗');
    expect(text()).toContain('app-1');
    app.press('/');
    app.type('zzz');
    app.press('escape');
    expect(text()).toContain('app-1');
  });

  it('gives way to a bar of tabs on a small terminal', async () => {
    const { text, click } = await show([two], { columns: 80, rows: 24 });
    expect(text()).not.toContain('Find an app');
    click('Activity');
    expect(text()).toContain('What you ran');
  });
});

describe('deploying', () => {
  it('asks, runs the same command a person would type, and shows its output', async () => {
    const { app, text, click, commands, finish } = await show([web('web-1')], { configPath: 'prod.config.ts' });
    text();
    const button = app.screen().findIndex((line) => line.endsWith('Deploy'));
    app.click(app.screen()[button].lastIndexOf('Deploy'), button);
    expect(text()).toContain('Deploy api?');
    expect(text()).toContain('3 uncommitted files will be uploaded too');
    expect(text()).toContain('$ shipnode deploy --app api --config prod.config.ts');
    expect(commands).toEqual([]);
    click('  Deploy');
    expect(commands).toEqual(['deploy --app api --config prod.config.ts']);
    expect(text()).toContain('✓ Uploading the release 2.1s');
    expect(text()).toContain('Running');
    finish(0);
    await expect.poll(text).toContain('Deploy api: done');
    click('Visit');
  });

  it('does nothing on Cancel, or when an Enter is pasted', async () => {
    const { app, text, click, commands } = await show([web('web-1')]);
    app.press('d');
    app.input('\x1b[200~\r\x1b[201~');
    expect(text()).toContain('Deploy api?');
    click('Cancel');
    expect(text()).not.toContain('Deploy api?');
    expect(commands).toEqual([]);
  });

  it('does not let a click reach what is behind the question', async () => {
    const { app, text } = await show([web('web-1')]);
    const tab = app.find('Deployments');
    app.press('d');
    app.settle();
    app.click(tab?.x ?? 0, tab?.y ?? 0);
    expect(text()).toContain('Deploy api?');
    app.press('escape');
    expect(text()).toContain('Live now');
  });

  it('runs one change at a time, and says a failure', async () => {
    const { app, text, click, commands, finish } = await show([web('web-1')]);
    app.press('d');
    app.press('enter');
    click('← Back');
    app.press('d');
    expect(text()).toContain('Deploy api is still running');
    expect(commands).toHaveLength(1);
    finish(1);
    await expect.poll(text).toContain('Deploy api: failed');
  });

  it('waits for a deploy started elsewhere', async () => {
    const { app, text, commands } = await show([{ snapshot: () => fakeServer('web-1', [fakeApp('api', NEW)], { deployLock: { lockedAt: '', ageSeconds: 9 } }) }]);
    app.press('d');
    expect(text()).toContain('Another deploy has held the lock for 9s');
    expect(commands).toEqual([]);
  });
});

describe('rolling back', () => {
  it('offers a good older release on every server, by name', async () => {
    const { text, click, commands } = await show([web('web-1'), web('web-2')]);
    click('Deployments');
    expect(text()).toContain('This one is live');
    click('✗ Failed');
    expect(text()).toContain('It failed to deploy');
    click('no commit recorded');
    click('Roll back to this');
    expect(text()).toContain('The database is not rolled back');
    // The question about something that takes the site back starts on Cancel.
    click('  Roll back  ');
    expect(commands).toEqual([`rollback --app api --to ${OLD} --yes`]);
  });

  const colours = (active: string, idle: string): FollowingExecutor => {
    const executor = new FollowingExecutor();
    executor.when((command) => command.includes('deploy-state.json'), {
      stdout: `@@SHIPNODE:state@@\n${JSON.stringify({ activeColor: 'green', bluePort: 3000, greenPort: 13000, greenRelease: active, blueRelease: idle })}`, stderr: '', exitCode: 0,
    });
    return executor;
  };

  it('offers a zero-downtime app only the release its servers kept', async () => {
    const kept = await show([web('web-1', NEW, colours(NEW, OLD))], { app: { zeroDowntime: true } });
    kept.click('Deployments');
    kept.click('no commit recorded');
    expect(kept.text()).toContain('Roll back to this');

    const gone = await show([web('web-1', NEW, colours(NEW, '20261226000000'))], { app: { zeroDowntime: true } });
    gone.click('Deployments');
    gone.click('no commit recorded');
    expect(gone.text()).toContain('keep only the release before the live one');
    expect(gone.text()).not.toContain('Roll back to this');
  });

  it('goes by the live colour, not by the current link', async () => {
    // Back on OLD by a traffic switch alone: `current` still names NEW.
    const { text, click } = await show([web('web-1', NEW, colours(OLD, NEW))], { app: { zeroDowntime: true } });
    click('Deployments');
    expect(text()).toMatch(/◉ Live\s+no commit recorded/);
  });

  it('refuses while a server is away or a release is cleaned up', async () => {
    const away = await show([web('web-1'), { snapshot: () => fakeServer('web-2', [], { error: 'gone', plannedApps: [{ app: 'api', appType: 'backend' }] }), executor: null }]);
    away.click('Deployments');
    away.click('no commit recorded');
    expect(away.text()).toContain('Not every server can be reached');

    const cleaned = await show([web('web-1')], { app: { keepReleases: 2 } });
    cleaned.click('Deployments');
    cleaned.click('no commit recorded');
    expect(cleaned.text()).toContain('No longer on the server');
  });
});

describe('environment', () => {
  const server = (content: string): FollowingExecutor => {
    const executor = new FollowingExecutor();
    executor.when((command) => command.includes('shared/.env'), { stdout: content, stderr: '', exitCode: 0 });
    return executor;
  };

  it('names what differs, never a value, and warns before removing a variable', async () => {
    const { text, click, commands } = await show(
      [web('web-1', NEW, server('POOL=10\nKEY=secret-value\nLEGACY=old-token\n'))],
      { env: 'POOL=20\nKEY="secret-value"\nFLAG=on\n' },
    );
    click('Environment');
    await expect.poll(text).toContain('3 differences');
    expect(text()).toMatch(/LEGACY.*Only on the server/);
    expect(text()).toMatch(/POOL.*Different on the server/);
    expect(text()).toMatch(/FLAG.*Not on the server yet/);
    expect(text()).toMatch(/KEY.*Same on the server/);
    expect(text()).not.toMatch(/secret-value|old-token/);
    click('Upload and restart');
    expect(text()).toContain('Removed from the server: LEGACY');
    expect(text()).toContain('1 added, 1 changed');
    click('  Upload and restart');
    expect(commands).toEqual(['env --app api']);
  });

  it('offers no upload without a local file', async () => {
    const { text, click, commands } = await show([web('web-1', NEW, server('KEY=x\n'))]);
    click('Environment');
    await expect.poll(text).toContain('.env is not in this folder');
    click('Upload and restart');
    expect(text()).not.toContain('Upload .env for api?');
    expect(commands).toEqual([]);
  });

  it('reads a dotenv file as the running app does', () => {
    const values = parseEnvironment('# note\nexport A=1 # one\nB="two # not a note"\nC=\'x\'\nD=\n');
    expect([...values]).toEqual([['A', '1'], ['B', 'two # not a note'], ['C', 'x'], ['D', '']]);
  });

  it('is changed when one server of several differs, and unknown when none answered', () => {
    const local = new Map([['A', '1']]);
    expect(compareEnvironment(local, [new Map([['A', '1']]), new Map()])).toEqual([{ name: 'A', state: 'changed' }]);
    expect(compareEnvironment(local, [])).toEqual([{ name: 'A', state: 'unknown' }]);
  });
});

describe('the map', () => {
  const answers = (by: Record<string, string>): FollowingExecutor => {
    const executor = new FollowingExecutor();
    for (const [part, stdout] of Object.entries(by)) {
      executor.when((command) => command.includes(part), { stdout, stderr: '', exitCode: 0 });
    }
    return executor;
  };
  const database = (server: string, names: string[], probe: string, status: Record<string, string> = {}, report = 'sync true\n10.0.0.2 0'): FakeHost => ({
    snapshot: () => fakeServer(server, [], { accessories: names.map((name) => ({ name, status: status[name] ?? 'running', health: '-', image: 'postgres:18' })) }),
    accessoryNames: names,
    executor: answers({ pg_is_in_recovery: probe, synchronous_standby_names: report }),
  });
  const copies = (count: number): FakeHost['snapshot'] => () => fakeServer('web', [fakeApp('api', NEW, {
    processes: [
      ...Array.from({ length: count }, () => fakeProcess({ pm2Name: 'api-blue' })),
      fakeProcess({ pm2Name: 'api-green' }), ...Array.from({ length: 8 }, () => fakeProcess({ pm2Name: 'api-worker' })),
    ],
  })]);

  async function cluster(options: { caddy?: string; old?: [string, string]; next?: string; report?: string; pooler?: string } = {}) {
    const [oldRole, oldStatus] = options.old ?? ['primary 3', 'running'];
    const shown = await show([
      { snapshot: () => fakeServer('lb-1', []), executor: answers({ 'is-active caddy': options.caddy ?? 'active' }) },
      { ...web('web-1'), snapshot: () => ({ ...copies(4)(), server: 'web-1' }) },
      { ...web('web-2'), snapshot: () => ({ ...copies(4)(), server: 'web-2' }) },
      database('db-1', ['postgres', 'postgres-pooler'], oldRole, { postgres: oldStatus, 'postgres-pooler': options.pooler ?? 'running' }, options.report),
      database('db-2', ['postgres-replica'], options.next ?? (options.old === undefined ? 'standby t 900 0' : 'primary 4')),
    ], {
      app: { pm2: { apps: [{ name: 'api', port: 3000 }, { name: 'worker' }] }, balancer: { on: 'lb-1' }, dependsOn: ['postgres', 'postgres-pooler', 'postgres-replica'] }, columns: 150,
      accessories: (name) => (name.endsWith('pooler') ? {} : { cluster: { cluster: 'postgres', address: name === 'postgres' ? '10.0.0.1' : '10.0.0.2' }, directories: ['data:/x'] }),
    });
    shown.app.press('2');
    await expect.poll(shown.text).toContain('primary');
    return shown;
  }

  it('counts balancers, servers, databases and replicas, and says which copy is which', async () => {
    const { text } = await cluster();
    expect(text()).toMatch(/load balancer .+ app servers .+ database/);
    expect(text()).toContain('up to 2 per app');
    expect(text()).toContain('+ 1 replica');
    expect(text()).toContain('on lb-1');
    // Neither the worker nor the idle colour is a copy of the web process.
    expect(text()).toContain('api ×4');
    expect(text()).toMatch(/● primary +db-1/);
    expect(text()).toMatch(/└ ● replica +db-2/);
    expect(text()).toContain('synchronous, PgBouncer');
    expect(text()).toMatch(/─▸/);
  });

  it('shows the copy promoted in a failover as the primary, whatever the config says', async () => {
    const { text } = await cluster({ old: ['stopped fenced', 'exited'] });
    expect(text()).toMatch(/● primary +db-2/);
    expect(text()).toMatch(/copy +db-1 +exited/);
  });

  it('does not call a database fine when apps cannot use it', async () => {
    const stale = await cluster({ next: 'primary 4' });
    expect(stale.text()).toMatch(/● primary +db-2/);
    expect(stale.text()).toMatch(/copy +db-1 +old primary/);

    const both = await cluster({ next: 'primary 3' });
    expect(both.text().match(/two primaries/g)).toHaveLength(2);

    const blocked = await cluster({ next: 'standby f 900 0', report: 'sync true' });
    expect(blocked.text()).toContain('writes blocked');
    expect(blocked.text()).toContain('not following');

    const pooler = await cluster({ pooler: 'exited' });
    expect(pooler.text()).toContain('PgBouncer exited');
    expect(pooler.text()).toContain('1 needs you');
  });

  it('takes how far behind a replica is, and whether writes wait, from the primary', async () => {
    const { text } = await cluster({ report: 'sync false\n10.0.0.2 52428800' });
    expect(text()).toContain('50 MB behind');
    expect(text()).not.toContain('synchronous');
  });

  it('says when the balancer is down', async () => {
    const { text } = await cluster({ caddy: 'inactive' });
    expect(text()).toContain('Caddy is stopped');
    expect(text()).toContain('1 down');
  });

  it('opens the logs of a server', async () => {
    const { text, click } = await cluster();
    click('api ×4');
    expect(text()).toMatch(/web-2 ▾/);
  });

  it('follows connections both ways, but not to siblings', () => {
    const links = [['lb', 'a'], ['lb', 'b'], ['a', 'db']].map(([from, to]) => ({ from, to, tone: 'ok' as const }));
    expect([...connectedTo('a', links)].sort()).toEqual(['a', 'db', 'lb']);
  });
});

describe('databases, logs and activity', () => {
  it('restarts a database after a question, and reads its logs without one', async () => {
    const { app, text, click, commands, finish } = await show([{
      snapshot: () => fakeServer('db-1', [], { accessories: [{ name: 'redis', status: 'exited', health: '-', image: 'redis:8' }] }),
      accessoryNames: ['redis'],
    }]);
    app.press('3');
    expect(text()).toMatch(/redis +on db-1 +◐ exited/);
    click('  Logs  ');
    expect(commands).toEqual(['accessory logs redis']);
    finish(0);
    app.press('3');
    click('Restart');
    expect(text()).toContain('Restart redis?');
    click('  Restart  ');
    expect(commands).toEqual(['accessory logs redis', 'accessory restart redis']);
    app.press('5');
    expect(text()).toContain('Logs of redis  shipnode accessory logs redis');
  });

  it('filters logs by clicking and by a search that takes every letter', async () => {
    const lines = ['0|api-web  | GET /orders 200', '0|api-web  | Error: boom', '0|api-web  | WARN slow'];
    const { app, text, click, quits } = await show([web('web-1', NEW, new FollowingExecutor(lines))]);
    click('  Logs');
    await expect.poll(text).toContain('3 lines');
    click('Errors');
    expect(text()).toContain('1 of 3 lines');
    click('All');
    click('Search:');
    app.type('orderq');
    expect(quits()).toBe(0);
    app.press('backspace');
    app.press('enter');
    expect(text()).toContain('1 of 3 lines');
    click('Copy');
    expect(app.copied().join('')).toContain('GET /orders 200');
    app.press('q');
    expect(quits()).toBe(1);
  });
});

describe('a command run', () => {
  it('keeps clean lines, and hands its output on when the dashboard closes', async () => {
    let write: (chunk: string) => void = () => {};
    let end: (code: number) => void = () => {};
    const run = new CommandRun({ title: 'x', args: ['deploy'], changes: true }, (_, onOutput) => {
      write = onOutput;
      return new Promise((resolve) => { end = resolve; });
    }, () => 0, () => {});
    write('\u001b[3');
    write('2mok\u001b[39m\r\n10%\r50%\r100%\nhal');
    expect(run.lines()).toEqual(['ok', '100%', 'hal']);
    let rest = '';
    run.follow((chunk) => { rest += chunk; });
    write('f\n');
    end(3);
    await run.finished;
    expect(rest).toBe('ok\n100%\nhalf\n');
    expect([run.state, run.exitCode]).toEqual(['failed', 3]);
  });

  it('runs this CLI as its own process, without colours', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'shipnode-launch-'));
    cleanups.push(() => rm(cwd, { recursive: true }));
    const script = join(cwd, 'cli.mjs');
    await writeFile(script, 'console.log(process.argv.slice(2).join(" "), process.env.NO_COLOR, process.env.FORCE_COLOR);process.exit(4)');
    const [before, forced] = [process.argv[1], process.env.FORCE_COLOR];
    process.argv[1] = script;
    process.env.FORCE_COLOR = '1';
    cleanups.push(() => {
      process.argv[1] = before;
      if (forced === undefined) { delete process.env.FORCE_COLOR; } else { process.env.FORCE_COLOR = forced; }
    });
    let output = '';
    expect(await cliLauncher(cwd)(['deploy', '--app', 'a b'], (chunk) => { output += chunk; })).toBe(4);
    expect(output).toBe('deploy --app a b 1 undefined\n');
  });

  it('fails when the command cannot start', async () => {
    const run = new CommandRun({ title: 'x', args: [], changes: false }, () => Promise.reject(new Error('spawn ENOENT')), () => 0, () => {});
    await run.finished;
    expect(run.state).toBe('failed');
    expect(run.lines()).toContain('spawn ENOENT');
  });
});

describe('small parts', () => {
  it('reads both forms of a release name as UTC', () => {
    expect(releaseTime('20261229101500')).toBe(Date.UTC(2026, 11, 29, 10, 15));
    expect(releaseTime('2026-12-29T10-15-00-123Z')).toBe(Date.UTC(2026, 11, 29, 10, 15));
    expect(releaseTime('manual')).toBeNull();
    expect(timeAgo(0, 3 * 3600_000)).toBe('3h ago');
  });

  it('never passes a server-supplied commit to git unless it is one', async () => {
    const folder = gitFolder(process.cwd());
    expect(await folder.commit('--output=/tmp/x')).toBeNull();
    expect(await folder.commitsSince('--all')).toBeNull();
    expect(await folder.commit('ffffffffffff')).toBeNull();
  });
});
