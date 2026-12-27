import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Marked, type MarkedToken } from "marked";
import type { Downloads } from "../src/downloads.ts";
import { PACKAGE_ROUTES, type PackageName, type PackageRoutes } from "../src/packages.ts";
import { FIRST_RELEASES, RELEASE_SUMMARIES, type ReleaseSummaries } from "./release-summaries.ts";
import { RELEASES, type Release } from "./releases.ts";

export const SITE = "https://mrstreamer.app";
const REPOSITORY = "https://github.com/Mr-Streamer-OSS/MrStreamer";
const root = join(import.meta.dirname, "..");
const repository = resolve(root, "../..");

/** The guides in reading order. `summary` is the guides index's line; `description` is metadata. */
export const GUIDES = [
  {
    slug: "subscriptions",
    title: "Subscriptions",
    description:
      "Connect and manage Xtream Codes subscriptions and M3U playlists, programme guides and channel mappings in Mr. Streamer.",
    summary: "Xtream Codes logins and M3U playlists, programme guides and channel mappings.",
  },
  {
    slug: "live-tv",
    title: "Live TV",
    description:
      "Watch live TV in Mr. Streamer, use the programme guide, search channels and control playback with the keyboard.",
    summary: "The programme guide, your own lists, search, reminders and keyboard control.",
  },
  {
    slug: "movies-and-series",
    title: "Movies and series",
    description:
      "Find movies and series, use the watchlist and continue episodes from your Xtream Codes subscriptions in Mr. Streamer.",
    summary: "Find titles, keep a watchlist and continue episodes.",
  },
  {
    slug: "downloads",
    title: "Downloads",
    description:
      "Download movies and episodes in Mr. Streamer, manage the queue and watch saved copies offline.",
    summary: "Save movies and episodes, manage the queue, watch offline.",
  },
  {
    slug: "updates",
    title: "Updates and channels",
    description:
      "Update Mr. Streamer, choose Stable or Nightly and check how the Microsoft Store and Snap Store handle updates.",
    summary: "Stable and Nightly releases, Homebrew, the AUR, Snap Store and Microsoft Store.",
  },
  {
    slug: "playback",
    title: "What plays",
    description:
      "The streams, formats, sound and subtitles Mr. Streamer plays, playing on a TV, and known playback limits.",
    summary: "Formats, sound and subtitles, playing on a TV, known limits.",
  },
  {
    slug: "troubleshooting",
    title: "Troubleshooting",
    description:
      "Fix login, programme guide, playback and update problems in Mr. Streamer, and find your local data.",
    summary: "Login, guide, playback and update problems, and where your data lives.",
  },
] as const;

type GuideSlug = (typeof GUIDES)[number]["slug"];

/** The guides index's most asked tasks, each a section of a guide. The build checks the fragments. */
const TASKS: readonly (readonly [task: string, guide: GuideSlug, fragment: string])[] = [
  ["Add an Xtream Codes login", "subscriptions", "adding-one"],
  ["Add an M3U playlist", "subscriptions", "adding-one"],
  ["Add an XMLTV guide", "subscriptions", "guides-from-other-addresses"],
  ["Play a programme from its start", "live-tv", "the-guide"],
  ["Watch on a TV", "playback", "playing-on-a-tv"],
  ["Download a whole series", "downloads", "downloading"],
  ["A channel won't play", "playback", "when-something-wont-play"],
  ["Login not accepted", "troubleshooting", "channels-or-login-stop-working"],
  ["Switch to Nightly", "updates", "stable-and-nightly"],
];

interface Page {
  readonly address: string;
  readonly file: string;
  readonly title: string;
  readonly description: string;
  readonly markdown?: string;
}

