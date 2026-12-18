import { catalogue } from "@mrstreamer/mobile/language";

const english = {
  "Your provider refused this playlist link. Check it, or get a new one from your provider.":
    "Your provider refused this playlist link. Check it, or get a new one from your provider.",
  "The address answered, but not with a playlist.":
    "The address answered, but not with a playlist.",
  "This playlist is larger than 64 MB, more than the phone reads.":
    "This playlist is larger than 64 MB, more than the phone reads.",
  "This playlist has more than 100,000 entries, more than the phone reads.":
    "This playlist has more than 100,000 entries, more than the phone reads.",
  "This address isn't a playlist. A server address needs a username and password.":
    "This address isn't a playlist. A server address needs a username and password.",
} as const;

const dutch = {
  "Your provider refused this playlist link. Check it, or get a new one from your provider.":
    "Je provider heeft deze afspeellijstlink geweigerd. Controleer de link of vraag je provider om een nieuwe.",
  "The address answered, but not with a playlist.":
    "Het adres reageerde, maar niet met een afspeellijst.",
  "This playlist is larger than 64 MB, more than the phone reads.":
    "Deze afspeellijst is groter dan 64 MB, meer dan de telefoon kan lezen.",
  "This playlist has more than 100,000 entries, more than the phone reads.":
    "Deze afspeellijst bevat meer dan 100.000 items, meer dan de telefoon kan lezen.",
  "This address isn't a playlist. A server address needs a username and password.":
    "Dit adres is geen afspeellijst. Een serveradres heeft een gebruikersnaam en wachtwoord nodig.",
} as const;

type PlaylistCopyKey = keyof typeof english;

export const t = catalogue(english, { "nl-NL": dutch });

const keys = new Map<string, PlaylistCopyKey>(
  (Object.keys(english) as PlaylistCopyKey[]).flatMap((key) => [
    [english[key], key],
    [dutch[key], key],
  ]),
);

/** Recognizes a localized playlist failure from either Android language so formatting can re-localize it. */
export const playlistCopyKey = (text: string): PlaylistCopyKey | null => keys.get(text) ?? null;
