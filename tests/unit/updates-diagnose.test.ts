// «Hay versión nueva» (the orchestrator asks npm; never in tests) and `bond-app diagnose`
// (a zip of logs and checks without secrets).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { UpdateChecker, isNewer } from '../../src/core/updates.ts';
import { collectDiagnosis, crc32, knownSecrets, tailFile, zipFiles } from '../../src/core/diagnose.ts';
import { initDatabase } from '../../src/db/database.ts';
import { servicePathFor } from '../../src/core/service.ts';

/** The files of a zip written by zipFiles (local headers, deflated). */
function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let off = 0;
  while (buf.readUInt32LE(off) === 0x04034b50) {
    const size = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extra = buf.readUInt16LE(off + 28);
    const crc = buf.readUInt32LE(off + 14);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const data = zlib.inflateRawSync(buf.subarray(off + 30 + nameLen + extra, off + 30 + nameLen + extra + size));
    assert.strictEqual(crc32(data), crc, `crc of ${name}`);
    out[name] = data.toString('utf8');
    off += 30 + nameLen + extra + size;
  }
  assert.strictEqual(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'end of central directory');
  return out;
}

describe('update check', () => {
  it('compares versions (a pre-release is older than its release)', () => {
    assert.strictEqual(isNewer('0.3.1', '0.3.0'), true);
    assert.strictEqual(isNewer('0.10.0', '0.9.9'), true);
    assert.strictEqual(isNewer('0.3.0', '0.3.0'), false);
    assert.strictEqual(isNewer('0.2.9', '0.3.0'), false);
    assert.strictEqual(isNewer('1.0.0', '1.0.0-rc.1'), true);
    assert.strictEqual(isNewer(null, '1.0.0'), false);
  });

  it('asks npm for both packages, says what is newer, and keeps quiet without network', async () => {
    const asked: string[] = [];
    let online = true;
    const u = new UpdateChecker({
      appVersion: '0.3.0',
      bondVersion: async () => '1.17.0',
      latestVersion: async (pkg) => {
        asked.push(pkg);
        if (!online) throw new Error('fetch failed');
        return pkg.endsWith('bond-orchestrator') ? '0.3.1' : '1.17.0';
      },
      now: () => Date.parse('2026-11-27T09:00:00Z'),
    });
    assert.strictEqual(u.get().available, false, 'nothing known before the first check');
    const s = await u.check();
    assert.deepStrictEqual(asked.sort(), ['@bond-labs-hq/bond', '@bond-labs-hq/bond-orchestrator']);
    assert.deepStrictEqual(s.bond_app, { installed: '0.3.0', latest: '0.3.1', update: true });
    assert.deepStrictEqual(s.bond, { installed: '1.17.0', latest: '1.17.0', update: false });
    assert.strictEqual(s.available, true);
    online = false;
    const off = await u.check();
    assert.strictEqual(off.error, 'fetch failed');
    assert.strictEqual(off.bond_app.latest, '0.3.1', 'the last good answer stays');
  });
});