/** One address list for Vite, Vercel, metadata and the sitemap checks. */
export const PAGES: readonly Page[] = [
  {
    address: "/",
    file: "index.html",
    title: "Mr. Streamer: free IPTV player for Mac, Windows and Linux",
    description: "Free, open source IPTV player for Mac, Windows and Linux.",
  },
  {
    address: "/faq",
    file: "faq/index.html",
    title: "Mr. Streamer: questions",
    description:
      "Answers about channels, M3U playlists, downloads, supported systems, updates and privacy in Mr. Streamer.",
  },
  {
    address: "/privacy",
    file: "privacy/index.html",
    title: "Mr. Streamer: privacy policy",
    description:
      "What Mr. Streamer stores on your computer, what it sends, and how the website uses analytics.",
    markdown: "docs/privacy.md",
  },
  {
    address: "/docs",
    file: "docs/index.html",
    title: "Mr. Streamer guides",
    description:
      "Set up Mr. Streamer, watch live TV, movies and series, manage updates and fix common problems.",
  },
  ...GUIDES.map((guide) => ({
    address: `/docs/${guide.slug}`,
    file: `docs/${guide.slug}/index.html`,
    title: `${guide.title} | Mr. Streamer guides`,
    description: guide.description,
    markdown: `docs/user/${guide.slug}.md`,
  })),
  {
    address: "/about",
    file: "about/index.html",
    title: "About Mr. Streamer: free IPTV player for Mac, Windows and Linux",
    description: "What Mr. Streamer plays, supported systems, its limits, licence and source code.",
    markdown: "docs/about.md",
  },
  {
    address: "/security",
    file: "security/index.html",
    title: "Mr. Streamer: security",
    description:
      "How Mr. Streamer stores logins, how to report security problems, installer signing and checking downloads.",
    markdown: "docs/security.md",
  },
  {
    address: "/download",
    file: "download/index.html",
    title: "Download Mr. Streamer for Mac, Windows and Linux",
    description:
      "Download Mr. Streamer's stable installers for macOS, Windows and Linux, with requirements, checksums and source code.",
  },
  {
    address: "/releases",
    file: "releases/index.html",
    title: "Mr. Streamer releases",
    description:
      "Stable Mr. Streamer releases, newest first, with release dates and the complete release notes.",
  },
];

/** Vercel's answer for an unknown address: the 404 page, with status 404. */
export const MISSING = { status: 404, dest: "/404.html" } as const;

/**
 * Vercel's routes for the pages, ahead of its filesystem: each page at its address, in its exact
 * case (Vercel ignores case unless told) and with or without a trailing slash, then the 404 page for
 * HTML aliases, addresses without a file extension and percent-encoded addresses. Vercel matches
 * the path as sent, but its filesystem decodes it and answers a folder with its index.html, so
 * `/doc%73`, `/docs/index.htm%6c` or `/docs/index.html/` would otherwise show a page at an
 * address that isn't its own. Vercel anchors each src with `^` and `$`, so every src matches the
 * whole path.
 */
export const PAGE_ROUTES = [
  ...PAGES.map(({ address, file }) => ({
    src: address === "/" ? "^/$" : `^${address}/?$`,
    dest: `/${file}`,
    caseSensitive: true,
  })),
  { src: "^/.*\\.html/?$", ...MISSING },
  { src: "^/[^.]*$", ...MISSING },
  { src: "^/.*%.*$", ...MISSING },
];

function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ??
      character,
  );
}

/** Home's platform lanes name a route in the fewest words: its link, then what it is for. */
const LANE: Readonly<Record<PackageName, readonly [link: string, after: string]>> = {
  homebrew: ["Homebrew tap", ""],
  aur: ["AUR", " for Arch"],
  snap: ["Snap Store", ""],
};

/**
 * A package's row on /download: the link's words, and whether its install command fits on the row.
 * The AUR's takes four commands, which its updates guide gives.
 */
const ROUTE: Readonly<Record<PackageName, { readonly link: string; readonly command: boolean }>> = {
  homebrew: { link: "Homebrew tap", command: true },
  snap: { link: "Snap Store", command: true },
  aur: { link: "mrstreamer-bin", command: false },
};

const AWAY = '<span class="arrow" aria-hidden="true"> ↗</span>';

