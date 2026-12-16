import { existsSync } from 'node:fs';
import { config as dotenvConfig } from 'dotenv';
import { Result } from '../shared/types.js';

const PLACEHOLDER_RE = /^(replace-me|your[_-]|changeme|example|dummy)/i;

export interface LoadEnvOptions {
  readonly envPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export function parseEnvArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--env') {
      return argv[i + 1]?.trim() || undefined;
    }
    if (arg?.startsWith('--env=')) {
      return arg.slice('--env='.length).trim() || undefined;
    }
  }
  return undefined;
}

export function isPlaceholderSecret(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? '';
  return !trimmed || PLACEHOLDER_RE.test(trimmed);
}

export function redactSecret(text: string, secret: string | undefined): string {
  const trimmed = secret?.trim();
  if (!trimmed) return text;
  return text.split(trimmed).join('[REDACTED]');
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    result = redactSecret(result, secret);
  }
  return result;
}

export function collectSecretEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!v?.trim()) continue;
    if (
      k === 'DISCORD_BOT_TOKEN' ||
      k === 'OPENROUTER_API_KEY' ||
      k === 'JEV_API_KEY' ||
      /^TYPESAFE_[A-Z0-9_]*KEY$/i.test(k) ||
      /(?:API_KEY|BOT_TOKEN|SECRET)$/i.test(k)
    ) {
      values.push(v.trim());
    }
  }
  return values;
}

export function loadEnvFile(options: LoadEnvOptions = {}): Result<string | null, string> {
  const targetEnv = options.env ?? process.env;
  const explicit = options.envPath?.trim() || targetEnv.DOTENV_CONFIG_PATH?.trim();

  if (explicit) {
    if (!existsSync(explicit)) {
      return Result.err(`Env file not found: ${explicit}`);
    }
    const parsed = dotenvConfig({ path: explicit, override: false, processEnv: targetEnv, quiet: true });
    if (parsed.error) {
      return Result.err(`Failed to load env file (${explicit}): ${parsed.error.message}`);
    }
    return Result.ok(explicit);
  }

  if (existsSync('.env')) {
    const parsed = dotenvConfig({ path: '.env', override: false, processEnv: targetEnv, quiet: true });
    if (parsed.error) {
      return Result.err(`Failed to load .env: ${parsed.error.message}`);
    }
    return Result.ok('.env');
  }

  return Result.ok(null);
}