describe('bond-app diagnose', () => {
  it('writes a zip any unzip reads', () => {
    const files = unzip(zipFiles([{ name: 'a.txt', content: 'hola\n'.repeat(1000) }, { name: 'dir/ñ.json', content: '{"x":1}' }]));
    assert.deepStrictEqual(Object.keys(files), ['a.txt', 'dir/ñ.json']);
    assert.strictEqual(files['a.txt'].length, 5000);
  });

  it('keeps the end of a big log, from a line start', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-diag-tail-'));
    const f = path.join(dir, 'x.log');
    fs.writeFileSync(f, Array.from({ length: 100 }, (_, i) => `linea ${i}`).join('\n'));
    const t = tailFile(f, 50)!;
    assert.match(t, /^\[… \d+ bytes anteriores omitidos\]\nlinea \d+/);
    assert.match(t, /linea 99$/);
    assert.strictEqual(tailFile(path.join(dir, 'missing.log')), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('no token or stored credential ends up in the zip or the issue', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-diag-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-diag-home-'));
    const apiToken = 'a'.repeat(48);
    const pat = 'azdevopsPAT0123456789abcdefXYZ';
    const refresh = 'rt-Zx9secretRefreshToken0123';
    fs.writeFileSync(path.join(dataDir, 'token'), apiToken);
    const db = initDatabase(path.join(dataDir, 'bond-app.sqlite'));
    db.prepare("INSERT INTO agent_credentials (agent, provider, config_json, updated_at) VALUES ('azure-login', 'device-code', ?, 'x')")
      .run(JSON.stringify({ version: 1, msal: JSON.stringify({ RefreshToken: { k: { secret: refresh } } }), profile: '{}' }));
    db.prepare("INSERT INTO agent_credentials (agent, provider, config_json, updated_at) VALUES ('codex', 'chatgpt', ?, 'x')").run(pat);
    (db as unknown as DatabaseSync).close();
    fs.writeFileSync(path.join(dataDir, 'orchestrator.log'), [
      `[bond-orchestrator] Orchestrator listening`,
      `Authorization: Bearer ${apiToken}`,
      `clone https://x-access-token:ghs_${'b'.repeat(36)}@github.com/o/r.git`,
      `pat ${pat} and refresh ${refresh}`,
      'Error: spawn docker ENOENT',
    ].join('\n'));
    fs.writeFileSync(path.join(dataDir, 'login-codex.log'), `2026-11-27 codex error: Timeout waiting for codex OAuth URL with ${pat}\n`);
    const secrets = knownSecrets(dataDir);
    assert.ok(secrets.includes(apiToken) && secrets.includes(pat) && secrets.includes(refresh), 'reads the token file and the credentials');
    const doctorJson = JSON.stringify({ platform: 'macos', checks: [{ status: 'fail', name: 'Docker', detail: 'docker not found', fix: 'start OrbStack' }, { status: 'ok', name: 'Node.js', detail: '22' }] });
    const d = await collectDiagnosis({ dataDir, appHome: home, doctorJson, version: '0.3.1', service: { status: '{"active":false}', unitPath: null } });
    const files = unzip(d.zip);
    assert.ok(['info.txt', 'doctor.json', 'orchestrator.log', 'runs.json', 'service/status.txt'].every((f) => f in files), Object.keys(files).join(','));
    const all = Object.values(files).join('\n') + d.summary;
    for (const s of [apiToken, pat, refresh, `ghs_${'b'.repeat(36)}`]) assert.ok(!all.includes(s), `leaked ${s.slice(0, 6)}…`);
    assert.match(files['orchestrator.log'], /spawn docker ENOENT/);
    assert.match(files['logins/login-codex.log'], /Timeout waiting for codex OAuth URL with \*\*\*/, 'the logins, redacted');
    assert.match(files['info.txt'], /^tmux /m);
    assert.doesNotMatch(d.summary, /## Últimos runs/, 'no runs: no section');
    assert.match(d.summary, /## Login: codex \(último intento\)[\s\S]*Timeout waiting for codex OAuth URL with \*\*\*/, 'the issue text carries the logins too');
    assert.match(d.summary, /✗ \*\*Docker\*\*: docker not found \(arreglo: start OrbStack\)/);
    assert.doesNotMatch(d.summary, /Node\.js/, 'only what is not ok');
    assert.match(d.summary, /spawn docker ENOENT/, 'the end of the orchestrator log');
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('the service PATH (launchd starts it with a minimal one)', () => {
  it('keeps the installer’s PATH, then node’s folder and the usual ones; nothing relative or repeated', () => {
    const mac = servicePathFor('/Users/a/bin:./rel:/usr/bin', '/opt/homebrew/bin/node', '/Users/a', 'darwin')!.split(':');
    assert.deepStrictEqual(mac.slice(0, 3), ['/Users/a/bin', '/usr/bin', '/opt/homebrew/bin']);
    assert.ok(mac.includes('/Users/a/.orbstack/bin') && mac.includes('/Users/a/.local/bin'));
    assert.ok(!mac.includes('./rel'));
    assert.strictEqual(new Set(mac).size, mac.length);
    assert.ok(!servicePathFor('/usr/bin', '/usr/bin/node', '/home/a', 'linux')!.includes('orbstack'));
    assert.strictEqual(servicePathFor('C:\\x', 'C:\\node.exe', 'C:\\Users\\a', 'win32'), undefined);
  });
});

describe('an orchestrator started by hand logs to orchestrator.log too (issue #8)', () => {
  it('copies console output to the data dir’s log, and still prints it', async () => {
    const { teeConsoleToLog } = await import('../../src/cli.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-tee-'));
    const saved = { log: console.log, error: console.error, warn: console.warn };
    const printed: string[] = [];
    console.log = (...a: unknown[]) => { printed.push(a.join(' ')); };
    console.error = (...a: unknown[]) => { printed.push(a.join(' ')); };
    try {
      teeConsoleToLog(dir);
      console.log('[bond-orchestrator] Orchestrator listening');
      console.error(new Error('team launch failed'));
    } finally {
      Object.assign(console, saved);
    }
    const log = fs.readFileSync(path.join(dir, 'orchestrator.log'), 'utf8');
    assert.match(log, /started by hand \(bond-orchestrator start\)/);
    assert.match(log, /\[bond-orchestrator\] Orchestrator listening/);
    assert.match(log, /Error: team launch failed/);
    assert.strictEqual(printed.length, 2, 'the terminal still shows it');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('revealIssueAndZipCommands opens browser and file manager per platform', async () => {
    const { revealIssueAndZipCommands } = await import('../../src/cli.ts');
    const url = 'https://github.com/bond-labs-hq/bond-orchestrator/issues/14';
    assert.deepStrictEqual(revealIssueAndZipCommands(url, 'C:\\Users\\Admin\\.bond-app\\diagnostics\\d.zip', 'win32'), [
      { cmd: 'cmd', args: ['/c', 'start', '', url] },
      { cmd: 'explorer', args: ['/select,C:\\Users\\Admin\\.bond-app\\diagnostics\\d.zip'] },
    ]);
    assert.deepStrictEqual(revealIssueAndZipCommands(url, '/Users/a/.bond-app/diagnostics/d.zip', 'darwin'), [
      { cmd: 'open', args: [url] },
      { cmd: 'open', args: ['-R', '/Users/a/.bond-app/diagnostics/d.zip'] },
    ]);
    assert.deepStrictEqual(revealIssueAndZipCommands(url, '/home/a/.bond-app/diagnostics/d.zip', 'linux'), [
      { cmd: 'xdg-open', args: [url] },
      { cmd: 'xdg-open', args: ['/home/a/.bond-app/diagnostics'] },
    ]);
  });
});
