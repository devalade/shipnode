import { describe, it, expect } from 'vitest';
import { Effect, Exit } from 'effect';
import { ShipnodeBuilder } from '../../src/config/builder.js';
import { generateBackendCaddyfile } from '../../src/services/caddy.service.js';
import { findUnsupportedBindings } from '../../src/domain/runtime/orange/package.js';
import { ensureEngine } from '../../src/domain/runtime/orange/engine.js';
import { RemoteCommandFailed } from '../../src/domain/runtime/orange/errors.js';
import { Remote } from '../../src/domain/runtime/orange/services.js';
import { asOrangeApp } from '../../src/domain/runtime/orange/strategy.js';

function orangeConfig() {
  return new ShipnodeBuilder()
    .orange({ config: 'wrangler.deploy.jsonc' })
    .ssh({ host: '1.2.3.4', user: 'ubuntu' })
    .deployTo('/var/www/ttt')
    .pm2('ttt')
    .port(3010)
    .domain('ttt.example.com')
    .plainHttp()
    .build();
}

/** A fake server: records commands, fails the ones `fail` matches. */
function fakeRemote(opts: { docker?: boolean; fail?: (cmd: string) => boolean } = {}) {
  const ran: string[] = [];
  const service: Remote['Service'] = {
    host: '1.2.3.4',
    run: (step, command) => {
      ran.push(command);
      return opts.fail?.(command)
        ? Effect.fail(new RemoteCommandFailed({ step, detail: 'boom' }))
        : Effect.succeed('');
    },
    test: () => Effect.succeed(opts.docker ?? true),
  };
  return { ran, service };
}

describe('orange runtime config', () => {
  it('.orange() makes a backend app on the orange runtime', () => {
    const app = orangeConfig().apps[0];
    expect(app.appType).toBe('backend');
    expect(app.runtime).toBe('orange');
    expect(app.orange).toEqual({ config: 'wrangler.deploy.jsonc', engineImage: 'rivetdev/engine:3.1.1' });
  });

  it('rejects an orange app without a web port', () => {
    expect(() => new ShipnodeBuilder().orange().ssh({ host: '1.2.3.4', user: 'u' }).deployTo('/srv/x').pm2('x').build())
      .toThrow(/runtime 'orange' requires a backend web app/);
  });

  it('runs the web process as orange serve from the worker directory', () => {
    const config = orangeConfig();
    const app = asOrangeApp(config, config.apps[0]);
    expect(app.appRoot).toBe('worker');
    expect(app.pm2?.apps[0].command).toBe(
      'node --env-file=/var/www/ttt/ttt/shared/.rivet.env ../dist/bin.js serve --config wrangler.deploy.jsonc',
    );
  });

  it('plainHttp serves the domain without claiming a certificate', () => {
    const app = orangeConfig().apps[0];
    expect(generateBackendCaddyfile(app, 3010)).toMatch(/^http:\/\/ttt\.example\.com \{/);
  });
});

describe('findUnsupportedBindings', () => {
  it('finds bindings OpenOrange cannot run, ignoring comments', () => {
    const config = `{
      // "vectorize": [] is commented out
      "images": { "binding": "IMAGES" },
      "artifacts": [{ "binding": "ARTIFACTS" }],
      "d1_databases": []
    }`;
    expect(findUnsupportedBindings(config)).toEqual(['images', 'artifacts']);
  });
});

describe('ensureEngine', () => {
  const input = { image: 'rivetdev/engine:3.1.1', endpointFile: '/srv/app/shared/.rivet.env' };

  it('starts the engine, waits for health, creates the pool, writes the endpoint', async () => {
    const remote = fakeRemote();
    await Effect.runPromise(ensureEngine(input).pipe(Effect.provideService(Remote, remote.service)));
    expect(remote.ran).toHaveLength(5);
    expect(remote.ran[1]).toContain('-p 127.0.0.1:6420:6420');
    expect(remote.ran[3]).toContain('/pools/default?namespace=default');
    expect(remote.ran[4]).toContain('/srv/app/shared/.rivet.env');
  });

  it('fails with DockerMissing when the server has no docker', async () => {
    const remote = fakeRemote({ docker: false });
    const exit = await Effect.runPromiseExit(ensureEngine(input).pipe(Effect.provideService(Remote, remote.service)));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain('DockerMissing');
    expect(remote.ran).toHaveLength(0);
  });
});

describe('rsyncRemoteShell', () => {
  it('passes the configured identity file to rsync', async () => {
    const { rsyncRemoteShell } = await import('../../src/infrastructure/ssh/rsync.js');
    expect(rsyncRemoteShell({ port: 22 })).toBe('ssh -p 22');
    expect(rsyncRemoteShell({ port: 2222, identityFile: '/k/levi' })).toBe("ssh -p 2222 -i '/k/levi' -o IdentitiesOnly=yes");
  });
});
