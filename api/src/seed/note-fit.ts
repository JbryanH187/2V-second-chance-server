// Which wear notes (tools/catalog/wear-notes.json) may appear on which product (2V T3).
// The notes are written per category, but a category holds very different things: a wired
// headphone has no battery, a speaker has no ear pads, a hand-held console has no fan.
// Every rule says "a note that matches `re` may only describe products for which `allow` is true".

export interface NoteProduct {
  slug: string;
  category: string;
  brand: string;
  releaseYear: number;
}

export interface NoteContext {
  /** Does the listing show a photo? Notes that talk about "the photos" need one. */
  hasPhoto: boolean;
}

const set = (s: string): ReadonlySet<string> => new Set(s.trim().split(/\s+/));

/** Headphones with a cable and no radio: nothing about battery, charging or Bluetooth fits them. */
export const WIRED = set("sennheiser-hd-650 bose-quietcomfort-25 apple-earpods");

/** Plug-in products: no battery either (they are plugged in, not charged). */
const MAINS = set(`
  sony-playstation-5 sony-playstation-4-slim sony-playstation-4-pro microsoft-xbox-series-x
  microsoft-xbox-series-s microsoft-xbox-one-s microsoft-xbox-one-x nintendo-wii-u sega-mega-drive-mini
  sega-dreamcast atari-2600 microsoft-kinect htc-vive
  sonos-one sonos-play-1 google-home google-nest-mini apple-homepod
  dyson-dc07 dyson-supersonic dyson-airblade thermomix-tm31 vitamix-5200 vitamix-pro-750 kenwood-chef
  kenwood-cooking-chef philips-senseo nespresso-vertuo-next nespresso-vertuo-pop kitchenaid-artisan-4-8-l
`);

export function power(m: NoteProduct): "wired" | "mains" | "battery" {
  if (WIRED.has(m.slug)) return "wired";
  return MAINS.has(m.slug) ? "mains" : "battery";
}

const HEADPHONES = set(`
  sennheiser-hd-650 bose-quietcomfort-25 bose-quietcomfort-35-ii apple-airpods-max anker-soundcore-life-q30
  sony-wh-ch510 sony-wh-1000xm4 sony-wh-1000xm5
`);
const EARBUDS = set("sony-wf-1000xm4 apple-airpods-pro apple-airpods-3 samsung-galaxy-buds2 apple-earpods");
const personalAudio = (m: NoteProduct): boolean => HEADPHONES.has(m.slug) || EARBUDS.has(m.slug);

const HANDHELD = set("nintendo-switch nintendo-switch-oled nintendo-switch-lite nintendo-3ds-xl sony-playstation-portable");
const DISC = set(`
  sony-playstation-5 sony-playstation-4-slim sony-playstation-4-pro microsoft-xbox-series-x
  microsoft-xbox-one-s microsoft-xbox-one-x nintendo-wii-u sega-dreamcast sony-playstation-portable
`);
const FAN = set(`
  sony-playstation-5 sony-playstation-4-slim sony-playstation-4-pro microsoft-xbox-series-x
  microsoft-xbox-series-s microsoft-xbox-one-s microsoft-xbox-one-x
`);
/** Consoles that ship with a controller and an HDMI cable. */
const HOME_CONSOLE = set(`
  sony-playstation-5 sony-playstation-4-slim sony-playstation-4-pro microsoft-xbox-series-x
  microsoft-xbox-series-s microsoft-xbox-one-s microsoft-xbox-one-x nintendo-switch nintendo-switch-oled
  nintendo-wii-u sega-mega-drive-mini sega-dreamcast atari-2600
`);
const HDMI = set(`
  sony-playstation-5 sony-playstation-4-slim sony-playstation-4-pro microsoft-xbox-series-x microsoft-xbox-series-s
  microsoft-xbox-one-s microsoft-xbox-one-x nintendo-switch nintendo-switch-oled nintendo-wii-u sega-mega-drive-mini
`);
const ACCOUNT = set(`${[...FAN].join(" ")} nintendo-switch nintendo-switch-oled nintendo-switch-lite nintendo-wii-u nintendo-3ds-xl`);
const SMART_CONSOLE = ACCOUNT;
const SMART_AUDIO = set("sonos-one sonos-play-1 apple-homepod google-home google-nest-mini");
const STYLUS = set("apple-ipad-10 apple-ipad-mini-6 apple-ipad-pro-12-9 samsung-galaxy-tab-s7 samsung-galaxy-tab-s8 huawei-matepad-11");
const NOT_STILL_CAMERA = set("dji-osmo-action dji-mavic-mini dji-osmo-pocket insta360-one-x2");
const GPS = set(`
  apple-watch-series-3 apple-watch-series-4 apple-watch-series-7 apple-watch-series-8 samsung-galaxy-watch-active2
  samsung-gear-s3 samsung-galaxy-watch garmin-forerunner-245 garmin-forerunner-55 garmin-fenix-6 garmin-instinct
  garmin-forerunner-235 google-pixel-watch huawei-watch-2
`);
const MULTI_DAY_WEARABLE = set(`
  garmin-forerunner-245 garmin-forerunner-55 garmin-fenix-6 garmin-instinct garmin-forerunner-235 fitbit-charge-5
  fitbit-alta-hr xiaomi-mi-band-4 samsung-galaxy-fit2 pebble-time
`);
const COFFEE = set("nespresso-vertuo-next nespresso-vertuo-pop philips-senseo");
const WET = set(`${[...COFFEE].join(" ")} thermomix-tm31 vitamix-5200 vitamix-pro-750 kenwood-cooking-chef irobot-braava-jet`);
const SMART_APPLIANCE = set("irobot-roomba-i7 irobot-braava-jet thermomix-tm31");

