import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const source = resolve(process.env.ARCHON_SOURCE ?? join(import.meta.dir, '../Archon'));
const contract = join(source, 'packages/forge/src/operations.ts');

if (!existsSync(contract)) {
  throw new Error('Set ARCHON_SOURCE to the folder holding the Archon source checkout');
}

const outputDirectory = join(import.meta.dir, 'dist');
mkdirSync(outputDirectory, { recursive: true });
const executable = 'archon-forge-gitlab' + (process.platform === 'win32' ? '.exe' : '');
const stagingDirectory = mkdtempSync(join(outputDirectory, '.build-'));
const staged = join(stagingDirectory, executable);
const destination = join(outputDirectory, executable);

try {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, 'src/plugin.js')],
    target: 'bun',
    compile: { outfile: staged, autoloadDotenv: false, autoloadBunfig: false },
    plugins: [
      {
        name: 'use-archon-forge-contract',
        setup(build) {
          build.onResolve({ filter: /^@archon\/forge\/operations$/ }, () => ({ path: contract }));
        },
      },
    ],
  });
  if (!result.success) throw new AggregateError(result.logs, 'GitLab Forge plugin build failed');
  renameSync(staged, destination);
} finally {
  rmSync(stagingDirectory, { recursive: true, force: true });
}
console.log(destination);
