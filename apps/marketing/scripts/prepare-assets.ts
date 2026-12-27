// Makes public/generated/, the pictures the page shows, from what the repository commits: the
// app captures docs/assets/marketing-*.png (2560 × 1600, see
// docs/contributing/marketing-artwork.md) and the mark in apps/desktop/assets/brand.
//
//   node scripts/prepare-assets.ts            the website's pictures, in public/generated/
//   node scripts/prepare-assets.ts --readme   also the README's poster and mark, in docs/assets/
//
// - <name>-<width>.webp: the whole window, at the widths the page asks for.
// - <name>-cut-<width>.webp: the part of a window a section is about, at one and two pixels a
//   point. The five tricks show them beside their rows.
// - iphone-<screen>-<width>.webp: the iPhone captures docs/assets/marketing-iphone-*.png, the
//   whole screen at the widths the page asks for.
// - mark.svg, favicon.svg, favicon-48.png, apple-touch-icon.png: the mark, alone and on black.
// - social.png: 1200 × 630, the Home window on black, for links shared elsewhere.
// - With --readme, in docs/assets: readme-poster.webp, the homepage's stage (the Home window
//   with the iPhone's Home screen in front of it) on black, and readme-mark.svg, the mark in a
//   grey that reads on light and dark pages. README.md shows these, so they are committed.
//
// public/generated/ is rebuilt on every run and is not committed. index.html names these files
// and the cuts' sizes: change both together.
import { createHash } from "node:crypto";
import manifest from "../../../docs/assets/marketing-capture.json" with { type: "json" };
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import sharp, { type Sharp } from "sharp";

const root = join(import.meta.dirname, "..");
const repository = join(root, "../..");
const assets = join(repository, "docs/assets");
const out = join(root, "public/generated");
const mark = join(repository, "apps/desktop/assets/brand/mark.svg");

/** Widths of the whole window, up to the capture's own. */
const WIDTHS = [960, 1440, 1920, 2560];

/** Pixels in a capture for each of the window's points. */
const SCALE = 2;

/** The five captures, each the whole window in points (1280 × 800). */
const MASTERS = ["home", "live-tv", "tv-guide", "library", "watching"] as const;

/**
 * The iPhone captures, each the whole screen at the simulator's own pixels, held the way index.html
 * shows it: Watching sideways, the rest upright.
 */
const IPHONES = {
  "iphone-home": "portrait",
  "iphone-live": "portrait",
  "iphone-guide": "portrait",
  "iphone-library": "portrait",
  "iphone-watching": "landscape",
} as const;

/**
 * The iPhone screen the page is laid out for, in points: index.html gives every iPhone picture
 * this shape (804 × 1748, or 1608 × 740 for landscape Watching), so a capture must have it too.
 */
const IPHONE_SCREEN = { width: 402, height: 874 };

/** Widths of an iPhone screen: as wide as it shows beside the window, and twice that. */
const IPHONE_WIDTHS = [402, 804];

type Master = (typeof MASTERS)[number];

