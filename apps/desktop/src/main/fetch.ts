// Main and the catalogue worker each import this first: threads have separate globals, and
// provider and TMDB clients capture fetch when created. Replaces Electron's bundled undici
// (GHSA-xjj6-f33q-929c); keep until removal is verified against Electron's runtime and
// rejected-response cleanup.
// undici's own agent speaks HTTP/2, over which a server sends at most 256 KB of an answer before it
// waits a round trip: long lists from a far server take several times longer. The worker, which
// would get it, has one for HTTP/1.1. Main keeps the agent Electron's Node put there first, for
// HTTP/1.1 too: it connects ahead when an answer is stopped, so a jump in a film starts sooner.
import { Agent, getGlobalDispatcher, install, setGlobalDispatcher } from "undici";

if (getGlobalDispatcher() instanceof Agent) setGlobalDispatcher(new Agent({ allowH2: false }));

install();
