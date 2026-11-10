import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../config.ts';

/**
 * D17: the board is plain HTML + TypeScript with no framework and no heavy build,
 * served by the orchestrator on its own localhost origin. Types are stripped at
 * serve time with node:module (no build step). The API token is delivered ONLY
 * inside the board page (same origin); responses carry no CORS headers, use
 * CORP same-origin and a strict CSP, and the global loopback Host check (D13)
 * still applies to these routes.
 */

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');

export function boardSecurityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
}

export function boardCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

/** Render the board page with a per-request CSP nonce and the API token injected for the page only. */
export function renderBoardPage(config: AppConfig): { html: string; nonce: string } {
  const raw = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const nonce = crypto.randomBytes(16).toString('base64');
  // Review L2: a function replacer, so a custom BOND_APP_AUTH_TOKEN containing $&, $'
  // or $$ cannot alter the substitution, and '<' escaped as \u003c so the token can never
  // break out of the inline <script> that carries it.
  const tokenLiteral = JSON.stringify(config.authToken).replace(/</g, '\\u003c');
  const html = raw
    .replaceAll('__BOARD_CSP_NONCE__', nonce)
    .replace('__BOARD_TOKEN__', () => tokenLiteral);
  return { html, nonce };
}

/** The board client is TypeScript with erasable syntax only; strip types, no build. */
export function boardScript(): string {
  const src = fs.readFileSync(path.join(webDir, 'board.ts'), 'utf8');
  // disableExperimentalWarning exists at runtime on current Node but is missing from
  // the installed @types/node; keep it without breaking the pinned typecheck.
  const options = {
    mode: 'strip',
    sourceMap: false,
    disableExperimentalWarning: true,
  } as unknown as Parameters<typeof stripTypeScriptTypes>[1];
  return stripTypeScriptTypes(src, options) as string;
}

export function boardStyles(): string {
  return fs.readFileSync(path.join(webDir, 'board.css'), 'utf8');
}
