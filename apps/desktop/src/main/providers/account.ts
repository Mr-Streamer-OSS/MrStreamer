// The two kinds of subscription: an Xtream Codes login, or a playlist link without one.
// `parseLogin` (@mrstreamer/core/xtream) tells them apart from what the user typed.
import type { PlaylistMapping } from "@mrstreamer/contracts/playlist";
import type { Provider, ProviderOptions } from "@mrstreamer/core/provider";
import { xtreamProvider, type ParsedLogin } from "@mrstreamer/core/xtream";
import { playlistProvider } from "./m3u.ts";

export type ProviderAccount = ParsedLogin["account"] & { readonly mapping?: PlaylistMapping };

export function providerFor(account: ProviderAccount, options: ProviderOptions): Provider {
  return account.kind === "xtream"
    ? xtreamProvider(account, options)
    : playlistProvider(account, options);
}
