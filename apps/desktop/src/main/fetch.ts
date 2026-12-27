// Main and the catalogue worker each import this first: threads have separate globals, and
// provider and TMDB clients capture fetch when created. Replaces Electron's bundled undici
// (GHSA-xjj6-f33q-929c); keep until removal is verified against Electron's runtime and
// rejected-response cleanup.
import { install } from "undici";

install();
