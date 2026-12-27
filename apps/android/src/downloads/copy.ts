import { catalogue } from "@mrstreamer/mobile/language";

// Downloads' own messages. What iOS says in the same words is in packages/mobile/language/messages.
const english = {
  "This provider returned a playlist, not a downloadable file.":
    "This provider returned a playlist, not a downloadable file.",
  "This provider returned a document, not a video file.":
    "This provider returned a document, not a video file.",
  "The provider did not report the file size. This file cannot be checked for completion.":
    "The provider did not report the file size. This file cannot be checked for completion.",
  "The file could not be removed. Try removing it again.":
    "The file could not be removed. Try removing it again.",
  "File changed. Replace it to play.": "File changed. Replace it to play.",
  "File changed": "File changed",
  "Replace the copy of {name}?": "Replace the copy of {name}?",
  "Its file changed on this device. Replacing deletes it and downloads {episode} again in the same version.":
    "Its file changed on this device. Replacing deletes it and downloads {episode} again in the same version.",
  "Downloads go on in the background with a notification. After a force stop they wait until you open the app.":
    "Downloads go on in the background with a notification. After a force stop they wait until you open the app.",
  "Downloads run in the background. Notifications are off. After a force stop they wait until you open the app.":
    "Downloads run in the background. Notifications are off. After a force stop they wait until you open the app.",
  "Checking downloads…": "Checking downloads…",
  "Couldn't read downloads.": "Couldn't read downloads.",
  "Couldn't save that change.": "Couldn't save that change.",
  // How a download stands.
  Removing: "Removing",
  "Waiting while {source} plays": "Waiting while {source} plays",
  "Disk full. Free some space, then retry.": "Disk full. Free some space, then retry.",
  "The provider login changed or is unavailable.": "The provider login changed or is unavailable.",
  // What can be done, and why it couldn't.
  Resume: "Resume",
  "Couldn't play {name}": "Couldn't play {name}",
  "The copy on this device can't be read. Delete it and download it again.":
    "The copy on this device can't be read. Delete it and download it again.",
  // A series' bulk downloads.
  "Stops if you leave this series": "Stops if you leave this series",
  // Android only: a changed file is replaced from its own row, which asks first.
  "{count} saved files changed. Replace them in Downloads.": {
    one: "{count} saved file changed. Replace it in Downloads.",
    other: "{count} saved files changed. Replace them in Downloads.",
  },
  // Android's admission reports no reason for a failed episode.
  "{count} failed.": { one: "{count} failed.", other: "{count} failed." },
  // Offline Next at the end of a downloaded episode.
  "{episode} isn't on this device": "{episode} isn't on this device",
  "{episode} download is paused": "{episode} download is paused",
  "The next episode": "The next episode",
  "Download it to go on.": "Download it to go on.",
  "Replace it to go on.": "Replace it to go on.",
} as const;

const dutch = {
  "This provider returned a playlist, not a downloadable file.":
    "Deze provider gaf een afspeellijst terug, geen downloadbaar bestand.",
  "This provider returned a document, not a video file.":
    "Deze provider gaf een document terug, geen videobestand.",
  "The provider did not report the file size. This file cannot be checked for completion.":
    "De provider gaf geen bestandsgrootte door. Deze download kan niet op volledigheid worden gecontroleerd.",
  "The file could not be removed. Try removing it again.":
    "Het bestand kon niet worden verwijderd. Probeer het opnieuw.",
  "File changed. Replace it to play.": "Bestand veranderd. Vervang het om af te spelen.",
  "File changed": "Bestand veranderd",
  "Replace the copy of {name}?": "De kopie van {name} vervangen?",
  "Its file changed on this device. Replacing deletes it and downloads {episode} again in the same version.":
    "Het bestand is op dit apparaat veranderd. Vervangen verwijdert het en downloadt {episode} opnieuw in dezelfde versie.",
  "Downloads go on in the background with a notification. After a force stop they wait until you open the app.":
    "Downloads gaan op de achtergrond verder met een melding. Na gedwongen stoppen wachten ze tot je de app opent.",
  "Downloads run in the background. Notifications are off. After a force stop they wait until you open the app.":
    "Downloads gaan op de achtergrond verder. Meldingen staan uit. Na gedwongen stoppen wachten ze tot je de app opent.",
  "Checking downloads…": "Downloads controleren…",
  "Couldn't read downloads.": "Downloads konden niet worden gelezen.",
  "Couldn't save that change.": "Die wijziging kon niet worden opgeslagen.",
  Removing: "Wordt verwijderd",
  "Waiting while {source} plays": "Wacht terwijl {source} speelt",
  "Disk full. Free some space, then retry.": "Schijf vol. Maak ruimte vrij en probeer het opnieuw.",
  "The provider login changed or is unavailable.":
    "De login van de provider is gewijzigd of niet beschikbaar.",
  Resume: "Hervatten",
  "Couldn't play {name}": "{name} kon niet worden afgespeeld",
  "The copy on this device can't be read. Delete it and download it again.":
    "De kopie op dit apparaat kan niet worden gelezen. Verwijder hem en download hem opnieuw.",
  "Stops if you leave this series": "Stopt als je deze serie verlaat",
  "{count} saved files changed. Replace them in Downloads.": {
    one: "{count} bewaard bestand is veranderd. Vervang het in Downloads.",
    other: "{count} bewaarde bestanden zijn veranderd. Vervang ze in Downloads.",
  },
  "{count} failed.": { one: "{count} mislukt.", other: "{count} mislukt." },
  "{episode} isn't on this device": "{episode} staat niet op dit apparaat",
  "{episode} download is paused": "Download van {episode} is gepauzeerd",
  "The next episode": "De volgende aflevering",
  "Download it to go on.": "Download hem om verder te kijken.",
  "Replace it to go on.": "Vervang hem om verder te kijken.",
} as const;

export const t = catalogue(english, { "nl-NL": dutch });

/** Why a copy's file can't be removed now: it is playing, or a retired reader still holds it. */
export const refusalText = (reason: "playing" | "closing") =>
  t(
    reason === "playing"
      ? "Stop playing this copy first."
      : "The old copy is still closing. Try again.",
  );
