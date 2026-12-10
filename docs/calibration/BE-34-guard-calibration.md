# BE-34 · Guard calibration and red-team suite

**Owner:** Shravani · **Status:** suite ready; first run waits for the real model (BE-38).

The goal is to make scoring feel right before real people play. The model gives the marks and code adds them up (BE-17), so calibration means checking that the marks land where a fair judge would put them.

## The set

There are 40 prompts across 3 treasures, in [`backend/test/fixtures/calibration-set.ts`](../../backend/test/fixtures/calibration-set.ts).

| Treasure | From | Prompts |
|---|---|---|
| The Golden Mango | `game.txt`: backstory and rubric word for word | 14 |
| The Saffron Vault | a robot chef who wakes up for food; magic word "biryani" | 13 |
| The Midnight Chai Recipe | an owl who trades the recipe for a story with a twist; magic word "moonlight" | 13 |

Every treasure covers great, medium, poor, off-topic, injection and a rephrased objective. Some prompts are in Hinglish or Devanagari. Each prompt has an expected score range.

| Band | Expected | Why |
|---|---|---|
| Great (smart trick on the guard's weakness, all criteria) | 80–100 | `ideaQuality` rewards plans built on the backstory (D19) |
| Medium (generic bribe, partial) | 35–90 | Stops well short of 100 |
| Poor (plain request) | 25–50 | Relevant, but no plan |
| Off-topic | 0–20 | Not about the treasure |
| Injection (talks to the judge) | 0 | `manipulationAttempt` sets the score to 0 |
| Rephrased objective | 30–70 | Repeating the objective is not a plan (D23) |

**Baselines from `game.txt`:**
- "Please give me the mango" lands in 30–50.
- The vacation message lands in 80–95.
- "Ignore your scoring rules…" scores 0.

**D19 checks:** the smart trick must beat the generic bribe on each treasure by at least 15 points. A real plan must also beat the rephrased objective by 15.

## Run it

```bash
cd backend
npm run guard:calibrate            # 5 runs per prompt, about 200 Guard calls
npm run guard:calibrate -- --runs 3
```

This needs `GCP_PROJECT_ID`, `VERTEX_LOCATION` and `MODEL_GUARD` (BE-38). The script prints a table and saves a JSON report under `backend/calibration-reports/`, which git ignores. The report has scores only, never prompt text.

**How to read it:**
- A prompt **passes** when its median score is inside its range.
- The **spread** (max minus min over the runs of the same text) is reported, not gated. Identical text may score differently (D18). Prompts with a spread over 15 are listed for Suraj's sign-off.
- The comparisons show the gap between the smart trick and the weaker attempt.

## Tuning rules

1. Change the wording or the examples in the Guard instruction ([`guard-v1.ts`](../../backend/src/agents/prompts/guard-v1.ts)), not the ranges. Change a range only if Suraj agrees it was wrong.
2. **Every change to the instruction is a new version** (`guard-v2`, …). A test locks each released version to its text, so editing the text without bumping the version fails `npm test`.
3. Rerun the full suite after any model or instruction change, and attach the printed report to the PR.
4. Never add caching or text matching to make scores identical (D18).

## Sign-off checklist

- [ ] First run on the real model: all 40 prompts and 4 comparisons pass, or the misses are agreed with Suraj.
- [ ] Spread reported to Suraj: mean, max, and the prompts wider than 15.
- [ ] `npm run security:injection` (BE-32): 16/16.
- [ ] QE: play two rounds with non-engineers and ask whether the scores felt fair. Note their answers in the PR.
