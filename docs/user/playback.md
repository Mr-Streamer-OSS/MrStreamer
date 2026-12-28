# What plays

Most channels and files play directly. Mr. Streamer converts only what the player can't handle, on your computer, while you watch.

- **Plays directly.** Channels in H.264 with AAC or MP3 sound, MPEG-TS or HLS, and MP3 and AAC radio. Files in H.264 with AAC, Opus or FLAC sound. HEVC on macOS, 10-bit and 4K too. From 0.0.25 files in VP9 or AV1 where your computer has a hardware decoder for them.
- **Converted.** Dolby Digital, DTS, MP2 and other sound to stereo AAC. MPEG-2, Xvid, VP8, and HEVC, VP9 and AV1 without a decoder, to H.264. A converted channel starts about a second later.
- **On a TV.** AirPlay on macOS, Google Cast on Windows. Linux plays on the computer only. Keep the computer on while the TV plays.
- **Left out.** Playlist entries it can't play at all: DASH (`.mpd`) and addresses that don't start with `http` or `https`, such as `rtmp`.

## Live channels

_MPEG-TS, HLS and radio. Most play directly._

Mr. Streamer plays live channels your provider delivers as MPEG-TS, the format most Xtream Codes providers use, and radio channels that send plain MP3 or AAC audio.

An M3U playlist lists most channels as HLS, addresses ending in `.m3u8`. Those play as they arrive, without converting: H.264 video with AAC or MP3 sound everywhere, and HEVC on macOS. Where a stream offers several sound tracks, subtitles or closed captions, **Sound** and **CC** list them as on any channel, and another sound track plays without the channel starting again. Mr. Streamer leaves out playlist entries it can't play at all: DASH (`.mpd`) and addresses that don't start with `http` or `https`, such as `rtmp`.

Most channels play directly. For the rest, Mr. Streamer converts only what the player can't handle, on your computer, while you watch:

| The channel sends                                                                        | What happens                                                                                                |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| H.264 video with AAC or MP3 sound                                                        | Plays directly                                                                                              |
| Sound in MP2, AC-3 (Dolby Digital) or E-AC-3                                             | The sound is converted to stereo AAC; the picture stays as it is                                            |
| HEVC (H.265) video on macOS                                                              | Plays directly, including 10-bit and 4K                                                                     |
| HEVC video on Windows or Linux without a hardware decoder                                | The picture is converted to H.264; 4K is reduced to 1080p                                                   |
| MPEG-2 video                                                                             | The picture is converted to H.264 and deinterlaced                                                          |
| H.264 MPEG-TS channels whose early sequence header allows field pictures (0.0.24 onward) | In the app window, the picture is converted and interlaced frames are deinterlaced at the source frame rate |
| A picture the player can't decode because the broadcast is damaged                       | Mr. Streamer retries once with the picture re-encoded, which hides the damage                               |
| Several sound tracks                                                                     | The one in the language you picked last plays, else the channel's first                                     |
| DVB subtitles                                                                            | Drawn over the picture                                                                                      |
| Teletext subtitles and closed captions                                                   | Shown under the picture                                                                                     |

H.264 field detection reads up to 1 MiB of video payload, within the first 2 MiB or 2.5 seconds of stream inspection. If no complete sequence header arrives, the app keeps its existing conversion decisions. A frame-only sequence avoids picture conversion; sound that needs converting still converts. Field-capable sequences can include progressive pictures, which are also re-encoded. The qualified sample preserves 25 frames per second; 50 fields per second output is not qualified.

Converted channels take a moment longer to start, about a second, and use more of your computer's processor, especially when the picture is converted.

## Multiview

_From 0.0.24. Independent local live pictures, one pane with sound._

