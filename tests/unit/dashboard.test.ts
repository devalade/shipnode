import { afterEach, describe, expect, it } from 'vitest';
import { Dashboard } from '../../src/cli/monitor/dashboard.js';
import { createTestApp } from '../../src/vendor/tui.js';
import { fakeApp, fakeFleet, fakeProcess, fakeServer, FollowingExecutor, type FakeHost } from '../testing/fake-fleet.js';

const NEW = '20261229101500';
const OLD = '20261227090102';

const open: Dashboard[] = [];
afterEach(() => {
  for (const dashboard of open.splice(0)) {
    dashboard.stop();
  }
});

/** The dashboard on a screen in memory, after one poll. */
async function show(hosts: readonly FakeHost[], size: { columns?: number; rows?: number; focusApp?: string } = {}) {
  let quits = 0;
  let bells = 0;
  const dashboard = new Dashboard({
    fleet: fakeFleet(hosts),
    interval: 2,
    focusApp: size.focusApp,
    redraw: () => app.frame.redraw(),
    quit: () => { quits += 1; },
    bell: () => { bells += 1; },
  });
  open.push(dashboard);
  const app = createTestApp({
    columns: size.columns ?? 120,
    rows: size.rows ?? 40,
    mouse: { motion: false },
    view: (frame) => dashboard.draw(frame),
    keys: (key) => dashboard.keys(key),
  });
  await dashboard.refresh();
  app.settle();
  const text = (): string => { app.settle(); return app.screen().join('\n'); };
  const line = (part: string): string => text().split('\n').find((row) => row.includes(part)) ?? '';
  return { app, dashboard, text, line, quits: () => quits, bells: () => bells };
}

const web1: FakeHost = { snapshot: () => fakeServer('web-1', [fakeApp('api', NEW)]) };
const web2Behind: FakeHost = { snapshot: () => fakeServer('web-2', [fakeApp('api', OLD, { processes: [fakeProcess({ status: 'errored' })] })]) };
const refused: FakeHost = {
  snapshot: () => fakeServer('web-3', [], { error: 'connect ECONNREFUSED', plannedApps: [{ app: 'api', appType: 'backend' }] }),
  executor: null,
};
const slow: FakeHost = {
  snapshot: () => fakeServer('web-4', [], { error: 'Command timed out after 6000ms', plannedApps: [{ app: 'web', appType: 'frontend' }] }),
};

describe('fleet view', () => {
  it('keeps name, server and condition of every replica at any width', async () => {
    for (const columns of [44, 80, 150]) {
      const { line } = await show([web1, web2Behind], { columns, rows: 24 });
      expect(line('❯')).toMatch(/api\s+web-1\s+Running/);
      expect(line('◐')).toMatch(/api\s+web-2\s+Degraded/);
    }
  });

  it('tells a slow poll from an unreachable server', async () => {
    const { text } = await show([web1, refused, slow]);
    expect(text()).toMatch(/api\s+web-3\s+Unreachable/);
    expect(text()).toMatch(/web\s+web-4\s+Timed out/);
    expect(text()).toContain('1 up  1 timed out  1 down');
    expect(text()).toContain('▲ web-3 unreachable   ▲ web-4 poll timed out');
  });

  it('shows a dead database on a server that runs no app', async () => {
    const db: FakeHost = {
      accessoryNames: ['postgres', 'redis'],
      snapshot: () => fakeServer('db-1', [], {
        accessories: [
          { name: 'postgres', status: 'running', health: 'healthy', image: 'postgres:18' },
          { name: 'redis', status: 'exited', health: '-', image: 'redis:8' },
        ],
      }),
    };
    const { text } = await show([web1, web2Behind, db]);
    expect(text()).toContain('▲ redis on db-1 exited');
    expect(text()).toContain('○ redis  ● postgres');
  });

  it('pages through servers that do not fit', async () => {
    const hosts = ['a', 'b', 'c', 'd', 'e'].map((name): FakeHost => ({ snapshot: () => fakeServer(`srv-${name}`, [fakeApp('api', NEW)]) }));
    const { app, text } = await show(hosts, { columns: 80 });
    expect(text()).toContain('← → 3/5');
    app.press('right');
    expect(text()).toContain('← → 5/5');
    app.press('right');
    expect(text()).toContain('← → 5/5');
  });

  it('keeps the selection in view in a short terminal', async () => {
    const hosts = Array.from({ length: 12 }, (_, n): FakeHost => ({ snapshot: () => fakeServer(`srv-${n + 10}`, [fakeApp('api', NEW)]) }));
    const { app, line } = await show(hosts, { columns: 80, rows: 20 });
    for (let step = 0; step < 11; step += 1) {
      app.press('down');
    }
    expect(line('❯')).toContain('srv-21');
  });

  it('starts on the app given with --app, and opens a click on the selected row', async () => {
    const both: FakeHost = { snapshot: () => fakeServer('web-1', [fakeApp('api', NEW), fakeApp('docs', NEW)]) };
    const { app, line, text } = await show([both], { focusApp: 'docs' });
    expect(line('❯')).toContain('docs');
    const api = app.find('● api');
    expect(api).not.toBeNull();
    app.click(api?.x ?? 0, api?.y ?? 0);
    expect(line('❯')).toContain('api');
    app.click(api?.x ?? 0, api?.y ?? 0);
    expect(text()).toContain('fleet › api › web-1');
  });

  it('rings once when a health check starts failing', async () => {
    const failing: FakeHost = { snapshot: () => fakeServer('web-1', [fakeApp('api', NEW, { health: { status: 'fail', httpCode: 502, responseMs: 4 } })]) };
    const { dashboard, bells, text } = await show([failing]);
    for (let poll = 0; poll < 4; poll += 1) {
      await dashboard.refresh();
    }
    expect(bells()).toBe(1);
    expect(text()).toContain('api on web-1 health failing ×5');
  });
});

