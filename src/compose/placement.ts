import { createHash } from 'node:crypto';

function score(appName: string, serverName: string): string {
  return createHash('sha256').update(`${appName}:${serverName}`).digest('hex');
}

export function pickReplicas(
  appName: string,
  serverNames: readonly string[],
  count: number,
): string[] {
  if (count >= serverNames.length) {
    return [...serverNames];
  }
  if (count <= 0) {
    return [];
  }
  const ranked = serverNames
    .map((serverName) => ({
      serverName,
      score: score(appName, serverName),
    }))
    .sort((a, b) => {
      if (a.score !== b.score) {
        return a.score < b.score ? 1 : -1;
      }
      if (a.serverName !== b.serverName) {
        return a.serverName < b.serverName ? -1 : 1;
      }
      return 0;
    });
  const chosen = new Set(ranked.slice(0, count).map((entry) => entry.serverName));
  return serverNames.filter((serverName) => chosen.has(serverName));
}
