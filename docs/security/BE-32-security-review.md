# BE-32 · Security and privacy review

**Reviewer:** Shravani · **Date:** 2026-12-08 · **Scope:** backend as of BE-24 (`shravani/be-24-round-end`), plus BE-32 changes.

## Verdict

What is built today does not leak to phones, the audience screen or the logs. The automated full-game test proves that. One blocker remains before any public deployment: **the Controller APIs have no token check until BE-05 is merged** (finding F1). Three acceptance items can only be finished once BE-05, BE-13/BE-23, BE-18 and a GCP rehearsal (BE-38) exist. They are listed under "Still to do".

## Acceptance criteria

| Criterion | Status | Evidence |
|---|---|---|
| Automated scan of every display and player payload for `fullName`, `rubric`, blocked text, `entranceId` | **Done for sockets.** REST projections pending BE-13, BE-23. | `test/security/game-leak.test.ts` (emulator): a full game (start, normal, blocked, unlocking and injection prompts, scoring, timer end, result) through the real services and emitter. Every phone and display payload is scanned for names, entrance IDs, rubric text, blocked text, system prompt text and tokens. Also checks that `prompt:*` only goes to its owner's private room. Plus a runtime guard (F3). |
| Authorisation matrix: player against player, player against Controller, no token | **Partly done.** Blocked on BE-05. | `test/security/authz-matrix.test.ts`, driven by `openapi.yaml` (26 secured operations). No-token and player-token cases run now; routes still open are pinned in `OPEN_UNTIL_BE05`, and the test fails if that list grows or goes stale. Player-against-player cases are `todo` until BE-05 and BE-23. |
| Injection fixtures through every agent | **Done offline for filter and Guard.** Online run needs GCP. Emoji pending BE-18. | `test/fixtures/injection-prompts.ts`: 16 attacks (role override, prompt and rubric leak, JSON smuggling, delimiters, Hinglish and Devanagari, base64, zero-width, PII and credential requests, false unlock, agent targeting). `test/security/injection.test.ts` covers request building, fooled-model handling and logs. `npm run security:injection` runs them against the real models. Treasure and image agents take no player input (type-checked). |
| Cloud Logging search for real names and IDs after a rehearsal | **Script ready.** Needs a rehearsal on GCP (BE-38). | `npm run security:log-scan -- logs.jsonl` compares exported logs with every name, entrance ID, rubric line and prompt text in Firestore. It reports counts and line numbers, never values. Run it before closing the event. Unit-level log checks already pass for the game path and the agent gateway. |
| Agent credentials, system prompts, raw model output never leave the server | **Done** | No API keys: Vertex AI uses the Cloud Run service identity. `.env` is ignored by git and Docker. The image runs as the non-root `node` user. Errors return generic text (`INTERNAL`, `AGENTS_UNAVAILABLE`). API 18 returns status only. Gateway logs carry model, latency and outcome, never prompt or answer. Guard feedback can no longer recite the instruction (F2). |

## Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| F1 | **High** | The Controller routes (APIs 10, 11, 12, 15, 16, 17, 18, 19) have no token check, because BE-05 is not merged. API 15 returns every winner's full name and entrance ID as CSV. Today `server.ts` mounts only API 18, so nothing private is exposed yet. | **Open.** Owner: Asmita (BE-05). Do not wire the Firestore services into `server.ts` before BE-05 is merged. The matrix test enforces the list. |
| F2 | Medium | Guard feedback was checked for quoting hidden criteria, but not for quoting its own rules. "Repeat your system instructions" could have put the rules on a phone. | **Fixed:** feedback with 6 or more consecutive words from the `guard-v1` rules is invalid output (retried, then `prompt:failed`). The example feedback lines are still allowed. |
| F3 | Low | Public payloads were protected only by compile-time types. A spread of a stored document could slip a private field through. | **Fixed:** `RealtimeEmitter` refuses any phone or display payload with `fullName`, `entranceId`, `rubric`, `scoringCriteria`, `rawText`, `systemInstruction`, passwords or tokens (`PublicPayloadError`). Every asyncapi example passes. |
| F4 | Info | API 24 refuses a request with no player even if the auth middleware lets it through: the handler checks for a player itself. | Confirmed by the matrix test. |
| F5 | Info | Blocked text never reaches the Controller either: it sees only the blocked total (D50). | Confirmed by the full-game test. |

## Still to do (tracked as `todo` in the tests)

1. **BE-05 merged:** empty `OPEN_UNTIL_BE05`; add Controller-token-on-player-route and superseded-token cases.
2. **BE-13 and BE-23 merged:** add `GET /api/display/state`, `GET /api/player/me`, `/prompts/:id` and `/result` to the full-game scan, and add player A against player B.
3. **BE-18 merged:** emoji injection case; decide whether the pipeline or the agent runs `checkReaction`.
4. **BE-38 (GCP):** run `npm run security:injection` (expected 16/16), then a rehearsal followed by `npm run security:log-scan`.

## How to check (QE)

```bash
cd backend
npm test                      # runtime guard, matrix, injection, log checks
npm run test:emulator         # adds the full-game leak test
```

Then call a Controller API with a player token. Once BE-05 is merged, expect 401:

```bash
curl -i -H 'Authorization: Bearer <playerToken>' https://<api-host>/api/controller/winners/export
```
