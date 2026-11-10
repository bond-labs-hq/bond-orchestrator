import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { EphemeralSSHKey } from '../types.ts';

export function generateEphemeralSSHKey(runId: string, scratchBaseDir?: string): EphemeralSSHKey {
  const base = scratchBaseDir || process.env.XDG_RUNTIME_DIR || os.tmpdir();
  const tempDir = fs.mkdtempSync(path.join(base, `bond-key-${runId}-`));
  fs.chmodSync(tempDir, 0o700);

  const keyPath = path.join(tempDir, 'id_ed25519');
  try {
    execFileSync('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      `bond-app-${runId}`,
      '-f',
      keyPath,
    ]);

    const privateKey = fs.readFileSync(keyPath, 'utf8');
    const publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();

    return { privateKey, publicKey };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on temp keydir
    }
  }
}
