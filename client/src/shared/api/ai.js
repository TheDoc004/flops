import { apiFetch } from './base';

/**
 * Ask the server-side AI to estimate macros for a natural-language meal.
 * @param {{ description: string, corrections?: string[], currentEstimate?: object, recipes?: {name: string, ingredients?: string[]}[] }} payload
 *   corrections is the full revision history (oldest → newest) and
 *   currentEstimate is the estimate being revised — together they let the AI
 *   apply only the newest correction without undoing earlier ones. recipes lets
 *   the AI recognize a referenced saved recipe and map modification targets to
 *   that recipe's real ingredient names.
 * @returns {Promise<object>} validated estimate (mealName, summary, reply, confidence,
 *   ingredients[], totals, assumptions[], warnings[], recipeLog|null).
 */
/**
 * Send a recorded voice note to the server for speech-to-text.
 * @param {Blob} blob raw audio from MediaRecorder (webm on Chrome/Android, mp4 on iOS)
 * @returns {Promise<string>} the transcript ('' when no speech was detected)
 */
export async function transcribeAudio(blob) {
  const res = await apiFetch('/api/ai/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'audio/webm' },
    body: blob,
  });
  if (!res.ok) {
    const e = await res.json().catch(() => null);
    throw new Error(e?.error || 'Failed to transcribe audio.');
  }
  const data = await res.json();
  return typeof data?.text === 'string' ? data.text : '';
}

export async function estimateMacros({ description, corrections, currentEstimate, recipes, savedIngredients } = {}) {
  const res = await apiFetch('/api/ai/macro-estimate', {
    method: 'POST',
    body: JSON.stringify({ description, corrections, currentEstimate, recipes, savedIngredients }),
  });
  if (!res.ok) {
    const e = await res.json().catch(() => null);
    const err = new Error(e?.error || 'Failed to estimate macros.');
    // AI_LOGGER_ALLOWANCE when this month's free estimates are used up.
    if (e?.code) err.code = e.code;
    if (e?.allowance) err.allowance = e.allowance;
    throw err;
  }
  return res.json();
}

/**
 * The in-app logger's free allowance this month, and whether the server mic is on.
 * @returns {Promise<{ allowance: { limited: boolean, limit: number|null, used: number,
 *   remaining: number|null, resets_on: string }, server_voice: boolean }>}
 */
export async function fetchAiLoggerStatus() {
  const res = await apiFetch('/api/me/ai-logger');
  if (!res.ok) {
    const e = await res.json().catch(() => null);
    throw new Error(e?.error || 'Could not load your AI estimates.');
  }
  return res.json();
}

/**
 * Ask AI for substitute ingredients from the user's library.
 * @param {{ ingredient: object, library: object[], limit?: number }} payload
 */
export async function suggestSubstitutes({ ingredient, library, limit } = {}) {
  const res = await apiFetch('/api/ai/suggest-substitutes', {
    method: 'POST',
    body: JSON.stringify({ ingredient, library, limit }),
  });
  if (!res.ok) {
    const e = await res.json().catch(() => null);
    throw new Error(e?.error || 'Failed to suggest substitutes.');
  }
  return res.json();
}
