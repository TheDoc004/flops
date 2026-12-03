import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ConnectAi from './ConnectAi';

const MCP_URL = 'https://api.useflops.com/mcp';
const FULL_KEY = `flops_mcp_${'a'.repeat(64)}`;

function makeApi(initialKeys = []) {
  let keys = [...initialKeys];
  return {
    listMcpKeys: vi.fn(async () => ({ mcp_url: MCP_URL, keys })),
    createMcpKey: vi.fn(async name => {
      const row = {
        id: 7,
        name,
        key_prefix: FULL_KEY.slice(0, 16),
        created_at: '2026-12-03T10:00:00.000Z',
        last_used_at: null,
        revoked_at: null,
      };
      keys = [...keys, row];
      return { ...row, key: FULL_KEY, mcp_url: MCP_URL };
    }),
    revokeMcpKey: vi.fn(async id => {
      keys = keys.filter(k => k.id !== id);
      return { ok: true };
    }),
  };
}

describe('ConnectAi', () => {
  beforeEach(() => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  });

  it('shows a new key once and fills it into the setup steps', async () => {
    const user = userEvent.setup();
    const api = makeApi();
    render(<ConnectAi api={api} />);
    await screen.findByText('No keys yet.');
    expect(screen.queryByText(FULL_KEY)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Create key' }));
    await waitFor(() => expect(api.createMcpKey).toHaveBeenCalledWith('Claude'));
    expect(await screen.findByText(/won’t be shown again/)).toBeInTheDocument();
    // In the key box and in the Claude steps.
    expect(screen.getAllByText(FULL_KEY).length).toBeGreaterThanOrEqual(2);

    await user.click(screen.getByRole('tab', { name: 'Claude Code' }));
    expect(screen.getByText(new RegExp(`Bearer ${FULL_KEY}" flops ${MCP_URL}`))).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
    expect(screen.queryByText(FULL_KEY)).not.toBeInTheDocument();
    expect(screen.getByText(/Bearer <your key>/)).toBeInTheDocument();
  });

  it('lists connections without the secret and revokes after a confirm', async () => {
    const user = userEvent.setup();
    const api = makeApi([
      {
        id: 3,
        name: 'Claude',
        key_prefix: 'flops_mcp_abc123',
        created_at: '2026-12-01T10:00:00.000Z',
        last_used_at: null,
        revoked_at: null,
      },
    ]);
    render(<ConnectAi api={api} />);
    expect(await screen.findByText('flops_mcp_abc123…')).toBeInTheDocument();
    expect(screen.getByText(/Last used Never/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Revoke Claude' }));
    expect(api.revokeMcpKey).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm revoke' }));
    await waitFor(() => expect(api.revokeMcpKey).toHaveBeenCalledWith(3));
    expect(await screen.findByText('No keys yet.')).toBeInTheDocument();
  });

  it('says ChatGPT is not supported yet', async () => {
    const user = userEvent.setup();
    render(<ConnectAi api={makeApi()} />);
    await screen.findByText('No keys yet.');
    await user.click(screen.getByRole('tab', { name: 'ChatGPT' }));
    expect(screen.getByText(/doesn’t have yet/)).toBeInTheDocument();
  });

  it('shows a load error', async () => {
    const api = makeApi();
    api.listMcpKeys.mockRejectedValueOnce(new Error('Could not load your connections.'));
    render(<ConnectAi api={api} />);
    expect(await screen.findByText('Could not load your connections.')).toBeInTheDocument();
  });
});