/** Writes only independently verified package routes, never inferred from the release feed. */
export function writePackages(html: string, routes: PackageRoutes = PACKAGE_ROUTES): string {
  return html.replaceAll(
    /<!-- package:(homebrew|aur|snap):(link|command|route|availability|lane) -->/g,
    (_mark, name: PackageName, part: "link" | "command" | "route" | "availability" | "lane") => {
      const route = routes[name];

      if (
        route.publication.state !== "published" ||
        !/^\d+\.\d+\.\d+$/.test(route.publication.lastVerifiedVersion)
      )
        return "";

      const anchor = (words: string, attributes = "") =>
        `<a data-package="${name}"${attributes} href="${escapeHtml(route.url)}">${words}</a>`;

      const command = `<code class="command">${escapeHtml(route.install)}</code>`;

      if (part === "lane")
        return ` <span>·</span> ${anchor(escapeHtml(LANE[name][0]))}${LANE[name][1]}`;

      if (part === "command") return command;

      if (part === "link") return anchor(escapeHtml(LANE[name][0]) + AWAY);

      if (part === "availability")
        return `<span>Also on ${anchor(escapeHtml(`${route.name} · ${route.platform}, ${route.architecture}`))}.</span>`;

      return `<div class="route"><h3>${escapeHtml(route.name)}</h3><p>${escapeHtml(route.updates)}</p>${
        ROUTE[name].command ? command : ""
      }${anchor(`<span class="words">${escapeHtml(ROUTE[name].link)}</span>${AWAY}`, ' class="get away"')}</div>`;
    },
  );
}

/** Relative documentation links keep their public address and section, or go to GitHub. */
function linkTo(href: string, source: string): string | null {
  if (href.startsWith("#")) {
    const page = PAGES.find((page) => page.markdown === source);

    return page ? page.address + href : `${REPOSITORY}/blob/main/${source}${href}`;
  }

  if (/^(https?:|mailto:)/i.test(href)) return href;

  if (/^(\/\/|[a-z][\w+.-]*:)/i.test(href)) return null;
  const [path = "", fragment] = href.split("#", 2);
  const suffix = fragment === undefined ? "" : `#${fragment}`;

  if (path.startsWith("/")) return PAGES.some((page) => page.address === path) ? href : null;
  const target = relative(repository, resolve(repository, dirname(source), path));
  const page = PAGES.find((page) => page.markdown === target);

  if (page) return page.address + suffix;

  if (target.startsWith("..")) return null;

  // Contributing and maintainer documents are not public website routes.
  return `${REPOSITORY}/blob/main/${target}${suffix}`;
}

/** A paragraph that is only an empty anchor: a renamed heading's old fragment. */
const LEGACY_ANCHOR = /^<a id="([a-z0-9_-]+)"><\/a>$/;

/**
 * A Markdown renderer without embedded HTML, unsafe URLs or third-party image requests. The one
 * HTML kept is an empty anchor alone in a paragraph, which holds a renamed heading's old fragment.
 * One renderer numbers repeated headings across everything it renders, so render a document's
 * parts with the same one, in order.
 */
function markdownFor(source: string, headingOffset = 0, anchorPrefix = ""): Marked {
  const headings = new Map<string, number>();

  return new Marked({
    renderer: {
      heading({ text, tokens, depth }) {
        const slug = text
          .toLowerCase()
          .replace(/[^\w\s-]/g, "")
          .trim()
          .replace(/\s+/g, "-");

        const count = headings.get(slug) ?? 0;
        headings.set(slug, count + 1);
        const id = anchorPrefix + (count === 0 ? slug : `${slug}-${count}`);
        const level = Math.min(depth + headingOffset, 6);
        // styles.css sizes a page title so its longest word fits the width.
        const longest = Math.max(...text.split(/\s+/).map((word) => word.length));
        const fit = level === 1 ? ` style="--longest: ${longest}"` : "";

        return `<h${level} id="${id}"${fit}>${this.parser.parseInline(tokens)}</h${level}>\n`;
      },
      link({ href, title, tokens }) {
        const target =
          anchorPrefix && href.startsWith("#")
            ? `/releases#${anchorPrefix}${href.slice(1)}`
            : linkTo(href, source);

        const text = this.parser.parseInline(tokens);

        return target
          ? `<a href="${escapeHtml(target)}"${title ? ` title="${escapeHtml(title)}"` : ""}>${text}</a>`
          : text;
      },
      image({ href, text }) {
        const target = linkTo(href, source);

        return target
          ? `<a href="${escapeHtml(target)}">${escapeHtml(text || "Image")}</a>`
          : escapeHtml(text);
      },
      paragraph({ text }) {
        const legacy = LEGACY_ANCHOR.exec(text.trim())?.[1];

        return legacy ? `<a id="${anchorPrefix}${legacy}"></a>\n` : false;
      },
      html({ text }) {
        return escapeHtml(text);
      },
      // A table of three or more columns stacks on phones (styles.css), so each cell carries its
      // column's name to show above it there.
      table({ header, rows }) {
        if (header.length < 3) return false;

        const cells = (row: typeof header, tag: "th" | "td") =>
          row
            .map((cell, column) => {
              const label =
                tag === "td" ? ` data-label="${escapeHtml(header[column]?.text ?? "")}"` : "";

              return `<${tag}${label}>${this.parser.parseInline(cell.tokens)}</${tag}>`;
            })
            .join("");

        const body = rows.map((row) => `<tr>${cells(row, "td")}</tr>`).join("\n");

        return `<table>\n<thead>\n<tr>${cells(header, "th")}</tr>\n</thead>\n<tbody>\n${body}\n</tbody>\n</table>\n`;
      },
    },
  });
}

