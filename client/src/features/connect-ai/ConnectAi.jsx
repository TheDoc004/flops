import { useCallback, useEffect, useState } from 'react';
import Reveal from '@shared/ui/Reveal';
import * as mcpKeysApi from '@shared/api/mcpKeys';
import styles from './ConnectAi.module.css';

const DEFAULT_MCP_URL = 'https://api.useflops.com/mcp';
const KEY_PLACEHOLDER = '<your key>';

const CLIENTS = [
  { id: 'claude', label: 'Claude' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'cursor', label: 'Cursor / other' },
  { id: 'chatgpt', label: 'ChatGPT' },
];

export const STARTER_PROMPTS = [
  'Log 150 g cooked chicken breast and a cup of cooked white rice for lunch.',
  'How did yesterday sit against my goals?',
  "What's my maintenance from the last 30 days of intake and weight?",
];

function formatWhen(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function CopyButton({ text, label = 'Copy', copiedLabel = 'Copied' }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }
  return (
    <button type="button" className="btn-secondary" onClick={() => { void copy(); }}>
      {copied ? copiedLabel : label}
    </button>
  );
}

function CopyBlock({ value, label }) {
  return (
    <div className={styles.copyBlock}>
      <code className={styles.copyValue}>{value}</code>
      <CopyButton text={value} label={label ? `Copy ${label}` : 'Copy'} />
    </div>
  );
}

function ClientSteps({ client, mcpUrl, keyText }) {
  if (client === 'claude') {
    return (
      <ol className={styles.steps}>
        <li>On claude.ai or the Claude desktop app, open <strong>Customize → Connectors → Add custom connector</strong>.</li>
        <li>Name it <strong>flops</strong> and paste this URL:<CopyBlock value={mcpUrl} label="URL" /></li>
        <li>For sign-in, choose <strong>No sign-in</strong>. Leave the OAuth fields empty.</li>
        <li>
          Under <strong>Request headers</strong>, add a header named <code>x-api-key</code> with your key as the value
          (no “Bearer” in front):
          <CopyBlock value={keyText} label="key" />
        </li>
        <li>Save, then turn flops on in a chat from the <strong>+</strong> menu. Once added, it also works in the Claude mobile app.</li>
      </ol>
    );
  }
  if (client === 'claude-code') {
    const cmd = `claude mcp add --transport http --header "Authorization: Bearer ${keyText}" flops ${mcpUrl}`;
    return (
      <ol className={styles.steps}>
        <li>Run this in a terminal:<CopyBlock value={cmd} label="command" /></li>
        <li>Start Claude Code and check that <code>/mcp</code> lists flops as connected.</li>
      </ol>
    );
  }
  if (client === 'cursor') {
    const json = JSON.stringify(
      { mcpServers: { flops: { url: mcpUrl, headers: { 'x-api-key': keyText } } } },
      null,
      2
    );
    return (
      <ol className={styles.steps}>
        <li>
          Add this to your MCP config (in Cursor: <code>~/.cursor/mcp.json</code>). Other apps that support remote MCP
          servers with custom headers take the same URL and header.
          <CopyBlock value={json} label="config" />
        </li>
        <li>Restart the app or reload its MCP servers.</li>
      </ol>
    );
  }
  return (
    <p className={styles.muted}>
      ChatGPT only connects to apps that offer a sign-in, which flops doesn’t have yet. Use Claude for now.
    </p>
  );
}

/**
 * Connect your AI: make a connector key, follow the steps for your AI app,
 * and see or revoke the keys you've made. The full key is shown once.
 * `api` is injectable for tests.
 */
