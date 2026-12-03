import { readBounded } from '../src/shared/bounded-response.ts';
import type { Database } from './platform.ts';

export interface OwnerSettings {
  OWNER_PASSWORD?: string;
  DB: Database;
}

const ownerPassword = /^[!-~]{8}$/;
const sessionToken = /^[a-f0-9]{64}$/;
const cookieName = '__Host-newspull';
const sessionSeconds = 7 * 24 * 60 * 60;
const privateHeaders = { 'cache-control': 'private, no-store', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff' };

function signInPage(message = '', status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>NewsPull sign-in</title>
    <style>
      :root{color-scheme:dark;font:100% system-ui;background:#18191c;color:#f2f3f4}
      body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1.5rem;box-sizing:border-box}
      main{width:min(100%,24rem)}h1{font-size:2rem}label,form{display:grid;gap:.75rem}
      input,button{font:inherit;padding:.75rem;border:1px solid #52545b;border-radius:.5rem}
      button{background:#64d8e8;color:#16191d;font-weight:650;cursor:pointer}
    </style></head><body><main><h1>NewsPull</h1><form method="post" action="/sign-in">
    <label>Owner password <input name="password" type="password" autocomplete="current-password" required minlength="8" maxlength="8"></label>
    <button type="submit">Sign in</button></form>${message ? `<p role="status">${message}</p>` : ''}</main></body></html>`, {
    status, headers: { ...privateHeaders, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" },
  });
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function tokenHash(password: string, session: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${password}:${session}`))));
}

function samePassword(candidate: string, expected: string) {
  if (!ownerPassword.test(candidate)) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= candidate.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function cookieToken(request: Request) {
  const matches = (request.headers.get('cookie') ?? '').split(';').map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));
  const token = matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
  return sessionToken.test(token) ? token : null;
}

function cookie(token: string, maxAge: number) {
  return `${cookieName}=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`;
}

function redirect(location: string, setCookie?: string) {
  const headers = new Headers({ ...privateHeaders, location });
  if (setCookie) headers.set('set-cookie', setCookie);
  return new Response(null, { status: 303, headers });
}

export async function signIn(request: Request, env: OwnerSettings) {
  const password = env.OWNER_PASSWORD;
  if (!password || !ownerPassword.test(password)) return signInPage('Owner sign-in is awaiting setup.', 503);
  if (request.method === 'GET') return signInPage();
  if (request.method !== 'POST' || request.headers.get('origin') !== new URL(request.url).origin ||
      request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    return signInPage('The sign-in request could not be accepted.', 403);
  }
  let supplied: string | null;
  try {
    const body = await readBounded(new Response(request.body, { headers: request.headers }), 512);
    supplied = new URLSearchParams(new TextDecoder().decode(body)).get('password');
  } catch { return signInPage('The sign-in request could not be read.', 400); }
  if (!supplied || !samePassword(supplied, password)) return signInPage('That password did not match.', 401);
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM owner_sessions WHERE expires_ms <= ?1').bind(now),
    env.DB.prepare('INSERT INTO owner_sessions (token_hash, expires_ms) VALUES (?1, ?2)')
      .bind(await tokenHash(password, token), now + sessionSeconds * 1000),
  ]);
  return redirect('/', cookie(token, sessionSeconds));
}

export async function verifyOwner(request: Request, env: OwnerSettings) {
  const password = env.OWNER_PASSWORD;
  const token = cookieToken(request);
  if (!password || !ownerPassword.test(password) || !token) return false;
  const session = await env.DB.prepare('SELECT 1 FROM owner_sessions WHERE token_hash = ?1 AND expires_ms > ?2')
    .bind(await tokenHash(password, token), Date.now()).first();
  return Boolean(session);
}

export async function signOut(request: Request, env: OwnerSettings) {
  const password = env.OWNER_PASSWORD;
  const token = cookieToken(request);
  if (password && token) {
    await env.DB.prepare('DELETE FROM owner_sessions WHERE token_hash = ?1').bind(await tokenHash(password, token)).run();
  }
  return redirect('/sign-in', cookie('', 0));
}

export function redirectToSignIn() { return redirect('/sign-in'); }