const cats = (...c: string[]) => (m: NoteProduct) => c.includes(m.category);
const SCREEN = (m: NoteProduct) =>
  ["phones", "laptops", "tablets", "wearables"].includes(m.category) ||
  (m.category === "cameras" && m.slug !== "dji-mavic-mini") ||
  HANDHELD.has(m.slug);

export interface NoteRule {
  re: RegExp;
  allow: (m: NoteProduct, ctx: NoteContext) => boolean;
}

export const NOTE_RULES: NoteRule[] = [
  // Battery, charger, USB-C, Bluetooth, autonomy: only for products that run on a battery.
  { re: /bater[ií]a|\{battery\}|bluetooth|cargador|\bcarga\b|autonom|usb-c/i, allow: (m) => power(m) === "battery" },
  // A mains adapter makes no sense on a wired headphone either.
  { re: /corriente/i, allow: (m) => power(m) !== "wired" },
  // Ear pads and headband: over-ear headphones only.
  { re: /almohadilla|diadema/i, allow: (m) => HEADPHONES.has(m.slug) },
  // Carrying case: things people carry in a case.
  { re: /estuche/i, allow: (m) => m.category !== "audio" || personalAudio(m) },
  { re: /ambos lados/i, allow: personalAudio },
  { re: /pixeles|pantalla/i, allow: SCREEN },
  { re: /protector/i, allow: SCREEN },
  { re: /\bfunda\b/i, allow: cats("phones", "tablets", "laptops", "cameras", "wearables") },
  {
    re: /mochila/i,
    allow: (m) => cats("phones", "tablets", "laptops", "cameras", "wearables")(m) || (m.category === "audio" && power(m) === "battery") || HANDHELD.has(m.slug),
  },
  { re: /tornillo/i, allow: cats("laptops", "consoles", "cameras", "appliances") },
  {
    re: /restablec|configurar|\bsistema\b/i,
    allow: (m) =>
      cats("phones", "laptops", "tablets", "wearables", "cameras")(m) ||
      (m.category === "consoles" && SMART_CONSOLE.has(m.slug)) ||
      (m.category === "audio" && (SMART_AUDIO.has(m.slug) || (power(m) === "battery" && personalAudio(m)))) ||
      SMART_APPLIANCE.has(m.slug),
  },
  { re: /l[aá]piz/i, allow: (m) => STYLUS.has(m.slug) },
  { re: /Face ID/i, allow: (m) => m.brand === "Apple" },
  // Consoles
  { re: /discos?\b(?! duro)/i, allow: (m) => m.category !== "consoles" || DISC.has(m.slug) },
  { re: /ventilador|pasta t[eé]rmica|sobrecalentamiento|disco duro/i, allow: (m) => m.category !== "consoles" || FAN.has(m.slug) },
  { re: /\bcontrol\b/i, allow: (m) => m.category !== "consoles" || HOME_CONSOLE.has(m.slug) },
  { re: /HDMI/i, allow: (m) => m.category !== "consoles" || HDMI.has(m.slug) },
  { re: /baneos|bloqueos de cuenta/i, allow: (m) => ACCOUNT.has(m.slug) },
  // Cameras
  { re: /obturador|contador|diales|agarre/i, allow: (m) => m.category !== "cameras" || !NOT_STILL_CAMERA.has(m.slug) },
  { re: /lente|sensor limpio/i, allow: (m) => m.slug !== "dji-mavic-mini" },
  // Wearables
  { re: /\bGPS\b/i, allow: (m) => GPS.has(m.slug) },
  { re: /ritmo card[ií]aco/i, allow: (m) => m.slug !== "pebble-time" },
  { re: /varios d[ií]as|1 o 2 d[ií]as/i, allow: (m) => MULTI_DAY_WEARABLE.has(m.slug) },
  // Appliances
  { re: /sarro|descalcific/i, allow: (m) => COFFEE.has(m.slug) },
  { re: /ciclos|fugas/i, allow: (m) => WET.has(m.slug) },
  // The photo shows an example of the model, never the unit: a note about "the photos" needs a photo, and
  // "the photos show the marks" would be false.
  { re: /fotos muestran/i, allow: () => false },
  { re: /\bfotos?\b/i, allow: (_m, ctx) => ctx.hasPhoto },
];

/** True when the note says nothing that contradicts the product. */
export function noteFits(note: string, m: NoteProduct, ctx: NoteContext): boolean {
  return NOTE_RULES.every((r) => !r.re.test(note) || r.allow(m, ctx));
}
