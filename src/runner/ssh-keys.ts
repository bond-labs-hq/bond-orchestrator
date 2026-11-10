import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import type { EphemeralSSHKey } from '../types.ts';

export interface SavedSSHKeyFile {
  privateKeyPath: string;
  publicKey: string;
}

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

/**
 * D15: Store ephemeral SSH private key in a 0600 file within a 0700 directory.
 */
export function saveEphemeralSSHKeyFile(runId: string, sshKeysDir: string): SavedSSHKeyFile {
  if (!fs.existsSync(sshKeysDir)) {
    fs.mkdirSync(sshKeysDir, { recursive: true, mode: 0o700 });
  } else {
    try {
      fs.chmodSync(sshKeysDir, 0o700);
    } catch {
      // ignore
    }
  }

  const keyPath = path.join(sshKeysDir, `run-${runId}.id_ed25519`);
  if (fs.existsSync(keyPath)) {
    try {
      fs.rmSync(keyPath, { force: true });
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(`${keyPath}.pub`)) {
    try {
      fs.rmSync(`${keyPath}.pub`, { force: true });
    } catch {
      // ignore
    }
  }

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

  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // ignore
  }

  const publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
  return { privateKeyPath: keyPath, publicKey };
}

/**
 * D15: Delete ephemeral SSH private key file on terminal state.
 */
export function deleteEphemeralSSHKeyFile(runId: string, sshKeysDir: string): void {
  const keyPath = path.join(sshKeysDir, `run-${runId}.id_ed25519`);
  try {
    if (fs.existsSync(keyPath)) {
      fs.rmSync(keyPath, { force: true });
    }
    const pubPath = `${keyPath}.pub`;
    if (fs.existsSync(pubPath)) {
      fs.rmSync(pubPath, { force: true });
    }
  } catch {
    // ignore cleanup error
  }
}

/**
 * M-B: Generate a temporary SSH key file for atomic rotation.
 */
export function generateTempSSHKeyFile(
  runId: string,
  sshKeysDir: string
): { tempKeyPath: string; publicKey: string } {
  if (!fs.existsSync(sshKeysDir)) {
    fs.mkdirSync(sshKeysDir, { recursive: true, mode: 0o700 });
  } else {
    try {
      fs.chmodSync(sshKeysDir, 0o700);
    } catch {
      // ignore
    }
  }

  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const tempKeyPath = path.join(sshKeysDir, `run-${runId}.tmp.${nonce}.id_ed25519`);

  execFileSync('ssh-keygen', [
    '-q',
    '-t',
    'ed25519',
    '-N',
    '',
    '-C',
    `bond-app-${runId}-rotated`,
    '-f',
    tempKeyPath,
  ]);

  try {
    fs.chmodSync(tempKeyPath, 0o600);
  } catch {
    // ignore
  }

  const publicKey = fs.readFileSync(`${tempKeyPath}.pub`, 'utf8').trim();
  return { tempKeyPath, publicKey };
}

/**
 * M-B: Atomically commit a temporary SSH key to the final destination path.
 */
export function commitTempSSHKeyFile(tempKeyPath: string, targetKeyPath: string): void {
  fs.renameSync(tempKeyPath, targetKeyPath);
  if (fs.existsSync(`${tempKeyPath}.pub`)) {
    fs.renameSync(`${tempKeyPath}.pub`, `${targetKeyPath}.pub`);
  }
  try {
    fs.chmodSync(targetKeyPath, 0o600);
  } catch {
    // ignore
  }
}

/**
 * M-B: Delete a temporary SSH key on rotation failure.
 */
export function deleteTempSSHKeyFile(tempKeyPath: string): void {
  try {
    if (fs.existsSync(tempKeyPath)) {
      fs.rmSync(tempKeyPath, { force: true });
    }
    const pub = `${tempKeyPath}.pub`;
    if (fs.existsSync(pub)) {
      fs.rmSync(pub, { force: true });
    }
  } catch {
    // ignore
  }
}

/**
 * M-B: Sweep ssh_keys/ directory at boot, removing keys without active runs and stale temp files.
 */
export function sweepOrphanedSSHKeys(activeRunIds: Set<string>, sshKeysDir: string): string[] {
  if (!fs.existsSync(sshKeysDir)) {
    return [];
  }

  const removed: string[] = [];
  const entries = fs.readdirSync(sshKeysDir);

  for (const entry of entries) {
    const fullPath = path.join(sshKeysDir, entry);

    // Remove any leftover temp key files
    if (entry.includes('.tmp.')) {
      try {
        fs.rmSync(fullPath, { force: true });
        removed.push(entry);
      } catch {
        // ignore
      }
      continue;
    }

    // Match run-<id>.id_ed25519 or run-<id>.id_ed25519.pub
    const match = /^run-([a-zA-Z0-9_-]+)\.id_ed25519(?:\.pub)?$/.exec(entry);
    if (match) {
      const runId = match[1];
      if (!activeRunIds.has(runId)) {
        try {
          fs.rmSync(fullPath, { force: true });
          removed.push(entry);
        } catch {
          // ignore
        }
      }
    }
  }

  return removed;
}
