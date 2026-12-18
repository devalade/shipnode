export type DeployEventType =
  | 'deploy:start'
  | 'deploy:finish'
  | 'deploy:fail'
  | 'app:start'
  | 'stage'
  | 'setup'
  | 'hook'
  | 'switch'
  | 'start'
  | 'health'
  | 'traffic'
  | 'record'
  | 'app:finish'
  | 'app:fail';

export interface DeployEvent {
  type: DeployEventType;
  app?: string;
  release?: string;
  hook?: string;
  color?: string;
  message?: string;
  at: number;
}

export type DeployEventListener = (event: DeployEvent) => void;
