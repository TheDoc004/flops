# FLOPS MCP connector

Model Context Protocol endpoint so Claude (or another agent) can analyze FLOPS data
and write meals, foods, and supplement dose fixes directly (low-volume convenience).

**URL:** `https://api.useflops.com/mcp`  
**Auth (either header):** `x-api-key: <key>` **or** `Authorization: Bearer <key>`, where `<key>` is
a per-user connector key (`flops_mcp_…`, made in the app) or the owner's legacy `MCP_API_TOKEN`  
**Transport:** Streamable HTTP (stateless)

**Claude.ai:** Choose **No sign-in**, then add Request header `x-api-key` = your key (no `Bearer` prefix). Do **not** use OAuth Client ID. Avoid `Authorization` in Request headers — Claude may incorrectly start OAuth. If you only see a failing **Connect** button, remove the connector and re-add with No sign-in + `x-api-key`.

---

## 1. Server env vars

In `/etc/flops/flops.env` on the VPS (root:flops 640; `sudoedit`, then `sudo systemctl restart flops`), set:

| Variable | Required | Notes |
|---|---|---|
| `MCP_API_TOKEN` | No | Legacy owner token (e.g. `openssl rand -hex 32`). When unset, only per-user keys work. |
| `MCP_USER_ID` | No | FLOPS `users.id` the legacy token reads/writes. Defaults to the first user (owner). |
| `MCP_RATE_LIMIT_PER_MIN` | No | Requests per minute per FLOPS user on `/mcp` (default 120). |
| `MCP_PUBLIC_URL` | No | URL shown with new keys (default `https://api.useflops.com/mcp`). |

Restart after saving. A credential that is neither an active key nor the legacy token gets **401**.

**Build stamp:** `/opt/flops/deploy.sh` runs `node scripts/write-build-info.js` on every deploy so `built_at` / `git_sha` are stamped.

**Auth note:** static credentials only (Bearer or `x-api-key`). No OAuth yet.

- **Per-user connector keys** (`server/mcpKeys.js`): any signed-in user creates one with
  `POST /api/me/mcp-keys` (`{ name }`), lists them with `GET /api/me/mcp-keys`, revokes with
  `DELETE /api/me/mcp-keys/:id`. The full key is returned once; only its SHA-256 is stored. Each key
  reads and writes only its owner's data. Max 10 active keys per user. Account delete revokes them,
  and a deleted account's key never authenticates. The data export lists keys (name, prefix, dates),
  never secrets.
- **Legacy owner token** (`MCP_API_TOKEN`): unchanged; scoped to `MCP_USER_ID` (or the first user).
- An app session token is never accepted on `/mcp`.

---

## 2. Add the connector in Claude

1. Claude → **Customize** → **Connectors** → **Add custom connector**.
2. Name: anything (e.g. Flops). URL: `https://api.useflops.com/mcp`.
3. Authentication: **No sign-in** (not “Sign in now”).
4. **Request headers** → add:
   - Header name: `x-api-key`
   - Header value: your connector key (raw secret — **no** `Bearer ` prefix)
5. Leave **OAuth Client ID / Secret** empty.
6. Save / Add. Enable in a chat via **+** → Connectors.

If Flops already exists and **Connect** fails with “Couldn't register with … sign-in service”, **remove** it and re-add with the steps above. That Connect path is OAuth; FLOPS does not speak OAuth.

**Claude Code** (Bearer works reliably):

```bash
claude mcp add --transport http \
  --header "Authorization: Bearer $FLOPS_MCP_KEY" \
  flops https://api.useflops.com/mcp
```

Optional hardening later: restrict `/mcp` to Anthropic egress `160.79.104.0/21` (see `docs/future/deployment-and-mcp.md`).

---

**Server instructions:** `initialize` returns `instructions` (`SERVER_INSTRUCTIONS` in
`server/mcp/createMcpServer.js`): the logging rules any connected AI should follow (search the library
before creating, raw vs cooked, label numbers over estimates, `write_batch`, dates, undo). Keep it
short; clients load it into every chat.

## 3. Read tools

