const express = require('express');
const {
  estimateMacros,
  AiConfigError,
  AiProviderError,
  AiResponseError,
  AiQuotaError,
} = require('../aiMacroService');
const { transcribeAudio } = require('../aiTranscribe');
const { suggestSubstitutes } = require('../suggestSubstitutesService');
const { reserveEstimate } = require('../aiLoggerAllowance');
const { uidOrNull } = require('../userId');

/** Server-side voice transcription is off unless AI_SERVER_VOICE=on (phone keyboards dictate for free). */
function serverVoiceEnabled(env = process.env) {
  return String(env.AI_SERVER_VOICE || '').trim().toLowerCase() === 'on';
}

const MAX_DESCRIPTION = 2000;
const MAX_CORRECTION = 1000;
const MAX_CORRECTIONS = 15;
const MAX_ESTIMATE_INGREDIENTS = 40;
// The saved-ingredient list is one short line each, so a generous cap still
// costs little; most-used first, so a truncated library keeps its best entries.
const MAX_SAVED_INGREDIENTS = 150;

const normName = s => String(s || '').trim().toLowerCase();

/**
 * Archived library rows for this user, to keep them out of what the AI may
 * match or suggest. The client builds that list from the full ingredient list,
 * which still carries archived rows (other screens look recipe lines up in it),
 * so the server drops them here. A name is only dropped when no active row
 * shares it, since the logger sends names, not ids.
 */
function archivedFor(req) {
  const db = req.app?.locals?.db;
  const userId = db ? uidOrNull(req) : null;
  if (!userId) return { ids: new Set(), names: new Set() };
  const rows = db
    .prepare('SELECT id, name, COALESCE(is_archived, 0) AS is_archived FROM label_ingredients WHERE user_id = ?')
    .all(userId);
  const activeNames = new Set(rows.filter(r => !r.is_archived).map(r => normName(r.name)));
  const archived = rows.filter(r => r.is_archived);
  return {
    ids: new Set(archived.map(r => Number(r.id))),
    names: new Set(archived.map(r => normName(r.name)).filter(n => !activeNames.has(n))),
  };
}

