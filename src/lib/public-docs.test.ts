import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PUBLIC_DOCS, readPublicDoc, syncPublicDocs } from './public-docs';

let root: string;
const startCwd = process.cwd();

function seed(dir: string, body = 'body'): void {
  for (const rel of PUBLIC_DOCS) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${body}:${rel}`);
  }
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'public-docs-'));
});

afterEach(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true, force: true });
});

describe('readPublicDoc', () => {
  test('returns the document from <root>/docs', async () => {
    seed(path.join(root, 'docs'));
    expect(await readPublicDoc('rfc/karma-protocol.md', root)).toBe('body:rfc/karma-protocol.md');
  });

  test('throws naming the file and the fix when the document is absent', async () => {
    await expect(readPublicDoc('rfc/karma-protocol.md', root)).rejects.toThrow(
      /docs\/rfc\/karma-protocol\.md.*docs:sync/,
    );
  });
});

describe('syncPublicDocs', () => {
  test('copies every public doc from the source into an empty destination', async () => {
    const source = path.join(root, 'main', 'docs');
    const dest = path.join(root, 'ship', 'docs');
    seed(source);
    await syncPublicDocs({ source, dest });
    for (const rel of PUBLIC_DOCS) {
      expect(readFileSync(path.join(dest, rel), 'utf-8')).toBe(`body:${rel}`);
    }
  });

  test('the source replaces a stale destination copy', async () => {
    const source = path.join(root, 'main', 'docs');
    const dest = path.join(root, 'ship', 'docs');
    seed(source, 'fresh');
    seed(dest, 'stale');
    await syncPublicDocs({ source, dest });
    expect(readFileSync(path.join(dest, 'PITCH.md'), 'utf-8')).toBe('fresh:PITCH.md');
  });

  test('with no source, a destination that already holds the docs passes', async () => {
    const dest = path.join(root, 'docs');
    seed(dest);
    await syncPublicDocs({ source: null, dest });
    expect(readFileSync(path.join(dest, 'glossary.md'), 'utf-8')).toBe('body:glossary.md');
  });

  test('source and destination being the same directory is a no-op', async () => {
    const dest = path.join(root, 'docs');
    seed(dest);
    await syncPublicDocs({ source: dest, dest });
    expect(readFileSync(path.join(dest, 'PITCH.md'), 'utf-8')).toBe('body:PITCH.md');
  });

  test('throws naming the document that exists in neither place', async () => {
    const source = path.join(root, 'main', 'docs');
    const dest = path.join(root, 'ship', 'docs');
    seed(source);
    rmSync(path.join(source, 'glossary.md'));
    await expect(syncPublicDocs({ source, dest })).rejects.toThrow(/glossary\.md/);
  });
});

// Regression: prod served "RFC document not found." with HTTP 200 for weeks
// because the page swallowed the missing file. A missing doc must fail the
// render (and so the build), never ship a placeholder.
describe('pages fail loud without the docs', () => {
  test('/protocol rejects instead of rendering a placeholder', async () => {
    process.chdir(root);
    const { default: ProtocolPage } = await import('@/app/protocol/page');
    await expect(ProtocolPage()).rejects.toThrow(/karma-protocol\.md/);
  });

  test('/glossary rejects instead of rendering an empty page', async () => {
    process.chdir(root);
    const { default: GlossaryPage } = await import('@/app/glossary/page');
    await expect(GlossaryPage()).rejects.toThrow(/glossary\.md/);
  });

  test('/llms-full.txt rejects instead of serving "unavailable" sections', async () => {
    process.chdir(root);
    const { GET } = await import('@/app/llms-full.txt/route');
    await expect(GET()).rejects.toThrow(/PITCH\.md|glossary\.md|karma-protocol\.md/);
  });
});
