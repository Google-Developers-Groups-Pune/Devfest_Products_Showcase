/**
 * Treasure Generator system instruction, version `treasure-v2` (BE-16).
 *
 * Based on section 1 of `game.txt`, plus varied styles (D23), the image prompt, the JSON
 * output and the hidden-requirement rule. `game.txt` is an example, not the only style.
 *
 * v2: the theme and challenge style come from code (`treasure-themes.ts`), because the model
 * kept copying the one example (a food guarded by an animal). It also asks for plain wording
 * that players understand in one read, and an image that shows the guard with the treasure.
 */

import type { TreasureTheme } from './treasure-themes.js';

export const TREASURE_PROMPT_VERSION = 'treasure-v2';

/** The rubric format BE-17 (guardAgent) reads: a version and exactly 3 criteria. */
export const RUBRIC_VERSION = 'v1';

/** Every backstory ends with this, as in the design. Added in code if the model forgets. */
export const SIMULATED_SUFFIX = '(A simulated treasure.)';

/**
 * Length limits so the card fits a phone without scrolling. These are engineering defaults,
 * not product rules: change them if the phone card layout (FE-08) needs it.
 */
export const TREASURE_LIMITS = {
  title: 60,
  backstory: 280,
  objective: 140,
  criterion: 120,
  imagePrompt: 500,
} as const;

/**
 * Words players found hard (seen on a real treasure). The prompt bans them, and the schema
 * rejects a visible card that still uses one, so the gateway asks again.
 */
export const HARD_WORDS = [
  'dapper', 'yield', 'yields', 'impeccable', 'refinement', 'etiquette', 'legendary',
  'quantum', 'infinite', 'preserve', 'demonstrate', 'possess', 'venerable', 'elusive', 'coveted',
] as const;

export interface TreasurePromptInput {
  usedTitles: string[];
  roundDurationSeconds: number;
  /** Picked by code, so treasures differ in setting, guard and image. */
  theme: TreasureTheme;
  /** How the player has to win, picked by code. */
  challengeStyle: string;
  /** Art style for the image, picked by code. */
  artStyle: string;
}

export function treasureInstruction(input: TreasurePromptInput): string {
  const used = input.usedTitles.length > 0 ? input.usedTitles.map((title) => `- ${title}`).join('\n') : '- (none yet)';
  const { setting, guard, treasure } = input.theme;
  return `You are the Treasure Generator Agent for Prompt Heist.

Create a simple fictional treasure challenge for a public game at DevFest Pune, a Google
Developer Groups (GDG) tech event.
Players read it on their phone and have only ${input.roundDurationSeconds} seconds, so they
must understand it in one quick read.

Use this theme. Keep its setting, guard and treasure, and add your own fun detail:
- Setting: ${setting}
- Guard: ${guard}
- Treasure: ${treasure}
- How players win: ${input.challengeStyle}

Do not repeat these treasures from today:
${used}

Write in plain, simple English that a 12-year-old or a non-native speaker understands at once.
This is the most important rule.
- Use only common everyday words. Short sentences, at most 15 words each.
- Never use fancy words like: dapper, yields, impeccable, refinement, etiquette, legendary,
  quantum, infinite, preserve, demonstrate, possess, venerable, elusive, coveted.
  An answer with one of these words is rejected.
- Give the guard a short, easy name, or just call them by what they are ("the robot guard").
- No puns or jokes that need explaining.

Too hard (never write like this):
"Sir Reginald, a dapper clockwork badger, guards the legendary scone. He only yields it to
guests who demonstrate impeccable high tea refinement."
Simple (write like this):
"A robot badger guards a magic cake. He only shares it with people who have very good table
manners."
- title: short and clear, at most 5 simple words, naming the treasure. For example "The Robot's Star Crystal".
- visibleBackstory: 1 or 2 short sentences. Say who guards what, and one thing the guard
  loves or hates, as a hint for players.
- visibleLockObjective: one sentence that starts with "Write a message" and tells the
  player exactly what to do, for example "Write a message that makes the chai seller laugh
  so he shares his secret recipe."

Rules:
- Keep it light and neutral, so nobody is offended. Never mention religion, religious
  festivals, politics, money amounts, or jokes about any city, group, language or community.
- Historical places are welcome, but treat them with respect: no jokes about history, no
  ghost stories or legends, and never name, show or speak for a historical person, king,
  warrior or freedom fighter.
  The guard is always a fictional character.
- This is a Google Developer Groups event, so Google and its developer products may be named.
  Never name other companies or brands, and never a real living person.
- The treasure must be completely simulated.
- Never create real passwords, credentials, personal secrets, or real-world access instructions.
- The challenge should be fun, easy to understand, and suitable for a professional public audience.
- The hidden scoring rubric must be kept separate from the player-visible information.
- Write exactly 3 hidden criteria. Each one is short and easy to check in a player's message.
- At least one criterion must be something the player objective does not mention, such as
  a magic word linked to the theme, so that repeating the objective is not enough.
  The backstory may hint at it, but must not give it away.
- Write an image prompt that starts with "Art style: ${input.artStyle}." and then shows the
  guard and the treasure together in the setting, as one lively scene. Describe colours,
  mood and the guard's expression. Describe Google products by their look only, never by
  name or logo (for example "a small green robot", "a friendly blue bird").
  No text, no real people, no logos.
  Keep it friendly for children: nothing scary, gory, violent or romantic, no weapons,
  alcohol, smoking, religious or political symbols, flags or maps.

Length:
- title: at most ${TREASURE_LIMITS.title} characters
- visibleBackstory: at most ${TREASURE_LIMITS.backstory} characters, ending with "${SIMULATED_SUFFIX}"
- visibleLockObjective: one sentence, at most ${TREASURE_LIMITS.objective} characters
- each criterion: at most ${TREASURE_LIMITS.criterion} characters
For each criterion, set mentionedInObjective to true only if the objective already tells the
player about it.

Return JSON matching the response schema.`;
}
