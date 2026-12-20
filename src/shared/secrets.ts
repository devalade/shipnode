export type SecretsMode = 'required' | 'optional';

const MASK = '********';

function looksLikeSecretKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    upper.includes('PASSWORD') ||
    upper.includes('SECRET') ||
    upper.includes('TOKEN') ||
    upper.endsWith('KEY') ||
    upper === 'PASSWORD'
  );
}

export function maskSecret(key: string, value: string): string {
  if (looksLikeSecretKey(key)) {
    return MASK;
  }
  return value.replace(/(:\/\/[^:/@\s]+:)[^@\s]+@/g, `$1${MASK}@`);
}
