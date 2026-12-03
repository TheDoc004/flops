const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const reads = require('./reads');
const writes = require('./writes');
const { getServerInfo } = require('../buildInfo');

const READ_ONLY =
  'Read-only FLOPS data tool. Does not write meals, change foods, or alter settings. '
  + 'Logging and edits use the separate write tools.';

const WRITE_NOW =
  'WRITE tool — commits immediately (no propose/commit handshake). '
  + 'After writing, show the user what changed. '
  + 'If nutrition_source is "estimate", say plainly that the numbers were inferred. '
  + 'Rows are permanently flagged source=mcp (visible in the app). '
  + 'Meal deletes soft-delete (is_deleted=1) and are undoable via revert_mcp_write(audit_id). '
  + 'weight_basis: item-level overrides meal-level; conflict with a library ingredient\'s '
  + 'stored weight_basis is refused (no raw↔cooked conversion). '
  + 'Unknown parameters are refused (never silently ignored).';

const DENSITY_DESCRIPTION =
  'Density in grams per ml (soy sauce ≈ 1.2, milk ≈ 1.03, honey ≈ 1.42, oil ≈ 0.92). '
  + 'Bridges weight and volume: a weighed food can then be logged by cup/tbsp/ml, and a '
  + 'liquid saved per ml can be logged by grams. Only set it from a label or a reliable source.';

const mealItemSchema = z
  .object({
    ref: z.string().optional().describe('Local batch ref from a prior add_food_item in write_batch'),
    label_ingredient_id: z.number().int().positive().optional(),
    recipe_id: z.number().int().positive().optional(),
    name: z.string().optional(),
    quantity_g: z.number().positive().optional().describe('Amount in grams'),
    quantity: z
      .number()
      .positive()
      .optional()
      .describe('Amount in `unit` (e.g. 4 with unit "egg"). Library items: give quantity OR quantity_g.'),
    unit: z
      .string()
      .optional()
      .describe('Unit for quantity; defaults to the ingredient\'s own unit (unit_name from search_ingredients).'),
    servings: z.number().positive().optional(),
    calories_per_100g: z.number().nonnegative().optional(),
    protein_g_per_100g: z.number().nonnegative().optional(),
    carbs_g_per_100g: z.number().nonnegative().optional(),
    fat_g_per_100g: z.number().nonnegative().optional(),
    fiber_g_per_100g: z.number().nonnegative().optional(),
    nutrition_source: z
      .enum(['label', 'database', 'estimate'])
      .optional()
      .describe('Required for single foods. Recipe items default to "database" (their lines carry their own sources).'),
    weight_basis: z
      .enum(['raw', 'cooked'])
      .optional()
      .describe('Overrides meal weight_basis for this item. Must match library ingredient if set.'),
    micros_per_100g: z.record(z.string(), z.number()).optional(),
    adjust: z
      .array(
        z
          .object({
            label_ingredient_id: z.number().int().positive(),
            quantity_g: z.number().positive().optional(),
            quantity: z.number().positive().optional(),
            unit: z.string().optional(),
            remove: z.boolean().optional(),
          })
          .strict()
      )
      .min(1)
      .optional()
      .describe(
        'Recipe items only: change lines for this log, per ONE serving — {label_ingredient_id, quantity_g | quantity+unit} '
        + 'or {label_ingredient_id, remove: true}. Line ids come from get_recipe. Add new foods as separate items.'
      ),
  })
  .strict();

function wrapWrite(result) {
  if (result?.error) {
    if (result.code || result.matching) {
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: true,
      };
    }
    return reads.errorResult(result.error);
  }
  return reads.textResult(result);
}

/**
 * Sent to every MCP client at initialize. Any AI a user connects (not only the
 * owner's Claude, which learned these from its own memory) gets the logging
 * rules here. Keep it short: clients put it in the model's context every chat.
 */
const SERVER_INSTRUCTIONS = [
  'flops is the user\'s food and training notebook. You read it and write to it for them.',
  '',
  'Logging meals:',
  '- Search before you create: call search_ingredients (pass queries for several foods at once) and '
    + 'search_recipes, and log with the IDs you find. Only add_food_item when nothing fits; a near-duplicate '
    + 'name is refused unless allow_duplicate is true.',
  '- Raw vs cooked matters. Use the weight_basis the user gave; if they did not say and it changes the '
    + 'numbers (meat, rice, pasta, oats), ask once. A library food\'s stored weight_basis must match or the '
    + 'write is refused; flops never converts raw to cooked.',
  '- Use the user\'s own label numbers over your estimates. When you create a food from a label or '
    + 'trusted data, send micros_per_100g if you know them, and say which numbers are estimates.',
  '- Unit-tracked foods (eggs, slices) log by quantity + unit; see unit_name and log_by in search results.',
  '- Archived foods are left out of search but still work in recipes and past meals. If the user names a '
    + 'food you cannot find, search with include_archived: true and offer unarchive_food_item.',
  '- Several related writes (new food, then a meal that uses it) go in one write_batch.',
  '- Dates: tools default to today in the server\'s time zone (US Pacific). When the user is elsewhere '
    + 'or names a day, pass the date (YYYY-MM-DD) yourself.',
  '',
  'Every write commits immediately, is marked as written by an AI in the app, and can be undone with '
    + 'revert_mcp_write (audit_id from the write\'s response or list_recent_mcp_writes). Tell the user '
    + 'what you logged, with the totals the response returns, and pass on any warnings.',
].join('\n');

