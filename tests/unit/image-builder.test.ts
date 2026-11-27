import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  rebuildRunnerImage,
  stageBuildContext,
  validateRunnerAgents,
  InvalidVersionError,
  InvalidBuildOptionsError,
  RunnerBuildError,
  type DockerExec,
} from '../../src/runner/image-builder.ts';

/**
 * Review M4: the REAL rebuildRunnerImage function is tested with a fake execFile;
 * no docker build is ever run here (limit of the phase).
 */
describe('image-builder: rebuildRunnerImage (real function, fake execFile)', () => {
  interface Call {
    file: string;
    args: string[];
    options: Record<string, unknown>;
  }
  const calls: Call[] = [];
  const okExec: DockerExec = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: '', stderr: '' };
  };

  it('uses the classic builder, --pull, a timeout and the runner context', async () => {
    calls.length = 0;
    await rebuildRunnerImage('bond-app-runner:test', {}, okExec);
    assert.strictEqual(calls.length, 1);
    const { file, args, options } = calls[0];
    assert.strictEqual(file, 'docker');
    assert.strictEqual(args[0], 'build');
    assert.ok(args.includes('--pull'), 'M4: base image re-resolved');
    assert.ok(args.includes('-t') && args.includes('bond-app-runner:test'));
    assert.ok(String(args.at(-1)).endsWith('runner'), 'build context is runner/');
    const env = (options as { env: Record<string, string> }).env;
    assert.strictEqual(env.DOCKER_BUILDKIT, '0', 'M4: no buildx on this machine (P0)');
    const timeout = (options as { timeout: number }).timeout;
    assert.ok(Number.isFinite(timeout) && timeout > 0, 'M4: bounded build time');
  });

  it('passes validated version overrides as --build-arg', async () => {
    calls.length = 0;
    await rebuildRunnerImage(
      'img:1',
      { bond: '1.15.0', hc: '0.1.20', hc_sha256: 'a'.repeat(64), pi: '1.6.0-beta_2' },
      okExec
    );
    const args = calls[0].args;
    assert.ok(args.includes('BOND_VERSION=1.15.0'));
    assert.ok(args.includes('HC_VERSION=0.1.20'));
    assert.ok(args.includes(`HC_SHA256=${'a'.repeat(64)}`));
    assert.ok(args.includes('PI_VERSION=1.6.0-beta_2'));
    // every --build-arg is immediately followed by its KEY=value pair (AGENTS always comes too)
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--build-arg') {
        assert.match(args[i + 1], /^(BOND_VERSION|HC_VERSION|HC_SHA256|PI_VERSION|AGENTS|TOOLS|APT_EXTRA|RECIPE)=/);
      }
    }
  });

  it('rejects versions outside ^[A-Za-z0-9._-]+$ without invoking docker', async () => {
    calls.length = 0;
    for (const bad of ['1.0; rm -rf /', 'a b', 'v$(x)', '', 'a\nb']) {
      await assert.rejects(
        () => rebuildRunnerImage('img:1', { pi: bad }, okExec),
        InvalidVersionError,
        `must reject '${bad}'`
      );
    }
    assert.strictEqual(calls.length, 0, 'docker never invoked for invalid versions');
  });

  it('requires hc and hc_sha256 together and a 64-hex checksum (P2 debt N1)', async () => {
    calls.length = 0;
    await assert.rejects(() => rebuildRunnerImage('img:1', { hc: '0.1.20' }, okExec), InvalidVersionError);
    await assert.rejects(() => rebuildRunnerImage('img:1', { hc_sha256: 'a'.repeat(64) }, okExec), InvalidVersionError);
    await assert.rejects(() => rebuildRunnerImage('img:1', { hc: '0.1.20', hc_sha256: 'xyz' }, okExec), InvalidVersionError);
    assert.strictEqual(calls.length, 0, 'docker never invoked');
  });

  it('never leaks docker stderr in the thrown error', async () => {
    const leaking: DockerExec = async () => {
      throw new Error('Command failed: docker build ...\n#7 ERROR: docker stderr junk s3cr3t');
    };
    const origError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(
        () => rebuildRunnerImage('img:1', {}, leaking),
        (err: unknown) => {
          assert.ok(err instanceof RunnerBuildError);
          assert.ok(!(err as Error).message.includes('s3cr3t'), 'docker stderr must stay out of the message');
          assert.ok(!(err as Error).message.includes('Command failed'));
          return true;
        }
      );
    } finally {
      console.error = origError;
    }
  });
});

