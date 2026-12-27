import type { AppError } from "@mrstreamer/contracts/errors";
import { fullCatalogue } from "@mrstreamer/mobile/language";

/**
 * The library: the Movies and Series tabs, their collections and Sort & filter, a title's
 * details, the Watchlist, Home and Search. Title, collection, genre, service, provider, channel
 * and programme names, TMDB's facts, track and file language names and quality names such as 4K
 * stay as given. `kind.movie` and `kind.series` name one title's kind ("Series" is also Search's
 * section of many).
 */
export const t = fullCatalogue(
  {
    "Nothing new or popular yet. All lists every movie.":
      "Nothing new or popular yet. All lists every movie.",
    "Nothing new or popular yet. All lists every series.":
      "Nothing new or popular yet. All lists every series.",
    "No movies in this collection.": "No movies in this collection.",
    "No series in this collection.": "No series in this collection.",
    Unknown: "Unknown",
    "Selected quality: {quality}. No matching files listed.":
      "Selected quality: {quality}. No matching files listed.",
    "Selected file language: {language}. No matching files listed.":
      "Selected file language: {language}. No matching files listed.",
    "Selected audio: {language}. No matching files listed.":
      "Selected audio: {language}. No matching files listed.",
    "Selected subtitles: {language}. No matching files listed.":
      "Selected subtitles: {language}. No matching files listed.",
    "Didn't play here": "Didn't play here",
    "An episode didn't play here": "An episode didn't play here",
    Automatic: "Automatic",
    "{count} seasons": { one: "{count} season", other: "{count} seasons" },
    "Version, {version}": "Version, {version}",
    "Version, as listed": "Version, as listed",
    "Chooses another version": "Chooses another version",
    "As listed": "As listed",
    "{version} didn't play on this iPhone.": "{version} didn't play on this iPhone.",
    "This version didn't play on this iPhone.": "This version didn't play on this iPhone.",
    "An episode of {version} didn't play on this iPhone.":
      "An episode of {version} didn't play on this iPhone.",
    "An episode of this version didn't play on this iPhone.":
      "An episode of this version didn't play on this iPhone.",
    "Try another version.": "Try another version.",
    "Created by {names}": "Created by {names}",
    "Ask TMDB again for this title": "Ask TMDB again for this title",
    "This build has no TMDB key. Add yours in Settings.":
      "This build has no TMDB key. Add yours in Settings.",
    "TMDB doesn't know this title.": "TMDB doesn't know this title.",
    "TMDB refused the key in Settings.": "TMDB refused the key in Settings.",
    "Asking TMDB again.": "Asking TMDB again.",
    "Provider details only.": "Provider details only.",
    "Saved TMDB facts from {date}.": "Saved TMDB facts from {date}.",
    "No episodes listed.": "No episodes listed.",
    "Couldn't mark {episode} watched": "Couldn't mark {episode} watched",
    "Couldn't mark {episode} unwatched": "Couldn't mark {episode} unwatched",
    "Couldn't undo {episode}": "Couldn't undo {episode}",
    "More like this": "More like this",
    "Couldn't read your watchlist.": "Couldn't read your watchlist.",
    "Your watchlist was saved by a newer version of Mr. Streamer.":
      "Your watchlist was saved by a newer version of Mr. Streamer.",
    "Your watchlist couldn't be read. Nothing was changed.":
      "Your watchlist couldn't be read. Nothing was changed.",
    "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.":
      "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.",
    "Your viewing history couldn't be read. Nothing was changed.":
      "Your viewing history couldn't be read. Nothing was changed.",
    "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.",
    "Couldn't read your saved state.": "Couldn't read your saved state.",
    "Your app state was saved by a newer version of Mr. Streamer.":
      "Your app state was saved by a newer version of Mr. Streamer.",
    "Nothing was changed. Try again.": "Nothing was changed. Try again.",
    "Update Mr. Streamer to open it. Nothing was changed.":
      "Update Mr. Streamer to open it. Nothing was changed.",
    "kind.movie": "Movie",
    "kind.series": "Series",
    "Couldn't remove {name}": "Couldn't remove {name}",
    "Pick a channel in Live, or a movie or series.":
      "Pick a channel in Live, or a movie or series.",
    "Playing on AirPlay": "Playing on AirPlay",
    "Picture in Picture": "Picture in Picture",
    Live: "Live",
    Programmes: "Programmes",
    "Movies, series and channels still loading.": "Movies, series and channels still loading.",
    "Movies and series still loading.": "Movies and series still loading.",
    "Channels still loading.": "Channels still loading.",
    "Movies, series and channels still loading, {settled} of {count} providers.":
      "Movies, series and channels still loading, {settled} of {count} providers.",
    "Movies and series still loading, {settled} of {count} providers.":
      "Movies and series still loading, {settled} of {count} providers.",
    "Channels still loading, {settled} of {count} providers.":
      "Channels still loading, {settled} of {count} providers.",
    "Movies, series and channels searched.": "Movies, series and channels searched.",
    "Movies and series searched.": "Movies and series searched.",
    "Channels searched.": "Channels searched.",
    "Some programmes not searched.": "Some programmes not searched.",
    "Movies, series and channels": "Movies, series and channels",
    "Back to Search": "Back to Search",
    "Shows details": "Shows details",
    'Nothing named "{query}".': 'Nothing named "{query}".',
    "Searched {channels}, {movies} and {series}.": "Searched {channels}, {movies} and {series}.",
    "{count} channels": { one: "{count} channel", other: "{count} channels" },
    "{count} movies": { one: "{count} movie", other: "{count} movies" },
    "{count} series": { one: "{count} series", other: "{count} series" },
  },
  {
    "nl-NL": {
      "Nothing new or popular yet. All lists every movie.":
        "Nog niets nieuws of populairs. Alles toont elke film.",
      "Nothing new or popular yet. All lists every series.":
        "Nog niets nieuws of populairs. Alles toont elke serie.",
      "No movies in this collection.": "Geen films in deze collectie.",
      "No series in this collection.": "Geen series in deze collectie.",
      Unknown: "Onbekend",
      "Selected quality: {quality}. No matching files listed.":
        "Gekozen kwaliteit: {quality}. Geen passende bestanden.",
      "Selected file language: {language}. No matching files listed.":
        "Gekozen bestandstaal: {language}. Geen passende bestanden.",
      "Selected audio: {language}. No matching files listed.":
        "Gekozen audio: {language}. Geen passende bestanden.",
      "Selected subtitles: {language}. No matching files listed.":
        "Gekozen ondertitels: {language}. Geen passende bestanden.",
      "Didn't play here": "Speelde hier niet af",
      "An episode didn't play here": "Een aflevering speelde hier niet af",
      Automatic: "Automatisch",
      "{count} seasons": { one: "{count} seizoen", other: "{count} seizoenen" },
      "Version, {version}": "Versie, {version}",
      "Version, as listed": "Versie, zoals aangeboden",
      "Chooses another version": "Kiest een andere versie",
      "As listed": "Zoals aangeboden",
      "{version} didn't play on this iPhone.": "{version} speelde niet af op deze iPhone.",
      "This version didn't play on this iPhone.": "Deze versie speelde niet af op deze iPhone.",
      "An episode of {version} didn't play on this iPhone.":
        "Een aflevering van {version} speelde niet af op deze iPhone.",
      "An episode of this version didn't play on this iPhone.":
        "Een aflevering van deze versie speelde niet af op deze iPhone.",
      "Try another version.": "Probeer een andere versie.",
      "Created by {names}": "Gemaakt door {names}",
      "Ask TMDB again for this title": "TMDB opnieuw vragen naar deze titel",
      "This build has no TMDB key. Add yours in Settings.":
        "Deze build heeft geen TMDB-sleutel. Voeg je eigen sleutel toe in Instellingen.",
      "TMDB doesn't know this title.": "TMDB kent deze titel niet.",
      "TMDB refused the key in Settings.": "TMDB weigerde de sleutel in Instellingen.",
      "Asking TMDB again.": "TMDB wordt opnieuw gevraagd.",
      "Provider details only.": "Alleen gegevens van de provider.",
      "Saved TMDB facts from {date}.": "Bewaarde TMDB-gegevens van {date}.",
      "No episodes listed.": "Geen afleveringen.",
      "Couldn't mark {episode} watched": "Kon {episode} niet als bekeken markeren",
      "Couldn't mark {episode} unwatched": "Kon {episode} niet als niet bekeken markeren",
      "Couldn't undo {episode}": "Kon {episode} niet ongedaan maken",
      "More like this": "Meer zoals dit",
      "Couldn't read your watchlist.": "Je kijklijst kon niet worden gelezen.",
      "Your watchlist was saved by a newer version of Mr. Streamer.":
        "Je kijklijst is bewaard door een nieuwere versie van Mr. Streamer.",
      "Your watchlist couldn't be read. Nothing was changed.":
        "Je kijklijst kon niet worden gelezen. Er is niets gewijzigd.",
      "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Je kijklijst is bewaard door een nieuwere versie van Mr. Streamer. Er is niets gewijzigd.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "Je kijkgeschiedenis kon niet worden gelezen. Er is niets gewijzigd.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Je kijkgeschiedenis is bewaard door een nieuwere versie van Mr. Streamer. Er is niets gewijzigd.",
      "Couldn't read your saved state.": "Je bewaarde status kon niet worden gelezen.",
      "Your app state was saved by a newer version of Mr. Streamer.":
        "Je appstatus is bewaard door een nieuwere versie van Mr. Streamer.",
      "Nothing was changed. Try again.": "Er is niets gewijzigd. Probeer het opnieuw.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Werk Mr. Streamer bij om dit te openen. Er is niets gewijzigd.",
      "kind.movie": "Film",
      "kind.series": "Serie",
      "Couldn't remove {name}": "{name} kon niet worden verwijderd",
      "Pick a channel in Live, or a movie or series.":
        "Kies een zender in Live, of een film of serie.",
      "Playing on AirPlay": "Speelt af via AirPlay",
      "Picture in Picture": "Beeld-in-beeld",
      Live: "Live",
      Programmes: "Programma's",
      "Movies, series and channels still loading.": "Films, series en zenders laden nog.",
      "Movies and series still loading.": "Films en series laden nog.",
      "Channels still loading.": "Zenders laden nog.",
      "Movies, series and channels still loading, {settled} of {count} providers.":
        "Films, series en zenders laden nog, {settled} van {count} providers.",
      "Movies and series still loading, {settled} of {count} providers.":
        "Films en series laden nog, {settled} van {count} providers.",
      "Channels still loading, {settled} of {count} providers.":
        "Zenders laden nog, {settled} van {count} providers.",
      "Movies, series and channels searched.": "Films, series en zenders doorzocht.",
      "Movies and series searched.": "Films en series doorzocht.",
      "Channels searched.": "Zenders doorzocht.",
      "Some programmes not searched.": "Sommige programma's niet doorzocht.",
      "Movies, series and channels": "Films, series en zenders",
      "Back to Search": "Terug naar Zoeken",
      "Shows details": "Toont details",
      'Nothing named "{query}".': "Niets heet “{query}”.",
      "Searched {channels}, {movies} and {series}.": "{channels}, {movies} en {series} doorzocht.",
      "{count} channels": { one: "{count} zender", other: "{count} zenders" },
      "{count} movies": { one: "{count} film", other: "{count} films" },
      "{count} series": { one: "{count} serie", other: "{count} series" },
    },
    "fr-FR": {
      "Nothing new or popular yet. All lists every movie.":
        "Rien de nouveau ni de populaire pour l'instant. Tout liste chaque film.",
      "Nothing new or popular yet. All lists every series.":
        "Rien de nouveau ni de populaire pour l'instant. Tout liste chaque série.",
      "No movies in this collection.": "Aucun film dans cette collection.",
      "No series in this collection.": "Aucune série dans cette collection.",
      Unknown: "Inconnue",
      "Selected quality: {quality}. No matching files listed.":
        "Qualité choisie : {quality}. Aucun fichier correspondant.",
      "Selected file language: {language}. No matching files listed.":
        "Langue de fichier choisie : {language}. Aucun fichier correspondant.",
      "Selected audio: {language}. No matching files listed.":
        "Audio choisi : {language}. Aucun fichier correspondant.",
      "Selected subtitles: {language}. No matching files listed.":
        "Sous-titres choisis : {language}. Aucun fichier correspondant.",
      "Didn't play here": "Lecture impossible ici",
      "An episode didn't play here": "Un épisode n'a pas pu être lu ici",
      Automatic: "Automatique",
      "{count} seasons": { one: "{count} saison", other: "{count} saisons" },
      "Version, {version}": "Version, {version}",
      "Version, as listed": "Version, telle que proposée",
      "Chooses another version": "Choisit une autre version",
      "As listed": "Telle que proposée",
      "{version} didn't play on this iPhone.": "Lecture de {version} impossible sur cet iPhone.",
      "This version didn't play on this iPhone.":
        "Cette version n'a pas pu être lue sur cet iPhone.",
      "An episode of {version} didn't play on this iPhone.":
        "Un épisode de {version} n'a pas pu être lu sur cet iPhone.",
      "An episode of this version didn't play on this iPhone.":
        "Un épisode de cette version n'a pas pu être lu sur cet iPhone.",
      "Try another version.": "Essayez une autre version.",
      "Created by {names}": "Créé par {names}",
      "Ask TMDB again for this title": "Redemander ce titre à TMDB",
      "This build has no TMDB key. Add yours in Settings.":
        "Cette version de l'app n'a pas de clé TMDB. Ajoutez la vôtre dans Réglages.",
      "TMDB doesn't know this title.": "TMDB ne connaît pas ce titre.",
      "TMDB refused the key in Settings.": "TMDB a refusé la clé des Réglages.",
      "Asking TMDB again.": "Nouvelle demande à TMDB.",
      "Provider details only.": "Infos du fournisseur uniquement.",
      "Saved TMDB facts from {date}.": "Infos TMDB enregistrées le {date}.",
      "No episodes listed.": "Aucun épisode.",
      "Couldn't mark {episode} watched": "Impossible de marquer {episode} comme vu",
      "Couldn't mark {episode} unwatched": "Impossible de marquer {episode} comme non vu",
      "Couldn't undo {episode}": "Impossible d'annuler pour {episode}",
      "More like this": "Dans le même genre",
      "Couldn't read your watchlist.": "Impossible de lire votre liste À voir.",
      "Your watchlist was saved by a newer version of Mr. Streamer.":
        "Votre liste À voir a été enregistrée par une version plus récente de Mr. Streamer.",
      "Your watchlist couldn't be read. Nothing was changed.":
        "Impossible de lire votre liste À voir. Rien n’a été modifié.",
      "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Votre liste À voir a été enregistrée par une version plus récente de Mr. Streamer. Rien n’a été modifié.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "Impossible de lire votre historique de visionnage. Rien n’a été modifié.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Votre historique de visionnage a été enregistré par une version plus récente de Mr. Streamer. Rien n’a été modifié.",
      "Couldn't read your saved state.": "Impossible de lire votre état enregistré.",
      "Your app state was saved by a newer version of Mr. Streamer.":
        "L’état de votre app a été enregistré par une version plus récente de Mr. Streamer.",
      "Nothing was changed. Try again.": "Rien n’a été modifié. Réessayez.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Mettez à jour Mr. Streamer pour l’ouvrir. Rien n’a été modifié.",
      "kind.movie": "Film",
      "kind.series": "Série",
      "Couldn't remove {name}": "Impossible de retirer {name}",
      "Pick a channel in Live, or a movie or series.":
        "Choisissez une chaîne dans Direct, ou un film ou une série.",
      "Playing on AirPlay": "Lecture sur AirPlay",
      "Picture in Picture": "Image dans l'image",
      Live: "Direct",
      Programmes: "Programmes",
      "Movies, series and channels still loading.":
        "Films, séries et chaînes en cours de chargement.",
      "Movies and series still loading.": "Films et séries en cours de chargement.",
      "Channels still loading.": "Chaînes en cours de chargement.",
      "Movies, series and channels still loading, {settled} of {count} providers.":
        "Films, séries et chaînes en cours de chargement, {settled} fournisseurs sur {count}.",
      "Movies and series still loading, {settled} of {count} providers.":
        "Films et séries en cours de chargement, {settled} fournisseurs sur {count}.",
      "Channels still loading, {settled} of {count} providers.":
        "Chaînes en cours de chargement, {settled} fournisseurs sur {count}.",
      "Movies, series and channels searched.": "Films, séries et chaînes parcourus.",
      "Movies and series searched.": "Films et séries parcourus.",
      "Channels searched.": "Chaînes parcourues.",
      "Some programmes not searched.": "Certains programmes n'ont pas été parcourus.",
      "Movies, series and channels": "Films, séries et chaînes",
      "Back to Search": "Retour à Rechercher",
      "Shows details": "Affiche les détails",
      'Nothing named "{query}".': "Rien ne s'appelle « {query} ».",
      "Searched {channels}, {movies} and {series}.": "{channels}, {movies} et {series} parcourus.",
      "{count} channels": { one: "{count} chaîne", other: "{count} chaînes" },
      "{count} movies": { one: "{count} film", other: "{count} films" },
      "{count} series": { one: "{count} série", other: "{count} séries" },
    },
    "de-DE": {
      "Nothing new or popular yet. All lists every movie.":
        "Noch nichts Neues oder Beliebtes. Alle zeigt jeden Film.",
      "Nothing new or popular yet. All lists every series.":
        "Noch nichts Neues oder Beliebtes. Alle zeigt jede Serie.",
      "No movies in this collection.": "Keine Filme in dieser Sammlung.",
      "No series in this collection.": "Keine Serien in dieser Sammlung.",
      Unknown: "Unbekannt",
      "Selected quality: {quality}. No matching files listed.":
        "Gewählte Qualität: {quality}. Keine passenden Dateien.",
      "Selected file language: {language}. No matching files listed.":
        "Gewählte Dateisprache: {language}. Keine passenden Dateien.",
      "Selected audio: {language}. No matching files listed.":
        "Gewähltes Audio: {language}. Keine passenden Dateien.",
      "Selected subtitles: {language}. No matching files listed.":
        "Gewählte Untertitel: {language}. Keine passenden Dateien.",
      "Didn't play here": "Lief hier nicht",
      "An episode didn't play here": "Eine Folge lief hier nicht",
      Automatic: "Automatisch",
      "{count} seasons": { one: "{count} Staffel", other: "{count} Staffeln" },
      "Version, {version}": "Version, {version}",
      "Version, as listed": "Version, wie angeboten",
      "Chooses another version": "Wählt eine andere Version",
      "As listed": "Wie angeboten",
      "{version} didn't play on this iPhone.": "{version} lief nicht auf diesem iPhone.",
      "This version didn't play on this iPhone.": "Diese Version lief nicht auf diesem iPhone.",
      "An episode of {version} didn't play on this iPhone.":
        "Eine Folge von {version} lief nicht auf diesem iPhone.",
      "An episode of this version didn't play on this iPhone.":
        "Eine Folge dieser Version lief nicht auf diesem iPhone.",
      "Try another version.": "Versuch eine andere Version.",
      "Created by {names}": "Erdacht von {names}",
      "Ask TMDB again for this title": "TMDB erneut nach diesem Titel fragen",
      "This build has no TMDB key. Add yours in Settings.":
        "Dieser Build hat keinen TMDB-Schlüssel. Füge deinen in den Einstellungen hinzu.",
      "TMDB doesn't know this title.": "TMDB kennt diesen Titel nicht.",
      "TMDB refused the key in Settings.":
        "TMDB hat den Schlüssel aus den Einstellungen abgelehnt.",
      "Asking TMDB again.": "TMDB wird erneut gefragt.",
      "Provider details only.": "Nur Angaben des Anbieters.",
      "Saved TMDB facts from {date}.": "Gespeicherte TMDB-Angaben vom {date}.",
      "No episodes listed.": "Keine Folgen aufgeführt.",
      "Couldn't mark {episode} watched": "{episode} konnte nicht als gesehen markiert werden",
      "Couldn't mark {episode} unwatched":
        "{episode} konnte nicht als nicht gesehen markiert werden",
      "Couldn't undo {episode}": "{episode} konnte nicht rückgängig gemacht werden",
      "More like this": "Ähnliche Titel",
      "Couldn't read your watchlist.": "Deine Merkliste konnte nicht gelesen werden.",
      "Your watchlist was saved by a newer version of Mr. Streamer.":
        "Deine Merkliste wurde von einer neueren Version von Mr. Streamer gespeichert.",
      "Your watchlist couldn't be read. Nothing was changed.":
        "Deine Merkliste konnte nicht gelesen werden. Es wurde nichts geändert.",
      "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Deine Merkliste wurde von einer neueren Version von Mr. Streamer gespeichert. Es wurde nichts geändert.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "Dein Wiedergabeverlauf konnte nicht gelesen werden. Es wurde nichts geändert.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Dein Wiedergabeverlauf wurde von einer neueren Version von Mr. Streamer gespeichert. Es wurde nichts geändert.",
      "Couldn't read your saved state.": "Dein gespeicherter Stand konnte nicht gelesen werden.",
      "Your app state was saved by a newer version of Mr. Streamer.":
        "Dein App-Stand wurde von einer neueren Version von Mr. Streamer gespeichert.",
      "Nothing was changed. Try again.": "Es wurde nichts geändert. Versuch es erneut.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Aktualisiere Mr. Streamer, um es zu öffnen. Es wurde nichts geändert.",
      "kind.movie": "Film",
      "kind.series": "Serie",
      "Couldn't remove {name}": "{name} konnte nicht entfernt werden",
      "Pick a channel in Live, or a movie or series.":
        "Wähle einen Sender in Live oder einen Film oder eine Serie.",
      "Playing on AirPlay": "Läuft über AirPlay",
      "Picture in Picture": "Bild-in-Bild",
      Live: "Live",
      Programmes: "Sendungen",
      "Movies, series and channels still loading.": "Filme, Serien und Sender laden noch.",
      "Movies and series still loading.": "Filme und Serien laden noch.",
      "Channels still loading.": "Sender laden noch.",
      "Movies, series and channels still loading, {settled} of {count} providers.":
        "Filme, Serien und Sender laden noch, {settled} von {count} Anbietern.",
      "Movies and series still loading, {settled} of {count} providers.":
        "Filme und Serien laden noch, {settled} von {count} Anbietern.",
      "Channels still loading, {settled} of {count} providers.":
        "Sender laden noch, {settled} von {count} Anbietern.",
      "Movies, series and channels searched.": "Filme, Serien und Sender durchsucht.",
      "Movies and series searched.": "Filme und Serien durchsucht.",
      "Channels searched.": "Sender durchsucht.",
      "Some programmes not searched.": "Einige Sendungen nicht durchsucht.",
      "Movies, series and channels": "Filme, Serien und Sender",
      "Back to Search": "Zurück zur Suche",
      "Shows details": "Zeigt Details",
      'Nothing named "{query}".': "Nichts heißt „{query}“.",
      "Searched {channels}, {movies} and {series}.":
        "{channels}, {movies} und {series} durchsucht.",
      "{count} channels": { one: "{count} Sender", other: "{count} Sender" },
      "{count} movies": { one: "{count} Film", other: "{count} Filme" },
      "{count} series": { one: "{count} Serie", other: "{count} Serien" },
    },
    "es-ES": {
      "Nothing new or popular yet. All lists every movie.":
        "Aún no hay nada nuevo ni popular. Todo muestra cada película.",
      "Nothing new or popular yet. All lists every series.":
        "Aún no hay nada nuevo ni popular. Todo muestra cada serie.",
      "No movies in this collection.": "No hay películas en esta colección.",
      "No series in this collection.": "No hay series en esta colección.",
      Unknown: "Desconocido",
      "Selected quality: {quality}. No matching files listed.":
        "Calidad elegida: {quality}. No hay archivos que coincidan.",
      "Selected file language: {language}. No matching files listed.":
        "Idioma de archivo elegido: {language}. No hay archivos que coincidan.",
      "Selected audio: {language}. No matching files listed.":
        "Audio elegido: {language}. No hay archivos que coincidan.",
      "Selected subtitles: {language}. No matching files listed.":
        "Subtítulos elegidos: {language}. No hay archivos que coincidan.",
      "Didn't play here": "No se reprodujo aquí",
      "An episode didn't play here": "Un episodio no se reprodujo aquí",
      Automatic: "Automática",
      "{count} seasons": { one: "{count} temporada", other: "{count} temporadas" },
      "Version, {version}": "Versión, {version}",
      "Version, as listed": "Versión, como se ofrece",
      "Chooses another version": "Elige otra versión",
      "As listed": "Como se ofrece",
      "{version} didn't play on this iPhone.": "{version} no se reprodujo en este iPhone.",
      "This version didn't play on this iPhone.": "Esta versión no se reprodujo en este iPhone.",
      "An episode of {version} didn't play on this iPhone.":
        "Un episodio de {version} no se reprodujo en este iPhone.",
      "An episode of this version didn't play on this iPhone.":
        "Un episodio de esta versión no se reprodujo en este iPhone.",
      "Try another version.": "Prueba otra versión.",
      "Created by {names}": "Creado por {names}",
      "Ask TMDB again for this title": "Volver a preguntar a TMDB por este título",
      "This build has no TMDB key. Add yours in Settings.":
        "Esta compilación no tiene clave de TMDB. Añade la tuya en Ajustes.",
      "TMDB doesn't know this title.": "TMDB no conoce este título.",
      "TMDB refused the key in Settings.": "TMDB rechazó la clave de Ajustes.",
      "Asking TMDB again.": "Preguntando de nuevo a TMDB.",
      "Provider details only.": "Solo datos del proveedor.",
      "Saved TMDB facts from {date}.": "Datos de TMDB guardados el {date}.",
      "No episodes listed.": "No hay episodios.",
      "Couldn't mark {episode} watched": "No se pudo marcar {episode} como visto",
      "Couldn't mark {episode} unwatched": "No se pudo marcar {episode} como no visto",
      "Couldn't undo {episode}": "No se pudo deshacer {episode}",
      "More like this": "Títulos similares",
      "Couldn't read your watchlist.": "No se pudo leer tu lista.",
      "Your watchlist was saved by a newer version of Mr. Streamer.":
        "Tu lista la guardó una versión más reciente de Mr. Streamer.",
      "Your watchlist couldn't be read. Nothing was changed.":
        "No se pudo leer tu lista. No se ha cambiado nada.",
      "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Tu lista la guardó una versión más reciente de Mr. Streamer. No se ha cambiado nada.",
      "Your viewing history couldn't be read. Nothing was changed.":
        "No se pudo leer tu historial de reproducción. No se ha cambiado nada.",
      "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.":
        "Tu historial de reproducción lo guardó una versión más reciente de Mr. Streamer. No se ha cambiado nada.",
      "Couldn't read your saved state.": "No se pudo leer tu estado guardado.",
      "Your app state was saved by a newer version of Mr. Streamer.":
        "El estado de tu app lo guardó una versión más reciente de Mr. Streamer.",
      "Nothing was changed. Try again.": "No se ha cambiado nada. Vuelve a intentarlo.",
      "Update Mr. Streamer to open it. Nothing was changed.":
        "Actualiza Mr. Streamer para abrirlo. No se ha cambiado nada.",
      "kind.movie": "Película",
      "kind.series": "Serie",
      "Couldn't remove {name}": "No se pudo quitar {name}",
      "Pick a channel in Live, or a movie or series.":
        "Elige un canal en En directo, o una película o serie.",
      "Playing on AirPlay": "Reproduciendo en AirPlay",
      "Picture in Picture": "Imagen dentro de imagen",
      Live: "En directo",
      Programmes: "Programas",
      "Movies, series and channels still loading.": "Aún se cargan películas, series y canales.",
      "Movies and series still loading.": "Aún se cargan películas y series.",
      "Channels still loading.": "Aún se cargan canales.",
      "Movies, series and channels still loading, {settled} of {count} providers.":
        "Aún se cargan películas, series y canales, {settled} de {count} proveedores.",
      "Movies and series still loading, {settled} of {count} providers.":
        "Aún se cargan películas y series, {settled} de {count} proveedores.",
      "Channels still loading, {settled} of {count} providers.":
        "Aún se cargan canales, {settled} de {count} proveedores.",
      "Movies, series and channels searched.": "Se buscó en películas, series y canales.",
      "Movies and series searched.": "Se buscó en películas y series.",
      "Channels searched.": "Se buscó en canales.",
      "Some programmes not searched.": "No se buscó en algunos programas.",
      "Movies, series and channels": "Películas, series y canales",
      "Back to Search": "Volver a Buscar",
      "Shows details": "Muestra los detalles",
      'Nothing named "{query}".': "Nada se llama «{query}».",
      "Searched {channels}, {movies} and {series}.": "Se buscó en {channels}, {movies} y {series}.",
      "{count} channels": { one: "{count} canal", other: "{count} canales" },
      "{count} movies": { one: "{count} película", other: "{count} películas" },
      "{count} series": { one: "{count} serie", other: "{count} series" },
    },
  },
);

const KEPT = [
  "Your watchlist couldn't be read. Nothing was changed.",
  "Your watchlist was saved by a newer version of Mr. Streamer. Nothing was changed.",
  "Your viewing history couldn't be read. Nothing was changed.",
  "Your viewing history was saved by a newer version of Mr. Streamer. Nothing was changed.",
] as const satisfies readonly Parameters<typeof t>[0][];

/** `error` with watchlist.ts's and viewing.ts's English storage failures translated into the interface language. */
export function inLanguage(error: AppError): AppError {
  if (error.kind !== "unexpected") return error;
  const kept = KEPT.find((each) => each === error.detail);

  return kept ? { ...error, detail: t(kept) } : error;
}
