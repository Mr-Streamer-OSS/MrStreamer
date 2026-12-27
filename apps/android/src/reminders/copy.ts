import { catalogue } from "@mrstreamer/mobile/language";

// Paper A's reminders copy contract, English and Dutch. Android's own dialog and Settings pages
// follow the phone's language: Notifications is Meldingen, Alarms & reminders is Wekkers en
// herinneringen.
export const t = catalogue(
  {
    "Cancel reminder for {title}": "Cancel reminder for {title}",
    Allow: "Allow",
    "{title} reminder wasn't set: Android has notifications off for Mr. Streamer.":
      "{title} reminder wasn't set: Android has notifications off for Mr. Streamer.",
    "{title} reminder wasn't set: Android has Alarms & reminders off for Mr. Streamer.":
      "{title} reminder wasn't set: Android has Alarms & reminders off for Mr. Streamer.",
    "{title} reminder wasn't set: this phone doesn't let Mr. Streamer set exact alarms.":
      "{title} reminder wasn't set: this phone doesn't let Mr. Streamer set exact alarms.",
    "{title} has started, so no reminder was set.": "{title} has started, so no reminder was set.",
    "Android won't show these until you turn them on.":
      "Android won't show these until you turn them on.",
    "Alarms & reminders is off.": "Alarms & reminders is off.",
    "Android won't notify you of these until you allow it.":
      "Android won't notify you of these until you allow it.",
    "Android notifies you as each one starts. A reminder never records or plays.":
      "Android notifies you as each one starts. A reminder never records or plays.",
    "Couldn't read reminders. Try again.": "Couldn't read reminders. Try again.",
    "Couldn't update reminders. Try again.": "Couldn't update reminders. Try again.",
    "Some saved reminders couldn't be read.": "Some saved reminders couldn't be read.",
    "Try again": "Try again",
  },
  {
    "nl-NL": {
      "Cancel reminder for {title}": "Herinnering voor {title} annuleren",
      Allow: "Toestaan",
      "{title} reminder wasn't set: Android has notifications off for Mr. Streamer.":
        "Geen herinnering voor {title}: Android heeft meldingen voor Mr. Streamer uitgezet.",
      "{title} reminder wasn't set: Android has Alarms & reminders off for Mr. Streamer.":
        "Geen herinnering voor {title}: Android heeft Wekkers en herinneringen voor Mr. Streamer uitgezet.",
      "{title} reminder wasn't set: this phone doesn't let Mr. Streamer set exact alarms.":
        "Geen herinnering voor {title}: deze telefoon laat Mr. Streamer geen exacte wekkers zetten.",
      "{title} has started, so no reminder was set.":
        "{title} is al begonnen, dus er is geen herinnering ingesteld.",
      "Android won't show these until you turn them on.":
        "Android toont deze pas als je meldingen aanzet.",
      "Alarms & reminders is off.": "Wekkers en herinneringen staat uit.",
      "Android won't notify you of these until you allow it.":
        "Android meldt deze pas als je het toestaat.",
      "Android notifies you as each one starts. A reminder never records or plays.":
        "Android meldt elk programma als het begint. Een herinnering neemt nooit op en speelt nooit af.",
      "Couldn't read reminders. Try again.": "Herinneringen lezen mislukt. Probeer het opnieuw.",
      "Couldn't update reminders. Try again.":
        "Herinneringen bijwerken mislukt. Probeer het opnieuw.",
      "Some saved reminders couldn't be read.":
        "Sommige opgeslagen herinneringen konden niet worden gelezen.",
      "Try again": "Probeer opnieuw",
    },
  },
);
