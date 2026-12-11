// Types for the vendored game content (vendor/ground-truth/ground-truth-cards.json).
//
// The interfaces follow ground-truth-cards.schema.json: required properties are required here, optional
// ones are optional. Ids are typed as string on the JSON itself, because a JSON import widens every
// string; the id unions below name the values the model and the app work with, and the content tests
// check that they match the JSON exactly.

export const SESSION_IDS = ["current-state", "use-cases", "deep-dive", "full"] as const;
export const LENS_IDS = ["workflow", "friction", "data", "people", "value", "opportunity"] as const;
export const ACTION_IDS = ["switch-lens", "their-side", "park-it", "ask-why", "build-on-it"] as const;
export const ENTRY_TYPE_IDS = [
  "answer",
  "cause",
  "their-side",
  "new-angle",
  "parked",
  "find-out",
  "ground-truth",
] as const;
export const OUTCOME_IDS = ["answered", "name-it", "find-out"] as const;
export const TAG_IDS = ["measured", "guessed"] as const;
/** The Find out register's groups. They are the companion's, not the game JSON's. */
export const FIND_GROUP_IDS = ["tonight", "before-commit", "parking-lot"] as const;

export type SessionId = (typeof SESSION_IDS)[number];
export type LensId = (typeof LENS_IDS)[number];
export type ActionId = (typeof ACTION_IDS)[number];
export type EntryTypeId = (typeof ENTRY_TYPE_IDS)[number];
export type OutcomeId = (typeof OUTCOME_IDS)[number];
export type TagId = (typeof TAG_IDS)[number];
export type FindGroupId = (typeof FIND_GROUP_IDS)[number];
export type ZoneId = "findOut" | "parkingLot" | "groundTruths";

export interface SizeMm {
  width: number;
  height: number;
}

export interface MinutesWhat {
  minutes: number;
  what: string;
}

export interface IdLabel {
  id: string;
  label: string;
}

export interface GameInfo {
  name: string;
  tagline: string;
  version: string;
  language: string;
  players: { min: number; max: number };
  tables: string;
  agendaFit: string;
  cardSize: { widthMm: number; heightMm: number };
  colorNote: string;
  accessibility: string[];
  printRun: {
    perTable: string;
    pokerCards: { numbered: number; actions: number; lensKey: number; total: number; sheetsOf9: number };
    jumboCards: string[];
    jumboSizeMm: SizeMm;
  };
}

export interface LensCard {
  n: number;
  title: string;
  prompt: string;
  mustName: string[];
  feeds?: string[];
}

export interface Lens {
  id: string;
  code: string;
  name: string;
  question: string;
  /** Solid field color of the lens tile and card face. */
  color: string;
  /** Text and glyph color on the lens color. */
  ink: string;
  glyph: string;
  landsOn: string;
  deliverables: string[];
  cards: LensCard[];
}

export interface Action {
  id: string;
  name: string;
  kind: string;
  effect: string;
  move: string;
  count: number;
  glyph: string;
  /** The entry type a note from this action card is logged as. */
  logsAs: string;
}

/** One printed line of a write-on card. Each "___" in the text is a blank. */
export interface WriteOnLine {
  text: string;
  hint?: string;
}

export interface ChallengeCard {
  title: string;
  printSizeMm: SizeMm;
  lines: WriteOnLine[];
  guidance: string;
  /** The back of the Challenge card: each table's use case. */
  back: { title: string; lines: WriteOnLine[]; guidance: string };
  hostGuidance: string[];
}

export interface SpecialCards {
  challenge: ChallengeCard;
  rules: { title: string; printSizeMm: SizeMm; backSide: string; note: string };
  lensKey: { title: string; intro: string; footer: string; pokerCopies: number };
  back: { wordmark: string; line: string };
}

export interface Variant {
  id: string;
  name: string;
  kind: string;
  when: string;
  changes: string[];
  settings?: { readSeconds?: number; answerSeconds?: number };
}

export interface Rules {
  setup: string;
  card: string[];
  specific: { test: string; kinds: string[]; notes: string[] };
  full: Array<{ heading: string; text: string }>;
  edgeCases: Array<{ situation: string; ruling: string }>;
  variants: Variant[];
  hostSignals: string[];
}

/** A Full game session plays its lenses as separate games. */
export interface SessionGame {
  name: string;
  lenses: string[];
  minutes: number;
  callTimeAtMinute: number;
}

export interface SessionDeck {
  id: string;
  name: string;
  when: string;
  lenses: string[];
  includeActions: boolean;
  actionCounts: Record<string, number>;
  handSize: Array<{ minPlayers: number; maxPlayers: number; cards: number }>;
  teachMinutes: number;
  roundMinutes: number;
  callTimeAtMinute: number;
  harvestMinutes: number;
  games?: SessionGame[];
  bar: string;
  challengeNote: string;
  followWith: string;
  anchors: string[];
  runOfShow: MinutesWhat[];
  timingNote?: string;
}

export interface HarvestBucket {
  name: string;
  glyph?: string;
  stickyColor?: string;
  what: string;
  becomes: string;
  deliverables: string[];
}

export interface HarvestMapping {
  /** A lens id, or a harvest zone: findOut, groundTruths, parkingLot, theirSide, newAngle. */
  lens: string;
  deliverables: string[];
  howToUse: string;
}

export interface Harvest {
  findOut: HarvestBucket;
  groundTruths: HarvestBucket;
  parkingLot: HarvestBucket;
  answers: { stickyColor: string; what: string };
  mapping: HarvestMapping[];
  tableRitual: string[];
  day1Summary: MinutesWhat[];
}

export interface MatZone {
  name: string;
  question: string;
}

export interface Mat {
  title: string;
  challengeLabel: string;
  slots: { challenge: string; draw: string; play: string };
  feedsLabel: string;
  zones: { findOut: MatZone; groundTruths: MatZone; parkingLot: MatZone };
  wallHeader: { goodAnswersLabel: string; feedsLabel: string };
}

export interface CompanionContent {
  labels: Record<string, string>;
  outcomes: IdLabel[];
  entryTypes: IdLabel[];
  spotlight: { readSeconds: number; answerSeconds: number };
  numberTags: IdLabel[];
}

export interface DesignNote {
  topic: string;
  decision: string;
  why: string;
}

/** The whole game JSON. */
export interface GameJson {
  game: GameInfo;
  lenses: Lens[];
  actions: Action[];
  specialCards: SpecialCards;
  rules: Rules;
  sessionDecks: SessionDeck[];
  harvest: Harvest;
  mat: Mat;
  companion: CompanionContent;
  editorial: string[];
  designNotes: DesignNote[];
}

/** A harvest zone that is not a lens: Find out, Parking lot, Ground truths. */
export interface Zone {
  id: ZoneId;
  name: string;
  glyph: string;
  question: string;
  h: HarvestBucket;
}

export interface CardRef {
  lens: Lens;
  card: LensCard;
  /** The canonical code, such as "W4". */
  code: string;
}
