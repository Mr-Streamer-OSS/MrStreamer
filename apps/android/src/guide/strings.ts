import { catalogue } from "@mrstreamer/mobile/language";

// Only the guide's own wording lives here; what iOS or core says in the same words comes from them.
const english = {
  "Couldn't load programme": "Couldn't load programme",
  "The link went somewhere this phone won't follow":
    "The link went somewhere this phone won't follow",
  "There isn't enough space on this phone": "There isn't enough space on this phone",
  "The guide couldn't be read on this phone": "The guide couldn't be read on this phone",
  "{count} guides is the most this phone reads": {
    one: "{count} guide is the most this phone reads",
    other: "{count} guides is the most this phone reads",
  },
  "Its programmes go from the guide and its link from this phone. Channels mapped to its ids keep their mapping.":
    "Its programmes go from the guide and its link from this phone. Channels mapped to its ids keep their mapping.",
  "Channels use their provider's guide first, then these in order. Links stay sealed on this phone.":
    "Channels use their provider's guide first, then these in order. Links stay sealed on this phone.",
  "No longer listed": "No longer listed",
  "Its provider's guide": "Its provider's guide",
} as const;

const dutch = {
  "Couldn't load programme": "Programma kon niet worden geladen",
  "The link went somewhere this phone won't follow":
    "De link leidde naar een adres dat deze telefoon niet volgt",
  "There isn't enough space on this phone": "Er is niet genoeg ruimte op deze telefoon",
  "The guide couldn't be read on this phone": "De gids kon op deze telefoon niet worden gelezen",
  "{count} guides is the most this phone reads": {
    one: "Deze telefoon leest hoogstens {count} gids",
    other: "Deze telefoon leest hoogstens {count} gidsen",
  },
  "Its programmes go from the guide and its link from this phone. Channels mapped to its ids keep their mapping.":
    "De programma's verdwijnen uit de gids en de link van deze telefoon. Zenders die aan de id's zijn toegewezen, houden hun toewijzing.",
  "Channels use their provider's guide first, then these in order. Links stay sealed on this phone.":
    "Zenders gebruiken eerst de gids van hun provider, daarna deze op volgorde. Links blijven verzegeld op deze telefoon.",
  "No longer listed": "Niet meer in de lijst",
  "Its provider's guide": "Gids van de provider",
} as const;

export const t = catalogue(english, { "nl-NL": dutch });
