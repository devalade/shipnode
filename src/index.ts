export { shipnode, app, defineConfig, ShipnodeAppBuilder } from './config/builder.js';
export {
  server,
  fleet,
  backend,
  frontend,
  worker,
  postgres,
  redis,
  isResource,
} from './compose/resources.js';
export type {
  Resource,
  ServerResource,
  FleetResource,
  AppResource,
  AccessoryResource,
} from './compose/resources.js';
export { isComposition } from './compose/compile.js';
export type { Composition, CompositionOptions } from './compose/compile.js';
export type { ResourceInput } from './compose/graph.js';
export type { CompositionIssue } from './compose/errors.js';
export type { ShipnodeConfig, ShipnodeApp, SshConfig, Pm2Config, Pm2App, HealthCheckConfig, DatabaseConfig, HookContext, HookFn, AppType, PkgManager } from './shared/types.js';
export { loadConfig } from './config/loader.js';
export { detectFramework, detectPkgManager, parsePackageJson } from './domain/framework/detector.js';
export type { FrameworkDetectionResult } from './shared/types.js';