function createFlopsMcpServer(db, userId) {
  const server = new McpServer(
    {
      name: 'flops',
      version: '1.0.0',
    },
    { instructions: SERVER_INSTRUCTIONS }
  );

  // Track registrations so get_server_info.tool_count matches tools/list without
  // depending on SDK private fields.
  const registeredToolNames = [];
  const registerTool = (name, config, handler) => {
    registeredToolNames.push(name);
    return server.registerTool(name, config, handler);
  };

  registerTool(
    'get_server_info',
    {
      title: 'Get server info',
      description:
        `${READ_ONLY} What's actually running on this API process: git SHA, build/deploy `
        + 'timestamp (built_at), process start time, and the count/names of registered MCP tools. '
        + 'Call this after a deploy to confirm the new commit is live (vs a stale Claude tool list '
        + 'or an unmerged draft). Cheap; no DB reads.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => reads.textResult(getServerInfo({ tools: registeredToolNames }))
  );

  registerTool(
    'get_day',
    {
      title: 'Get day summary',
      description:
        `${READ_ONLY} One calendar day: meals (each with id + ingredients including label_ingredient_id when present), `
        + 'meal totals, supplements taken, combined totals, goals for that weekday, vs-goal status, body weight if logged, and diet_phases covering the day (see get_diet_phases).',
      inputSchema: {
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('YYYY-MM-DD (defaults to today, server local date)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ date }) => reads.textResult(reads.getDay(db, userId, date))
  );

  registerTool(
    'get_log_range',
    {
      title: 'Get log range',
      description:
        `${READ_ONLY} Meal log over a date range (max 90 days). By default returns daily macro summaries; set include_entries true for per-meal detail with ids (keep ranges short).`,
      inputSchema: {
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Start date YYYY-MM-DD'),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('End date YYYY-MM-DD'),
        include_entries: z
          .boolean()
          .optional()
          .describe('If true, include every meal entry (default false)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ start, end, include_entries }) => {
      const range = reads.normalizeRange(start, end, { maxDays: 90 });
      if (range.error) return reads.errorResult(range.error);
      const days = reads.getDailySummaries(db, userId, range.start, range.end);
      const payload = { start: range.start, end: range.end, days };
      if (include_entries) {
        payload.entries = reads.getLogEntries(db, userId, {
          start: range.start,
          end: range.end,
        });
      }
      return reads.textResult(payload);
    }
  );

  registerTool(
    'get_goals',
    {
      title: 'Get macro goals',
      description: `${READ_ONLY} Versioned weekly macro min/max goals resolved for a date, plus that weekday's row.`,
      inputSchema: {
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('YYYY-MM-DD (defaults to today)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ date }) => reads.textResult(reads.getGoalsForDate(db, userId, date))
  );

  registerTool(
    'get_body_weights',
    {
      title: 'Get body weights',
      description: `${READ_ONLY} Body weight history. Optional start/end (max 365 days when both set).`,
      inputSchema: {
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ start, end }) => {
      if ((start && !end) || (!start && end)) {
        return reads.errorResult('Provide both start and end, or neither');
      }
      if (start && end) {
        const range = reads.normalizeRange(start, end, { maxDays: 365 });
        if (range.error) return reads.errorResult(range.error);
        return reads.textResult({
          start: range.start,
          end: range.end,
          weights: reads.getBodyWeights(db, userId, range.start, range.end),
        });
      }
      return reads.textResult({ weights: reads.getBodyWeights(db, userId) });
    }
  );

  registerTool(
    'get_intake_weight_trend',
    {
      title: 'Get intake vs weight trend',
      description:
        `${READ_ONLY} Combines meal intake and body weights over a window (max 90 days). `
        + 'Averages macros over logged days only (reports coverage). Weight slope uses '
        + 'least-squares vs date with standard error + confidence. Optional split_at for '
        + 'baseline vs current + delta. estimated_maintenance_kcal is an inference '
        + '(avg intake − slope×energy_density/7), not a measurement.',
      inputSchema: {
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Start date YYYY-MM-DD'),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('End date YYYY-MM-DD'),
        split_at: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(
            'Optional YYYY-MM-DD: baseline is start→split_at exclusive; current is split_at→end inclusive'
          ),
        energy_density_cal_per_lb: z
          .number()
          .positive()
          .optional()
          .describe('kcal per lb of tissue for maintenance inference (default 3500)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ start, end, split_at, energy_density_cal_per_lb }) => {
      const result = reads.getIntakeWeightTrend(db, userId, {
        start,
        end,
        split_at,
        energy_density_cal_per_lb,
      });
      if (result.error) return reads.errorResult(result.error);
      return reads.textResult(result);
    }
  );

  registerTool(
    'estimate_maintenance',
    {
      title: 'Estimate maintenance calories',
      description:
        `${READ_ONLY} Infers maintenance calories from logged intake vs the weight trend `
        + '(default: the 28 days ending yesterday). Returns estimate_kcal, a plausible range '
        + '(all-fat 3500 vs mixed-tissue 2500 kcal/lb, ±1 SE of the slope), confidence, coverage warnings, '
        + 'and the profile\'s current maintenance_calories for comparison. Changing the profile is '
        + 'set_maintenance_calories — only when the user asks.',
      inputSchema: {
        days: z.number().int().min(14).max(90).optional().describe('Window length (default 28)'),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Last day (default yesterday)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ days, end }) => {
      const r = reads.estimateMaintenance(db, userId, { days, end });
      return r.error ? reads.errorResult(r.error) : reads.textResult(r);
    }
  );

  registerTool(
    'get_profile',
    {
      title: 'Get profile',
      description: `${READ_ONLY} User profile: height, weight, units, activity prefs (no auth secrets).`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => reads.textResult(reads.getProfile(db, userId))
  );

  registerTool(
    'get_supplements_range',
    {
      title: 'Get supplements range',
      description:
        `${READ_ONLY} Taken supplements over a date range with dose-scaled macros/micros (max 90 days).`,
      inputSchema: {
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ start, end }) => {
      const range = reads.normalizeRange(start, end, { maxDays: 90 });
      if (range.error) return reads.errorResult(range.error);
      return reads.textResult(
        reads.getSupplementsRange(db, userId, range.start, range.end)
      );
    }
  );

  registerTool(
    'get_micronutrient_totals',
    {
      title: 'Get micronutrient totals',
      description:
        `${READ_ONLY} Sum micronutrients over a range. Prefers live-scaled values from `
        + 'ingredient-library micros_json (Part B); falls back to legacy frozen meal blobs. '
        + 'Includes optional taken supplements. Returns coverage + avg_daily + pct_of_daily_target (max 90 days).',
      inputSchema: {
        start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        include_supplements: z
          .boolean()
          .optional()
          .describe('Include taken supplement micros (default true)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ start, end, include_supplements }) => {
      const range = reads.normalizeRange(start, end, { maxDays: 90 });
      if (range.error) return reads.errorResult(range.error);
      return reads.textResult(
        reads.getMicronutrientTotals(db, userId, range.start, range.end, {
          includeSupplements: include_supplements !== false,
        })
      );
    }
  );

  registerTool(
    'search_recipes',
    {
      title: 'Search recipes',
      description: `${READ_ONLY} Search the recipe library by name substring (excludes quick-food backing recipes). `
        + 'Totals only — get_recipe lists a recipe\'s ingredient lines.',
      inputSchema: {
        query: z.string().optional().describe('Name substring (empty = first page of library)'),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, limit }) =>
      reads.textResult({
        recipes: reads.searchRecipes(db, userId, query, { limit }),
      })
  );

  registerTool(
    'get_recipe',
    {
      title: 'Get recipe',
      description:
        `${READ_ONLY} One recipe with its ingredient lines (label_ingredient_id, amount, unit, macros) per serving. `
        + 'Use the line ids with log_meal\'s recipe `adjust` to log the recipe with different amounts.',
      inputSchema: {
        recipe_id: z.number().int().positive(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ recipe_id }) => {
      const r = reads.getRecipe(db, userId, recipe_id);
      return r.error ? reads.errorResult(r.error) : reads.textResult(r);
    }
  );

  registerTool(
    'search_ingredients',
    {
      title: 'Search ingredients',
      description:
        `${READ_ONLY} Search the ingredient library by name or brand substring. `
        + 'Returns label_ingredient_id, serving macros, derived per_100g when possible, '
        + 'weight_basis, nutrition_source, and whether micros exist. Prefer these IDs in log_meal '
        + 'instead of creating duplicate foods. To look up several foods at once (e.g. every item '
        + 'in a meal), pass queries: one call returns a result group per query, '
        + 'each ranked by use_count (limit defaults to 5 per query). '
        + 'Archived foods are left out unless include_archived is true (they come back with is_archived: true).',
      inputSchema: {
        query: z.string().optional().describe('Name or brand substring (case-insensitive)'),
        queries: z
          .array(z.string().min(1))
          .min(1)
          .max(20)
          .optional()
          .describe('Several searches in one call; returns results[] with one group per query'),
        limit: z.number().int().min(1).max(50).optional().describe('Max matches (per query when using queries)'),
        include_archived: z
          .boolean()
          .optional()
          .describe('Also return archived foods (default false), e.g. to find one to unarchive'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, queries, limit, include_archived }) => {
      const includeArchived = !!include_archived;
      if (queries?.length) {
        if (query) return reads.errorResult('Pass query or queries, not both');
        return reads.textResult({
          results: queries.map(q => ({
            query: q,
            ingredients: reads.searchIngredients(db, userId, q, { limit: limit ?? 5, includeArchived }),
          })),
        });
      }
      return reads.textResult({
        query: query || '',
        ingredients: reads.searchIngredients(db, userId, query, { limit, includeArchived }),
      });
    }
  );

  registerTool(
    'get_ingredient',
    {
      title: 'Get ingredient',
      description:
        `${READ_ONLY} One ingredient-library row with its STORED micronutrients: per label serving `
        + 'and per 100g, which nutrients were AI-estimated (estimated_keys) vs stored from a label or '
        + 'an explicit write (stored_keys), which are stored as zero (zero_keys), and which are absent. '
        + 'Meal micros are summed live from these values — use this to trace a suspicious meal total '
        + 'to the ingredient behind it. Works for archived foods too (is_archived: true).',
      inputSchema: {
        label_ingredient_id: z.number().int().positive(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ label_ingredient_id }) => {
      const ing = reads.getIngredient(db, userId, label_ingredient_id);
      return ing ? reads.textResult(ing) : reads.errorResult(`No ingredient ${label_ingredient_id}`);
    }
  );

  registerTool(
    'list_supplements',
    {
      title: 'List supplements',
      description:
        `${READ_ONLY} Full supplement library (not just taken days): IDs, dose fields, `
        + 'per-label-serving macros/micros, active/archived (is_deleted). '
        + 'Use supplement_id with update_supplement.',
      inputSchema: {
        include_deleted: z
          .boolean()
          .optional()
          .describe('Include soft-deleted/archived supplements (default false)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ include_deleted }) =>
      reads.textResult({
        supplements: reads.listSupplements(db, userId, { include_deleted: !!include_deleted }),
      })
  );

  registerTool(
    'get_gym_today',
    {
      title: 'Get gym day',
      description:
        `${READ_ONLY} Gym schedule + session/sets for a date (when workouts are logged). Progressive-overload analysis is up to the agent.`,
      inputSchema: {
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('YYYY-MM-DD (defaults to today)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ date }) => reads.textResult(reads.getGymToday(db, userId, date))
  );

  registerTool(
    'get_gym_progress',
    {
      title: 'Get gym progress',
      description:
        `${READ_ONLY} Working-set history and daily aggregates for one exercise (by id or name). Optional window W|2W|M|3M|6M|ALL.`,
      inputSchema: {
        exercise_id: z.number().int().positive().optional(),
        exercise_name: z.string().optional().describe('Fuzzy name match if id omitted'),
        window: z.enum(['W', '2W', 'M', '3M', '6M', 'ALL']).optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        last_sessions: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const result = reads.getGymProgress(db, userId, args);
      if (result.error) return reads.errorResult(result.error);
      return reads.textResult(result);
    }
  );

  const phaseKindSchema = z
    .enum(['cut', 'bulk', 'maintenance', 'recovery', 'other'])
    .describe('Optional color category: cut | bulk | maintenance | recovery | other (default). Pick the closest; the name goes in label.');
  const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const PHASE_RULES =
    'Diet phases are the badges on the app\'s adherence calendar marking when the user changed '
    + 'what they are doing with their diet (started a cut, began bulking, a maintenance/recovery week, '
    + 'or anything else they name). The badge NAME is free text (label, required); kind only picks its color. '
    + 'A phase has start_date and an OPTIONAL end_date. Leave end_date off for "I started X" — the phase '
    + 'is then ongoing until the next open-ended phase starts (that start ends it the day before) or today. '
    + 'A bounded phase (e.g. a one-week maintenance break) sits on top of the ongoing one without ending it. '
    + 'Phases are notes only: they never change goals or adherence. ';

  registerTool(
    'get_diet_phases',
    {
      title: 'Get diet phases',
      description:
        `${READ_ONLY} ${PHASE_RULES}`
        + 'Returns phases with id, kind, label, start_date, end_date, notes, source (app|mcp), and the resolved '
        + 'effective_end_date + ongoing flag (what the calendar shows). Pass date for just the phases covering one '
        + 'day, or start/end to filter to phases touching a range; no arguments returns every phase. '
        + 'Use the ids with update_diet_phase / delete_diet_phase.',
      inputSchema: {
        date: isoDate.optional().describe('YYYY-MM-DD: only phases covering this day'),
        start: isoDate.optional().describe('YYYY-MM-DD range start (phases ending on/after this)'),
        end: isoDate.optional().describe('YYYY-MM-DD range end (phases starting on/before this)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = reads.getDietPhases(db, userId, args);
      return r.error ? reads.errorResult(r.error) : reads.textResult(r);
    }
  );

  registerTool(
    'log_meal',
    {
      title: 'Log meal',
      description:
        `${WRITE_NOW} Log a meal immediately. Items: label_ingredient_id + (quantity_g | quantity+unit), `
        + 'recipe_id+servings, or new per-100g food. Unit-tracked foods (tracking_type "unit", e.g. eggs) '
        + 'should be logged by count (quantity: 4, unit: "egg"); grams only work when they have grams_per_unit, '
        + 'otherwise the item is refused. Any unit in the food\'s loggable_units (from search_ingredients) works — '
        + 'foods with grams_per_ml convert between weight and volume (e.g. 50 g of a per-ml soy sauce, 1 cup of a weighed yogurt). '
        + 'Any library micros that could not be counted are listed in warnings. '
        + 'Requires meal weight_basis unless every item is a saved recipe/meal prep (then it defaults to raw); '
        + 'item weight_basis overrides it. '
        + 'If an item cites a library ingredient whose stored weight_basis disagrees, the write is refused. '
        + 'Requires per-item nutrition_source for foods; recipe items default to "database". '
        + 'The slot field is meal_slot (e.g. "breakfast"). Returns the entry, resolved_weight_basis per item, and day totals/vs_goals. '
        + 'Discover ingredient IDs with search_ingredients. '
        + 'A recipe can be logged with changed amounts via adjust (e.g. {recipe_id: 108, servings: 1, adjust: '
        + '[{label_ingredient_id: 136, quantity_g: 73}]}) and/or extra foods as more items; it stays one entry '
        + 'linked to the recipe, with macros recomputed from the library. '
        + 'Meal prep (limited-use) recipes count down one use per serving; deleting or reverting the entry '
        + 'hands the uses back. A container can carry add-on foods in the same entry — '
        + 'items=[{recipe_id, servings: 1}, {label_ingredient_id, quantity_g}] (e.g. a prep bowl + 21 g honey) — '
        + 'but not another recipe or a second meal prep.',
      inputSchema: z
        .object({
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          name: z.string().optional(),
          meal_slot: z.string().optional(),
          time_min: z.number().int().min(0).max(1439).optional(),
          weight_basis: z.enum(['raw', 'cooked']).optional(),
          items: z.array(mealItemSchema).min(1),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.logMeal(db, userId, args))
  );

  registerTool(
    'add_food_item',
    {
      title: 'Add food item',
      description:
        `${WRITE_NOW} Create an ingredient-library food immediately. `
        + 'Macros are per-100g; optional micros_per_100g are scaled to the serving and stored in micros_json (per label serving). '
        + 'When writing micros_per_100g, micros_confidence is required (high|medium|low). '
        + 'If a library name is highly similar, the call is REFUSED unless allow_duplicate=true '
        + '(returns matching rows). Archived foods never block; a similar archived one is named in warnings. '
        + 'Warnings may flag missing fiber/micros; they never block the write.',
      inputSchema: z
        .object({
          name: z.string().min(1),
          brand_name: z.string().optional(),
          serving_size_text: z.string().optional(),
          grams_per_serving: z
            .number()
            .min(3)
            .optional()
            .describe('Label serving weight in grams (min 3). Omit to default 100g when creating from per-100g macros.'),
          servings_per_container: z
            .number()
            .positive()
            .optional()
            .describe('"Servings per container" from the label (e.g. 8 for a 2 lb bag of 4 oz servings).'),
          grams_per_ml: z
            .number()
            .positive()
            .optional()
            .describe(DENSITY_DESCRIPTION),
          calories_per_100g: z.number().nonnegative(),
          protein_g_per_100g: z.number().nonnegative(),
          carbs_g_per_100g: z.number().nonnegative(),
          fat_g_per_100g: z.number().nonnegative(),
          fiber_g_per_100g: z.number().nonnegative().optional(),
          nutrition_source: z.enum(['label', 'database', 'estimate']),
          weight_basis: z.enum(['raw', 'cooked']),
          micros_per_100g: z
            .record(z.string(), z.number())
            .optional()
            .describe('Micronutrients per 100g; scaled to grams_per_serving and stored as micros_json (per serving).'),
          micros_confidence: z
            .enum(['high', 'medium', 'low'])
            .optional()
            .describe(
              'Required when micros_per_100g is set. high = label-exact panel; medium = USDA/database; low = guess. Blob confidence is scalar (not per-nutrient).'
            ),
          allow_duplicate: z
            .boolean()
            .optional()
            .describe('Required true to create when a highly similar name already exists'),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.addFoodItem(db, userId, args))
  );

  registerTool(
    'update_food_item',
    {
      title: 'Update food item',
      description:
        `${WRITE_NOW} Patch an existing label ingredient. Returns only what changed: changed{field: {before, after}}, `
        + 'plus micros_changed{nutrient: {before, after}} when micros were written (get_ingredient shows the full row). '
        + 'no_change: true means every value passed was already stored (nothing to update). '
        + 'Pass micros (per label serving) OR micros_per_100g (scaled by the serving\'s gram weight); not both. '
        + 'Gram weight: weight-tracked foods use grams_per_serving; unit-tracked foods (eggs, slices) use '
        + 'grams_per_unit = grams in ONE unit — grams_per_serving is refused on them. '
        + 'When writing micros, micros_confidence is required (high|medium|low) — not hardcoded. '
        + 'Both write label_ingredients.micros_json in the standard per-serving blob shape Part B will read.',
      inputSchema: z
        .object({
          label_ingredient_id: z.number().int().positive(),
          name: z.string().optional(),
          brand_name: z.string().nullable().optional(),
          serving_size_text: z.string().optional(),
          grams_per_serving: z
            .number()
            .min(3)
            .nullable()
            .optional()
            .describe('Label serving weight in grams (min 3), or null to clear a placeholder. Weight-tracked foods only — on a unit-tracked food only null is accepted (clears a stray value; its weight is grams_per_unit).'),
          grams_per_unit: z
            .number()
            .positive()
            .nullable()
            .optional()
            .describe('Unit-tracked foods only: grams in ONE unit (one egg ≈ 50). The app shows this as "1 egg = grams".'),
          servings_per_container: z
            .number()
            .positive()
            .nullable()
            .optional()
            .describe('"Servings per container" from the label, or null to clear.'),
          grams_per_ml: z
            .number()
            .positive()
            .nullable()
            .optional()
            .describe(`${DENSITY_DESCRIPTION} null clears it.`),
          calories: z.number().nonnegative().optional(),
          protein_g: z.number().nonnegative().optional(),
          carbs_g: z.number().nonnegative().optional(),
          fat_g: z.number().nonnegative().optional(),
          fiber_g: z.number().nonnegative().nullable().optional(),
          nutrition_source: z.enum(['label', 'database', 'estimate']).optional(),
          weight_basis: z.enum(['raw', 'cooked']).optional(),
          micros: z
            .record(z.string(), z.number())
            .nullable()
            .optional()
            .describe('Micronutrients per label serving (stored as micros_json). Pass null to clear. Mutually exclusive with micros_per_100g.'),
          micros_per_100g: z
            .record(z.string(), z.number())
            .optional()
            .describe('Micronutrients per 100g; scaled to grams_per_serving and stored as micros_json. Requires usable grams_per_serving. Mutually exclusive with micros.'),
          micros_confidence: z
            .enum(['high', 'medium', 'low'])
            .optional()
            .describe(
              'Required when writing micros or micros_per_100g (not when clearing with micros:null). ' +
                'high = label-exact; medium = USDA/database; low = guess. Scalar on the blob — not per-nutrient.'
            ),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.compactFoodUpdate(writes.updateFoodItem(db, userId, args)))
  );

  const archiveSchema = z
    .object({
      label_ingredient_id: z.number().int().positive(),
      operation_id: z.string().optional(),
    })
    .strict();

  registerTool(
    'archive_food_item',
    {
      title: 'Archive food item',
      description:
        `${WRITE_NOW} Archive an ingredient-library food: it leaves search_ingredients and similar-food `
        + 'suggestions, but recipes, meal preps and logged meals that use it keep working unchanged, and '
        + 'get_ingredient still reads it. Logging it by id still works, with a warning. Nothing is deleted; '
        + 'undo with unarchive_food_item or revert_mcp_write. no_change: true means it was already archived.',
      inputSchema: archiveSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.archiveFoodItem(db, userId, args))
  );

  registerTool(
    'unarchive_food_item',
    {
      title: 'Unarchive food item',
      description:
        `${WRITE_NOW} Put an archived ingredient-library food back in search and suggestions. `
        + 'Find archived foods with search_ingredients include_archived: true. '
        + 'no_change: true means it was not archived.',
      inputSchema: archiveSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.unarchiveFoodItem(db, userId, args))
  );

  registerTool(
    'update_meal_entry',
    {
      title: 'Update meal entry',
      description:
        `${WRITE_NOW} Change date/slot/name or replace items on a log entry (use id from get_day / get_log_range). `
        + 'Returns the new entry (after), a summary of the replaced one (before: id/name/logged), and the day after the change. '
        + 'Replacing items soft-deletes the old row and inserts a new log_entry_id (revert restores the old id).',
      inputSchema: z
        .object({
          log_entry_id: z.number().int().positive(),
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          name: z.string().optional(),
          meal_slot: z.string().optional(),
          time_min: z.number().int().min(0).max(1439).optional(),
          weight_basis: z.enum(['raw', 'cooked']).optional(),
          items: z.array(mealItemSchema).optional(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.compactWriteResult(writes.updateMealEntry(db, userId, args)))
  );

  registerTool(
    'delete_meal_entry',
    {
      title: 'Delete meal entry',
      description:
        `${WRITE_NOW} Soft-delete a log entry (is_deleted=1). Row stays for undo; day totals exclude it. `
        + 'Revert with revert_mcp_write(audit_id). Returns a summary of the deleted entry (before: id/name/logged) and the day after the delete.',
      inputSchema: z
        .object({
          log_entry_id: z.number().int().positive(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.compactWriteResult(writes.deleteMealEntry(db, userId, args)))
  );

  registerTool(
    'update_supplement',
    {
      title: 'Update supplement',
      description:
        `${WRITE_NOW} Update dose fields and/or per-label-serving macros/micros. `
        + 'dose_multiplier = dose_qty/label_serving_qty. '
        + 'Changing macros/micros recalculates historical day totals for days that took this supplement '
        + '(live scaling on read — meal logs are unchanged). Returns before/after; '
        + 'historical_totals_recalculate flags nutrition edits. Use list_supplements for IDs.',
      inputSchema: z
        .object({
          supplement_id: z.number().int().positive(),
          dose_text: z.string().optional(),
          dose_qty: z.number().positive().optional(),
          label_serving_qty: z.number().positive().optional(),
          label_serving_unit: z.string().optional(),
          calories: z.number().nonnegative().optional().describe('Per label serving'),
          protein_g: z.number().nonnegative().optional().describe('Per label serving'),
          carbs_g: z.number().nonnegative().optional().describe('Per label serving'),
          fat_g: z.number().nonnegative().optional().describe('Per label serving'),
          micros: z
            .record(z.string(), z.number())
            .nullable()
            .optional()
            .describe('Per label serving micros object, or null to clear'),
          taken: z.boolean().optional(),
          taken_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.updateSupplement(db, userId, args))
  );

  registerTool(
    'update_recipe',
    {
      title: 'Update recipe',
      description:
        `${WRITE_NOW} Replace a saved recipe's ingredient lines (per serving) and optionally rename it. `
        + 'Macros are recomputed from the library at those amounts; past log entries keep their own copies. '
        + 'Use get_recipe first to see the current lines. Meal preps are refused. Returns old vs new per-serving '
        + 'macros and the resolved lines; revertible.',
      inputSchema: z
        .object({
          recipe_id: z.number().int().positive(),
          name: z.string().min(1).optional(),
          lines: z
            .array(
              z
                .object({
                  label_ingredient_id: z.number().int().positive(),
                  quantity_g: z.number().positive().optional(),
                  quantity: z.number().positive().optional(),
                  unit: z.string().optional(),
                })
                .strict()
            )
            .min(1),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.compactWriteResult(writes.updateRecipe(db, userId, args)))
  );

  registerTool(
    'create_recipe',
    {
      title: 'Create recipe',
      description:
        `${WRITE_NOW} Save a NEW permanent recipe (unlimited uses) from ingredient lines for ONE serving — the same `
        + 'recipe the app\'s Meal Builder "Save recipe" creates. Lines are library foods (search_ingredients ids) at '
        + 'quantity_g, or quantity + unit for unit-tracked foods; macros are computed from the library at those amounts '
        + '(never typed in). Does not touch existing recipes or past logs — to change a saved recipe use update_recipe; '
        + 'for a batch split into N containers use create_meal_prep. Warns (does not block) if the name already exists. '
        + 'Returns recipe_id, per-serving macros, the resolved lines and audit_id; revert_mcp_write soft-deletes it. '
        + 'Log it with log_meal items=[{recipe_id, servings}].',
      inputSchema: z
        .object({
          name: z.string().min(1),
          lines: z
            .array(
              z
                .object({
                  label_ingredient_id: z.number().int().positive(),
                  quantity_g: z.number().positive().optional(),
                  quantity: z.number().positive().optional(),
                  unit: z.string().optional(),
                })
                .strict()
            )
            .min(1)
            .describe('Ingredients for one serving'),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.createRecipe(db, userId, args))
  );

  registerTool(
    'create_meal_prep',
    {
      title: 'Create meal prep',
      description:
        `${WRITE_NOW} Save a batch-cooked meal prep as a limited-use recipe split equally into N containers. `
        + 'items are the WHOLE batch (everything in the pot, in grams); the saved recipe holds one container\'s share '
        + '(per-serving macros and amounts) with servings uses — the same format as the app\'s "Save as Meal Prep". '
        + 'Items: label_ingredient_id+quantity_g, ref from a prior add_food_item in write_batch, or a new per-100g food '
        + '(created as a library ingredient). Recipe items are refused. Requires weight_basis and per-item nutrition_source. '
        + 'Log a container afterwards with log_meal items=[{recipe_id, servings: 1}]. Revert soft-deletes the recipe.',
      inputSchema: z
        .object({
          name: z.string().min(1),
          servings: z
            .number()
            .int()
            .min(2)
            .max(50)
            .describe('Number of equal containers the batch is split into'),
          weight_basis: z.enum(['raw', 'cooked']),
          items: z.array(mealItemSchema).min(1).describe('Whole-batch ingredients (not per container)'),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.createMealPrep(db, userId, args))
  );

  registerTool(
    'log_body_weight',
    {
      title: 'Log body weight',
      description:
        `${WRITE_NOW} Record a body-weight weigh-in when the user reports their weight `
        + '("log my weight, 151.9 lb", "I weighed 69 kg this morning"). One weigh-in per date, stored in kg '
        + 'exactly as the app stores it; a second weigh-in for the same date OVERWRITES the first (same as the app) '
        + 'and the replaced value is returned. Always pass unit as the user said it (lb or kg) — never guess. '
        + 'date defaults to today in the server\'s timezone (Pacific); pass the user\'s own date when they name one. '
        + 'Accepted range 20–300 kg; a jump of >3 kg from the previous weigh-in adds a warning. '
        + 'Returns both units, the replaced value (if any), the previous weigh-in, and audit_id for revert_mcp_write.',
      inputSchema: z
        .object({
          weight: z.number().positive().describe('The number the user reported, in `unit`'),
          unit: z.enum(['lb', 'kg']).describe('Unit of `weight` as the user stated it'),
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD; defaults to today'),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.logBodyWeight(db, userId, args))
  );

  registerTool(
    'set_maintenance_calories',
    {
      title: 'Set maintenance calories',
      description:
        `${WRITE_NOW} Set the profile's stated maintenance calories (shown on Profile and in the PDF report) `
        + 'when the user asks — e.g. after estimate_maintenance. 1000–6000 kcal, or null to clear. '
        + 'Returns previous and new value; revertible.',
      inputSchema: z
        .object({
          maintenance_calories: z.number().min(1000).max(6000).nullable(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.setMaintenanceCalories(db, userId, args))
  );

  const goalRangeSchema = z
    .object({ min: z.number().min(0), max: z.number().min(0) })
    .strict()
    .nullable()
    .optional();
  const goalMacroShape = {
    calories: goalRangeSchema.describe('kcal {min, max}; null clears the goal'),
    protein_g: goalRangeSchema.describe('grams {min, max}; null clears the goal'),
    carbs_g: goalRangeSchema.describe('grams {min, max}; null clears the goal'),
    fat_g: goalRangeSchema.describe('grams {min, max}; null clears the goal'),
  };

  registerTool(
    'update_goals',
    {
      title: 'Update macro goals',
      description:
        `${WRITE_NOW} Set the user's weekly macro goals (min/max ranges) when they ask. `
        + 'This creates a NEW dated goal version that applies from start_date (default today) forward; it never edits '
        + 'history — days before start_date keep the goals they had, and start_date in the past is refused. '
        + 'Every version covers all 7 days: anything you omit (other macros, other weekdays) carries forward unchanged '
        + 'from the version in effect on start_date, so "lower calories to 2200–2400 and carbs to 200–250" touches only those. '
        + 'all_days applies to every weekday; days[] sets specific weekdays (Monday = 1 … Sunday = 7) and wins over all_days. '
        + 'Each macro is {min, max} (same number twice for an exact goal) or null to clear it; calories in kcal, macros in grams. '
        + 'If a version already starts on start_date (e.g. goals were saved earlier today) it is overwritten, as saving in the app does. '
        + 'Warns (does not block) when calories are >15% off 4P + 4C + 9F. Does not touch maintenance calories '
        + '(use set_maintenance_calories). Returns changed (per weekday before/after), the full new goals, and audit_id; '
        + 'revert_mcp_write removes the version and restores the previous goals. Call get_goals first to see the current ranges.',
      inputSchema: z
        .object({
          start_date: isoDate.optional().describe('YYYY-MM-DD first day the new goals apply (default today; not in the past)'),
          all_days: z.object(goalMacroShape).strict().optional().describe('Ranges applied to all 7 weekdays'),
          days: z
            .array(z.object({ weekday: z.number().int().min(1).max(7), ...goalMacroShape }).strict())
            .min(1)
            .max(7)
            .optional()
            .describe('Per-weekday ranges (Monday = 1 … Sunday = 7); applied after all_days'),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.updateGoals(db, userId, args))
  );

  registerTool(
    'add_diet_phase',
    {
      title: 'Add diet phase',
      description:
        `${WRITE_NOW} ${PHASE_RULES}`
        + 'Add a badge to the calendar when the user says they are starting/started a phase '
        + '("I started cutting today", "bulk from Sept 1", "maintenance week next week"). '
        + 'Use the user\'s own dates; for "today" pass today\'s date. label is the badge name the user sees — use '
        + 'their wording (e.g. "Bulk", "Summer cut", "No-alcohol month"); notes hold any detail. A same-kind phase already starting that '
        + 'day adds a duplicate warning. Returns the phase (with effective_end_date) and audit_id.',
      inputSchema: z
        .object({
          label: z.string().min(1).max(60).describe('Badge name, free text, e.g. "Bulk", "Summer cut"'),
          kind: phaseKindSchema.optional(),
          start_date: isoDate.describe('YYYY-MM-DD first day of the phase'),
          end_date: isoDate.optional().describe('YYYY-MM-DD last day (inclusive). Omit for an ongoing phase.'),
          notes: z.string().max(500).optional(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.addDietPhase(db, userId, args))
  );

  registerTool(
    'update_diet_phase',
    {
      title: 'Update diet phase',
      description:
        `${WRITE_NOW} ${PHASE_RULES}`
        + 'Change a phase by id (from get_diet_phases): move it (start_date / end_date), end an ongoing phase '
        + '(set end_date), reopen it as ongoing (end_date: null), rename (label), change color (kind), or edit notes. '
        + 'Only the fields you pass change. Returns before/after and audit_id.',
      inputSchema: z
        .object({
          diet_phase_id: z.number().int().positive(),
          kind: phaseKindSchema.optional(),
          start_date: isoDate.optional(),
          end_date: isoDate.nullable().optional().describe('YYYY-MM-DD, or null to make the phase ongoing'),
          label: z.string().min(1).max(60).optional().describe('New badge name'),
          notes: z.string().max(500).nullable().optional().describe('null clears notes'),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.updateDietPhase(db, userId, args))
  );

  registerTool(
    'delete_diet_phase',
    {
      title: 'Delete diet phase',
      description:
        `${WRITE_NOW} Remove a diet-phase badge by id (from get_diet_phases). Soft delete — undo with `
        + 'revert_mcp_write(audit_id). Deleting an ongoing phase lets the previous ongoing phase run on in its place.',
      inputSchema: z
        .object({
          diet_phase_id: z.number().int().positive(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.deleteDietPhase(db, userId, args))
  );

  registerTool(
    'write_batch',
    {
      title: 'Write batch',
      description:
        `${WRITE_NOW} Run multiple write ops in one all-or-nothing transaction. `
        + 'add_food_item may set ref; later log_meal or create_meal_prep items can use that ref. Ops: add_food_item, log_meal, update_food_item, archive_food_item, unarchive_food_item, update_meal_entry, delete_meal_entry, update_supplement, create_meal_prep, create_recipe, update_recipe, log_body_weight, set_maintenance_calories, update_goals, add_diet_phase, update_diet_phase, delete_diet_phase. Any failure rolls back all.',
      inputSchema: z
        .object({
          operations: z.array(z.record(z.string(), z.any())).min(1),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.compactBatchResponse(writes.writeBatch(db, userId, args)))
  );

  registerTool(
    'revert_mcp_write',
    {
      title: 'Revert MCP write',
      description:
        `${WRITE_NOW} Undo a prior MCP write by audit_id from list_recent_mcp_writes. `
        + 'Creates are soft-removed; updates restore the before snapshot; soft-deleted meals are restored. '
        + 'Legacy hard deletes (if any predate soft-delete) return NOT_REVERTIBLE.',
      inputSchema: z
        .object({
          audit_id: z.number().int().positive(),
          operation_id: z.string().optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => wrapWrite(writes.revertMcpWrite(db, userId, args))
  );

  registerTool(
    'list_recent_mcp_writes',
    {
      title: 'List recent MCP writes',
      description:
        `${READ_ONLY} Meals, foods, and audit rows (with audit_id for revert_mcp_write) from MCP in the last N days. `
        + 'Audit rows leave out the before/after snapshots unless include_details is true '
        + '(only needed to see exactly what a write changed; revert needs just audit_id).',
      inputSchema: {
        days: z.number().int().min(1).max(90).optional(),
        include_details: z
          .boolean()
          .optional()
          .describe('Include each audit row\'s before/after snapshot (large). Default false.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ days, include_details }) =>
      wrapWrite(writes.listRecentMcpWrites(db, userId, days, { includeDetails: include_details === true }))
  );

  return server;
}

module.exports = { createFlopsMcpServer };
