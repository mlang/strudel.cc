# Strudel TUI REPL

[Strudel](https://strudel.cc/) lets you make music by editing JavaScript
patterns while they loop. This terminal interface was designed by and for blind
musicians. You edit patterns, browse sounds, and control playback from the
keyboard while Playwright runs the Strudel web REPL in the background.

With Node.js installed and an internet connection to strudel.cc, run:

```sh
npx --yes github:mlang/strudel.cc
```

## The editor

The editor is the center of the interface. It opens with the cursor at the
start of your draft. The default draft is `live.strudel` in the current
directory. To work on a different file, pass its path on the command line.

```sh
npx --yes github:mlang/strudel.cc beats.strudel
```

If the file doesn't exist, the editor starts with this pattern.

```js
s("bd sd").gain(slider(0.5, 0, 1, 0.01))
```

## Play, change, and stop a pattern

Press **F5**. You'll hear a bass drum (`bd`) followed by a snare (`sd`).
One trip through the pattern is called a *cycle*. Strudel repeats the
cycle until you stop it.

Use the arrow keys to move inside the quotes. Change `bd sd` to
`bd hh sd hh` and press **F5** again. The hi-hat (`hh`) now fills the gaps
between the drums. You can keep editing while you listen. Strudel keeps
playing the previous version until you press **F5** to send your changes.

Press **F6** to stop. **Ctrl-S** saves the draft to disk. You can play
without saving and save without playing. When you're done, save any changes
you want to keep before pressing **Ctrl-C** to quit.

If something goes wrong, check the status line and the Strudel log below
the editor. **Page Up** and **Page Down** scroll through the log.

## Cut and paste in the editor

- **Ctrl-K** cuts to the end of the line. At the end of a line it cuts
  the line break, joining the next line.
- **Alt-D** (Emacs **M-d**) cuts through the end of the next word,
  including any spaces or punctuation before it.
- **Ctrl-Space** sets the mark. Move the cursor in either direction,
  then press **Ctrl-W** to cut the text between the mark and the cursor.
  Editing clears the mark.
- **Ctrl-Y** pastes the last cut. Consecutive cuts paste together, so
  pressing **Ctrl-K** twice at the start of a nonempty line cuts the
  line and its line break.
- **Ctrl-D** deletes the next character or line break and keeps the last
  cut available for **Ctrl-Y**.

The editor keeps cut text for the session, separate from the system clipboard.

## Look up a function with F1 and Tab

When you encounter a function you don't recognize, move the cursor onto
its name and press **F1**. Try it on `gain` in the starter pattern. Use
**Up** and **Down** to read one line at a time. The terminal cursor follows the
selected line.

Press **Tab** to go from the documentation to the function index. **F1** opens
the index directly if there's no known name at the cursor. Type `slow` to filter
the list, choose an entry with **Up** or **Down**, and press **Enter** to read
it. The index also finds aliases such as `sparsity` for `slow`. **Esc** or
**F1** returns you to your previous position.
The reference loads from strudel.cc on first use and stays available for
the session.

Back in the editor, try adding `.slow(2)` to the end of the starter pattern
and pressing **F5**. You'll hear the same rhythm stretched over two cycles.

In the editor, type a partial name such as `slo`, press **Tab**, and
choose a function or alias. **Enter** completes the name and
**Esc** leaves the draft unchanged.
You can turn off **Tab completes function names** in **F10 Settings**.

## Browse available sounds with F2

To try a new sound, put the cursor between the quotes in `s("")` and press
**F2**. Type `_bd` to find a bass drum. Use **Up** and **Down** to select a
sound and **Space** to preview it. You can hear the preview while your pattern
keeps playing. Press **Enter** to insert the selected name at the cursor,
then **F5** to play the result.

```js
s("rolandtr808_bd")
```

You can also choose a whole drum bank. In the picker, **Tab** moves from a drum
sound to its bank, or from a bank to its first sound. To use the same kit for
several sounds, put the cursor inside the empty quotes in `.bank("")`, press
**F2**, switch to **Drum banks** with **Tab**, and insert `rolandtr808`.
Here's the result applied to the rhythm from earlier.

```js
s("bd hh sd hh").bank("rolandtr808")
```

In either list, **Backspace** edits the filter and **Page Up** and
**Page Down** move by page. **Esc** or **F2** closes the picker without
inserting anything.

## Adjust live controls with F4

The starter pattern uses `slider(0.5, 0, 1, 0.01)` to control the volume.
It starts at 0.5, ranges from 0 to 1, and changes in steps of 0.01.

After playing a pattern containing sliders with **F5**, press **F4** to
move to **Live controls**. Use **Up** and **Down** to choose a slider and
**Left** and **Right** to adjust it as you listen. Press **F4** again to
return to the editor. **F6** stops playback and hides the controls. The next
**F5** starts the sliders at the values in your draft. To keep an adjustment
for playback, saving, or export, edit the slider's starting value in the draft.

## Monitor levels with .analyze()

Give each part you want to meter an ID and press **F5**.

```js
$: s("bd sd").analyze(1)
$: note("c2 g2").s("sawtooth").analyze(2)
```

The read-only **Analysis** pane shows one line per ID as Strudel starts
sending audio to it. Parts with the same ID share a meter. The pane leaves
keyboard focus where it is. **F6** or playing a pattern without analysers
hides it.

Each line shows the recent peak, RMS (average signal level), and maximum
observed peak since evaluation, in dBFS. **OVER** means a sample reached
or exceeded 0 dBFS. Readings update up to four times a second by default. These are
snapshots of the analysed parts and can miss brief peaks. They measure
Web Audio before the final mix.

## Open local and web patterns with F7

Press **F7** to open **Patterns**. The picker starts on the Community Bakery's
**Featured** feed. Press **Tab** once for **Latest**, twice for Strudel's
**Examples**, or three times for **Local**.
The Local tab lists `.strudel` files in the same directory as the open file.
Type part of a filename to filter the list.

Use **Up** and **Down** to browse. On web tabs, type a title, author, or tag to
filter the current page. **Backspace** edits the filter. **Page Up** and
**Page Down** change pages. To keep following the drum example, press
**Esc** or **F7** to return to your draft.

To try a pattern instead, press **Enter** to open it. If you have unsaved edits,
you can save them, discard them, or cancel. By default you can read the code
before pressing **F5** to run it. **Ctrl-S** saves a local file in
place. For a web pattern, it saves a new `.strudel` file beside the draft
you started with.

## Export a WAV with F8

Press **F8** and then **Enter** to render the first cycle of the current draft.
The WAV is saved beside the draft, with a suffix such as `-2.wav` if the name is
already taken. Export includes unsaved edits and runs in a separate REPL, so you
can export before pressing **F5** or while listening.

For a longer recording, press **F8** and use **Tab** or **Up** and **Down**
to move through the fields. They appear in this order.

| Field | Default |
| --- | --- |
| File | Draft path with a `.wav` extension |
| Start cycle | 0 |
| End cycle | 1 |
| Sample rate | 48000 Hz |
| Maximum polyphony | 1024 |
| Multi Channel Orbits | On |

The end cycle is excluded. For example, set the start to 2 and the end to 5
to export cycles 2, 3, and 4. Type to replace a value or use **Left** and
**Right** to edit it. **Space** toggles Multi Channel Orbits. **Enter**
starts the export, **Esc** cancels the form or a render in progress, and
**F6** stops live playback.

## F10 Settings

Move between settings with **Up** and **Down** or **Tab**. Each row includes its
name and current value. Use **Left** and **Right** or **Space** to change a
choice. Type to replace a number or the prebake path. **Backspace** removes the
last character and **Delete** clears the field.

**Enter** saves all changes. **Esc** or **F10** cancels them. To reset the
settings, move to **Restore defaults**, press **Space**, then **Enter**.
Preferences are stored in `$XDG_CONFIG_HOME/strudel.cc/settings.json`,
normally `~/.config/strudel.cc/settings.json`.

### Choose an audio output on Linux

On Linux, press **F10** to open Settings. **Audio output device** is the first
field. Press **Space** to open the picker, use **Up** and **Down** to select a
device and **Enter** to return to Settings. **Esc** backs out of the picker.
You can also cycle devices directly with **Left** and **Right** in Settings.

Press **Enter** in Settings to save the device for playback and previews across
sessions, or **Esc** to discard changes. Switching devices stops playback and
resets live sliders. Press **F5** to resume. Your draft, cursor and system audio
default stay in place.

Use `--list-outputs` to list device IDs and `--output` to start on one of them.
For example, if the first HDMI device appears in the list, you can use it
with the following commands.

```bash
npx --yes github:mlang/strudel.cc --list-outputs
npx --yes github:mlang/strudel.cc --output 'hdmi:CARD=vc4hdmi0,DEV=0' live.strudel
```

At startup, `--output` takes precedence over `STRUDEL_OUTPUT`, which takes
precedence over the saved device. Saving unrelated settings preserves the
saved device. Use `--output default` to follow the system default.

The picker lists PulseAudio or PipeWire sinks through `pactl` when available,
otherwise ALSA devices through `aplay -L`. The ALSA `null` device discards
audio. A listed device may be disconnected or busy.

### Playback

- **Audio engine target** defaults to Web Audio. OSC routes events to an
  external OSC bridge and silences Web Audio.
- **Maximum polyphony** defaults to 128 voices. **Multi Channel Orbits**
  defaults to off. F8 keeps its own export settings.
- **Prebake file** loads a trusted local Strudel script before playback and
  WAV export. Enter its path to replace Strudel's built-in script. Save F10
  again to reload changes to that file. Clear the path for the built-in script.
- **Auto-start opened patterns** runs a pattern when you open it with
  F7. Leave this off to review the code before pressing F5.

Changing the output device, audio engine, polyphony, orbits or prebake code
restarts the REPL and resets live sliders. Press **F5** to resume. Editor
changes alone keep playback running.

### Terminal editor

- **Display line numbers**, **Wrap long lines** and **Highlight active line**
  control the display without changing the saved draft.
- **Auto close brackets** pairs parentheses, square brackets and braces.
  **Report matching brackets** shows the matching line and column in the
  footer. It counts nested pairs, including brackets in strings and comments.
- **Tab indentation** inserts two spaces. **Tab completes function names**
  takes precedence when the cursor follows a partial name.
- **Analysis updates per second** defaults to 4. Choose a whole number from
  1 to 20, or 0 to turn metering off. Saving a new rate takes effect during
  playback. The meter samples at 20 Hz whenever enabled.
- **Log height (rows)** defaults to 5. Type a number or use **Left** and
  **Right** to adjust it. Set it to 0 to hide the log and keep the shortcut
  hints. The log shrinks when space is tight and grows back as space allows.
- **Zen mode** hides the log and editor hints. **F10** still opens Settings.
