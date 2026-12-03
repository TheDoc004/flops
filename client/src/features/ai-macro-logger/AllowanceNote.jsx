import { Link } from 'react-router-dom';

// Inline so this doesn't touch the shared stylesheet.
const NOTE_STYLE = { margin: '10px 0 0', fontSize: 13, color: 'var(--color-text-muted)' };
const OUT_STYLE = { marginTop: 12, fontSize: 14 };

/** "Jan 1" from a YYYY-MM-DD date, read as UTC so the day doesn't shift. */
export function formatResetDay(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '';
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** True when the allowance is limited and none are left. */
export function isOutOfEstimates(allowance) {
  return !!allowance?.limited && Number(allowance.remaining) <= 0;
}

/**
 * The in-app logger's free allowance: "18 of 25 free AI estimates left this
 * month", or, once they're used up, where to go instead. Shows nothing when
 * the account has no limit or the allowance hasn't loaded.
 */
export default function AllowanceNote({ allowance }) {
  if (!allowance?.limited) return null;
  const resets = formatResetDay(allowance.resets_on);

  if (isOutOfEstimates(allowance)) {
    return (
      <div className="ai-logger__allowance ai-logger__allowance--out" role="status" style={OUT_STYLE}>
        <p style={{ margin: '0 0 8px' }}>
          You’ve used this month’s {allowance.limit} free AI estimates
          {resets ? `. They start over on ${resets}` : ''}. Connect your own AI to keep logging by chatting, or log
          with barcode, label scan or your recipes.
        </p>
        <Link to="/plan/connect" className="btn-secondary">Connect your AI</Link>
      </div>
    );
  }

  return (
    <p className="ai-logger__allowance" role="status" style={NOTE_STYLE}>
      {allowance.remaining} of {allowance.limit} free AI estimates left this month. Each fix uses one too.{' '}
      <Link to="/plan/connect">Connect your AI</Link> for unlimited.
    </p>
  );
}
