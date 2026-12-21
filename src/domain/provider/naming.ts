function sanitizeName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

/** `<project>-<fleet>-<n>`, as a valid hostname. */
export function serverName(project: string, fleet: string, index: number): string {
  return sanitizeName(`${project}-${fleet}-${index}`);
}

/** The inverse of `serverName`; undefined when the name is not one of the fleet's. */
export function serverIndex(name: string, project: string, fleet: string): number | undefined {
  const prefix = sanitizeName(`${project}-${fleet}-`);
  if (!name.startsWith(prefix)) {
    return undefined;
  }
  const rest = name.slice(prefix.length);
  return /^\d+$/.test(rest) ? Number(rest) : undefined;
}