export default function ConnectAi({ api = mcpKeysApi }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [keys, setKeys] = useState([]);
  const [mcpUrl, setMcpUrl] = useState(DEFAULT_MCP_URL);
  const [client, setClient] = useState('claude');
  const [name, setName] = useState('Claude');
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState(null);
  const [revokingId, setRevokingId] = useState(null);

  const load = useCallback(async () => {
    try {
      const data = await api.listMcpKeys();
      setKeys(data.keys || []);
      if (data.mcp_url) setMcpUrl(data.mcp_url);
      setError('');
    } catch (e) {
      setError(e.message || 'Could not load your connections.');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  async function handleCreate(e) {
    e.preventDefault();
    setCreating(true);
    setError('');
    try {
      const created = await api.createMcpKey(name.trim() || 'My AI');
      setNewKey(created);
      if (created.mcp_url) setMcpUrl(created.mcp_url);
      await load();
    } catch (err) {
      setError(err.message || 'Could not create a key.');
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(id) {
    setRevokingId(id);
    setError('');
    try {
      await api.revokeMcpKey(id);
      if (newKey?.id === id) setNewKey(null);
      setConfirmRevokeId(null);
      await load();
    } catch (err) {
      setError(err.message || 'Could not revoke that key.');
    } finally {
      setRevokingId(null);
    }
  }

  const keyText = newKey?.key || KEY_PLACEHOLDER;

  return (
    <div className={styles.page}>
      <Reveal>
        <h1 className="page-title" style={{ margin: 0 }}>Connect your AI</h1>
        <p className="page-subtitle">
          Log meals and ask about your notebook by chatting with your own Claude. It reads and writes your flops
          data directly, using your own AI plan.
        </p>
      </Reveal>

      {error && <p className="error">{error}</p>}

      <Reveal delay={40} className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">1. Make a key</h3>
        {newKey ? (
          <div className={styles.newKey}>
            <p className={styles.warn}>
              Copy this key now. It won’t be shown again. Anyone with it can read and change your notebook, so
              keep it private.
            </p>
            <CopyBlock value={newKey.key} label="key" />
            <button type="button" className="btn-secondary" onClick={() => setNewKey(null)}>
              I’ve saved it
            </button>
          </div>
        ) : (
          <form className={styles.createRow} onSubmit={e => { void handleCreate(e); }}>
            <label htmlFor="mcp-key-name" className={styles.srOnly}>Key name</label>
            <input
              id="mcp-key-name"
              value={name}
              maxLength={60}
              onChange={e => setName(e.target.value)}
              placeholder="Which AI is this for?"
            />
            <button type="submit" className="btn-primary" disabled={creating}>
              {creating ? 'Creating…' : 'Create key'}
            </button>
          </form>
        )}
      </Reveal>

      <Reveal delay={50} className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">2. Add it to your AI</h3>
        <div className={styles.tabs} role="tablist" aria-label="AI app">
          {CLIENTS.map(c => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={client === c.id}
              className={`${styles.tab}${client === c.id ? ` ${styles.tabActive}` : ''}`}
              onClick={() => setClient(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <ClientSteps client={client} mcpUrl={mcpUrl} keyText={keyText} />
        {!newKey && client !== 'chatgpt' && (
          <p className={styles.muted}>Make a key above and it fills in here.</p>
        )}
      </Reveal>

      <Reveal delay={60} className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">3. Try it</h3>
        <ul className={styles.prompts}>
          {STARTER_PROMPTS.map(p => (
            <li key={p} className={styles.prompt}>
              <span>{p}</span>
              <CopyButton text={p} />
            </li>
          ))}
        </ul>
        <p className={styles.muted}>Meals your AI logs show a “Your AI” badge on Today, and you can undo them there.</p>
      </Reveal>

      <Reveal delay={70} className="card" style={{ marginBottom: 16 }}>
        <h3 className="section-title">Your connections</h3>
        {loading ? (
          <p className={styles.muted}>Loading…</p>
        ) : keys.length === 0 ? (
          <p className={styles.muted}>No keys yet.</p>
        ) : (
          <ul className={styles.keyList}>
            {keys.map(k => (
              <li key={k.id} className={styles.keyRow}>
                <div className={styles.keyCopy}>
                  <div className={styles.keyName}>{k.name}</div>
                  <div className={styles.keySub}>
                    <code>{k.key_prefix}…</code> · Created {formatWhen(k.created_at)} · Last used {formatWhen(k.last_used_at)}
                  </div>
                </div>
                {confirmRevokeId === k.id ? (
                  <div className={styles.keyActions}>
                    <button
                      type="button"
                      className="btn-danger"
                      disabled={revokingId === k.id}
                      onClick={() => { void handleRevoke(k.id); }}
                    >
                      {revokingId === k.id ? 'Revoking…' : 'Confirm revoke'}
                    </button>
                    <button type="button" className="btn-secondary" onClick={() => setConfirmRevokeId(null)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn-secondary"
                    aria-label={`Revoke ${k.name}`}
                    onClick={() => setConfirmRevokeId(k.id)}
                  >
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Reveal>
    </div>
  );
}