/**
 * Image plan P2: the rebuild carries the agent list (--build-arg AGENTS) and stages the
 * optional config/credentials into the build context, with the data-dir containment and
 * 0600 checks the plan demands. No docker build runs here either.
 */
describe('image-builder: agent list and staged config/credentials (image plan P2)', () => {
  const runnerContext = path.join(import.meta.dirname, '..', '..', 'runner');
  interface Call { args: string[] }
  const calls: Call[] = [];
  const okExec: DockerExec = async (_f, args) => {
    calls.push({ args });
    return { stdout: '', stderr: '' };
  };

  it('always passes AGENTS; default keeps parity with the current image (pi only)', async () => {
    calls.length = 0;
    await rebuildRunnerImage('img:1', {}, okExec);
    assert.ok(calls[0].args.includes('AGENTS=pi'), 'default agent list is pi');
    assert.ok(!calls[0].args.some((a) => a.startsWith('SKIP_AZ=')), 'no SKIP_* args: the Dockerfile decides');

    await rebuildRunnerImage('img:1', { agents: ['pi', 'copilot'] }, okExec);
    assert.ok(calls[1].args.includes('AGENTS=pi,copilot'));

    await rebuildRunnerImage('img:1', { skip_az: false, skip_gh: true }, okExec);
    assert.ok(calls[2].args.includes('SKIP_AZ=0') && calls[2].args.includes('SKIP_GH=1'));
  });

  it('rejects unknown, duplicated or empty agent lists before touching docker', async () => {
    calls.length = 0;
    for (const bad of [['nope'], ['pi', 'pi'], [], ['pi', 42 as unknown as string], 'pi' as unknown]) {
      await assert.rejects(() => rebuildRunnerImage('img:1', { agents: bad as string[] }, okExec), InvalidBuildOptionsError);
    }
    assert.deepStrictEqual(validateRunnerAgents(['agy', 'pi']), ['agy', 'pi']);
    assert.strictEqual(calls.length, 0);
  });

  it('stages .none markers when nothing is asked, and restores them after the build', async () => {
    calls.length = 0;
    let seenDuringBuild: { cfg: string[]; creds: string[] } | null = null;
    const peek: DockerExec = async (_f, args) => {
      const ctx = String(args.at(-1));
      seenDuringBuild = {
        cfg: fs.readdirSync(path.join(ctx, 'build-config')),
        creds: fs.readdirSync(path.join(ctx, 'build-creds')),
      };
      return { stdout: '', stderr: '' };
    };
    await rebuildRunnerImage('img:1', {}, peek);
    assert.deepStrictEqual(seenDuringBuild, { cfg: ['.none'], creds: ['.none'] });
    assert.ok(fs.existsSync(path.join(runnerContext, 'build-config', '.none')));
    assert.ok(fs.existsSync(path.join(runnerContext, 'build-creds', '.none')));
  });

  it('stages a 0600 credentials file from inside the data dir and keeps its mode', { skip: process.platform === 'win32' }, async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-ib-'));
    const creds = path.join(data, 'creds.env');
    fs.writeFileSync(creds, 'GH_TOKEN=secret\n', { mode: 0o600 });
    let modeDuringBuild = '';
    let sawEnv = false;
    const peek: DockerExec = async (_f, args) => {
      const env = path.join(String(args.at(-1)), 'build-creds', 'env');
      sawEnv = fs.existsSync(env);
      modeDuringBuild = (fs.statSync(env).mode & 0o777).toString(8);
      return { stdout: '', stderr: '' };
    };
    await rebuildRunnerImage('img:1', { credentials_file: creds, data_dir: data }, peek);
    assert.ok(sawEnv, 'credentials staged as build-creds/env');
    assert.strictEqual(modeDuringBuild, '600', 'staged copy stays 0600');
    fs.rmSync(data, { recursive: true, force: true });
  });

  it('rejects paths outside the data dir, non-0600 files and missing data_dir (V)', { skip: process.platform === 'win32' }, async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-ib-'));
    const outside = path.join(os.tmpdir(), 'bond-ib-outside.env');
    fs.writeFileSync(outside, 'GH_TOKEN=x\n', { mode: 0o600 });
    const loose = path.join(data, 'loose.env');
    fs.writeFileSync(loose, 'GH_TOKEN=x\n', { mode: 0o644 });
    const traversal = path.join(data, '..', 'bond-ib-outside.env');

    await assert.rejects(
      () => rebuildRunnerImage('img:1', { credentials_file: outside, data_dir: data }, okExec),
      InvalidBuildOptionsError,
      'path outside data dir must be rejected'
    );
    await assert.rejects(
      () => rebuildRunnerImage('img:1', { credentials_file: traversal, data_dir: data }, okExec),
      InvalidBuildOptionsError,
      '.. traversal must be rejected (realpath containment)'
    );
    await assert.rejects(
      () => rebuildRunnerImage('img:1', { credentials_file: loose, data_dir: data }, okExec),
      /0600/,
      'wrong mode must be rejected'
    );
    await assert.rejects(
      () => rebuildRunnerImage('img:1', { credentials_file: loose }, okExec),
      /data_dir/,
      'staging without a data dir root must be refused'
    );
    assert.strictEqual(calls.length, 0);
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  });

  it('stages a config_dir from inside the data dir without the .none marker', async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-ib-'));
    const cfg = path.join(data, 'runner-config');
    fs.mkdirSync(path.join(cfg, 'pi'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'pi', 'models.json'), '{"providers":{}}');
    let listing: string[] = [];
    const peek: DockerExec = async (_f, args) => {
      const dir = path.join(String(args.at(-1)), 'build-config');
      listing = fs.readdirSync(dir);
      return { stdout: '', stderr: '' };
    };
    await rebuildRunnerImage('img:1', { config_dir: cfg, data_dir: data }, peek);
    assert.deepStrictEqual(listing, ['pi'], 'config staged; no .none marker alongside');
    fs.rmSync(data, { recursive: true, force: true });
  });

  it('the Dockerfile wires AGENTS + setup.sh and keeps hc/herdr/bond pins (criteria 1-4)', () => {
    const docker = fs.readFileSync(path.join(runnerContext, 'Dockerfile'), 'utf8');
    assert.match(docker, /ARG AGENTS=pi/, 'default AGENTS keeps current-image parity');
    assert.ok(docker.includes('/opt/runner/setup.sh "$@"'), 'setup.sh is invoked at build time');
    assert.ok(docker.includes('--agents "${AGENTS}"'));
    for (const pin of ['ARG HC_VERSION=', 'ARG HERDR_VERSION=']) {
      assert.ok(docker.includes(pin), `pin kept: ${pin}`);
    }
    // P4 (D-H): bond is installed by setup.sh --with-bond with the versions.env pin
    // (1.16.4+: `bond tui` exists); ARG BOND_VERSION only overrides the pin at build.
    assert.ok(docker.includes('--with-bond'), 'bond installed by setup.sh (P4)');
    assert.ok(!/@jmanuelcorral\/bond@/.test(docker), 'bond no longer installed inline in the Dockerfile');
    const versions = fs.readFileSync(path.join(runnerContext, 'versions.env'), 'utf8');
    const pin = /^BOND_VERSION=(\d+)\.(\d+)\.(\d+)$/m.exec(versions);
    assert.ok(pin, 'bond pinned to an exact version');
    const [maj, min, pat] = pin!.slice(1).map(Number);
    assert.ok(maj > 1 || min > 16 || (min === 16 && pat >= 4), 'bond pinned >= 1.16.4 (first with tui)');
    assert.ok(!/pi-coding-agent/.test(docker), 'pi now comes from setup.sh, not the Dockerfile');
    assert.ok(docker.includes('build-config') && docker.includes('build-creds'), 'staged dirs COPYed');
  });
});

