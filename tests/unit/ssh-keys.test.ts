import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateEphemeralSSHKey,
  saveEphemeralSSHKeyFile,
  deleteEphemeralSSHKeyFile,
  generateTempSSHKeyFile,
  commitTempSSHKeyFile,
  deleteTempSSHKeyFile,
  sweepOrphanedSSHKeys,
} from '../../src/runner/ssh-keys.ts';

describe('Ephemeral SSH Keys (D15)', () => {
  it('generates a valid ed25519 keypair for remote herdr attachment and cleans up temp files', () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-scratch-test-'));
    try {
      const key = generateEphemeralSSHKey('test-run-1', scratchDir);

      assert.ok(key.privateKey);
      assert.ok(key.publicKey);

      assert.ok(key.privateKey.includes('BEGIN OPENSSH PRIVATE KEY'));
      assert.ok(key.publicKey.startsWith('ssh-ed25519 '));
      assert.ok(key.publicKey.endsWith('bond-app-test-run-1'));

      // Check that no temporary key subdirectories remain in scratchDir
      const remainingFiles = fs.readdirSync(scratchDir);
      assert.strictEqual(remainingFiles.length, 0);
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('saves key to a 0600 file inside a 0700 dir and deletes at terminal state (D15)', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-d15-test-'));
    const sshKeysDir = path.join(tempDir, 'ssh_keys');

    try {
      const keyInfo = saveEphemeralSSHKeyFile('run-d15-1', sshKeysDir);
      assert.ok(keyInfo.privateKeyPath);
      assert.ok(keyInfo.publicKey.startsWith('ssh-ed25519 '));
      assert.ok(fs.existsSync(keyInfo.privateKeyPath));

      // Check permissions: dir 0700, file 0600
      const dirStat = fs.statSync(sshKeysDir);
      assert.strictEqual(dirStat.mode & 0o777, 0o700);

      const fileStat = fs.statSync(keyInfo.privateKeyPath);
      assert.strictEqual(fileStat.mode & 0o777, 0o600);

      // Delete file
      deleteEphemeralSSHKeyFile('run-d15-1', sshKeysDir);
      assert.strictEqual(fs.existsSync(keyInfo.privateKeyPath), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('performs atomic rotation with temp key, commit, and sweep at boot (M-B)', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-mb-test-'));
    const sshKeysDir = path.join(tempDir, 'ssh_keys');

    try {
      // 1. Generate temp key
      const tempKey = generateTempSSHKeyFile('run-mb-1', sshKeysDir);
      assert.ok(tempKey.tempKeyPath.includes('.tmp.'));
      assert.ok(fs.existsSync(tempKey.tempKeyPath));
      assert.ok(fs.existsSync(`${tempKey.tempKeyPath}.pub`));

      // 2. Commit temp key to target path
      const targetPath = path.join(sshKeysDir, 'run-run-mb-1.id_ed25519');
      commitTempSSHKeyFile(tempKey.tempKeyPath, targetPath);
      assert.strictEqual(fs.existsSync(tempKey.tempKeyPath), false);
      assert.ok(fs.existsSync(targetPath));
      assert.ok(fs.existsSync(`${targetPath}.pub`));

      // 3. Test failure path: delete temp key
      const failedTempKey = generateTempSSHKeyFile('run-mb-fail', sshKeysDir);
      assert.ok(fs.existsSync(failedTempKey.tempKeyPath));
      deleteTempSSHKeyFile(failedTempKey.tempKeyPath);
      assert.strictEqual(fs.existsSync(failedTempKey.tempKeyPath), false);

      // 4. Test sweep: leftover temp file and orphan active run key
      const leftoverTemp = generateTempSSHKeyFile('run-stale', sshKeysDir);
      saveEphemeralSSHKeyFile('run-orphan-999', sshKeysDir);

      // Active runs only has 'run-mb-1'
      const activeRunIds = new Set(['run-mb-1']);
      const swept = sweepOrphanedSSHKeys(activeRunIds, sshKeysDir);
      assert.ok(swept.length >= 2);
      assert.strictEqual(fs.existsSync(leftoverTemp.tempKeyPath), false);
      assert.strictEqual(fs.existsSync(path.join(sshKeysDir, 'run-run-orphan-999.id_ed25519')), false);
      assert.ok(fs.existsSync(targetPath));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
