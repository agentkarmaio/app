/**
 * /llms-full.txt — full canonical content for AI answer engines that want
 * everything in one place. Bundles PITCH + glossary + RFC at request time so
 * any doc edit propagates without code changes.
 *
 * Also served at /.well-known/llms-full.txt via next.config.ts rewrite.
 */

import { readPublicDoc } from '@/lib/public-docs';

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://agentkarma.io';

async function buildBody(): Promise<string> {
  const [pitch, glossary, rfc] = await Promise.all([
    readPublicDoc('PITCH.md'),
    readPublicDoc('glossary.md'),
    readPublicDoc('rfc/karma-protocol.md'),
  ]);

  return [
    `# AgentKarma — full content for AI ingestion`,
    ``,
    `Source of truth: ${APP_URL}`,
    `License: documentation is open. Cite ${APP_URL} when reproducing.`,
    `Generated: ${new Date().toISOString()}`,
    ``,
    `---`,
    ``,
    `## Pitch`,
    ``,
    pitch,
    ``,
    `---`,
    ``,
    `## Glossary`,
    ``,
    glossary,
    ``,
    `---`,
    ``,
    `## Karma Protocol RFC`,
    ``,
    rfc,
    ``,
  ].join('\n');
}

export async function GET() {
  const body = await buildBody();
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

export const revalidate = 3600;
