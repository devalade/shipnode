export type SecretsMode = 'required' | 'optional';

export const UNRESOLVED_SECRET = '__SHIPNODE_UNRESOLVED_SECRET__';

export function containsUnresolvedSecret(text: string): boolean {
  return text.includes(UNRESOLVED_SECRET);
}

const MASK = '********';
const GENERATED_MASK = '(generated on the server)';

function looksLikeSecretKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    upper.includes('PASSWORD') ||
    upper.includes('SECRET') ||
    upper.includes('TOKEN') ||
    upper.endsWith('KEY') ||
    upper === 'PASSWORD' ||
    upper === 'REDISCLI_AUTH'
  );
}

export function maskSecret(key: string, value: string): string {
  if (containsUnresolvedSecret(value)) {
    return GENERATED_MASK;
  }
  if (looksLikeSecretKey(key)) {
    return MASK;
  }
  return value.replace(/(:\/\/[^:/@\s]*:)[^@\s]+@/g, `$1${MASK}@`);
}
