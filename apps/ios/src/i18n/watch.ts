import { fullCatalogue } from "@mrstreamer/mobile/language";

/**
 * Watch (watch.tsx) and the now playing accessory over the tabs (accessory.tsx): the player's
 * controls and what they say to VoiceOver, its keyboard shortcuts, the Quality, Audio, Subtitles,
 * Speed and subtitle timing sheets, the next episode's countdown, and playback's own failures and
 * track names (playback.ts). Channel, title, programme, provider and release names, language
 * names (core writes those in the interface language), SubDL, AirPlay and the quality names stay
 * as they are.
 */
export const t = fullCatalogue(
  {
    // Keyboard shortcuts, as iOS lists them while ⌘ is held.
    "Play or Pause": "Play or Pause",
    // The controls.
    "Hide controls": "Hide controls",
    "Show controls": "Show controls",
    "Picture in Picture": "Picture in Picture",
    Connecting: "Connecting",
    "Play {programme} from start": "Play {programme} from start",
    "{position} of {length}": "{position} of {length}",
    Audio: "Audio",
    "Speed, {speed} times": "Speed, {speed} times",
    "Couldn't save progress": "Couldn't save progress",
    "Your latest position could not be saved.": "Your latest position could not be saved.",
    // Quality and Speed.
    Automatic: "Automatic",
    "Couldn't save media preference": "Couldn't save media preference",
    "Your previous choice is still saved. Try again.":
      "Your previous choice is still saved. Try again.",
    "Current speed not known yet.": "Current speed not known yet.",
    "Playing at {speed}.": "Playing at {speed}.",
    // Audio and Subtitles.
    "Not known yet. Try again in a moment.": "Not known yet. Try again in a moment.",
    "No choices on this channel.": "No choices on this channel.",
    "No subtitles in this file.": "No subtitles in this file.",
    "No choices in this file.": "No choices in this file.",
    "Can't show here: {tracks}.": "Can't show here: {tracks}.",
    "Can't show here: {tracks} and {more} more.": "Can't show here: {tracks} and {more} more.",
    forced: "forced",
    "Unknown language": "Unknown language",
    "Downloaded subtitles show in this player only. While one is on, Picture in Picture and AirPlay show no subtitles.":
      "Downloaded subtitles show in this player only. While one is on, Picture in Picture and AirPlay show no subtitles.",
    "Couldn't show subtitles": "Couldn't show subtitles",
    "This iPhone refused the change. Try again.": "This iPhone refused the change. Try again.",
    // Subtitles from SubDL, and their timing.
    "No subtitles found": "No subtitles found",
    "Frame rate {rate}": "Frame rate {rate}",
    "Subtitle fps → video fps": "Subtitle fps → video fps",
    "Couldn't change timing": "Couldn't change timing",
    "Add your SubDL API key in Settings > Subtitles.":
      "Add your SubDL API key in Settings > Subtitles.",
    "Check your SubDL API key in Settings > Subtitles.":
      "Check your SubDL API key in Settings > Subtitles.",
    "Can't use this subtitle": "Can't use this subtitle",
    "This iPhone didn't give it. Try again.": "This iPhone didn't give it. Try again.",
    "Couldn't keep this subtitle": "Couldn't keep this subtitle",
    "This iPhone refused to save it. Try again.": "This iPhone refused to save it. Try again.",
    // The countdown to the next episode.
    "Next episode, {place}": "Next episode, {place}",
    "Next episode, {place}, plays in {count} seconds.": {
      one: "Next episode, {place}, plays in {count} second.",
      other: "Next episode, {place}, plays in {count} seconds.",
    },
    "Play next": "Play next",
    "in {count} seconds": { one: "in {count} second", other: "in {count} seconds" },
    // The accessory.
    "Opens Watch": "Opens Watch",
    // Playback's own failures (playback.ts).
    "No picture or sound within {seconds} s.": "No picture or sound within {seconds} s.",
    "The stream stopped delivering data.": "The stream stopped delivering data.",
    "The previous stream is still closing. Try again.":
      "The previous stream is still closing. Try again.",
    "The player stopped. Try again.": "The player stopped. Try again.",
  },
  {
    "nl-NL": {
      "Play or Pause": "Afspelen of pauzeren",
      "Hide controls": "Bediening verbergen",
      "Show controls": "Bediening tonen",
      "Picture in Picture": "Beeld-in-beeld",
      Connecting: "Verbinden",
      "Play {programme} from start": "{programme} vanaf het begin afspelen",
      "{position} of {length}": "{position} van {length}",
      Audio: "Audio",
      "Speed, {speed} times": "Snelheid, {speed} keer",
      "Couldn't save progress": "Voortgang niet bewaard",
      "Your latest position could not be saved.": "Je laatste positie kon niet worden bewaard.",
      Automatic: "Automatisch",
      "Couldn't save media preference": "Mediavoorkeur niet bewaard",
      "Your previous choice is still saved. Try again.":
        "Je vorige keuze is nog bewaard. Probeer het opnieuw.",
      "Current speed not known yet.": "Huidige snelheid nog niet bekend.",
      "Playing at {speed}.": "Speelt af op {speed}.",
      "Not known yet. Try again in a moment.": "Nog niet bekend. Probeer het zo opnieuw.",
      "No choices on this channel.": "Geen keuzes op deze zender.",
      "No subtitles in this file.": "Geen ondertitels in dit bestand.",
      "No choices in this file.": "Geen keuzes in dit bestand.",
      "Can't show here: {tracks}.": "Kan hier niet tonen: {tracks}.",
      "Can't show here: {tracks} and {more} more.": "Kan hier niet tonen: {tracks} en nog {more}.",
      forced: "geforceerd",
      "Unknown language": "Onbekende taal",
      "Downloaded subtitles show in this player only. While one is on, Picture in Picture and AirPlay show no subtitles.":
        "Gedownloade ondertitels verschijnen alleen in deze speler. Zolang er een aan staat, tonen Beeld-in-beeld en AirPlay geen ondertitels.",
      "Couldn't show subtitles": "Ondertitels niet getoond",
      "This iPhone refused the change. Try again.":
        "Deze iPhone weigerde de wijziging. Probeer het opnieuw.",
      "No subtitles found": "Geen ondertitels gevonden",
      "Frame rate {rate}": "Beeldsnelheid {rate}",
      "Subtitle fps → video fps": "Fps ondertitels → fps video",
      "Couldn't change timing": "Timing niet gewijzigd",
      "Add your SubDL API key in Settings > Subtitles.":
        "Voeg je SubDL-API-sleutel toe in Instellingen > Ondertitels.",
      "Check your SubDL API key in Settings > Subtitles.":
        "Controleer je SubDL-API-sleutel in Instellingen > Ondertitels.",
      "Can't use this subtitle": "Deze ondertitel is niet bruikbaar",
      "This iPhone didn't give it. Try again.": "Deze iPhone gaf hem niet. Probeer het opnieuw.",
      "Couldn't keep this subtitle": "Deze ondertitel kon niet worden bewaard",
      "This iPhone refused to save it. Try again.":
        "Deze iPhone weigerde hem te bewaren. Probeer het opnieuw.",
      "Next episode, {place}": "Volgende aflevering, {place}",
      "Next episode, {place}, plays in {count} seconds.": {
        one: "Volgende aflevering, {place}, speelt over {count} seconde.",
        other: "Volgende aflevering, {place}, speelt over {count} seconden.",
      },
      "Play next": "Volgende afspelen",
      "in {count} seconds": { one: "over {count} seconde", other: "over {count} seconden" },
      "Opens Watch": "Opent de speler",
      "No picture or sound within {seconds} s.": "Geen beeld of geluid binnen {seconds} s.",
      "The stream stopped delivering data.": "De stream leverde geen gegevens meer.",
      "The previous stream is still closing. Try again.":
        "De vorige stream sluit nog. Probeer het opnieuw.",
      "The player stopped. Try again.": "De speler is gestopt. Probeer het opnieuw.",
    },
    "fr-FR": {
      "Play or Pause": "Lire ou mettre en pause",
      "Hide controls": "Masquer les commandes",
      "Show controls": "Afficher les commandes",
      "Picture in Picture": "Image dans l'image",
      Connecting: "Connexion",
      "Play {programme} from start": "Lire {programme} depuis le début",
      "{position} of {length}": "{position} sur {length}",
      Audio: "Audio",
      "Speed, {speed} times": "Vitesse, {speed} fois",
      "Couldn't save progress": "Progression non enregistrée",
      "Your latest position could not be saved.":
        "Impossible d'enregistrer votre dernière position.",
      Automatic: "Automatique",
      "Couldn't save media preference": "Préférence non enregistrée",
      "Your previous choice is still saved. Try again.":
        "Votre choix précédent reste enregistré. Réessayez.",
      "Current speed not known yet.": "Vitesse actuelle encore inconnue.",
      "Playing at {speed}.": "Lecture à {speed}.",
      "Not known yet. Try again in a moment.": "Pas encore connu. Réessayez dans un instant.",
      "No choices on this channel.": "Aucun choix sur cette chaîne.",
      "No subtitles in this file.": "Aucun sous-titre dans ce fichier.",
      "No choices in this file.": "Aucun choix dans ce fichier.",
      "Can't show here: {tracks}.": "Impossible d'afficher ici : {tracks}.",
      "Can't show here: {tracks} and {more} more.":
        "Impossible d'afficher ici : {tracks} et {more} autres.",
      forced: "forcés",
      "Unknown language": "Langue inconnue",
      "Downloaded subtitles show in this player only. While one is on, Picture in Picture and AirPlay show no subtitles.":
        "Les sous-titres téléchargés s'affichent dans ce lecteur uniquement. Tant qu'il y en a un, Image dans l'image et AirPlay n'affichent aucun sous-titre.",
      "Couldn't show subtitles": "Sous-titres non affichés",
      "This iPhone refused the change. Try again.": "Cet iPhone a refusé le changement. Réessayez.",
      "No subtitles found": "Aucun sous-titre trouvé",
      "Frame rate {rate}": "Fréquence d'images {rate}",
      "Subtitle fps → video fps": "fps des sous-titres → fps de la vidéo",
      "Couldn't change timing": "Synchronisation non modifiée",
      "Add your SubDL API key in Settings > Subtitles.":
        "Ajoutez votre clé API SubDL dans Réglages > Sous-titres.",
      "Check your SubDL API key in Settings > Subtitles.":
        "Vérifiez votre clé API SubDL dans Réglages > Sous-titres.",
      "Can't use this subtitle": "Sous-titre inutilisable",
      "This iPhone didn't give it. Try again.": "Cet iPhone ne l'a pas fournie. Réessayez.",
      "Couldn't keep this subtitle": "Impossible de garder ce sous-titre",
      "This iPhone refused to save it. Try again.":
        "Cet iPhone a refusé de l'enregistrer. Réessayez.",
      "Next episode, {place}": "Épisode suivant, {place}",
      "Next episode, {place}, plays in {count} seconds.": {
        one: "Épisode suivant, {place}, lecture dans {count} seconde.",
        other: "Épisode suivant, {place}, lecture dans {count} secondes.",
      },
      "Play next": "Lire la suite",
      "in {count} seconds": { one: "dans {count} seconde", other: "dans {count} secondes" },
      "Opens Watch": "Ouvre le lecteur",
      "No picture or sound within {seconds} s.": "Ni image ni son en {seconds} s.",
      "The stream stopped delivering data.": "Le flux n'envoie plus de données.",
      "The previous stream is still closing. Try again.":
        "Le flux précédent se ferme encore. Réessayez.",
      "The player stopped. Try again.": "Le lecteur s'est arrêté. Réessayez.",
    },
    "de-DE": {
      "Play or Pause": "Abspielen oder Pause",
      "Hide controls": "Steuerung ausblenden",
      "Show controls": "Steuerung einblenden",
      "Picture in Picture": "Bild-in-Bild",
      Connecting: "Verbindet",
      "Play {programme} from start": "{programme} von Anfang an abspielen",
      "{position} of {length}": "{position} von {length}",
      Audio: "Audio",
      "Speed, {speed} times": "Geschwindigkeit, {speed}-fach",
      "Couldn't save progress": "Fortschritt nicht gespeichert",
      "Your latest position could not be saved.":
        "Deine letzte Position konnte nicht gespeichert werden.",
      Automatic: "Automatisch",
      "Couldn't save media preference": "Medieneinstellung nicht gespeichert",
      "Your previous choice is still saved. Try again.":
        "Deine vorherige Wahl ist noch gespeichert. Versuch es erneut.",
      "Current speed not known yet.": "Aktuelle Geschwindigkeit noch unbekannt.",
      "Playing at {speed}.": "Läuft mit {speed}.",
      "Not known yet. Try again in a moment.": "Noch nicht bekannt. Versuch es gleich noch einmal.",
      "No choices on this channel.": "Keine Auswahl auf diesem Sender.",
      "No subtitles in this file.": "Keine Untertitel in dieser Datei.",
      "No choices in this file.": "Keine Auswahl in dieser Datei.",
      "Can't show here: {tracks}.": "Hier nicht anzeigbar: {tracks}.",
      "Can't show here: {tracks} and {more} more.":
        "Hier nicht anzeigbar: {tracks} und {more} weitere.",
      forced: "erzwungen",
      "Unknown language": "Unbekannte Sprache",
      "Downloaded subtitles show in this player only. While one is on, Picture in Picture and AirPlay show no subtitles.":
        "Heruntergeladene Untertitel erscheinen nur in diesem Player. Solange einer an ist, zeigen Bild-in-Bild und AirPlay keine Untertitel.",
      "Couldn't show subtitles": "Untertitel nicht angezeigt",
      "This iPhone refused the change. Try again.":
        "Dieses iPhone hat die Änderung abgelehnt. Versuch es erneut.",
      "No subtitles found": "Keine Untertitel gefunden",
      "Frame rate {rate}": "Bildrate {rate}",
      "Subtitle fps → video fps": "Untertitel-fps → Video-fps",
      "Couldn't change timing": "Timing nicht geändert",
      "Add your SubDL API key in Settings > Subtitles.":
        "Füge deinen SubDL-API-Schlüssel in Einstellungen > Untertitel hinzu.",
      "Check your SubDL API key in Settings > Subtitles.":
        "Prüfe deinen SubDL-API-Schlüssel in Einstellungen > Untertitel.",
      "Can't use this subtitle": "Untertitel nicht nutzbar",
      "This iPhone didn't give it. Try again.":
        "Dieses iPhone hat ihn nicht herausgegeben. Versuch es erneut.",
      "Couldn't keep this subtitle": "Untertitel nicht behalten",
      "This iPhone refused to save it. Try again.":
        "Dieses iPhone hat das Speichern abgelehnt. Versuch es erneut.",
      "Next episode, {place}": "Nächste Folge, {place}",
      "Next episode, {place}, plays in {count} seconds.": {
        one: "Nächste Folge, {place}, startet in {count} Sekunde.",
        other: "Nächste Folge, {place}, startet in {count} Sekunden.",
      },
      "Play next": "Nächste abspielen",
      "in {count} seconds": { one: "in {count} Sekunde", other: "in {count} Sekunden" },
      "Opens Watch": "Öffnet den Player",
      "No picture or sound within {seconds} s.": "Kein Bild oder Ton innerhalb von {seconds} s.",
      "The stream stopped delivering data.": "Der Stream liefert keine Daten mehr.",
      "The previous stream is still closing. Try again.":
        "Der vorherige Stream wird noch geschlossen. Versuch es erneut.",
      "The player stopped. Try again.": "Der Player wurde beendet. Versuch es erneut.",
    },
    "es-ES": {
      "Play or Pause": "Reproducir o pausar",
      "Hide controls": "Ocultar controles",
      "Show controls": "Mostrar controles",
      "Picture in Picture": "Imagen dentro de imagen",
      Connecting: "Conectando",
      "Play {programme} from start": "Ver {programme} desde el principio",
      "{position} of {length}": "{position} de {length}",
      Audio: "Audio",
      "Speed, {speed} times": "Velocidad, {speed} veces",
      "Couldn't save progress": "No se guardó el progreso",
      "Your latest position could not be saved.": "No se pudo guardar tu última posición.",
      Automatic: "Automática",
      "Couldn't save media preference": "No se guardó la preferencia",
      "Your previous choice is still saved. Try again.":
        "Tu elección anterior sigue guardada. Vuelve a intentarlo.",
      "Current speed not known yet.": "Aún no se conoce la velocidad actual.",
      "Playing at {speed}.": "Reproduciendo a {speed}.",
      "Not known yet. Try again in a moment.": "Aún no se sabe. Vuelve a intentarlo en un momento.",
      "No choices on this channel.": "No hay opciones en este canal.",
      "No subtitles in this file.": "No hay subtítulos en este archivo.",
      "No choices in this file.": "No hay opciones en este archivo.",
      "Can't show here: {tracks}.": "No se pueden mostrar aquí: {tracks}.",
      "Can't show here: {tracks} and {more} more.":
        "No se pueden mostrar aquí: {tracks} y {more} más.",
      forced: "forzados",
      "Unknown language": "Idioma desconocido",
      "Downloaded subtitles show in this player only. While one is on, Picture in Picture and AirPlay show no subtitles.":
        "Los subtítulos descargados solo se ven en este reproductor. Mientras haya uno activado, Imagen dentro de imagen y AirPlay no muestran subtítulos.",
      "Couldn't show subtitles": "No se mostraron los subtítulos",
      "This iPhone refused the change. Try again.":
        "Este iPhone rechazó el cambio. Vuelve a intentarlo.",
      "No subtitles found": "No se encontraron subtítulos",
      "Frame rate {rate}": "Fotogramas por segundo {rate}",
      "Subtitle fps → video fps": "fps de subtítulos → fps de vídeo",
      "Couldn't change timing": "No se cambió la sincronización",
      "Add your SubDL API key in Settings > Subtitles.":
        "Añade tu clave API de SubDL en Ajustes > Subtítulos.",
      "Check your SubDL API key in Settings > Subtitles.":
        "Revisa tu clave API de SubDL en Ajustes > Subtítulos.",
      "Can't use this subtitle": "No se puede usar este subtítulo",
      "This iPhone didn't give it. Try again.": "Este iPhone no la dio. Vuelve a intentarlo.",
      "Couldn't keep this subtitle": "No se pudo guardar este subtítulo",
      "This iPhone refused to save it. Try again.":
        "Este iPhone se negó a guardarlo. Vuelve a intentarlo.",
      "Next episode, {place}": "Siguiente episodio, {place}",
      "Next episode, {place}, plays in {count} seconds.": {
        one: "Siguiente episodio, {place}, empieza en {count} segundo.",
        other: "Siguiente episodio, {place}, empieza en {count} segundos.",
      },
      "Play next": "Ver siguiente",
      "in {count} seconds": { one: "en {count} segundo", other: "en {count} segundos" },
      "Opens Watch": "Abre el reproductor",
      "No picture or sound within {seconds} s.": "Sin imagen ni sonido en {seconds} s.",
      "The stream stopped delivering data.": "La emisión dejó de enviar datos.",
      "The previous stream is still closing. Try again.":
        "La emisión anterior aún se está cerrando. Vuelve a intentarlo.",
      "The player stopped. Try again.": "El reproductor se detuvo. Vuelve a intentarlo.",
    },
  },
);