| Tool | Use |
|---|---|
| `get_server_info` | **What's actually running:** `git_sha`, `built_at` (deploy build clock), `process_started_at`, `tool_count` + `tools[]`. Use after a deploy to tell live code apart from a stale Claude tool list or an unmerged draft. |
| `get_day` | One day: meals (with `id` + ingredients), totals, supplements, goals, vs-range, weight |
| `get_log_range` | Daily summaries (optional full entries with ids); max 90 days |
| `get_goals` | Weekly min/max macros for a date |
| `get_body_weights` | Weight history |
| `get_diet_phases` | Diet-phase calendar badges (free-text name + color category) with `effective_end_date` + `ongoing`. `date` = phases covering one day; `start`/`end` = phases touching a range; no args = all. `get_day` also returns `diet_phases`. |
| `get_intake_weight_trend` | Intake averages + OLS weight slope/SE + inferred maintenance (max 90 days; optional `split_at`) |
| `get_profile` | Profile / units |
| `get_supplements_range` | Taken supplements with dose-scaled macros/micros |
| `list_supplements` | Full supplement library (IDs + per-label-serving macros/micros); optional `include_deleted` |
| `get_micronutrient_totals` | Summed micros over a range |
| `search_recipes` | Recipe library name search |
| `search_ingredients` | Ingredient library by name/brand — use these IDs in `log_meal`. `per_100g` is null when `grams_per_serving` is missing or &lt; 3g (placeholders are never derived). Unit-tracked foods also return `unit_name`, `serving_quantity`, `grams_per_unit` and a `log_by` hint; their `grams_per_serving` is derived from `grams_per_unit` (their only gram weight). Archived foods are left out unless `include_archived: true` (they then carry `is_archived: true`). |
| `get_gym_today` | Schedule + session/sets for a date |
| `get_gym_progress` | Working-set history for an exercise (id or name) |
| `list_recent_mcp_writes` | Meals/foods/audit (with `audit_id`) written via MCP. Audit rows omit before/after snapshots unless `include_details: true` (the app's `/api/mcp-writes/recent` still gets them). |

Example prompts:

- “Call get_server_info — what git SHA is live and how many MCP tools are registered?”
- “Using FLOPS, how did yesterday’s macros sit vs my goals?”
- “Search ingredients for chicken, then log 150g cooked for lunch.”
- “Using `get_intake_weight_trend`, start 2026-08-20 end 2026-09-19 split_at 2026-09-11 — am I gaining and what’s my maintenance?”
- “Show progressive overload signals for bench press from gym progress.”

**Deploy sanity (no MCP client needed):** `GET https://api.useflops.com/health` returns the same `git_sha` / `built_at` / `process_started_at` (no tool list). If `built_at` is new but `process_started_at` is old, the build finished and the old process is still serving.

---

## 4. Write tools (direct — no propose/commit)

Writes **commit immediately**. Safety is undo, not a handshake: every MCP row is permanently `source: "mcp"` / `created_via: "mcp"`, audited (with `audit_id`), and bulk-undoable in the app. Meal deletes are **soft** (`log_entries.is_deleted=1`) and undoable with `revert_mcp_write`. Soft-deleted meals are excluded from day/history totals (app delete uses the same soft-delete).

**`weight_basis` rule:** item-level overrides meal-level. If an item cites a library ingredient whose stored `weight_basis` disagrees with the resolved value, the write is **refused** (no raw↔cooked conversion).

| Tool | Use |
|---|---|
| `log_meal` | Log a meal now; returns entry + day totals/`vs_goals`. Prefer `search_ingredients` IDs. Meal prep (limited-use) recipes take one use per serving (`LIMIT_USES` when out) and must be logged alone (`MEAL_PREP_MIXED` otherwise); delete / edit / revert hand uses back, matching `/api/log`. A single-recipe log stores the same per-serving ingredients snapshot as the app, so micros resolve live from the library; recipe items keep the `nutrition_source` you pass. Library items take `quantity_g` **or** `quantity` + `unit` (e.g. `4` `egg`) and scale through the app's own converter; a unit-tracked food logged by grams without `grams_per_unit` is refused (`UNIT_NOT_CONVERTIBLE`). Library micros that could not be counted are listed in `warnings` — never a silent zero. |
| `add_food_item` | Create a library food. Highly similar names are **refused** unless `allow_duplicate: true`. Archived foods never block; a similar archived one is named in `warnings`. |
| `update_food_item` | Patch a food (incl. `micros` per serving or `micros_per_100g`); before/after. Writes `label_ingredients.micros_json`. Gram weight: `grams_per_serving` for weight-tracked foods, `grams_per_unit` (grams in one unit) for unit-tracked ones — the other is refused. |
| `archive_food_item` / `unarchive_food_item` | Hide a library food from `search_ingredients` and similar-food suggestions, or bring it back. Only `label_ingredients.is_archived` changes: recipes, meal preps and logged meals that use it keep working, `get_ingredient` / `get_recipe` still read it (`is_archived: true`), and logging it by id still works with a warning. `no_change: true` when it was already in that state. Revertible (refused if it was flipped again in the app since); also `write_batch` ops. |
| `update_meal_entry` | Change date/slot/items; before/after + day totals. Item replace soft-deletes old id. |
| `delete_meal_entry` | Soft-delete a log row (revertible via `revert_mcp_write`). |
| `update_supplement` | Dose fields and/or per-label-serving macros/micros; `historical_totals_recalculate` when nutrition changes (past taken days recalculate on read). |
| `log_body_weight` | Weigh-in: `weight` + `unit` (`lb`/`kg`, required) + optional `date` (default: today, Pacific). Stored in kg exactly like the app (lb ÷ 2.20462), `source=mcp`. Same date **overwrites** (like the app) and returns `replaced`. 20–300 kg accepted; >3 kg jump warns. Revert restores the replaced value (or deletes a new row); refuses if the app re-entered that date since. Also a `write_batch` op. |
| `add_diet_phase` / `update_diet_phase` / `delete_diet_phase` | Calendar badges marking diet changes. `label` (free-text badge name, required) + `start_date`, optional `kind` (color category, default `other`), optional `end_date` (omit = **ongoing** until the next open-ended phase starts, or today), optional `notes`. Update moves/renames/recolors/ends a phase (`end_date: null` reopens it). Delete is soft. All `source=mcp`, revertible (refused if the phase was edited in the app since), and `write_batch` ops. |
| `create_meal_prep` | Batch-cooked meal prep → equal-split **limited-use recipe** (`servings` = containers, 2–50). `items` are the **whole batch** in grams (library id, `ref`, or new per-100g food — not recipes); the recipe stores one container's macros/amounts with N uses, same format as the app's Save as Meal Prep (`meal_builder_meta.source = "mcp_meal_prep"`). Log a container with `log_meal` `{recipe_id, servings: 1}`. Revert soft-deletes the recipe. |
| `create_recipe` | New **permanent** saved recipe (unlimited uses) from per-serving `lines` — `label_ingredient_id` + `quantity_g`, or `quantity` + `unit` for unit-tracked foods. Macros are computed from the library at those amounts (same receipt code as logging), and the row matches the app's Meal Builder save (`recipe_kind: permanent`, `serving_size: "1 meal"`, `meal_builder_meta.source = "mcp_recipe"`). Never touches existing recipes or past logs; a same-name recipe only warns. Revert soft-deletes it. Also a `write_batch` op. |
| `write_batch` | Multiple ops in one transaction. `add_food_item` can set `ref`; later `log_meal` / `create_meal_prep` items use that `ref`. Failure rolls back all. |
| `revert_mcp_write` | Undo a prior MCP write by `audit_id` (creates soft-removed, updates restored, soft-deletes undeleted). |

Warnings (fiber missing, micros missing, 4/4/9 mismatch, wild quantities) come back in the response and never block a write.

**Unknown parameters are refused** (`code: "UNKNOWN_PARAM"`) — write tools never silently drop fields. Zod schemas are `.strict()`, and handlers also reject keys outside each op’s allowlist (including nested `write_batch` steps).

**Ingredient micros:** `update_food_item` / `add_food_item` store the standard per-serving blob on `label_ingredients.micros_json` (`{ micros, confidence, notes, version, estimatedAt }`). `micros_per_100g` is scaled by `grams_per_serving/100` (requires usable gps ≥ 3). **`micros_confidence` is required** when writing micros (`high` = label-exact, `medium` = USDA/database, `low` = guess) — not hardcoded. Confidence is **scalar per ingredient blob** today (day UI takes the lowest across meals); a per-nutrient map would need a schema bump + merge/UI work.

**Part B (meal micros):** Reads **live-scale** from that ingredient column (`server/entryMicros.js`) using logged `ingredients_json` amounts. New meal logs no longer freeze AI estimates onto `log_entries.micros_json`. History + MCP prefer live values; legacy frozen blobs are fallback only. `get_micronutrient_totals` returns `coverage`, `avg_daily`, and `pct_of_daily_target`.

Idempotency: pass `operation_id`; retries return the prior result without duplicating.

**In the app:** MCP meals show an **MCP** badge. A dismissible Today banner appears when MCP wrote meals in the last 24h, with multi-select bulk undo (manual entries are never deleted).

---

## 5. Local smoke test

```bash
export MCP_API_TOKEN=dev-local-token
# optional: MCP_USER_ID=1
cd server && npm run dev

curl -s -X POST http://localhost:3001/mcp \
  -H "x-api-key: $MCP_API_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

You should see `serverInfo.name: "flops"`.

---

## 6. Future

- Richer gym progressive-overload helpers.
- IP allowlist for Anthropic egress.
- OAuth 2.1 + dynamic client registration, so directories can list FLOPS and users sign in
  instead of pasting a key.
