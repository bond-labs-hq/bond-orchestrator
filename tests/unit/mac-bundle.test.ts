import { describe, it } from 'node:test';
import assert from 'node:assert';

import { prepareMacBundle } from '../../src/core/setup-install.ts';
import type { CommandOutput } from '../../src/core/doctor.ts';

const BUNDLE = '/Users/x/Applications/.bond-app.tmp-1';
const BIN = '/Users/x/.local/bin';
const ok = (stdout = '', stderr = ''): CommandOutput => ({ ok: true, stdout, stderr });
const fail = (stderr: string): CommandOutput => ({ ok: false, stdout: '', stderr, error: stderr });

/** A fake runCommand: `codesign -dvv` answers `shown`; anything in `failing` fails. */
function fake(shown: CommandOutput, failing: string[] = []) {
  const calls: string[] = [];
  const run = async (cmd: string, args: string[]): Promise<CommandOutput> => {
    const line = `${cmd} ${args.join(' ')}`;
    calls.push(line);
    if (args[0] === '-dvv') return shown;
    if (failing.some((f) => line.includes(f))) return fail(`${cmd} failed`);
    return ok();
  };
  return { run, calls };
}

describe('prepareMacBundle (what install.sh does to Bond.app)', () => {
  it('an unsigned bundle gets PATH in Info.plist, then an ad hoc signature', async () => {
    const { run, calls } = fake(fail(`${BUNDLE}: code object is not signed at all`));
    const res = await prepareMacBundle(BUNDLE, BIN, run);
    assert.deepStrictEqual(res, { ok: true, signature: 'adhoc' });
    assert.deepStrictEqual(calls.slice(1), [
      `/usr/libexec/PlistBuddy -c Add :LSEnvironment:PATH string ${BIN}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin ${BUNDLE}/Contents/Info.plist`,
      `/usr/bin/codesign --force --sign - ${BUNDLE}`,
    ]);
  });

  it('an ad hoc bundle (the release builds) is signed again after the plist edit', async () => {
    const { run, calls } = fake(ok('', 'Executable=/x/Bond\nSignature=adhoc\nTeamIdentifier=not set'));
    const res = await prepareMacBundle(BUNDLE, BIN, run);
    assert.deepStrictEqual(res, { ok: true, signature: 'adhoc' });
    assert.ok(calls.at(-1)?.startsWith('/usr/bin/codesign --force --sign -'), calls.join('\n'));
  });

  it('PATH already in the plist: Set instead of Add', async () => {
    const { run, calls } = fake(ok('', 'Signature=adhoc'), ['PlistBuddy -c Add']);
    const res = await prepareMacBundle(BUNDLE, BIN, run);
    assert.strictEqual(res.ok, true);
    assert.ok(calls.some((c) => c.includes('-c Set :LSEnvironment:PATH')), calls.join('\n'));
  });

  it('a Developer ID bundle is never changed, only verified', async () => {
    const { run, calls } = fake(ok('', 'Authority=Developer ID Application: Bond Labs (ABC)\nAuthority=Apple Root CA'));
    const res = await prepareMacBundle(BUNDLE, BIN, run);
    assert.deepStrictEqual(res, { ok: true, signature: 'developer-id' });
    assert.deepStrictEqual(calls.slice(1), [`/usr/bin/codesign --verify --deep --strict ${BUNDLE}`]);
  });

  it('a signature it cannot read stops the install', async () => {
    const { run, calls } = fake(fail('codesign: something unexpected'));
    const res = await prepareMacBundle(BUNDLE, BIN, run);
    assert.strictEqual(res.ok, false);
    assert.strictEqual(calls.length, 1);
  });

  it('a failed ad hoc signature is reported', async () => {
    const { run } = fake(ok('', 'Signature=adhoc'), ['--force --sign']);
    const res = await prepareMacBundle(BUNDLE, BIN, run);
    assert.strictEqual(res.ok, false);
    assert.match(!res.ok ? res.error : '', /ad hoc signing/);
  });
});