/** Renders a whole Markdown text in reading order, as release notes are. */
export function renderMarkdown(
  text: string,
  source: string,
  headingOffset = 0,
  anchorPrefix = "",
): string {
  return markdownFor(source, headingOffset, anchorPrefix).parse(text, { async: false });
}

/** One collapsed part of a page: its heading, a line that answers it, and the rest. */
interface Section {
  readonly anchors?: string;
  readonly heading: string;
  readonly dek?: string | undefined;
  readonly body: string;
  readonly open?: boolean;
}

/** The answer-first opening every document page shares, before its sections. */
interface Opening {
  readonly eyebrow?: string | undefined;
  readonly title: string;
  readonly answer?: string | undefined;
  readonly after?: string | undefined;
}

function opening({ eyebrow, title, answer, after = "" }: Opening): string {
  return `<div class="opening">${eyebrow ? `<p class="eyebrow">${eyebrow}</p>` : ""}${title}${
    answer ? `<div class="answer">${answer}</div>` : ""
  }${after}</div>`;
}

/**
 * Collapsed sections that open with a click, the keyboard or a link to anything inside them, and
 * without scripts. The heading stays in the summary, so its fragment always shows.
 */
function sections(parts: readonly Section[]): string {
  return `<div class="sections">${parts
    .map(
      ({ anchors = "", heading, dek, body, open }) =>
        `${anchors}<details class="section"${open ? " open" : ""}><summary>${heading}${
          dek ? `<span class="dek">${dek}</span>` : ""
        }</summary><div class="body">${body}</div></details>`,
    )
    .join("")}</div>`;
}

/**
 * A Markdown document, answer first. The source keeps an order that reads on GitHub too:
 * - The first paragraph under the title is the short answer.
 * - A list right after it whose every item opens in bold is the key points, side by side.
 * - Anything else before the first `##` follows them.
 * - Each `##` is a collapsed section. An italic paragraph right under its heading is the line
 *   beside the heading that answers it. A section with one table puts the table beside the text.
 */
