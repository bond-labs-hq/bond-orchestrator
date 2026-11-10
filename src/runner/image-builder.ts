import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

// The runner image build context (Dockerfile with pinned bond/herdr/agent versions).
const runnerBuildContext = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'spike'
);

/**
 * P2 criterion 7 (D7): rebuild the runner image to pick up new pinned versions of
 * bond, herdr and the agents. Credentials are never part of the image, so a rebuild
 * never touches them; nothing secret is passed to `docker build`.
 */
export async function rebuildRunnerImage(image: string): Promise<void> {
  await execFileAsync('docker', ['build', '-t', image, runnerBuildContext], {
    maxBuffer: 32 * 1024 * 1024,
  });
}
