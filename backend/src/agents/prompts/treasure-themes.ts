/**
 * Themes and challenge styles for treasures (BE-16).
 *
 * The model alone keeps returning the same kind of treasure: a fancy food guarded by a
 * quirky animal, because that is what the one example shows. So the code picks the theme
 * and the style, and the model only fills in the details. Every theme is different in
 * setting, guard and treasure, so the image changes too.
 */

export interface TreasureTheme {
  /** Short name, used for logs and tests. */
  id: string;
  /** Where the scene happens. Drives the image. */
  setting: string;
  /** Who guards the treasure. */
  guard: string;
  /** What is being guarded. */
  treasure: string;
}

/**
 * Themes for DevFest Pune, a GDG event: everyday Pune, Pune heritage, Google developer
 * tech and GDG Pune events.
 *
 * Kept free of controversy: no religion, politics or jokes about any group. Heritage places
 * appear with respect, guarded by a fictional character, never a historical figure, and
 * never as a joke. Google products may be named in the text; images show them by their look
 * only, as images may not contain logos.
 */
export const TREASURE_THEMES: readonly TreasureTheme[] = [
  // Everyday Pune
  { id: 'chai', setting: 'a busy chai stall on a rainy Pune evening', guard: 'a proud chai seller', treasure: 'a secret masala chai recipe' },
  { id: 'vadapav', setting: 'a crowded street food cart in Pune', guard: 'a fast-talking vada pav seller', treasure: 'the last hot vada pav of the day' },
  { id: 'misal', setting: 'a small, packed misal pav restaurant', guard: 'a cook who loves very spicy food', treasure: 'a pot of the spiciest misal in Pune' },
  { id: 'metro', setting: 'a shiny new Pune metro station', guard: 'a strict ticket-checking robot', treasure: 'a golden metro card' },
  { id: 'auto', setting: 'a Pune street full of auto-rickshaws', guard: 'a smart auto-rickshaw that drives itself', treasure: 'a golden fare meter' },
  { id: 'bakery', setting: 'an old bakery café in Pune', guard: 'a sleepy baker', treasure: 'a jar of fresh butter biscuits' },
  { id: 'parking', setting: 'a busy tech park in Pune at 9 in the morning', guard: 'a strict parking attendant', treasure: 'the last free parking spot' },
  // Pune heritage: fictional guards only, shown with respect
  { id: 'sinhagad', setting: 'the top of Sinhagad fort on a foggy monsoon morning', guard: 'a cheeky monkey', treasure: 'a clay pot of fresh curd and hot kanda bhaji' },
  { id: 'shaniwarwada', setting: 'the gardens of Shaniwar Wada during the evening light show', guard: 'a strict garden caretaker', treasure: 'a glowing lamp from the light show' },
  { id: 'rajgad', setting: 'a misty trek trail up Rajgad fort at sunrise', guard: 'a wise old eagle', treasure: 'a trekker\'s lucky golden compass' },
  { id: 'museum', setting: 'a Pune museum of beautiful old everyday objects', guard: 'a careful museum guide robot', treasure: 'a shining old brass lamp' },
  { id: 'university', setting: 'an old stone university building in Pune with a clock tower', guard: 'a strict librarian owl', treasure: 'the rarest book in the library' },
  // Google developer tech (images show these by look, never by logo)
  { id: 'android', setting: 'a robotics lab full of phones and gadgets', guard: 'the little green Android robot, who loves rules', treasure: 'a golden phone that never runs out of battery' },
  { id: 'chromedino', setting: 'the desert from the Chrome offline game', guard: 'the pixel T-rex from the Chrome offline game', treasure: 'the Wi-Fi signal that brings the internet back' },
  { id: 'flutter', setting: 'a colourful app-building workshop', guard: 'Dash, the friendly blue bird from Flutter', treasure: 'a magic paintbrush that draws any app' },
  { id: 'gemini', setting: 'a glowing room full of ideas inside an AI', guard: 'Gemini, a very polite AI assistant', treasure: 'the perfect answer to any question' },
  { id: 'cloud', setting: 'a Google Cloud data centre floating on a cloud above Pune', guard: 'a cloud-shaped security robot', treasure: 'a glowing drive with everyone\'s holiday photos' },
  { id: 'firebase', setting: 'a busy app backend that looks like a cosy campfire', guard: 'a little flame who keeps the apps running', treasure: 'a real-time message that reaches everyone at once' },
  // GDG Pune events
  { id: 'devfest', setting: 'the DevFest Pune stage, full of lights and developers', guard: 'a strict GDG volunteer at the entrance', treasure: 'the last limited-edition DevFest T-shirt' },
  { id: 'ioextended', setting: 'a Google I/O Extended Pune watch party with a giant screen', guard: 'a speaker who guards the front row', treasure: 'the best front-row seat' },
  { id: 'buildwithai', setting: 'a Build with AI workshop in Pune, full of laptops', guard: 'a mentor who only helps the most curious learners', treasure: 'the golden workshop certificate' },
  { id: 'studyjam', setting: 'a late-night Cloud Study Jam with snacks and code', guard: 'a sleepy study jam host', treasure: 'the last box of pizza' },
  { id: 'wtm', setting: 'a Women Techmakers Pune meetup', guard: 'a confident tech speaker', treasure: 'the shiny speaker microphone' },
  { id: 'swag', setting: 'a GDG Pune swag desk piled with goodies', guard: 'a tired volunteer counting stickers', treasure: 'the rare green robot plush toy' },
];

/** How the player has to win. Mixed with the theme for more variety. */
export const CHALLENGE_STYLES: readonly string[] = [
  'persuade the guard with a clever argument',
  'make the guard laugh with a joke',
  'write a short rhyme or poem for the guard',
  'give the guard a believable excuse or fake reason',
  'offer the guard a fun bribe or trade',
  'flatter the guard with compliments',
  'tell the guard a tiny dramatic story',
];

/**
 * Art styles for the treasure image, so images do not all look alike even when two themes
 * are similar. All are family-friendly, and none names a real studio or artist (no brands).
 */
export const ART_STYLES: readonly string[] = [
  'cute 3D animated movie style, soft lighting',
  'claymation, like a scene made of colourful modelling clay',
  'watercolour children\'s storybook painting',
  'retro pixel art from a 16-bit video game',
  'paper cut-out collage with layered coloured paper',
  'bold comic book panel with thick outlines',
  'low-poly 3D with simple geometric shapes',
  'Indian folk art inspired by Madhubani painting, with bright patterns',
];

/**
 * Deals items without repeats until every one has been used, then shuffles again.
 * The backend runs as one instance (D1), so this spreads themes across the event day.
 * After a restart the deck is shuffled fresh, which is fine.
 */
export class Deck<T> {
  private remaining: T[] = [];

  constructor(
    private readonly items: readonly T[],
    private readonly random: () => number = Math.random,
  ) {
    if (items.length === 0) throw new Error('Deck needs at least one item');
  }

  next(): T {
    if (this.remaining.length === 0) this.remaining = shuffle(this.items, this.random);
    return this.remaining.pop() as T;
  }
}

function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}