describe('replica view', () => {
  it('restarts the selected process only after a yes', async () => {
    const executor = new FollowingExecutor();
    const { app, text } = await show([{ ...web1, executor }]);
    expect(text()).toContain('fleet › api › web-1');
    app.press('enter');
    expect(text()).toContain('Restart api-web on web-1?');
    app.press('n');
    expect(text()).not.toContain('Restart api-web');
    expect(executor.getHistory()).toHaveLength(0);
    app.press('enter');
    app.press('y');
    await expect.poll(text).toContain('Restarted api-web on web-1');
    expect(executor.getHistory().map((entry) => entry.command).join('\n')).toContain("pm2 restart 'api-web'");
  });

  it('ignores a pasted yes', async () => {
    const executor = new FollowingExecutor();
    const { app, text } = await show([{ ...web1, executor }]);
    app.press('enter');
    app.input('\x1b[200~y\r\x1b[201~');
    expect(text()).toContain('Restart api-web on web-1?');
    expect(executor.getHistory()).toHaveLength(0);
  });

  it('reports a restart that failed', async () => {
    const executor = new FollowingExecutor();
    executor.when((command) => command.includes('pm2 restart'), { stdout: '', stderr: 'process not found', exitCode: 1 });
    const { app, text } = await show([{ ...web1, executor }]);
    app.press('enter');
    app.press('y');
    await expect.poll(text).toContain('process not found');
  });

  it('does not act while a deploy holds the lock', async () => {
    const locked: FakeHost = { snapshot: () => fakeServer('web-1', [fakeApp('api', NEW)], { deployLock: { lockedAt: '', ageSeconds: 9 } }) };
    const { app, text } = await show([locked]);
    app.press('enter');
    expect(text()).toContain('A deploy holds the lock on web-1');
    expect(text()).not.toContain('Confirm');
  });

  it('rolls back to a good older release, and refuses the failed and the current one', async () => {
    const executor = new FollowingExecutor();
    const { app, text } = await show([{ ...web1, executor }]);
    app.press('down');
    app.press('enter');
    expect(text()).toContain(`${NEW} is already current`);
    app.press('down');
    app.press('enter');
    expect(text()).toContain('That release failed to deploy');
    app.press('down');
    app.press('enter');
    expect(text()).toContain(`Roll back api to ${OLD}?`);
    app.press('y');
    await expect.poll(text).toContain(`Rolled back api to ${OLD}`);
  });

  it('refuses to roll back one replica of a fleet', async () => {
    const { app, text } = await show([web1, web2Behind]);
    app.press('enter');
    app.press('down');
    app.press('enter');
    expect(text()).toContain("use 'shipnode rollback'");
  });
});

describe('logs view', () => {
  const lines = ['0|api-web  | GET /orders 200', '0|api-web  | Error: boom', '0|api-web  | WARN slow'];
  const withLogs = (name: string): FakeHost => ({
    snapshot: () => fakeServer(name, [fakeApp('api', NEW)]),
    executor: new FollowingExecutor(lines),
  });

  it('merges servers, filters by level, and searches with keys that are shortcuts elsewhere', async () => {
    const { app, text, quits } = await show([withLogs('web-1'), withLogs('web-2')]);
    app.press('f');
    await expect.poll(text).toContain('6 lines');
    expect(text()).toContain('2 err  2 warn');
    app.press('v');
    app.press('v');
    expect(text()).toContain('2 of 6 lines');
    app.press('c');
    app.press('/');
    app.type('q');
    expect(quits()).toBe(0);
    app.press('backspace');
    app.type('orders');
    app.press('enter');
    expect(text()).toContain('2 of 6 lines');
    expect(text()).not.toContain('boom');
    app.press('escape');
    expect(text()).toContain('Apps');
    app.press('q');
    expect(quits()).toBe(1);
  });

  it('says so when nothing can be followed', async () => {
    const { app, text } = await show([refused, { ...slow, executor: null }]);
    app.press('f');
    await expect.poll(text).toContain('No log source could be opened');
  });

  it('follows a server again on its new connection, and keeps the lines', async () => {
    const fleet = fakeFleet([withLogs('web-1')]);
    const [host] = fleet.hosts;
    let changes = 0;
    const { LogFeed } = await import('../../src/cli/monitor/log-feed.js');
    const feed = new LogFeed(fleet.hosts, () => { changes += 1; });
    feed.sync();
    expect(feed.ready).toBe(false);
    feed.open();
    await expect.poll(() => feed.lines().length).toBe(3);
    host.executor = new FollowingExecutor(['0|api-web  | back again']);
    host.generation = 1;
    feed.sync();
    await expect.poll(() => feed.lines().map((line) => line.text)).toEqual(['GET /orders 200', 'Error: boom', 'WARN slow', 'back again']);
    expect(changes).toBeGreaterThan(1);
    feed.close();
  });
});
