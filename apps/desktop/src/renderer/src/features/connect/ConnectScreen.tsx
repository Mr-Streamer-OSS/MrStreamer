import { useQueryClient } from "@tanstack/react-query";
import { ArrowDownToLine, CircleDot } from "lucide-react";
import { t } from "@mrstreamer/core/i18n";
import { isMac, useWindowFullScreen } from "../../app/platform.ts";
import { openView, resetForAccount } from "../../app/ui-store.ts";
import { Logo } from "../../components/Logo.tsx";
import { Button } from "../../components/ui/button.tsx";
import { useDownloads } from "../../lib/downloads.ts";
import { appError, describeError } from "../../lib/errors.ts";
import { ProfileMenu } from "../profiles/ProfileMenu.tsx";
import { WINDOW_BAR } from "../../../../shared/window-bar.ts";
import { player } from "../../player/player.ts";
import { useRecordings } from "../recordings/recordings.ts";
import { LoginForm } from "./LoginForm.tsx";
import { defined } from "@mrstreamer/core/defined";

/**
 * The first subscription's login, shown while none is saved. Every later one is added in
 * Settings, beside those there, and a subscription whose password or link the keychain lost is
 * asked for it again there too: Connect never stands in front of lists that can still show. While
 * a download is on this computer, Downloads at the top opens it, to play with no subscription;
 * Recordings beside it does the same for what was recorded. The profile avatar ends the bar, so
 * the viewer can switch before any subscription is saved.
 */
export function ConnectScreen() {
  const client = useQueryClient();
  const downloads = useDownloads();
  const recordings = useRecordings();

  const failed = [
    { name: t("Downloads"), list: downloads },
    { name: t("Recordings"), list: recordings },
  ].filter(({ list }) => list.isError);

  const controls = !useWindowFullScreen();

  return (
    <div className="relative flex h-full items-center-safe justify-center overflow-y-auto">
      <div
        className="drag absolute inset-x-0 top-0 flex items-center justify-end px-3"
        style={{
          height: WINDOW_BAR.height,
          ...defined({ paddingRight: controls && !isMac ? WINDOW_BAR.windowsInset : undefined }),
        }}
      >
        {!!downloads.data?.items.length && (
          <Button variant="ghost" size="sm" onClick={() => openView("downloads")}>
            <ArrowDownToLine />
            {t("Downloads")}
          </Button>
        )}
        {!!recordings.data?.length && (
          <Button variant="ghost" size="sm" onClick={() => openView("recordings")}>
            <CircleDot />
            {t("Recordings")}
          </Button>
        )}
        <ProfileMenu />
      </div>
      <div className="w-[26rem] pb-12" style={{ paddingTop: WINDOW_BAR.height + 16 }}>
        {failed.length > 0 && (
          <div role="alert" className="mb-6 flex items-center gap-3 text-sm">
            <div className="min-w-0 flex-1 wrap-anywhere text-destructive select-text">
              {failed.map(({ name, list }) => (
                <p key={name}>
                  {name} · {describeError(appError(list.error))}
                </p>
              ))}
              <p className="mt-1 text-muted-foreground">
                {t("If Retry fails, quit and reopen Mr. Streamer.")}
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={failed.some(({ list }) => list.isFetching)}
              onClick={() => {
                for (const { list } of failed) void list.refetch();
              }}
            >
              {t("Retry")}
            </Button>
          </div>
        )}
        <Logo className="mb-7 size-14" />
        <h1 className="mb-2 text-4xl font-semibold tracking-tight">
          {t("Connect your subscription")}
        </h1>
        <LoginForm
          submit={{ idle: t("Connect"), pending: t("Connecting…") }}
          intro={(mode) =>
            mode === "login"
              ? t("Your provider's server address and login.")
              : t("The M3U link from your provider.")
          }
          onAdded={async () => {
            player.reset();
            resetForAccount();
            await client.resetQueries();
          }}
        />
      </div>
    </div>
  );
}
