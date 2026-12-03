import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AllowanceNote, { formatResetDay, isOutOfEstimates } from './AllowanceNote';

const renderNote = allowance =>
  render(
    <MemoryRouter>
      <AllowanceNote allowance={allowance} />
    </MemoryRouter>
  );

describe('AllowanceNote', () => {
  it('shows what is left this month', () => {
    renderNote({ limited: true, limit: 25, used: 7, remaining: 18, resets_on: '2027-01-01' });
    expect(screen.getByText(/18 of 25 free AI estimates left this month/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect your AI' })).toHaveAttribute('href', '/plan/connect');
  });

  it('points to Connect your AI once none are left', () => {
    renderNote({ limited: true, limit: 25, used: 25, remaining: 0, resets_on: '2027-01-01' });
    expect(screen.getByText(/used this month’s 25 free AI estimates/)).toBeInTheDocument();
    expect(screen.getByText(/barcode, label scan or your recipes/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect your AI' })).toHaveAttribute('href', '/plan/connect');
  });

  it('shows nothing with no limit or before it loads', () => {
    const { container } = renderNote({ limited: false, limit: null, used: 3, remaining: null });
    expect(container).toBeEmptyDOMElement();
    const again = renderNote(null);
    expect(again.container).toBeEmptyDOMElement();
  });

  it('helpers', () => {
    expect(isOutOfEstimates({ limited: true, remaining: 0 })).toBe(true);
    expect(isOutOfEstimates({ limited: true, remaining: 1 })).toBe(false);
    expect(isOutOfEstimates({ limited: false, remaining: null })).toBe(false);
    expect(formatResetDay('nope')).toBe('');
    expect(formatResetDay('2027-01-01')).toMatch(/1/);
  });
});
