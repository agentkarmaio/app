// `bun run docs:sync` — copy the site's public docs from the main checkout's
// (untracked) docs/ into this checkout. Runs before `build` and `deploy`.
// See src/lib/public-docs.ts for why.

import { spawnSync } from 'child_process';
import path from 'path';
import { syncPublicDocs } from '../lib/public-docs';

/** docs/ of the main checkout, or null where there is no git (the build container). */
function mainCheckoutDocs(): string | null {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf-8' });
  if (git.status !== 0) return null;
  return path.join(path.dirname(git.stdout.trim()), 'docs');
}

await syncPublicDocs({ source: mainCheckoutDocs(), dest: path.join(process.cwd(), 'docs') });