describe('image-builder: tool groups (plan bond-app-ajustes-imagen P2)', () => {
  it('TOOLS defaults to the catalog defaults; explicit lists go in catalog order', async () => {
    const seen: string[][] = [];
    const exec = async (_f: string, args: string[]) => { seen.push(args); return {}; };
    await rebuildRunnerImage('img:1', {}, exec);
    await rebuildRunnerImage('img:1', { tools: ['shell', 'go'], apt_extra: ['tmux', 'graphviz'] }, exec);
    await rebuildRunnerImage('img:1', { tools: [] }, exec);
    assert.ok(seen[0].includes('TOOLS=esenciales,busqueda,shell') && seen[0].includes('APT_EXTRA='));
    assert.ok(seen[1].includes('TOOLS=shell,go') && seen[1].includes('APT_EXTRA=graphviz,tmux'));
    assert.ok(seen[2].includes('TOOLS='));
  });

  it('rejects unknown groups and odd package names before docker runs', async () => {
    let ran = false;
    const exec = async () => { ran = true; return {}; };
    await assert.rejects(() => rebuildRunnerImage('img:1', { tools: ['cobol'] }, exec), InvalidBuildOptionsError);
    await assert.rejects(() => rebuildRunnerImage('img:1', { apt_extra: ['--yes'] }, exec), InvalidBuildOptionsError);
    await assert.rejects(() => rebuildRunnerImage('img:1', { apt_extra: ['a b'] }, exec), InvalidBuildOptionsError);
    assert.strictEqual(ran, false);
  });
});

