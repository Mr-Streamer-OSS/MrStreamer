// What stands in for artwork, and the width of the artwork asked for.

/** A stable hue for a name, used to tint tiles when there is no artwork. */
export function hueOf(text: string): number {
  let hash = 0;

  for (const char of text) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 360;

  return hash;
}

/** A TMDB picture's link at `width` pixels; any other link as it is. */
export function tmdbSized(url: string, width: number): string {
  return url.replace(/^(https?:\/\/image\.tmdb\.org\/t\/p\/)[^/]+\//, `$1w${width}/`);
}
