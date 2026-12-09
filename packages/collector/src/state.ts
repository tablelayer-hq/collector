import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { generateKeyPair, publicKeyFromPrivate, sha256Hex } from '@ctx/protocol';
import type { Credentials } from '@ctx/connector-kit';

// Local state directory: signing key, registration, egress log, cursors.

export const Registration = z.object({
  collectorId: z.string(),
  workspaceId: z.string(),
  serverUrl: z.string(),
  token: z.string(),
  keyFingerprint: z.string(),
  policyVersion: z.number().int().nonnegative().default(0),
  serverPolicy: z.unknown(),
});
export type Registration = z.infer<typeof Registration>;

export class StateDir {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  async ensure(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  async signingKey(create = false): Promise<{ privateKeyPem: string; publicKey: string }> {
    const path = join(this.dir, 'signing.key');
    try {
      const privateKeyPem = await readFile(path, 'utf8');
      return { privateKeyPem, publicKey: publicKeyFromPrivate(privateKeyPem) };
    } catch (err) {
      if (!create) throw err;
      await this.ensure();
      const kp = generateKeyPair();
      await writeFile(path, kp.privateKeyPem, { mode: 0o600 });
      await chmod(path, 0o600);
      return kp;
    }
  }

  async registration(): Promise<Registration | null> {
    try {
      return Registration.parse(JSON.parse(await readFile(join(this.dir, 'collector.json'), 'utf8')));
    } catch {
      return null;
    }
  }

  credentials(): CredentialStore {
    return new CredentialStore(this.dir);
  }

  async saveRegistration(reg: Registration): Promise<void> {
    await this.ensure();
    await writeFile(join(this.dir, 'collector.json'), JSON.stringify(reg, null, 2), { mode: 0o600 });
  }
}

/**
 * OAuth tokens per source, from `auth <source>`, in `<state>/credentials/<source>.json`
 * (mode 0600). They never leave the machine.
 */
export class CredentialStore {
  readonly dir: string;
  constructor(stateDir: string) {
    this.dir = join(stateDir, 'credentials');
  }

  private path(sourceId: string): string {
    if (!/^[A-Za-z0-9_.-]+$/.test(sourceId)) throw new Error(`invalid source id: ${sourceId}`);
    return join(this.dir, `${sourceId}.json`);
  }

  async load(sourceId: string): Promise<Credentials | null> {
    try {
      return JSON.parse(await readFile(this.path(sourceId), 'utf8')) as Credentials;
    } catch {
      return null;
    }
  }

  async save(sourceId: string, credentials: Credentials): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // Write then rename, so a crash mid-refresh never leaves half a token file.
    const tmp = `${this.path(sourceId)}.tmp`;
    await writeFile(tmp, JSON.stringify(credentials, null, 2), { mode: 0o600 });
    await rename(tmp, this.path(sourceId));
  }
}

export const fingerprint = (publicKey: string) => `sha256:${sha256Hex(Buffer.from(publicKey, 'base64')).slice(0, 32)}`;
