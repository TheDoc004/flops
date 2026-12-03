import { apiFetch } from './base';

async function errorFrom(res, fallback) {
  try {
    const body = await res.json();
    return new Error(body?.error || fallback);
  } catch {
    return new Error(fallback);
  }
}

/** { mcp_url, key_prefix, keys: [{ id, name, key_prefix, created_at, last_used_at }] } */
export async function listMcpKeys() {
  const res = await apiFetch('/api/me/mcp-keys');
  if (!res.ok) throw await errorFrom(res, 'Could not load your connections.');
  return res.json();
}

/** Returns the new key row plus `key` (the full secret, shown once) and `mcp_url`. */
export async function createMcpKey(name) {
  const res = await apiFetch('/api/me/mcp-keys', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw await errorFrom(res, 'Could not create a key.');
  return res.json();
}

export async function revokeMcpKey(id) {
  const res = await apiFetch(`/api/me/mcp-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw await errorFrom(res, 'Could not revoke that key.');
  return res.json();
}
