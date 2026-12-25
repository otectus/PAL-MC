/**
 * Credential and key files. Never read, searched, attached or sent, even when named exactly; the user
 * can still open them in their own editor. Patterns: exact names, "*suffix" or "prefix*".
 */
export const credentialPatterns = ['.env', '.env.*', '*.env', '*.pem', '*.key', '*.p12', '*.pfx', '*.keystore', '*.jks', '*.kdbx', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.htpasswd', 'credentials', 'credentials.json', 'provider-credentials.json', 'secrets.json', 'secrets.yaml', 'secrets.yml', '*.gpg', 'known_hosts', 'authorized_keys'];
export function credentialName(name: string) {
  const lower = name.toLowerCase();
  return credentialPatterns.some(pattern => pattern.startsWith('*') ? lower.endsWith(pattern.slice(1)) : pattern.endsWith('*') ? lower.startsWith(pattern.slice(0, -1)) : lower === pattern);
}