describe('image-builder: build progress (Ajustes → Imagen)', () => {
  it('parseBuildLine moves the step on «Step N/M» and narrates with setup.sh lines', async () => {
    const { parseBuildLine } = await import('../../src/runner/image-builder.ts');
    let p = { step: 0, total: 0, detail: '' };
    p = parseBuildLine('Step 12/27 : RUN chmod 0755 /opt/runner/setup.sh  && set -- --agents "${AGENTS}"', p);
    assert.strictEqual(p.step, 12);
    assert.strictEqual(p.total, 27);
    assert.match(p.detail, /^RUN chmod 0755/);
    p = parseBuildLine('\x1b[0msetup.sh: agente instalado: claude@2.1.328', p);
    assert.deepStrictEqual(p, { step: 12, total: 27, detail: 'agente instalado: claude@2.1.328' });
    const same = parseBuildLine(' ---> Running in 3f2a', p);
    assert.strictEqual(same, p, 'other lines leave it as it was');
    assert.strictEqual(parseBuildLine('setup.sh: ERROR: x', p), p, 'errors are not progress');
  });

  it('hands each line to the progress callback while the build runs', async () => {
    const seen: string[] = [];
    const exec: DockerExec = async (_f, _a, options) => {
      const onLine = options.onLine as (l: string) => void;
      onLine('Step 1/3 : FROM node');
      onLine('setup.sh: herramientas instaladas: shell');
      onLine('Step 3/3 : ENTRYPOINT x');
      return {};
    };
    await rebuildRunnerImage('img:1', {}, exec, (p) => seen.push(`${p.step}/${p.total} ${p.detail}`));
    assert.deepStrictEqual(seen, ['0/0 Preparando el build…', '1/3 FROM node', '1/3 herramientas instaladas: shell', '3/3 ENTRYPOINT x']);
  });
});