function createAiRouter() {
  const router = express.Router();

  // POST /api/ai/macro-estimate — natural-language meal -> structured macro estimate.
  router.post('/macro-estimate', async (req, res) => {
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    // Full correction history (oldest → newest). The legacy single `correction`
    // field is accepted as a one-item history.
    const corrections = (
      Array.isArray(req.body?.corrections)
        ? req.body.corrections
        : typeof req.body?.correction === 'string' ? [req.body.correction] : []
    )
      .filter(c => typeof c === 'string' && c.trim())
      .map(c => c.trim())
      .slice(-MAX_CORRECTIONS);
    // The estimate the user is currently looking at — the revision baseline.
    // Best-effort sanitize; the AI only needs names/amounts/macros.
    const rawEst = req.body?.currentEstimate;
    const currentEstimate = rawEst && typeof rawEst === 'object' && Array.isArray(rawEst.ingredients)
      ? {
          mealName: typeof rawEst.mealName === 'string' ? rawEst.mealName.slice(0, 120) : '',
          ingredients: rawEst.ingredients
            .filter(i => i && typeof i === 'object')
            .map(i => ({
              name: typeof i.name === 'string' ? i.name.slice(0, 120) : '',
              quantity: Number.isFinite(Number(i.quantity)) ? Number(i.quantity) : 0,
              unit: typeof i.unit === 'string' ? i.unit.slice(0, 30) : '',
              state: typeof i.state === 'string' ? i.state.slice(0, 20) : '',
              calories: Number(i.calories) || 0,
              protein: Number(i.protein) || 0,
              carbs: Number(i.carbs) || 0,
              fat: Number(i.fat) || 0,
              macroSource: i.macroSource === 'provided' ? 'provided' : 'estimated',
              savedIngredient: typeof i.savedIngredient === 'string' ? i.savedIngredient.slice(0, 120) : null,
            }))
            .slice(0, MAX_ESTIMATE_INGREDIENTS),
        }
      : null;
    // Saved recipes (name + ingredient names) for recipe-command matching and
    // mapping modification targets to real ingredients. Best-effort; capped.
    const recipes = Array.isArray(req.body?.recipes)
      ? req.body.recipes
          .filter(r => r && typeof r.name === 'string' && r.name.trim())
          .map(r => {
            const posInt = v => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : null);
            return {
              name: r.name.trim().slice(0, 120),
              ingredients: Array.isArray(r.ingredients)
                ? r.ingredients.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 80)).slice(0, 30)
                : [],
              // Active meal-prep metadata (limited-use templates with servings
              // left) — lets the model recognize "log my meal prep" references.
              ...(r.prep && typeof r.prep === 'object'
                ? {
                    prep: {
                      remainingServings: posInt(r.prep.remainingServings),
                      totalServings: posInt(r.prep.totalServings),
                      madeDaysAgo: posInt(r.prep.madeDaysAgo),
                    },
                  }
                : {}),
            };
          })
          .slice(0, 80)
      : [];

    // The user's saved ingredients (name + the unit each is measured in), so the
    // model can match a food to one and keep the unit they said instead of
    // normalizing "1 filet" to grams. Best-effort; capped.
    const archived = Array.isArray(req.body?.savedIngredients) ? archivedFor(req) : null;
    const savedIngredients = Array.isArray(req.body?.savedIngredients)
      ? req.body.savedIngredients
          .filter(i => i && typeof i.name === 'string' && i.name.trim())
          .filter(i => !i.is_archived && !archived.names.has(normName(i.name)))
          .map(i => {
            const g = Number(i.gramsPerUnit);
            return {
              name: i.name.trim().slice(0, 120),
              unit: typeof i.unit === 'string' ? i.unit.trim().slice(0, 30) : '',
              ...(Number.isFinite(g) && g > 0 ? { gramsPerUnit: g } : {}),
            };
          })
          .slice(0, MAX_SAVED_INGREDIENTS)
      : [];

    if (!description) {
      return res.status(400).json({ error: 'Please describe the meal you want to estimate.' });
    }
    if (description.length > MAX_DESCRIPTION) {
      return res.status(400).json({ error: `Description is too long (max ${MAX_DESCRIPTION} characters).` });
    }
    if (corrections.some(c => c.length > MAX_CORRECTION)) {
      return res.status(400).json({ error: `Correction is too long (max ${MAX_CORRECTION} characters).` });
    }

    // Free allowance for the in-app logger. Reserved before the AI runs and
    // given back if it fails, so errors don't use it up.
    const db = req.app?.locals?.db;
    const userId = uidOrNull(req);
    let reservation = null;
    if (db && userId) {
      reservation = reserveEstimate(db, userId);
      if (!reservation.ok) {
        return res.status(429).json({
          error: "You've used this month's free AI estimates. Connect your own AI to keep logging this way, or log with barcode, label scan or your recipes.",
          code: 'AI_LOGGER_ALLOWANCE',
          allowance: reservation.allowance,
        });
      }
    }

    try {
      const estimate = await estimateMacros({ description, corrections, currentEstimate, recipes, savedIngredients });
      return res.json(reservation ? { ...estimate, allowance: reservation.allowance } : estimate);
    } catch (e) {
      reservation?.release();
      if (e instanceof AiConfigError) {
        return res.status(503).json({ error: e.message });
      }
      if (e instanceof AiQuotaError) {
        return res.status(402).json({ error: e.message });
      }
      if (e instanceof AiProviderError) {
        return res.status(502).json({ error: 'The AI service had a problem. Please try again.' });
      }
      if (e instanceof AiResponseError) {
        return res.status(502).json({ error: "Couldn't read the AI estimate. Please try again or revise your description." });
      }
      return res.status(500).json({ error: 'Failed to estimate macros.' });
    }
  });

  // POST /api/ai/suggest-substitutes — pick close matches from the user's library.
  router.post('/suggest-substitutes', async (req, res) => {
    const ingredient = req.body?.ingredient && typeof req.body.ingredient === 'object'
      ? req.body.ingredient
      : null;
    if (!ingredient || !String(ingredient.name || '').trim()) {
      return res.status(400).json({ error: 'ingredient.name is required.' });
    }
    let library = Array.isArray(req.body?.library) ? req.body.library : [];
    if (library.length) {
      const archived = archivedFor(req);
      library = library.filter(x => x && !x.is_archived && !archived.ids.has(Number(x.id)));
    }
    if (library.length === 0) {
      return res.json({ suggestions: [] });
    }
    const limit = req.body?.limit;
    try {
      const result = await suggestSubstitutes({ ingredient, library, limit });
      return res.json(result);
    } catch (e) {
      if (e instanceof AiConfigError) {
        return res.status(503).json({ error: e.message });
      }
      if (e instanceof AiQuotaError) {
        return res.status(402).json({ error: e.message });
      }
      if (e instanceof AiProviderError) {
        return res.status(502).json({ error: 'The AI service had a problem. Please try again.' });
      }
      if (e instanceof AiResponseError) {
        return res.status(502).json({ error: "Couldn't read the AI substitute suggestions." });
      }
      return res.status(500).json({ error: 'Failed to suggest substitutes.' });
    }
  });

  // POST /api/ai/transcribe — voice note -> text. The client sends the raw
  // recorded blob (audio/webm on Chrome/Android, audio/mp4 on iOS) as the
  // request body; express.raw hands it over as a Buffer, no multipart needed.
  // Off unless AI_SERVER_VOICE=on: the app hides the mic and leaves dictation to
  // the phone keyboard. Checked before the body is read.
  router.post('/transcribe', (req, res, next) => {
    if (serverVoiceEnabled()) return next();
    return res.status(410).json({
      error: 'Voice input now uses your keyboard’s dictation. Tap the mic on your keyboard instead.',
      code: 'SERVER_VOICE_OFF',
    });
  }, express.raw({ type: 'audio/*', limit: '25mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'No audio received.' });
    }
    try {
      const text = await transcribeAudio({ buffer: req.body, mimeType: req.headers['content-type'] });
      return res.json({ text });
    } catch (e) {
      if (e instanceof AiConfigError) {
        return res.status(503).json({ error: e.message });
      }
      if (e instanceof AiQuotaError) {
        return res.status(402).json({ error: e.message });
      }
      if (e instanceof AiProviderError) {
        return res.status(502).json({ error: 'The transcription service had a problem. Please try again.' });
      }
      if (e instanceof AiResponseError) {
        return res.status(502).json({ error: "Couldn't read the transcription. Please try again." });
      }
      return res.status(500).json({ error: 'Failed to transcribe audio.' });
    }
  });

  return router;
}

module.exports = { createAiRouter, serverVoiceEnabled };
