import type { Timestamp } from 'firebase-admin/firestore';
import type { PlayerState, PromptStatus, SessionPhase } from '../domain/state-machines/index.js';

/*
 * Stored document shapes, from PRD section 11 and the shared enums in
 * docs/STORIES.md. Owning stories may add fields when they need them.
 * Timestamps always come from the injected Clock, never from a client.
 */

export const EVENT_STATUSES = ['OPEN', 'CLOSING', 'CLOSED', 'CLOSING_FAILED'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const CONNECTIONS = ['CONNECTED', 'DISCONNECTED'] as const;
export type Connection = (typeof CONNECTIONS)[number];

/** Colour marker, fixed by slot number (docs/STORIES.md). */
export const SHAPES = ['BLUE_CIRCLE', 'RED_SQUARE', 'YELLOW_DIAMOND', 'GREEN_PILL', 'GREEN_CIRCLE'] as const;
export type Shape = (typeof SHAPES)[number];

/** controllers/{controllerId}. Not event data, survives closure (BE-05, D4). */
export interface ControllerDoc {
  username: string;
  /** argon2 hash, written by the seed script. Never the plain password. */
  passwordHash: string;
  /**
   * Token ID of the one signed-in Controller, or null. A new login replaces it and
   * logout clears it, so older tokens stop working, even after a restart (BE-05, D29).
   */
  activeTokenId: string | null;
}

/** system/eventStatus. The one record kept after deletion. No personal data (D4, BE-29). */
export interface EventStatusDoc {
  status: EventStatus;
  closedAt: Timestamp | null;
  failure: { stage: string; code: string; remaining: number } | null;
}

/** events/{eventId}. PRD: EventDay. */
export interface EventDoc {
  status: EventStatus;
  createdAt: Timestamp;
  closedAt: Timestamp | null;
  controllerId: string;
  /** Last winners CSV export (BE-28). */
  csvExportedAt?: Timestamp | null;
  /**
   * True once a CSV covering every confirmed winner has been exported (BE-28). Starts false,
   * and confirming a winner (BE-25) sets it back to false. Closing needs it true (D44, BE-29).
   */
  csvUpToDate?: boolean;
  /** Settings of the last session opened, to prefill the Setup screen (BE-08, API 5). */
  lastSettings?: { capacity: number; roundDurationSeconds: number } | null;
}

/** events/{eventId}/entranceIds/{sha256}. Personal data: deleted at closure. */
export interface EntranceIdDoc {
  /** As the player typed it. */
  entranceId: string;
  sessionId: string;
  playerId: string;
  status: 'RESERVED' | 'USED';
}

/** events/{eventId}/auditEvents/{id}. PRD: AuditEvent. */
export interface AuditEventDoc {
  at: Timestamp;
  actor: 'CONTROLLER' | 'SYSTEM';
  controllerId: string | null;
  action: string;
  /** One line for the Controller's audit panel, such as "Treasure approved - The Saffron Vault" (API 19). */
  summary?: string;
  reason: string | null;
  correlationId: string;
}

/** .../sessions/{sessionId}. PRD: Session. */
export interface SessionDoc {
  capacity: number;
  phase: SessionPhase;
  /** Round length chosen when the session opened (BE-08). Changed by BE-09 before the round starts. */
  roundDurationSeconds?: number;
  /**
   * Set when Next group closed this session (BE-36, API 29): the key it was called with and
   * the session it opened, so a repeated call returns that session instead of opening another.
   */
  nextGroup?: { idempotencyKey: string; sessionId: string } | null;
  createdAt: Timestamp;
  startedAt: Timestamp | null;
  endedAt: Timestamp | null;
  controllerId: string;
}

/** .../slots/{slotNumber}. PRD: JoinCode. */
export interface SlotDoc {
  slotNumber: number;
  /** Two-digit join code. */
  code: string;
  shape: Shape;
  claimed: boolean;
  playerId: string | null;
}

/** .../players/{playerId}. PRD: Player. fullName and entranceId are personal data. */
export interface PlayerDoc {
  sessionId: string;
  fullName: string;
  /** Public first-name label shown to others. */
  firstName: string;
  entranceId: string;
  slotNumber: number;
  state: PlayerState;
  connection: Connection;
  /** Player tokens are checked against this (BE-05). */
  activeTokenId: string | null;
  /** Controller name review (BE-11 sets PENDING on join, BE-39 approves). */
  nameReview?: 'PENDING' | 'APPROVED';
}

/** Treasure candidate status (BE-19, contract `CandidateStatus`). A blocked try is never a status. */
export const CANDIDATE_STATUSES = ['GENERATING', 'READY', 'FAILED', 'APPROVED', 'REJECTED'] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

/** Where treasure generation gave up (`treasure:failed`). */
export type TreasureStage = 'TEXT' | 'FILTER' | 'IMAGE';

/**
 * .../candidates/{candidateId}. PRD: TreasureCandidate (BE-19).
 * Created as GENERATING with empty content; filled in only once text and image both passed
 * the filter. A blocked try is never written.
 */
export interface CandidateDoc {
  /**
   * What players may see once the round starts: `title`, `visibleBackstory` and
   * `visibleLockObjective` (BE-16 names). Empty until READY.
   */
  visible: Record<string, unknown>;
  /** Hidden rubric `{ version, scoringCriteria }`. Never sent to players or the display. Empty until READY. */
  rubric: Record<string, unknown>;
  /** ALLOWED only once text and image both passed the filter. Starts BLOCKED, so it fails closed. */
  contentCheck: 'ALLOWED' | 'BLOCKED';
  approval: 'PENDING' | 'APPROVED' | 'REJECTED';
  /** Text model that wrote it. Empty until READY. */
  model: string;
  createdAt: Timestamp;
  /** Lifecycle (BE-19). Older documents without it count as READY. */
  status?: CandidateStatus;
  /** Private bucket path of the stored image (BE-35). Null until READY. */
  imagePath?: string | null;
  /** Image model that drew it. */
  imageModel?: string | null;
  /** Set when FAILED. */
  failure?: { stage: TreasureStage; retryable: boolean } | null;
  readyAt?: Timestamp | null;
  /** Set when the Controller approves or rejects it. Approved candidates never change again. */
  decidedAt?: Timestamp | null;
}

/** .../rounds/{roundId}. PRD: Round. */
export interface RoundDoc {
  sessionId: string;
  candidateId: string;
  roundDurationSeconds: number;
  roundStartedAt: Timestamp | null;
  roundEndAt: Timestamp | null;
  /** Round this one replaces, if any (lineage). */
  replacesRoundId: string | null;
  /** Last prompt sequence handed out. Only createPrompt changes it. */
  promptCounter: number;
  /** Rubric version pinned when the treasure was approved (BE-19). */
  rubricVersion?: string;
  /** Image path pinned when the treasure was approved (BE-19). */
  imagePath?: string;
}

/** .../prompts/{promptId}. PRD: PromptSubmission. rawText is deleted at closure. */
export interface PromptDoc {
  roundId: string;
  playerId: string;
  idempotencyKey: string;
  /** Server receipt time. */
  receivedAt: Timestamp;
  /** 1, 2, 3... per round, from the round counter. */
  sequence: number;
  rawText: string;
  status: PromptStatus;
  filterDecision: 'ALLOWED' | 'BLOCKED' | null;
  displayText: string | null;
}

/** .../scores/{promptId}. PRD: Score. Never edited after commit. */
export interface ScoreDoc {
  promptId: string;
  /** Whose prompt it was, so a player's best score is one query (BE-22). */
  playerId: string;
  score: number;
  feedback: string;
  rubricVersion: string;
  /** Guard system instruction version, such as `guard-v1` (BE-17). */
  promptVersion: string;
  model: string;
  /** The version the model reported, if any (BE-17). */
  modelVersion: string | null;
  committedAt: Timestamp;
}

/** .../reactions/{promptId}. PRD: Reaction. */
export interface ReactionDoc {
  playerId: string;
  promptId: string;
  expression: string;
  /** Hindi-English reaction text. */
  reaction: string;
  displaySafe: boolean;
}

/**
 * .../rounds/{roundId}/agentErrors/{id}. One failed agent call during the round, written by
 * the scoring pipeline (BE-22) and emoji reactions (BE-18). Counted on the live monitor (BE-26).
 * Never holds prompt text or model output.
 */
export interface AgentErrorDoc {
  at: Timestamp;
  agent: string;
  code: string;
  promptId: string | null;
}

/** .../result/current. PRD: Result. */
export interface ResultDoc {
  roundId: string;
  /** In rank order (BE-24). Players with no score are last, with nulls. */
  ranking: Array<{
    playerId: string;
    slotNumber: number;
    /** Public label at the time of the result. */
    label: string;
    bestScore: number | null;
    /** The deciding submission. */
    promptId: string | null;
    sequence: number | null;
    receivedAt: Timestamp | null;
  }>;
  winnerPlayerId: string | null;
  bestScore: number | null;
  decidingPromptId: string | null;
  tieBreak: string | null;
  confirmation: 'PROVISIONAL' | 'CONFIRMED' | 'DISCARDED';
  /** When the provisional result was calculated (BE-24). */
  calculatedAt?: Timestamp;
  /** Set when confirmed (BE-25). Counts confirmed sessions only (D35). */
  roundNumber?: number | null;
  /** Set when confirmed (BE-25). */
  confirmedAt?: Timestamp | null;
}
