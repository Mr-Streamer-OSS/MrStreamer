// Main and the catalogue worker each import this first: threads have separate globals, and
// provider and TMDB clients capture fetch when created. Replaces Electron's bundled undici
// (GHSA-xjj6-f33q-929c); keep until removal is verified against Electron's runtime and
// rejected-response cleanup.
// undici keeps an agent that is already global. Main has one: importing `node:http` makes Electron's
// Node set its own, for HTTP/1.1, before this runs. It connects ahead when an answer is stopped, so
// a jump in a film starts sooner. The worker sets its own.
import { install } from "undici";

install();
