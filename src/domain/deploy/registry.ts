import type { ShipnodeApp, ShipnodeConfig } from '../../shared/types.js';
import { DeployError } from '../../shared/errors.js';
import type { DeploymentStrategy } from './strategy.js';
import { OrangeStrategy } from '../runtime/orange/strategy.js';
import { BackendStrategy } from './backend-strategy.js';
import { FrontendStrategy } from './frontend-strategy.js';

export interface StrategyRegistration {
  name: string;
  matches(app: ShipnodeApp): boolean;
  create(config: ShipnodeConfig, app: ShipnodeApp, cwd: string): DeploymentStrategy;
}

export class StrategyRegistry {
  private registrations: StrategyRegistration[] = [];

  /** Add a strategy at the front, so a custom registration beats the defaults. */
  register(registration: StrategyRegistration): this {
    this.registrations.unshift(registration);
    return this;
  }

  resolve(app: ShipnodeApp): StrategyRegistration {
    const registration = this.registrations.find((candidate) => candidate.matches(app));
    if (registration === undefined) {
      const runtime = app.runtime === undefined ? '' : `, runtime: ${app.runtime}`;
      throw new DeployError(
        `No deployment strategy matches app '${app.name}' (appType: ${app.appType}${runtime})`,
        'strategy',
      );
    }
    return registration;
  }
}

const orangeRegistration: StrategyRegistration = {
  name: 'orange',
  matches: (app) => app.appType === 'backend' && app.runtime === 'orange',
  create: (config, app, cwd) => new OrangeStrategy(config, app, cwd),
};

const backendRegistration: StrategyRegistration = {
  name: 'backend',
  matches: (app) => app.appType === 'backend',
  create: (config, app, cwd) => new BackendStrategy(config, app, cwd),
};

const frontendRegistration: StrategyRegistration = {
  name: 'frontend',
  matches: (app) => app.appType === 'frontend',
  create: (config, app, cwd) => new FrontendStrategy(config, app, cwd),
};

/** Today's resolution order: orange, then backend, then frontend. */
export function defaultStrategyRegistry(): StrategyRegistry {
  return new StrategyRegistry()
    .register(frontendRegistration)
    .register(backendRegistration)
    .register(orangeRegistration);
}
