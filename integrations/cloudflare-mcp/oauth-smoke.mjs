// Local Workers-runtime test. Uses fake credentials and never calls GitHub.
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { randomBytes, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const origin = 'https://financial-summary-writer.lak2577.workers.dev';
const password = randomBytes(32).toString('hex');
// Public ChatGPT metadata shape; mock outbound traffic in this test so all
// network calls (including accidental GitHub writes) fail closed by default.
const clientMetadata = {
  client_id: 'https://chatgpt.com/oauth/client.json', client_name: 'ChatGPT',
  redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
  token_endpoint_auth_method: 'private_key_jwt',
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
  response_types: ['code']
};
// Miniflare dispatchFetch replaces Host with its loopback address. Restore the
// simulated public Host in this test adapter; production validation is unchanged.
const mf = new Miniflare(convertV4MiniflareOptions({ modules: [
  { type: 'ESModule', path: 'smoke-entry.js', contents: `import worker from './smoke-worker.js'; export default { fetch(request, env, ctx) { const headers = new Headers(request.headers); headers.set('host', new URL(request.url).host); return worker.fetch(new Request(request, {headers}), env, ctx); } };` },
  { type: 'ESModule', path: 'smoke-worker.js', contents: readFileSync('dist/writer/writer.js', 'utf8') },
],
  compatibilityDate: '2026-09-14', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'], kvNamespaces: ['OAUTH_KV'],
  bindings: { AUTH_PASSWORD: password, GITHUB_TOKEN: 'fake-test-credential' },
  outboundService: async request => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, clientMetadata.client_id, 'No outbound calls except the public CIMD fixture');
    return Response.json(clientMetadata);
  } }));
const call = (path, options) => mf.dispatchFetch(origin + path, { ...options, headers: { Host: new URL(origin).host, ...options?.headers }, redirect: 'manual' });
try {
  assert.equal((await call('/mcp')).status, 401);
  const discovery = await call('/.well-known/oauth-authorization-server');
  assert.equal(discovery.status, 200);
  const metadata = await discovery.json();
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
  assert.ok(metadata.grant_types_supported.includes('refresh_token'));
  const register = await call('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Local verification', redirect_uris: ['https://chatgpt.com/test-callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code','refresh_token'], response_types: ['code'] }) });
  assert.equal(register.status, 201);
  const client = await register.json();
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'https://chatgpt.com/test-callback', response_type: 'code', scope: 'summary:write', state: 'smoke', resource: origin + '/mcp', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  const authorize = await call('/authorize?' + query);
  assert.equal(authorize.status, 200);
  const cookie = authorize.headers.get('set-cookie').split(';')[0];
  const html = await authorize.text();
  const nonce = html.match(/name="nonce" value="([a-f0-9-]+)"/)[1];
  const consent = await call('/authorize', { method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ nonce, password }).toString() });
  assert.equal(consent.status, 200);
  const consentHtml = await consent.text();
  const callback = consentHtml.match(/href="([^"]+)"/)[1].replaceAll('&amp;', '&');
  const code = new URL(callback).searchParams.get('code');
  const token = await call('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: 'https://chatgpt.com/test-callback', code, code_verifier: verifier, resource: origin + '/mcp' }).toString() });
  assert.equal(token.status, 200);
  const credentials = await token.json();
  const headers = { Authorization: `Bearer ${credentials.access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const init = await call('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc:'2.0', id:1, method:'initialize', params:{ protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'smoke',version:'1'} } }) });
  assert.equal(init.status, 200, await init.text());
  const list = await call('/mcp', { method:'POST', headers, body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}}) });
  assert.equal(list.status, 200);
  const body = await list.text();
  assert.ok(body.includes('save_daily_summary'));
  assert.ok(body.includes('save_connection_test'));
  assert.ok(body.includes('"readOnlyHint":false'));
  assert.equal((await call('/mcp', { headers:{ Authorization:'Bearer invalid' } })).status, 401);
  // CIMD uses the stable public ChatGPT client document, not a KV DCR client.
  const cimdQuery = new URLSearchParams(query);
  cimdQuery.set('client_id', 'https://chatgpt.com/oauth/client.json');
  cimdQuery.set('redirect_uri', 'https://chatgpt.com/connector_platform_oauth_redirect');
  const cimdAuthorize = await call('/authorize?' + cimdQuery);
  assert.equal(cimdAuthorize.status, 200, await cimdAuthorize.clone().text());
  const cimdCookie = cimdAuthorize.headers.get('set-cookie').split(';')[0];
  const cimdNonce = (await cimdAuthorize.text()).match(/name="nonce" value="([a-f0-9-]+)"/)[1];
  const cimdConsent = await call('/authorize', { method: 'POST', headers: { Origin: origin, Cookie: cimdCookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ nonce: cimdNonce, password }).toString() });
  assert.equal(cimdConsent.status, 200, await cimdConsent.clone().text());
  const cimdCallback = (await cimdConsent.text()).match(/href="([^"]+)"/)[1].replaceAll('&amp;', '&');
  const cimdCode = new URL(cimdCallback).searchParams.get('code');
  const cimdToken = await call('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cimdQuery.get('client_id'), redirect_uri: cimdQuery.get('redirect_uri'), code: cimdCode, code_verifier: verifier, resource: origin + '/mcp' }).toString() });
  assert.equal(cimdToken.status, 200, await cimdToken.clone().text());
  const cimdCredentials = await cimdToken.json();
  assert.ok(cimdCredentials.refresh_token);
  const cimdRefresh = await call('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', client_id: cimdQuery.get('client_id'), refresh_token: cimdCredentials.refresh_token, resource: origin + '/mcp' }).toString() });
  assert.equal(cimdRefresh.status, 200, await cimdRefresh.clone().text());
  assert.ok((await cimdRefresh.json()).access_token);
  const wrongRedirect = new URLSearchParams(cimdQuery);
  wrongRedirect.set('redirect_uri', 'https://example.com/not-registered');
  assert.equal((await call('/authorize?' + wrongRedirect)).status, 400);
  console.log('PASS: DCR and CIMD authorization, token exchange and refresh, wrong redirect denial, unauthenticated and invalid-token denial. No GitHub requests.');
} finally { await mf.dispose(); }
