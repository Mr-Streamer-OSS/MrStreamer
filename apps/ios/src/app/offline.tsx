import { useRoster } from "../account.ts";
import { DownloadsScreen } from "../downloads-screen.tsx";

/**
 * Downloads with no provider saved or while the provider registry couldn't be read, pushed from
 * Connect: the copies still play from the phone. The same list as Home's Downloads, outside the
 * tabs, which need a provider.
 */
export default function OfflineDownloads() {
  const roster = useRoster();

  return <DownloadsScreen providerKnown={roster.kind === "ready"} />;
}