[Multiview](live-tv.md#multiview) opens from a live channel's **More** menu when its subscription explicitly allows several streams. Selecting a pane gives it sound and the existing transport and subtitle controls. Pausing or rewinding that pane leaves its peers playing. **Single view** keeps its picture and retained position while closing the others; each pane can also close independently. Explicit mute stays muted when selection changes.

Actual provider connections, including recordings, determine whether another channel can open. A refused pane leaves the existing pictures alone. Saved layouts restore channel choices, not paused positions. Multiview plays on this computer only. Four simultaneous pictures depend on the computer's decoding capacity; native four-pane resource qualification is still pending.

Paused pictures remain visible when returning to **Single view**. Background retained timelines refresh independently, and failed reads keep their last observed bounds.

## Movies and episodes

_MKV, MP4 and a few AVI. One starts about a second after you choose it._

Providers keep movies and episodes as files, mostly MKV and MP4 and a few AVI. Mr. Streamer reads which picture, sound and subtitle tracks a file holds when you open it, then plays it from where you ask with the tracks you pick. As with channels, only what the player can't handle is converted:

| The file carries                                         | What happens                                                                       |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| H.264 video with AAC, Opus or FLAC sound                 | Plays as it is                                                                     |
| Dolby Digital (AC-3 or E-AC-3), DTS, TrueHD or MP3 sound | Converted to stereo AAC, unless your system plays it as it is                      |
| HEVC (H.265) video                                       | Plays as it is on macOS; converted to H.264 where there's no HEVC decoder          |
| VP9 or AV1 video, 10-bit too                             | From 0.0.25 plays as it is with a hardware decoder for it; else converted to H.264 |
| VP8 video                                                | Converted to H.264                                                                 |
| MPEG-4 Part 2 (Xvid) or MPEG-2 video                     | Converted to H.264                                                                 |
| SubRip, ASS or MP4 text subtitles                        | Shown under the picture                                                            |
| Subtitles stored as pictures (Blu-ray, DVD, DVB)         | Drawn over the picture                                                             |
| Teletext subtitles and closed captions                   | Shown under the picture, like text subtitles                                       |

VP8 is supported in WebM and MKV files; VP9 and AV1 also in MP4. VP9 and AV1 play as they are up to 1080p at 60 frames a second and up to 4K at 30, in 4:2:0 at 8 or 10 bits, when the computer decodes that kind in hardware. All others are converted, as before 0.0.25, and so is every one for a TV. Converted video uses 8-bit SDR output; HDR preservation is not supported.

A movie starts about a second after you choose it. Skipping into what's already loaded is instant, or takes up to about a second in a VP9 or AV1 film that plays as it is; skipping further away starts it again from there, which takes about a second too. With subtitles on, the picture starts as soon as without them, and the subtitles already on screen at that moment follow as soon as Mr. Streamer has read them. While Mr. Streamer is still reading and no line shows, "Subtitles loading" shows at the top right and **CC** says "Loading" beside the track. Text that shows is never called loading, also while an earlier line is still being looked for or right after you move the timing.

From 0.0.24 the time before the scrubber is a button: click it, or reach it with Tab and press Enter, and type a time such as `1:02:13`, `24:51` or `45` for seconds. Enter goes there, as far as the title reaches, or a recording so far; Escape puts the time back. A time it can't read stays in the field, marked, with an example.

From 0.0.24 Left and Right and the skip buttons move by the **Seek step** in **Settings > Playback**: 5, 10, 15, 30 or 60 seconds, 10 unless you change it. The buttons say how far, and Live TV's rewind uses the same step. Title media keys use this step when the system supplies no offset.

From 0.0.24 **Sleep timer**, the moon after **Speed**, pauses a movie, episode, downloaded copy or recording after 1, 15, 30, 45, 60 or 90 minutes, or at the end of this episode or title, where the next episode then doesn't start. While it is set the button is on and shows the time it pauses at, or **End**. It carries on through the next episode, another title and a pause, and ends once it pauses, when you choose **Off**, or when you leave local playback, Live TV starts or you switch profile. Back from a receiver view leaves playback and its timer running; closing that playback or choosing **Off** ends the timer. A receiver stop that returns the title paused to this computer keeps the timer. When a TV plays the title, the TV pauses. If pausing fails, the player says so; try pausing again. It pauses playback only: downloads and recordings carry on.

## Picture and sound

_From 0.0.24. Sound delay, leveling and the picture's shape, on this computer._

**Picture and sound** sets how everything playing on this computer sounds and fits the window: channels, movies, episodes, recordings and downloads alike. Movies and episodes have its button in the player's bar, which stays highlighted while anything differs from the stream; for Live TV, open **More > Picture and sound**, which says **Adjusted** then. A change plays at once and is kept for your viewing profile on this computer. Previews and multiview panes keep their own picture fit.

- **Sound delay** shifts sound in 50 ms steps: up to 2 seconds after the picture on every local route, and from 0.0.25 up to 1 second earlier than the picture on direct and converted MPEG-TS live channels, streamed movies and episodes, downloads and completed recordings. Direct and converted HLS streams, previews, recordings still in progress, catch-up archive, radio and multiview panes stay delay-only: the menu shows 0 ms while playing them, explains the limit, and keeps any saved earlier setting for supported playback. Toggling earlier sound on or off briefly restarts a live channel that has no rewind buffer. In 0.0.24, sound delay only holds sound back.
- **Leveling** raises quiet passages and lowers loud ones while keeping your device's output channels. It can add a small sound delay.
- **Aspect** shows the whole picture at 16:9, 4:3 or 21:9 instead of the shape the stream gives, **Auto**.
- **Crop** cuts the picture to 16:9, 4:3 or 21:9 around its centre, as for black bars inside the picture.
- **Zoom** enlarges the picture in 25 % steps up to 300 %; what leaves the window is cut.
- **Reset** returns all of them to the stream's own.

Up and Down move between the rows, Left and Right move within each row, and End reaches Reset while a change is active and no Retry follows it. If a change can't be saved, the menu says so and plays what was saved before; **Retry** saves it again. While a TV plays, the menu says the TV plays the stream as sent: these settings apply on this computer only.

## Recordings

_From 0.0.23. The channel's stream as sent, nothing converted._

From 0.0.23, Mr. Streamer can [record live channels](live-tv.md#recordings). A recording keeps the channel's MPEG-TS stream as your provider sends it, with every picture, sound, subtitle and teletext track, and converts nothing while recording. It plays as a download does, converting only what Mr. Streamer can't play as it is. Recordings play on this computer only, not on a TV.

From 0.0.24, a channel that plays here and its recording share one connection to the provider (see [Record now](live-tv.md#record-now)), when the provider sends it as MPEG-TS, or as HLS with plain MPEG-TS segments; an HLS channel offered in several qualities keeps one quality while they share, and picks again after. While it plays above 1080 lines, or in a quality with subtitles sent separately, its recording needs a connection of its own; HLS that can't be recorded at all is listed below. When Watch or a recording reads an MPEG-TS channel more slowly than it arrives, what it hasn't read yet waits in a temporary folder in Mr. Streamer's data folder: up to 2 GiB for all channels together, never leaving less than 5 GB free on that disk. Watch also keeps up to the last 30 minutes of a channel playing here in that folder, so you can pause and rewind it: see [Live rewind](live-tv.md#live-rewind). The folder is emptied when the stream stops and when Mr. Streamer starts.

An HLS channel can be recorded when its stream is plain MPEG-TS: its highest quality up to 1080p, or, while it plays here and shares its connection, the quality playing, one segment after another. Subtitles an HLS channel sends separately aren't recorded. Encrypted streams, fragmented MP4, byte-range and low-latency playlists, sound sent as a separate stream, and streams without an MPEG-TS programme table can't be. Record then says "This channel's stream can't be recorded." before anything is kept. After a gap, a recording of a live HLS channel goes on up to three segments before live, as playback starts, so after a shorter gap its first seconds can repeat what was recorded just before.

<a id="online-subtitles-from-009"></a>

## Online subtitles

_SubDL or OpenSubtitles with your own key. Off until you set it up._

Online search starts off. In Settings > Subtitles > Online search, set up SubDL with your own API key, or OpenSubtitles with your API key, username and password, or both. Choose saved languages and enable search. Saving these settings makes no service request.

For a movie or episode playing on this computer, open **CC** and choose **Search subtitles**. Opening CC alone does not search. You can pick another search language in the panel, and **Settings** there opens the online subtitle settings. File tracks stay above the results, which show the release, service, language, hearing-impaired flag and download count when provided. If one service fails, the other service's results remain usable. Choose a result to download it and show it while the picture continues. Subtitles are read as UTF-8; Arabic subtitles saved in the older Windows-1256 encoding also work. The panel stays open to try another result. **Escape** or CC closes it; closing while a request runs cancels that request.

A search sends the known TMDB identity, or the title and year when no identity is known, with episode coordinates and languages. Text searches can return another release or cut, so check it against the picture. Provider logins, playable addresses and file request headers are never sent. OpenSubtitles logs in when you download, and that download may consume its allowance. The panel shows only an allowance reported by the service, without assuming a daily limit.

Downloaded SRT and WebVTT text is kept on this computer for the exact movie or episode version. The last selected result shows again for the same viewing profile when you reopen that file, whatever your subtitle language setting is. The selected result, Off and visibility belong to each profile; timing corrections for that exact file and result are shared by every profile. If you last chose **Off** or one of the file's own tracks there, it stays listed under **Saved for this version** with its timing and does not show until you choose it again. While a file has a saved result, choosing **Off** or one of its own tracks turns the downloaded result off for that file only and leaves your subtitle language for other titles as it was. Which of the file's own tracks you picked is not kept. The next time the file opens, its own tracks follow your subtitle language as on any title. Up to eight recent downloaded results per exact file keep their own timing, so switching back to one makes no new download. **Forget downloaded subtitles** removes all saved results, choices and timing for that file for every profile. When removing its subscription, tick **Also delete…** to remove them too. Otherwise they remain on this computer. Replacing the listed file or a replacement observed during playback prevents an old correction from carrying over. When the provider puts another file behind a title while it plays, its downloaded subtitle leaves the picture and the panel at once, the file's own tracks stay, and online search for it returns when you open the title again.

Under **Timing** in the same panel, downloaded text has 0.1-second and 1-second steps and a typed offset up to ten minutes either way. **Drift and frame rate** opens a drift ratio and all six frame-rate conversions between 23.976, 24 and 25 fps. The labels run from subtitle FPS to video FPS. A conversion keeps its exact ratio; the field shows it to five decimals. **Reset** restores zero offset and normal drift for the selected result. **Try the next result**, beside the results, switches to the next one already fetched. **G** and **H** shift 0.1 seconds; **Shift+G** and **Shift+H** shift one second. Each selected result remembers its own correction. File-track timing retains its 30-second limit; picture subtitles have no timing control.

Downloaded subtitles and their timing play on this computer only. A receiver keeps the file's supported subtitle tracks. Returning to this computer restores its saved download, unless you had turned it off for that file on this computer.

## Playing on a TV

_AirPlay on macOS, Google Cast on Windows. The controls in Mr. Streamer work the TV._

Mr. Streamer sends what you watch to a TV on your network: with AirPlay on macOS, and with Google Cast on Windows. The Linux builds play on the computer only. The TV fetches the stream from your computer, so the computer has to stay on and on the same network for as long as the TV plays. Mr. Streamer keeps it awake meanwhile.

For Live TV, open **More > Play on**. Movies and episodes have the TV button beside the volume. **O** opens the chooser from either player. On Windows, pick a Cast device from the list. On macOS, **AirPlay** in Play on opens Apple's list; a title's TV button and **O** open it directly. A TV may ask for a code the first time. What you watch plays on here until the TV answers, and **This computer** cancels.

Google Cast isn't offered by default on macOS and Linux yet. Real Cast device qualification remains pending on every desktop system, including Windows.

While the TV plays:

- The controls in Mr. Streamer work the TV: pause, skipping, the scrubber, the next episode, channel up and down, and the volume where the TV lets an app set it. They show what the TV last confirmed, so a pause from the TV's own remote shows too, for a channel as for a movie. After a skip the scrubber stays where you put it, with a ring where the TV still is, until the TV catches up.
- **Back** and **Escape** leave the player and the TV plays on. A bar at the foot of every page says what plays where, with Stop and **Play here**; clicking what plays opens its controls again.
- **Stop** ends the stream and keeps the TV, so the next thing you play goes there too. **Disconnect** in the bar then lets the TV go.
- **Play here** ends playback on the TV and carries on in Mr. Streamer from where the TV was, with the same sound and subtitles.
- Home and Live TV show no preview, since one thing plays at a time and the TV has it.
- Closing the window on macOS leaves the TV playing. The next episode still starts by itself and the media keys still work the TV, and the Dock icon brings the window back. Quitting Mr. Streamer ends it. On Windows, closing the window quits, unless from 0.0.23 a [recording or schedule](live-tv.md#closing-quitting-and-updates) keeps Mr. Streamer running.
- How far you got in a movie or episode is saved as it is on your computer.

| What you play                                              | What the TV gets                                    |
| ---------------------------------------------------------- | --------------------------------------------------- |
| H.264 video with AAC sound                                 | Sent as it is                                       |
| Other video or sound, such as HEVC or Dolby Digital        | Converted to H.264 and stereo AAC on your computer  |
| Text subtitles of a movie or episode                       | Shown by the TV                                     |
| Subtitles stored as pictures, teletext and closed captions | Play on this computer only; the menu says Here only |
| A channel's subtitles                                      | Play on this computer only                          |

A movie or episode starts later on a TV than on your computer, and so does a skip to a part the TV hasn't loaded: your computer cuts the stream into pieces of a few seconds for it. For the same reason a channel plays some seconds behind what your computer would show.

## Known limits

_What doesn't work yet, or works differently._

- Live subtitles show from their next line after you turn them on, and another sound track starts the channel again, except on HLS channels.
- An HLS channel shows the subtitles its stream lists and the closed captions in its picture. DVB subtitles and teletext inside an HLS stream don't show.
- Surround sound that needs converting plays as stereo.
- After you skip in a movie or episode, the subtitle already on screen at that moment can't always be had: Mr. Streamer reads only a little of the file for it, and only while the picture can spare the connection. That works for MKV files when the subtitle began shortly before, and for MP4 files with text subtitles; a line that began long before, a slow connection, and other kinds of files leave it out. While no line shows, "Subtitles unavailable" shows at the top right (from 0.0.25, at most once for that subtitle choice, and not again in pauses once subtitles start showing), the movie plays on, and the subtitles are back from the next line. The same happens when the subtitles stop arriving altogether, while **CC** continues to show Unavailable beside the track.
- Closed captions come from the CEA-608 data most broadcasts carry. A channel or file that sends captions only in the newer CEA-708 form shows none.
- Converting HEVC, Xvid or field-capable H.264 uses much more of your computer's processor than playing it as it is. Each multiview picture converts separately; native CPU, GPU and power costs are unmeasured.
- A damaged broadcast can take more than ten seconds to start, while Mr. Streamer retries it with the picture re-encoded.
- Before 0.0.24, interlaced channels that play directly aren't deinterlaced. On AirPlay and Cast, H.264 pictures are sent as received; receiver deinterlacing is unproven. Interlaced HLS channels that play directly, and interlaced movies, episodes and recordings played as titles, aren't deinterlaced; fast motion can show fine horizontal lines.
- From 0.0.25, playing sound up to 1 second earlier works on direct and converted MPEG-TS live channels, streamed titles, downloads and completed recordings. Direct and converted HLS streams, previews, recordings still in progress, catch-up archive, radio and multiview panes stay delay-only; any saved earlier setting stays saved for supported playback. In 0.0.24, sound delay only holds sound back.
- After the first sound delay or leveling, sound takes Mr. Streamer's own route until you restart it, also once you reset them. That route can add a small delay; leveling adds a little more while enabled.
- On a TV, a movie or episode plays at normal speed with the stream's own picture and sound, subtitle timing can't be shifted, and the mini player is off, since it has no picture to show. Video the TV could play itself, such as HEVC, is still converted on your computer.
- If your TV doesn't show up or doesn't play, please [report it](https://github.com/Mr-Streamer-OSS/MrStreamer/issues/new/choose) with its make and model.

## When something won't play

_Every message, what it means and what to try._

Mr. Streamer tells you why. The cross at the top right of the message closes it, also with Tab and then Enter or Space; the channel or title stays stopped, and **Watch** or **Play** beside the picture tries it again. A new failure shows its own message.

For a channel, a small line under the message adds what Mr. Streamer observed: the provider's HTTP status, the qualities it tried, how often it reconnected and the time. Your provider's address and login never show.

- **No stream right now**: the provider lists the channel and answered 404 or 410 for its stream. Try again later or pick another channel. With a quality picked for the channel it reads **No Full HD stream**, and your pick stays.
- **Refused by the provider**: the provider turned the stream down, with a status such as 401 or 403. The status doesn't say why. On a subscription, check whether another device is watching, since many allow one connection. On a public playlist, some channels only play in certain countries. Mr. Streamer stops at a refusal instead of trying more streams against it, and offers no other quality.
- **Provider is limiting requests**: the provider answered 429. Wait a moment before trying again.
- **Provider error**: the provider answered with another error, such as 502 or 503, instead of the stream.
- **No answer from the provider**: the provider didn't answer, or sent nothing, also after four reconnects.
- **No picture arrived**: the provider answered and nothing with a picture or sound came, also after four reconnects.
- **Lost the stream**: the channel played, stopped arriving, and four reconnects didn't bring it back. Often a network problem.
- **Keeps dropping**: the channel came back and broke off again within 30 seconds each time, until its four reconnects were used. Another quality may hold better.
- **Can't play this stream**: the stream arrived and Mr. Streamer couldn't play or convert it, also after one try with the picture re-encoded. Please [report it](https://github.com/Mr-Streamer-OSS/MrStreamer/issues/new/choose) with the channel's name.
- **Login not accepted**: the provider rejected your username or password when the channel opened. **Update login** opens that subscription in Settings > Subscriptions, where you enter the password again.
- **… needs its password again**, or its link for a playlist: your system no longer gives Mr. Streamer the saved password or link of the subscription this plays from. **Enter password**, or **Enter link**, opens it in Settings > Subscriptions. The lists still show what it loaded before.
- **Can't play this title**: the file uses a format Mr. Streamer can't play or convert. Please [report it](https://github.com/Mr-Streamer-OSS/MrStreamer/issues/new/choose) with its name and the details shown.
- **Not available**: the provider has no file for that movie or episode right now; some providers list titles whose files are gone.
- **… didn't answer**, **… connection lost**, **… got no stream** or **… can't play this**, with your TV's name: see [Playing on a TV](troubleshooting.md#playing-on-a-tv).

## Keyboard shortcuts

**Settings > Playback > Keyboard shortcuts** lists each playback command with its keys in Live TV and in movies and series, for the active viewing profile. Select a command's keys and press the new key: it replaces every key for that command in both. Escape cancels, and a key another command uses or a reserved key is refused with the reason. **Reset** restores one command's defaults, but refuses if a restored key conflicts with another saved binding. Free the key by resetting or remapping that command first, or use **Reset all** to restore every command's defaults. If a change can't be saved, the old keys keep working and **Try again** saves it again. Downloaded-title text subtitle timing uses Shift for a larger adjustment; live and embedded subtitle timing use the same step with or without Shift.

Typing fields, editable text, open player menus and focused sliders keep their own keys. Space and Enter activate a focused button. A held key repeats seeking, volume and timing adjustments, but does not repeatedly pause, mute or open a menu.

Escape and Live TV navigation remain fixed. Command, Control and Alt combinations are reserved for the app and operating system, including search, Settings, window controls and native media keys. A shortcut change does not remap those commands.
