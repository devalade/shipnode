import { shellQuote } from '../domain/observe/script.js';

export const PROJECT_LABEL = 'shipnode.project';
export const BALANCER_PROJECT_PREFIX = '# shipnode project: ';

const SAFE_PROJECT_NAME = /^[A-Za-z0-9_-]{1,100}$/;

export function projectMarkerPath(appPath: string): string {
  return `${appPath}/.shipnode/project`;
}

export function isSafeProjectName(name: string): boolean {
  return SAFE_PROJECT_NAME.test(name);
}

export function writeProjectMarkerCommand(appPath: string, project: string): string {
  return `mkdir -p ${shellQuote(`${appPath}/.shipnode`)} && ` +
    `printf '%s\\n' ${shellQuote(project)} > ${shellQuote(projectMarkerPath(appPath))}`;
}

export function balancerProjectHeader(project: string | undefined): string {
  if (project === undefined || !isSafeProjectName(project)) {
    return '';
  }
  return `${BALANCER_PROJECT_PREFIX}${project}\n`;
}

export function parseBalancerProject(firstLine: string): string | undefined {
  if (!firstLine.startsWith(BALANCER_PROJECT_PREFIX)) {
    return undefined;
  }
  const name = firstLine.slice(BALANCER_PROJECT_PREFIX.length).replace(/\r?\n$/, '');
  return isSafeProjectName(name) ? name : undefined;
}