describe('image-builder: huella de la receta (imagen desfasada si cambia setup.sh, versions.env…)', () => {
  it('estable, cambia con el contenido o un fichero nuevo, ignora los .md y el staging', async () => {
    const { runnerRecipeHash } = await import('../../src/runner/image-builder.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-'));
    try {
      fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM x\n');
      fs.writeFileSync(path.join(dir, 'setup.sh'), 'echo 1\n');
      fs.mkdirSync(path.join(dir, 'config.example', 'pi'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'config.example', 'pi', 'models.json'), '{}');
      const h0 = runnerRecipeHash(dir);
      assert.match(h0, /^[a-f0-9]{16}$/);
      assert.strictEqual(runnerRecipeHash(dir), h0, 'estable');
      fs.writeFileSync(path.join(dir, 'NOTAS.md'), 'doc');
      fs.mkdirSync(path.join(dir, 'build-creds'));
      fs.writeFileSync(path.join(dir, 'build-creds', 'env'), 'TOKEN=x');
      assert.strictEqual(runnerRecipeHash(dir), h0, 'docs y staging no cuentan');
      fs.writeFileSync(path.join(dir, 'setup.sh'), 'echo 2\n');
      const h1 = runnerRecipeHash(dir);
      assert.notStrictEqual(h1, h0, 'cambia con setup.sh');
      fs.writeFileSync(path.join(dir, 'versions.env'), 'A=1\n');
      assert.notStrictEqual(runnerRecipeHash(dir), h1, 'un fichero nuevo también');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('el build lleva la huella actual como build-arg (etiqueta de la imagen)', async () => {
    const { runnerRecipeHash } = await import('../../src/runner/image-builder.ts');
    const seen: string[][] = [];
    await rebuildRunnerImage('img:1', {}, async (_f, args) => { seen.push(args); return {}; });
    assert.ok(seen[0].includes(`RECIPE=${runnerRecipeHash()}`));
    const dockerfile = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'runner', 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /^LABEL dev\.bond-app\.recipe="\$\{RECIPE\}"$/m);
  });
});

describe('the runner image on arm64 (a Mac with Apple Silicon, issue #6)', () => {
  const runner = path.join(import.meta.dirname, '..', '..', 'runner');
  it('every download has its arm64 file and checksum; no architecture hard-coded in a URL', () => {
    const versions = fs.readFileSync(path.join(runner, 'versions.env'), 'utf8');
    const sums = [...versions.matchAll(/^([A-Z_]+)_SHA256=([0-9a-f]{64})$/gm)].map((m) => m[1]);
    assert.ok(sums.length >= 9);
    for (const name of sums) assert.match(versions, new RegExp(`^${name}_SHA256_ARM64=[0-9a-f]{64}$`, 'm'), `${name}_SHA256_ARM64`);
    const setup = fs.readFileSync(path.join(runner, 'setup.sh'), 'utf8');
    const urls = setup.split('\n').filter((l) => /fetch_verified "https:/.test(l));
    assert.ok(urls.length >= 9, `${urls.length} downloads`);
    for (const l of urls) {
      // Architecture names only as arch_pick's choices (amd64 value first, arm64 second).
      assert.doesNotMatch(l.replace(/\$\(arch_pick [^)]*\)/g, ''), /amd64|x86_64|linux-x64/, `hard-coded architecture: ${l.trim()}`);
      assert.match(l, /IMAGE_ARCH|arch_pick/, `not chosen by architecture: ${l.trim()}`);
    }
    assert.doesNotMatch(setup, /\[arch=amd64/, 'apt repos take the image architecture');
    const dockerfile = fs.readFileSync(path.join(runner, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /^ARG HC_SHA256_ARM64=[0-9a-f]{64}$/m);
    assert.match(dockerfile, /^ARG HERDR_SHA256_ARM64=[0-9a-f]{64}$/m);
    assert.doesNotMatch(dockerfile, /linux-x86_64/, 'hc and herdr follow uname -m');
  });
});