function renderDocument(text: string, source: string, eyebrow?: string, after?: string): string {
  const markdown = markdownFor(source);
  const render = (tokens: MarkedToken[]) => markdown.parser(tokens);
  // marked types its tokens with an open-ended member; every token its lexer makes is a MarkedToken.
  const tokens = (markdown.lexer(text) as MarkedToken[]).filter((token) => token.type !== "space");

  const isSection = (token: MarkedToken | undefined) =>
    token?.type === "heading" && token.depth === 2;

  const isAnchor = (token: MarkedToken | undefined) =>
    token?.type === "paragraph" && LEGACY_ANCHOR.test(token.text.trim());

  // A section starts at its heading, or at the first of the old fragments' anchors right above it.
  const anchorsThenSection = (index: number): boolean =>
    isSection(tokens[index]) || (isAnchor(tokens[index]) && anchorsThenSection(index + 1));

  const starts = (index: number) => !isAnchor(tokens[index - 1]) && anchorsThenSection(index);

  const [title] = tokens;

  if (title?.type !== "heading" || title.depth !== 1)
    throw new Error(`${source} doesn't open with its title.`);
  const groups: MarkedToken[][] = [[]];

  for (const [index, token] of tokens.entries()) {
    if (index === 0) continue;

    if (starts(index)) groups.push([]);
    groups.at(-1)?.push(token);
  }

  const [intro = [], ...parts] = groups;

  const [first, second] = intro;
  const answer = first?.type === "paragraph" ? first : undefined;

  const points =
    answer &&
    second?.type === "list" &&
    second.items.every(
      ({ tokens: [lead] }) => lead?.type === "text" && lead.tokens?.[0]?.type === "strong",
    )
      ? second
      : undefined;

  const others = intro.slice((answer ? 1 : 0) + (points ? 1 : 0));

  return (
    opening({
      eyebrow,
      title: render([title]),
      answer: answer && render([answer]),
      after,
    }) +
    (points
      ? render([points])
          .replace("<ul>", '<ul class="points">')
          .replace(/<li><strong>([\s\S]*?)\.?<\/strong>\s*/g, "<li><strong>$1</strong> ")
      : "") +
    (others.length ? `<div class="intro">${render(others)}</div>` : "") +
    sections(
      parts.map((part) => {
        const at = part.findIndex(isSection);
        const anchors = part.slice(0, at);
        const [heading, lead, ...rest] = part.slice(at);

        const dek =
          lead?.type === "paragraph" && lead.tokens.length === 1 && lead.tokens[0]?.type === "em"
            ? lead
            : undefined;

        const body = dek || !lead ? rest : [lead, ...rest];
        const tables = body.filter((token) => token.type === "table");

        const table =
          tables.length === 1 && body.length > 1 && !body.some(({ type }) => type === "heading")
            ? tables[0]
            : undefined;

        return {
          anchors: render(anchors),
          heading: render(heading ? [heading] : []),
          dek: dek && render([dek]).replace(/^<p><em>([\s\S]*)<\/em><\/p>\s*$/, "$1"),
          body: table
            ? `<div class="split"><div>${render(body.filter((token) => token !== table))}</div>${render([table])}</div>`
            : render(body),
        };
      }),
    )
  );
}

const markdownOf = (file: string) => readFileSync(join(repository, file), "utf8");

function guideIndex(): string {
  const tasks = TASKS.map(([task, slug, fragment]) => {
    const guide = GUIDES.find((guide) => guide.slug === slug);

    return `<li><a href="/docs/${slug}#${fragment}">${escapeHtml(task)}<span>${guide?.title ?? ""}</span></a></li>`;
  }).join("");

  const guides = GUIDES.map(
    (guide) =>
      `<div><dt><a href="/docs/${guide.slug}">${guide.title}</a></dt><dd>${escapeHtml(guide.summary)}</dd></div>`,
  ).join("");

  return (
    opening({
      title: "<h1>Guides</h1>",
      answer: "<p>Pick what you want to do. Each guide opens with the short answer.</p>",
    }) +
    `<section class="tasks" aria-labelledby="most-asked"><h2 class="label" id="most-asked">Most asked</h2><ul>${tasks}</ul></section>` +
    `<section aria-labelledby="every-guide"><h2 class="label" id="every-guide">All seven guides</h2><dl class="guide-list">${guides}</dl></section>`
  );
}

/** The guides before and after this one, wrapping around, so every guide leads on. */
function guideNav(slug: GuideSlug): string {
  const index = GUIDES.findIndex((guide) => guide.slug === slug);
  const previous = GUIDES[(index + GUIDES.length - 1) % GUIDES.length];
  const next = GUIDES[(index + 1) % GUIDES.length];

  if (!previous || !next) return "";

  return `<nav class="guide-nav" aria-label="Other guides"><h2>Other guides</h2><a class="previous" href="/docs/${previous.slug}"><span>Previous guide</span><b><span aria-hidden="true">← </span>${previous.title}</b></a><a class="next" href="/docs/${next.slug}"><span>Next guide</span><b>${next.title}<span aria-hidden="true"> →</span></b></a></nav>`;
}

