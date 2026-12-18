import { QueryClient } from "@tanstack/react-query";

// Renderer requests go to the local main process. It knows which operations need a provider.
// Chromium's network status must never queue a Stop or block loading a viewer's saved data.
export function desktopQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        networkMode: "always",
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
      mutations: { networkMode: "always" },
    },
  });
}
