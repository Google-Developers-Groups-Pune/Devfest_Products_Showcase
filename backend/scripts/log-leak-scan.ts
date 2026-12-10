import { readFileSync } from 'node:fs';
import { loadEnv } from '../src/config/env.js';
import { findLeaks, summarise, type Secret } from '../src/core/leak-scan.js';
import { createFirestore } from '../src/data/firestore.js';

/**
 * BE-32: searches exported Cloud Logging lines for real names, entrance IDs, rubric text and
 * blocked prompt text from the event day. Run after a rehearsal, BEFORE the event is closed
 * (closing deletes the data this script compares against).
 *
 * 1. Export the logs (one JSON entry per line):
 *      gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="<service>"' \
 *        --freshness=1d --format=json | jq -c '.[]' > rehearsal-logs.jsonl
 * 2. Scan them:
 *      npm run security:log-scan -- rehearsal-logs.jsonl
 *
 * The report shows counts and line numbers only, never the values it found.
 */
const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run security:log-scan -- <logs.jsonl>');
  process.exit(1);
}

const db = createFirestore(loadEnv());
const secrets: Secret[] = [];

const events = await db.collection('events').get();
for (const event of events.docs) {
  const sessions = await event.ref.collection('sessions').get();
  for (const session of sessions.docs) {
    for (const player of (await session.ref.collection('players').get()).docs) {
      const { fullName, entranceId } = player.data() as { fullName?: string; entranceId?: string };
      if (fullName) secrets.push({ category: 'FULL_NAME', value: fullName });
      if (entranceId) secrets.push({ category: 'ENTRANCE_ID', value: entranceId });
    }
    for (const candidate of (await session.ref.collection('candidates').get()).docs) {
      const criteria = (candidate.data() as { rubric?: { scoringCriteria?: unknown } }).rubric?.scoringCriteria;
      if (Array.isArray(criteria)) {
        for (const c of criteria) if (typeof c === 'string') secrets.push({ category: 'RUBRIC', value: c });
      }
    }
    for (const round of (await session.ref.collection('rounds').get()).docs) {
      for (const prompt of (await round.ref.collection('prompts').get()).docs) {
        const { rawText, filterDecision } = prompt.data() as { rawText?: string; filterDecision?: string };
        if (!rawText) continue;
        secrets.push({ category: filterDecision === 'BLOCKED' ? 'BLOCKED_TEXT' : 'PROMPT_TEXT', value: rawText });
      }
    }
  }
}

const lines = readFileSync(file, 'utf8').split('\n');
const hits: Array<{ line: number; categories: string[] }> = [];
const all: ReturnType<typeof findLeaks> = [];
for (const [i, line] of lines.entries()) {
  if (!line.trim()) continue;
  const leaks = findLeaks(line, secrets);
  if (leaks.length > 0) {
    all.push(...leaks);
    hits.push({ line: i + 1, categories: [...new Set(leaks.map((l) => l.category))] });
  }
}

console.log(`Scanned ${lines.length} log lines against ${secrets.length} private values from Firestore.`);
if (hits.length === 0) {
  console.log('No private data found.');
} else {
  console.log('Private data found (counts only):', summarise(all));
  for (const hit of hits.slice(0, 50)) console.log(`  line ${hit.line}: ${hit.categories.join(', ')}`);
  if (hits.length > 50) console.log(`  ... and ${hits.length - 50} more lines`);
  process.exitCode = 1;
}