const dateOf = (published: string) =>
  new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" }).format(
    new Date(published),
  );

const timeOf = (published: string) =>
  `<time datetime="${escapeHtml(published)}">${dateOf(published)}</time>`;

/** A release's complete notes, their headings `level` and below, their fragments under its own. */
function notesOf(release: Release, level: number): string {
  if (!release.notes) return "<p>No release notes were published.</p>";
  const headings: number[] = [];
  const markdown = new Marked();
  markdown.walkTokens(markdown.lexer(release.notes), (token) => {
    if (token.type === "heading") headings.push(token.depth);
  });
  const offset = level - (headings.length ? Math.min(...headings) : level);

  return renderMarkdown(release.notes, "README.md", offset, `v${release.version}-`);
}

/** The release's page on GitHub, which lists every merged pull request when GitHub wrote it. */
function notesLink(release: Release): string {
  const changes = release.notes
    .split("\n")
    .filter((line) =>
      /^\* .+ in https:\/\/github\.com\/Mr-Streamer-OSS\/MrStreamer\/pull\/\d+\s*$/.test(line),
    ).length;

  return `<a href="${RELEASES}/tag/v${release.version}">${
    changes ? `All ${changes} changes on GitHub` : "Complete notes on GitHub"
  }${AWAY}</a>`;
}

/** How many of a list show before "+ n more", on a phone and from 900 px. */
const SHOWN = { new: [6, 9], fixed: [4, 6] } as const;

/**
 * New or Fixed for the newest release. The first items show; the rest open from "+ n more", also
 * without scripts. A phone shows fewer, and opening the rest shows the ones it held back too.
 */