interface Cut {
  readonly master: Master;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The parts of the windows the page shows close up, in points: what each section is about, at a
 * size that stays readable in a narrow column.
 */
const CUTS: Readonly<Record<string, Cut>> = {
  // Home's stage preview, favourites and the rows' start.
  "home-stage": { master: "home", left: 16, top: 56, width: 574, height: 540 },
  // The playing preview and the channel list with what's on.
  "live-tv": { master: "live-tv", left: 236, top: 56, width: 600, height: 500 },
  // The catch-up signs, the open programme's Play from start and the now line.
  "tv-guide": { master: "tv-guide", left: 266, top: 236, width: 600, height: 500 },
  // The story, cast, Play and Save.
  library: { master: "library", left: 174, top: 60, width: 600, height: 500 },
  // The subtitle on the picture beside the subtitle panel.
  watching: { master: "watching", left: 396, top: 42, width: 884, height: 737 },
};

rmSync(out, { recursive: true, force: true });

mkdirSync(out, { recursive: true });

const webp = { quality: 88, effort: 5 };
const CONCURRENCY = Math.max(1, Math.min(availableParallelism(), 4));

// Run each libvips pipeline on one thread so concurrent tasks do not oversubscribe CPUs or RAM.
sharp.concurrency(1);

type Task = () => Promise<void>;

/** Runs independent image tasks with bounded concurrency so peak memory stays predictable. */
async function runTasks(tasks: readonly Task[], limit: number): Promise<void> {
  let next = 0;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed && next < tasks.length) {
      const task = tasks[next];

      next += 1;

      if (!task) continue;

      try {
        await task();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

/** A committed capture's bytes, once they match its manifest entry. */
function checkedCapture(name: string): Buffer {
  const file = `marketing-${name}.png`;
  const bytes = readFileSync(join(assets, file));
  const recorded = manifest.captures.find((capture) => capture.file === file);

  if (
    !recorded ||
    recorded.bytes !== bytes.length ||
    recorded.sha256 !== createHash("sha256").update(bytes).digest("hex")
  )
    throw new Error(`${file} differs from its capture manifest; regenerate captures together.`);

  return bytes;
}

/** A master capture's bytes, checked against its manifest entry and dimensions. */
const captures = new Map<Master, Buffer>();

await Promise.all(
  MASTERS.map(async (name) => {
    const bytes = checkedCapture(name);
    const size = await sharp(bytes).metadata();

    if (size.width !== 2560 || size.height !== 1600 || size.format !== "png")
      throw new Error(`${name} must be the lossless 2560 × 1600 PNG master.`);

    captures.set(name, bytes);
  }),
);

/** An iPhone capture's bytes, checked against its manifest entry and dimensions. */
const iphoneCaptures = new Map<string, Buffer>();

await Promise.all(
  Object.entries(IPHONES).map(async ([name, held]) => {
    const bytes = checkedCapture(name);
    const size = await sharp(bytes).metadata();
    const { format, width = 0, height = 0 } = size;
    const landscape = held === "landscape";
    const [long, short] = landscape ? [width, height] : [height, width];

    if (format !== "png" || long * IPHONE_SCREEN.width !== short * IPHONE_SCREEN.height)
      throw new Error(
        `${name} must be a lossless ${held} PNG of the whole ${IPHONE_SCREEN.width} × ${IPHONE_SCREEN.height}-point iPhone screen.`,
      );

    iphoneCaptures.set(name, bytes);
  }),
);

const captureOf = (name: Master): Buffer => {
  const capture = captures.get(name);

  if (!capture) throw new Error(`No capture for ${name}.`);

  return capture;
};

const iphoneCaptureOf = (name: string): Buffer => {
  const capture = iphoneCaptures.get(name);

  if (!capture) throw new Error(`No capture for ${name}.`);

  return capture;
};

/** The pixels of a cut, as the master holds them. */
const cutOf = ({ master, left, top, width, height }: Cut): Sharp =>
  sharp(captureOf(master)).extract({
    left: left * SCALE,
    top: top * SCALE,
    width: width * SCALE,
    height: height * SCALE,
  });

// The mark is white: on black with rounded corners it shows on any tab bar or home screen.
copyFileSync(mark, join(out, "mark.svg"));

const favicon =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">` +
  `<rect width="100" height="100" rx="22" fill="#000"/>` +
  `<image x="14" y="14" width="72" height="72" href="data:image/svg+xml;base64,${readFileSync(mark).toString("base64")}"/></svg>`;

writeFileSync(join(out, "favicon.svg"), favicon);

/** A window `width` wide on black: its corners rounded and a thin frame around it. */
async function framed(
  picture: Sharp,
  width: number,
  radius: number,
  stroke: string,
): Promise<{ readonly input: Buffer; readonly height: number }> {
  const resized = await picture.resize({ width }).png().toBuffer();
  const { height = 0 } = await sharp(resized).metadata();

  const rounded = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect width="${width}" height="${height}" rx="${radius}"/></svg>`,
  );

  const frame = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" rx="${radius}" fill="none" stroke="${stroke}"/></svg>`,
  );

  const input = await sharp(resized)
    .composite([
      { input: rounded, blend: "dest-in" },
      { input: frame, blend: "over" },
    ])
    .png()
    .toBuffer();

  return { input, height };
}

const tasks: Task[] = [];
let readmeMarkSvg: string | undefined;
let readmePoster: Buffer | undefined;

if (process.argv.includes("--readme")) {
  // The mark in a grey that reads on GitHub's light, dark and dimmed themes and GitCafe's light
  // and dark themes. One file, because GitHub picks a <picture> source by the system's colour
  // scheme rather than its own theme, and GitCafe drops <picture> for its fallback image.
  const white = '<g transform="translate(0 3)" fill="#fff">';
  const source = readFileSync(mark, "utf8");

  if (!source.includes(white)) throw new Error("mark.svg no longer paints its shape white.");
  readmeMarkSvg = source.replace(white, white.replace("#fff", "#808080"));

  // The homepage's stage: the Home window with the iPhone's Home screen in front of its right
  // edge, on black. The windows and the iPhone are black too, so the poster reads the same on
  // GitHub's light and dark themes.
  tasks.push(async () => {
    const POSTER = { width: 1400, height: 900, window: 1120, radius: 10 };
    const PHONE = { width: 300, bezel: 9, left: 1060, top: 210 };
    const screenWidth = PHONE.width - 2 * PHONE.bezel;

    const screen = await sharp(iphoneCaptureOf("iphone-home"))
      .resize({ width: screenWidth })
      .png()
      .toBuffer();

    const { height: screenHeight = 0 } = await sharp(screen).metadata();
    const phoneHeight = screenHeight + 2 * PHONE.bezel;

    const rounded = (width: number, height: number, radius: number, fill: string) =>
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
          `<rect width="${width}" height="${height}" rx="${radius}" fill="${fill}"/></svg>`,
      );

    // The screen with the iPhone's rounded corners, in a dark bezel the shape of the phone.
    const phone = await sharp(rounded(PHONE.width, phoneHeight, 50, "#1c1c1e"))
      .composite([
        {
          input: await sharp(screen)
            .composite([
              { input: rounded(screenWidth, screenHeight, 42, "#000"), blend: "dest-in" },
            ])
            .png()
            .toBuffer(),
          left: PHONE.bezel,
          top: PHONE.bezel,
        },
      ])
      .png()
      .toBuffer();

    const layers = [
      {
        ...(await framed(sharp(captureOf("home")), POSTER.window, POSTER.radius, "#3a3a3a")),
        left: 40,
        top: 40,
      },
      { input: phone, left: PHONE.left, top: PHONE.top },
    ];

    readmePoster = await sharp({
      create: { width: POSTER.width, height: POSTER.height, channels: 3, background: "#000" },
    })
      .composite(layers.map(({ input, left, top }) => ({ input, left, top })))
      .webp({ quality: 72, effort: 6 })
      .toBuffer();
  });
}

// The complete Home window on black, keeping its recommendation and permanent actions visible.
tasks.push(async () => {
  const SOCIAL = { width: 1200, height: 630, window: 848, top: 96, radius: 16 };
  const home = await framed(sharp(captureOf("home")), SOCIAL.window, SOCIAL.radius, "#333");

  await sharp({
    create: { width: SOCIAL.width, height: SOCIAL.height, channels: 3, background: "#000" },
  })
    .composite([
      {
        input: await sharp(home.input)
          .extract({
            left: 0,
            top: 0,
            width: SOCIAL.window,
            height: Math.min(home.height, SOCIAL.height - SOCIAL.top),
          })
          .toBuffer(),
        left: (SOCIAL.width - SOCIAL.window) / 2,
        top: SOCIAL.top,
      },
      {
        input: await sharp(mark, { density: 300 }).resize(44).toBuffer(),
        left: (SOCIAL.width - 44) / 2,
        top: 26,
      },
    ])
    .png({ compressionLevel: 9 })
    .toFile(join(out, "social.png"));
});

// Queue larger renders first so no slow encode sits at the tail of the worker pool.
for (const width of [...WIDTHS].reverse()) {
  for (const name of MASTERS) {
    tasks.push(async () => {
      await sharp(captureOf(name))
        .resize({ width })
        .webp(webp)
        .toFile(join(out, `${name}-${width}.webp`));
    });
  }
}

for (const [name, cut] of Object.entries(CUTS)) {
  for (const width of [cut.width * SCALE, cut.width]) {
    tasks.push(async () => {
      await cutOf(cut)
        .resize({ width })
        .webp(webp)
        .toFile(join(out, `${name}-cut-${width}.webp`));
    });
  }
}

for (const [name, held] of Object.entries(IPHONES)) {
  const landscape = held === "landscape";

  // A landscape screen is as tall as a portrait one is wide, so it is twice as wide again.
  const widths = landscape ? IPHONE_WIDTHS.map((each) => each * 2) : IPHONE_WIDTHS;

  for (const width of [...widths].reverse()) {
    tasks.push(async () => {
      await sharp(iphoneCaptureOf(name))
        .resize({ width })
        .webp(webp)
        .toFile(join(out, `${name}-${width}.webp`));
    });
  }
}

tasks.push(async () => {
  await sharp(Buffer.from(favicon), { density: 300 })
    .resize(48)
    .png()
    .toFile(join(out, "favicon-48.png"));
});

// Square: iOS rounds the corners itself.
tasks.push(async () => {
  await sharp(Buffer.from(favicon.replace('rx="22"', 'rx="0"')), { density: 600 })
    .resize(180)
    .png()
    .toFile(join(out, "apple-touch-icon.png"));
});

await runTasks(tasks, CONCURRENCY);

if (readmeMarkSvg !== undefined && readmePoster !== undefined) {
  writeFileSync(join(assets, "readme-mark.svg"), readmeMarkSvg);
  writeFileSync(join(assets, "readme-poster.webp"), readmePoster);
}
