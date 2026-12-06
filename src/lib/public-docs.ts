// The three documents the site serves from `docs/`: /protocol renders the RFC,
// /llms-full.txt bundles all of them.
//
// `docs/` is NOT in git (the repo is public, the directory is private working
// context), so a clean checkout of main has none of these files. Deploys ship
// from clean checkouts: `bun run docs:sync` copies the three documents in from
// the main checkout before the build context is uploaded, and readers throw
// when a document is absent so a missing doc fails the build instead of
// shipping a placeholder.

import { promises as fs } from 'fs';
import path from 'path';

export const PUBLIC_DOCS = ['PITCH.md', 'glossary.md', 'rfc/karma-protocol.md'] as const;
export type PublicDoc = (typeof PUBLIC_DOCS)[number];

export async function readPublicDoc(rel: PublicDoc, root: string = process.cwd()): Promise<string> {
  try {
    return await fs.readFile(path.join(root, 'docs', rel), 'utf-8');
  } catch (cause) {
    throw new Error(`public doc missing: docs/${rel} (run \`bun run docs:sync\`)`, { cause });
  }
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

/**
 * Make `dest` hold every public doc. A `source` that has the document wins, so
 * a ship checkout always carries the current text; with no source (inside the
 * build container, where there is no main checkout) the copy already in `dest`
 * stands. A document found in neither place throws.
 */
export async function syncPublicDocs(opts: { source: string | null; dest: string }): Promise<void> {
  const sameDir = opts.source !== null && path.resolve(opts.source) === path.resolve(opts.dest);
  for (const rel of PUBLIC_DOCS) {
    const to = path.join(opts.dest, rel);
    const from = opts.source === null || sameDir ? null : path.join(opts.source, rel);
    if (from !== null && (await exists(from))) {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(from, to);
    } else if (!(await exists(to))) {
      throw new Error(`public doc missing: ${rel} is in neither ${opts.source ?? '(no source)'} nor ${opts.dest}`);
    }
  }
}