function changeList(
  title: "New" | "Fixed",
  items: readonly string[],
  [phone, wide]: readonly [phone: number, wide: number],
) {
  if (!items.length) return "";

  const list = (part: readonly string[], kind = "") =>
    part.length
      ? `<ul${kind}>${part.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
      : "";

  const rest = items.length - wide;

  const more = (count: number, kind: string) =>
    count > 0 ? `<span class="${kind}">+ ${count} more</span>` : "";

  const toggle =
    items.length > phone
      ? `<details class="more-changes"><summary>${more(items.length - phone, "on-phone")}${more(rest, "on-wide")}<span class="less">Show fewer</span></summary>${list(items.slice(wide))}</details>`
      : "";

  return `<div class="changes ${title.toLowerCase()}"><h3>${title}</h3>${list(items.slice(0, phone))}${list(
    items.slice(phone, wide),
    ' class="held"',
  )}${toggle}</div>`;
}

const versionParts = (version: string) => version.split(".").map(Number);

/** Whether `version` is `through` or older. Both are stable versions. */
function atMost(version: string, through: string): boolean {
  const [a = 0, b = 0, c = 0] = versionParts(version);
  const [x = 0, y = 0, z = 0] = versionParts(through);

  return a !== x ? a < x : b !== y ? b < y : c <= z;
}

/** A row of the history: version, date and its line, opening to the complete notes. */
function historyRow(heading: string, date: string, line: string, body: string, kind = ""): string {
  return `<details class="release${kind}"><summary>${heading}<span class="date">${date}</span><span class="line">${line}</span></summary><div class="body">${body}</div></details>`;
}

function releaseHistory(
  releases: readonly Release[] | null,
  summaries: ReleaseSummaries = RELEASE_SUMMARIES,
): string {
  const title = "<h1>Releases</h1>";

  const [latest, ...earlier] = releases ?? [];

  if (!latest)
    return opening({
      title,
      answer: `<p>Release history is unavailable here. Read the stable releases and notes on <a href="${RELEASES}">GitHub Releases</a>.</p>`,
    });

  const summary = summaries[latest.version];

  const changes =
    summary?.new?.length || summary?.fixed?.length
      ? changeList("New", summary.new ?? [], SHOWN.new) +
        changeList("Fixed", summary.fixed ?? [], SHOWN.fixed)
      : `<div class="body">${notesOf(latest, 3)}</div>`;

  const newest = `<section class="latest" aria-labelledby="v${latest.version}"><div class="head"><h2 id="v${latest.version}">${latest.version}</h2><p>${timeOf(latest.published)}</p><p class="links"><a href="/download">Download</a> ${notesLink(latest)}</p></div>${changes}</section>`;

  const first = earlier.filter((release) => atMost(release.version, FIRST_RELEASES.through));

  const rows = earlier
    .filter((release) => !first.includes(release))
    .map((release) =>
      historyRow(
        `<h3 id="v${release.version}">${release.version}</h3>`,
        timeOf(release.published),
        escapeHtml(summaries[release.version]?.line ?? ""),
        `<p>${notesLink(release)}</p>${notesOf(release, 4)}`,
      ),
    );

  const oldest = first.at(-1);
  const newestFirst = first[0];

  if (oldest && newestFirst) {
    const [fromDay = "", fromMonth = "", fromYear = ""] = dateOf(oldest.published).split(" ");
    const to = dateOf(newestFirst.published);
    // "30 September to 18 October 2026", "7 to 18 October 2026": only what differs is repeated.
    const [, toMonth = "", toYear = ""] = to.split(" ");

    const range = `${[
      fromDay,
      fromMonth === toMonth && fromYear === toYear ? "" : fromMonth,
      fromYear === toYear ? "" : fromYear,
    ]
      .filter(Boolean)
      .join(" ")} to ${to}`;

    const one = oldest === newestFirst;

    rows.push(
      historyRow(
        `<h3 id="first-releases">${one ? oldest.version : `${oldest.version} to ${newestFirst.version}`}</h3>`,
        "",
        `${one ? to : range}. ${escapeHtml(FIRST_RELEASES.line)}`,
        first
          .map(
            (release) =>
              `<h4 id="v${release.version}">${release.version}</h4><p>${timeOf(release.published)} · ${notesLink(release)}</p>${notesOf(release, 5)}`,
          )
          .join(""),
        " first",
      ),
    );
  }

  return (
    opening({
      title,
      answer: `<p>Stable releases for Mac, Windows and Linux, newest first. Nightly builds are on <a href="${RELEASES}">GitHub</a>.</p>`,
    }) +
    newest +
    (rows.length
      ? `<section class="earlier" aria-labelledby="earlier"><h2 id="earlier">Earlier</h2>${rows.join("")}</section>`
      : "")
  );
}

/** The releases that show their complete notes on the Releases page for lack of a summary. */
export function unsummarized(
  releases: readonly Release[],
  summaries: ReleaseSummaries = RELEASE_SUMMARIES,
): string[] {
  const [latest, ...earlier] = releases;

  return [
    ...(latest &&
    !summaries[latest.version]?.new?.length &&
    !summaries[latest.version]?.fixed?.length
      ? [latest.version]
      : []),
    ...earlier
      .filter(
        (release) =>
          !atMost(release.version, FIRST_RELEASES.through) && !summaries[release.version]?.line,
      )
      .map((release) => release.version),
  ];
}

/** The policy's own website analytics switch, under its heading. analytics.ts brings it to life. */
function withAnalyticsSwitch(policy: string): string {
  const heading = /<h\d id="website-analytics">.*?<\/h\d>\n/;

  if (!heading.test(policy))
    throw new Error("docs/privacy.md lacks its Website analytics heading.");

  return policy.replace(
    heading,
    (found) =>
      `${found}<p class="site-analytics" data-site-analytics="policy"><span data-site-analytics-status>Website analytics are off in this browser.</span></p>\n`,
  );
}

/** About's line naming the stable release, which downloads.ts keeps current. */
const RELEASE_LINE = `<p class="release-line"><span data-release-version>Stable release on GitHub.</span> <a data-release-link="notes" href="${RELEASES}/latest">Release notes</a>.</p>`;

/** Expands the shared header and footer partials, keeping any home-only footer notes inside it. */
export function expandPartials(html: string): string {
  const header = readFileSync(join(root, "src/header.html"), "utf8").trim();
  const footer = readFileSync(join(root, "src/footer.html"), "utf8").trim();

  return html
    .replace("<!-- header -->", () => header)
    .replace(/<!-- footer -->(?:([\s\S]*?)<!-- \/footer -->)?/, (_mark, extra?: string) => {
      const trimmed = extra?.trim();

      return footer.replace(/\n?\s*<!-- footer:extra -->/, () => (trimmed ? `\n  ${trimmed}` : ""));
    });
}

function decodeEntities(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&");
}

function plainText(fragment: string): string {
  return decodeEntities(
    fragment
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/** Generates the home page's FAQPage JSON-LD from its visible `<details>` questions and answers. */
export function writeFaqSchema(html: string): string {
  if (!html.includes("<!-- faq-schema -->")) throw new Error("Missing <!-- faq-schema --> marker.");
  const summaryCount = [...html.matchAll(/<summary\b/g)].length;
  const questions: (readonly [question: string, answer: string])[] = [];

  for (const [, block = ""] of html.matchAll(/<details\b[^>]*>([\s\S]*?)<\/details>/g)) {
    const [, summary = ""] = /<summary\b[^>]*>([\s\S]*?)<\/summary>/.exec(block) ?? [];
    const paragraphs = [...block.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].map(([, p = ""]) => p);
    const question = plainText(summary);

    const answer = paragraphs
      .flatMap((p, i) => {
        const text = plainText(
          i === paragraphs.length - 1 ? p.replace(/<a\b[^>]*>[\s\S]*?<\/a>\s*$/, "") : p,
        );

        return text ? [text] : [];
      })
      .join(" ");

    if (question && answer) questions.push([question, answer]);
  }

  if (questions.length === 0 || questions.length !== summaryCount)
    throw new Error(`Expected ${summaryCount} FAQ questions, parsed ${questions.length}.`);

  const schema = JSON.stringify(
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: questions.map(([name, text]) => ({
        "@type": "Question",
        name,
        acceptedAnswer: {
          "@type": "Answer",
          text,
        },
      })),
    },
    null,
    2,
  ).replaceAll("<", "\\u003c");

  return html.replace(
    "<!-- faq-schema -->",
    () => `<script type="application/ld+json">\n${schema}\n</script>`,
  );
}

/** Expands the shared document layout before Vite resolves its stylesheet and script. */
export function renderPage(
  file: string,
  downloads: Downloads | null,
  releases: readonly Release[] | null,
  summaries: ReleaseSummaries = RELEASE_SUMMARIES,
): string {
  const page = PAGES.find((page) => page.file === file);

  if (!page || page.address === "/") throw new Error(`No document page for ${file}`);
  const version = downloads?.installers.length ? downloads.version : null;

  const title =
    page.address === "/download" && version
      ? `Download Mr. Streamer ${version} for Mac, Windows and Linux`
      : page.title;

  const guide = GUIDES.find((guide) => page.address === `/docs/${guide.slug}`);

  let content = page.markdown
    ? renderDocument(
        markdownOf(page.markdown),
        page.markdown,
        guide ? '<a href="/docs">Guides</a>' : undefined,
        page.address === "/about" ? RELEASE_LINE : undefined,
      )
    : "";

  if (page.address === "/privacy") content = withAnalyticsSwitch(content);

  if (page.address === "/docs") content = guideIndex();

  if (page.address === "/faq")
    content = writePackages(readFileSync(join(root, "src/faq.html"), "utf8"));

  if (page.address === "/download")
    content = writePackages(readFileSync(join(root, "src/download.html"), "utf8"));

  if (page.address === "/releases") content = releaseHistory(releases, summaries);
  // The article names its kind for styles.css: "guide" for every guide, else its address.
  const kind = guide ? "guide" : page.address.slice(1);

  let html = expandPartials(readFileSync(join(root, "src/page.html"), "utf8"))
    .replaceAll("<!-- title -->", escapeHtml(title))
    .replaceAll("<!-- description -->", escapeHtml(page.description))
    .replaceAll("<!-- address -->", SITE + page.address)
    .replaceAll("<!-- kind -->", kind)
    .replaceAll(`href="${guide ? "/docs" : page.address}"`, `$& aria-current="page"`)
    .replace("<!-- content -->", () => content + (guide ? guideNav(guide.slug) : ""));

  if (page.address === "/download")
    html = html
      .replace("<title>", "<title data-download-title>")
      .replace('<meta property="og:title"', '<meta property="og:title" data-download-title');

  return html;
}
