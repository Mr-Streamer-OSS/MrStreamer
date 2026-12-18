import { catalogue } from "@mrstreamer/mobile/language";

const english = {
  "Add provider": "Add provider",
  "Server or M3U link": "Server or M3U link",
  Username: "Username",
  Password: "Password",
  Connecting: "Connecting",
  Connect: "Connect",
  Cancel: "Cancel",
  "Connect without encryption (http)": "Connect without encryption (http)",
  "This phone would not keep the login safe. Nothing was saved.":
    "This phone would not keep the login safe. Nothing was saved.",
  "This phone no longer has its login. Add the provider again to sign in.":
    "This phone no longer has its login. Add the provider again to sign in.",
  "Providers unavailable": "Providers unavailable",
  "Saved providers couldn't be read right now. Your logins and downloads weren't deleted.":
    "Saved providers couldn't be read right now. Your logins and downloads weren't deleted.",
  "Saved providers were written by a newer version of Mr. Streamer. Your logins and downloads weren't deleted.":
    "Saved providers were written by a newer version of Mr. Streamer. Your logins and downloads weren't deleted.",
  Retry: "Retry",
  Retrying: "Retrying",
};

const dutch = {
  "Add provider": "Provider toevoegen",
  "Server or M3U link": "Server of M3U-link",
  Username: "Gebruikersnaam",
  Password: "Wachtwoord",
  Connecting: "Verbinden…",
  Connect: "Verbinden",
  Cancel: "Annuleren",
  "Connect without encryption (http)": "Verbinden zonder versleuteling (http)",
  "This phone would not keep the login safe. Nothing was saved.":
    "Deze telefoon kon de login niet veilig bewaren. Er is niets bewaard.",
  "This phone no longer has its login. Add the provider again to sign in.":
    "Deze telefoon heeft de login niet meer. Voeg de provider opnieuw toe om in te loggen.",
  "Providers unavailable": "Providers niet beschikbaar",
  "Saved providers couldn't be read right now. Your logins and downloads weren't deleted.":
    "Opgeslagen providers konden nu niet worden gelezen. Je logins en downloads zijn niet verwijderd.",
  "Saved providers were written by a newer version of Mr. Streamer. Your logins and downloads weren't deleted.":
    "Opgeslagen providers zijn geschreven door een nieuwere versie van Mr. Streamer. Je logins en downloads zijn niet verwijderd.",
  Retry: "Opnieuw proberen",
  Retrying: "Opnieuw proberen…",
};

export const t = catalogue(english, { "nl-NL": dutch });

/** Localized message for a saved provider registry that couldn't be read or came from a newer app. */
export const describeRegistryFailure = (reason: "unreadable" | "newer"): string =>
  reason === "newer"
    ? t(
        "Saved providers were written by a newer version of Mr. Streamer. Your logins and downloads weren't deleted.",
      )
    : t("Saved providers couldn't be read right now. Your logins and downloads weren't deleted.");
