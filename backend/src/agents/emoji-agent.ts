import { z } from 'zod';
import type { AiGateway } from './gateway.js';
import { emojiInstruction, REACTION_MAX_CHARS } from './prompts/emoji-v1.js';
import { EXPRESSIONS, type EmojiAgent, type EmojiInput, type EmojiReaction } from './types.js';

/**
 * What the model must return. The reaction may be a little long, because characters are
 * counted differently with emoji: the agent cuts it to 100 characters itself.
 */
export const EmojiOutputSchema = z.object({
  reaction: z.string().trim().min(1).max(REACTION_MAX_CHARS * 2),
  expression: z.enum(EXPRESSIONS),
});

/** Cuts text to `max` characters, counting an emoji as one character. */
export function limitChars(text: string, max = REACTION_MAX_CHARS): string {
  return [...text].slice(0, max).join('').trim();
}

/**
 * The real emojiAgent (BE-18): a short funny Hindi-English reaction and a face for the
 * audience screen. Calls the model through the AI gateway, which applies the 2-second
 * timeout and no retries (agents config).
 *
 * - Only the public label, the message and the score go to the model, nothing else about the player.
 * - On timeout or bad output this throws an AgentError. The scoring pipeline then records an
 *   agent error and shows no text and a neutral face (D42, D49). There are no fallback lines.
 * - The pipeline runs `filterAgent.checkReaction` on the text before anyone sees it.
 */
export class GeminiEmojiAgent implements EmojiAgent {
  readonly name = 'emoji';

  constructor(private readonly gateway: AiGateway) {}

  get model(): string {
    return this.gateway.modelFor('emoji');
  }

  ping(): Promise<void> {
    return this.gateway.ping('emoji');
  }

  async react(input: EmojiInput): Promise<EmojiReaction> {
    const { data } = await this.gateway.generateStructured({
      agent: 'emoji',
      systemInstruction: emojiInstruction(input.score),
      userParts: [`Player's public name: ${input.label}`, `Player's message: ${input.promptText}`],
      schema: EmojiOutputSchema,
    });
    return { reaction: limitChars(data.reaction), expression: data.expression };
  }
}
