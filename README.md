# FL Studio MCP Server

Control FL Studio using natural language through Claude AI via the Model Context Protocol (MCP).

## Features

**78 MCP tools** across 14 categories:

| Category | Tools | Description |
|----------|-------|-------------|
| Transport | 4 | Play, stop, record, state |
| State | 3 | Query channels, mixer, patterns |
| Patterns | 3 | Select, create, rename patterns |
| Notes | 6 | Add notes, chords, melodies, bass lines, scales |
| Humanize | 1 | Timing drift, velocity variation, swing |
| Plugins | 3 | Discover and control any VST parameters |
| Serum 2 | 6 | Semantic parameter control, recipes, presets |
| Render | 4 | Guided export, file watching and signal verification |
| Production | 6 | MIDI, stem planning, portable sessions and native batch rendering |
| Sample | 5 | Pitch, reverse, timestretch, layer, info |
| Mixer | 17 | Volume, pan, mute, solo, routing, EQ, effects |
| Playlist | 11 | Tracks, markers, live clips (Performance Mode) |
| Project | 6 | Tempo, position, undo/redo |
| Saved project | 3 | Inspect, compare, and edit saved FLP files offline |

## Requirements

- **FL Studio 2024/2025** (Windows/macOS)
- **Node.js** 22.15+ recommended for Zstd Serum conversion. Use the same Node major version for installing and running the live MIDI addon. Set `FL_OFFLINE=1` to skip opening MIDI ports.
- **SoX** (for sample manipulation tools)
- **Virtual MIDI Driver**:
  - Windows: [loopMIDI](https://www.tobias-erichsen.de/software/loopmidi.html)
  - macOS: IAC Driver (built-in)

## Quick Start

### 1. Install

```bash
git clone https://github.com/szichedelic/fl-studio-mcp.git
cd fl-studio-mcp
npm install
npm run build
```

### 2. Set Up Virtual MIDI

**Windows (loopMIDI):**
Create two ports: `FL Bridge In` and `FL Bridge Out`

**macOS (IAC Driver):**
Open Audio MIDI Setup > Show MIDI Studio > IAC Driver > Add two ports

### 3. Install FL Bridge Script

Copy `fl-bridge/` to FL Studio's Hardware folder:
- **Windows**: `Documents\Image-Line\FL Studio\Settings\Hardware\FLBridge\`
- **macOS**: `Documents/Image-Line/FL Studio/Settings/Hardware/FLBridge/`

### 4. Configure FL Studio MIDI Settings

1. Open FL Studio > OPTIONS > MIDI settings
2. Click "Update MIDI scripts"
3. **Input**: Select `FL Bridge In`, set Controller type to `FL Bridge`, Port `0`
4. **Output**: Select `FL Bridge Out`, Port `0`

### 5. Configure Claude Code

Create `.mcp.json`:

```json
{
  "mcpServers": {
    "fl-studio": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/fl-studio-mcp/dist/index.js"],
      "env": {
        "FL_PORT_TO_FL": "FL Bridge In",
        "FL_PORT_FROM_FL": "FL Bridge Out"
      }
    }
  }
}
```

## Tool Reference

### Transport
| Tool | Description |
|------|-------------|
| `transport_play` | Start playback |
| `transport_stop` | Stop playback |
| `transport_record` | Toggle recording |
| `transport_state` | Get playback state |

### State
| Tool | Description |
|------|-------------|
| `get_channels` | List all channels in channel rack |
| `get_mixer` | Get mixer track info |
| `get_patterns` | List all patterns |

### Patterns
| Tool | Description |
|------|-------------|
| `pattern_select` | Select pattern by index |
| `pattern_create` | Create new pattern |
| `pattern_rename` | Rename pattern |

### Notes
| Tool | Description |
|------|-------------|
| `add_notes` | Add raw MIDI notes |
| `create_chord_progression` | Generate chords from roman numerals (I-V-vi-IV) |
| `create_melody` | Generate scale-locked melody |
| `create_bass_line` | Generate bass following chords |
| `get_scale_info` | Look up scale notes and intervals |
| `clear_notes` | Clear piano roll |

### Humanize
| Tool | Description |
|------|-------------|
| `humanize_notes` | Apply timing drift, velocity variation, swing, articulation |

### Plugins
| Tool | Description |
|------|-------------|
| `discover_plugin_params` | Scan plugin for named parameters |
| `get_plugin_param` | Read parameter by name (fuzzy matched) |
| `set_plugin_param` | Set parameter by name |

### Serum 2
| Tool | Description |
|------|-------------|
| `serum_set_param` | Set parameter using musical language |
| `serum_apply_recipe` | Apply sound design recipe (warm pad, supersaw, etc.) |
| `serum_browse_presets` | Browse presets by category/name |
| `serum_next_preset` | Navigate to next preset |
| `serum_prev_preset` | Navigate to previous preset |
| `serum_list_recipes` | List available sound recipes |

### Render
| Tool | Description |
|------|-------------|
| `render_pattern` | Get export instructions, start file watcher |
| `list_renders` | List detected WAV files |
| `check_render` | Check if render completed |

### Sample
| Tool | Description |
|------|-------------|
| `sample_pitch` | Pitch-shift by semitones |
| `sample_reverse` | Reverse audio |
| `sample_timestretch` | Time-stretch without pitch change |
| `sample_info` | Get WAV file details |
| `sample_layer` | Mix files or create stereo-detuned version |

### Mixer
| Tool | Description |
|------|-------------|
| `set_mixer_volume` | Set track volume (0.8 = 0dB) |
| `set_mixer_pan` | Set pan (-1 to 1) |
| `mute_mixer_track` | Mute/unmute track |
| `solo_mixer_track` | Solo/unsolo track |
| `set_mixer_track_name` | Rename track |
| `set_mixer_track_color` | Set track color (RGB hex) |
| `get_mixer_routing` | Get full routing table |
| `get_track_sends` | Get sends for a track |
| `create_send` | Create send route |
| `remove_send` | Remove send route |
| `set_send_level` | Adjust send level |
| `get_mixer_eq` | Get EQ settings |
| `set_mixer_eq_band` | Set EQ band (Low/Mid/High) |
| `discover_mixer_effect` | Discover effect slot plugin |
| `get_mixer_effect_param` | Read effect parameter |
| `set_mixer_effect_param` | Set effect parameter |
| `set_channel_target` | Route channel to mixer insert |

### Playlist
| Tool | Description |
|------|-------------|
| `get_playlist_tracks` | Get all playlist tracks |
| `mute_playlist_track` | Mute/unmute track |
| `solo_playlist_track` | Solo/unsolo track |
| `set_playlist_track_name` | Rename track |
| `set_playlist_track_color` | Set track color |
| `list_markers` | List time markers |
| `add_marker` | Add marker at bar/position |
| `jump_to_marker` | Navigate to marker |
| `trigger_live_clip` | Trigger clip (Performance Mode) |
| `stop_live_clips` | Stop clips on track |
| `get_live_status` | Get clip playback status |

### Project
| Tool | Description |
|------|-------------|
| `get_tempo` | Get current BPM |
| `set_tempo` | Set BPM |
| `get_position` | Get playhead position |
| `set_position` | Jump to position |
| `undo` | Undo last operation |
| `redo` | Redo last operation |

### Saved projects

These tools work with FL Studio closed and read from saved files up to 64 MiB. They work with FL Studio 20 and newer projects that use a recognized playlist layout. The comparison was verified with native files from FL Studio 2025.

| Tool | Inputs and results |
|------|--------------------|
| `inspect_saved_project` | Give it an absolute `path` to an FLP. It reports channels used in the saved arrangement, sample paths, mixer routes and FX, automation links, and placed-note statistics. |
| `compare_saved_projects` | Give it absolute `referencePath` and `targetPath` values. It defaults to drums and compares hit counts, velocity ranges, and timing offsets by drum role. |
| `edit_saved_drum_groove` | Give it `referencePath`, `targetPath`, a fresh sibling `outputPath` and channel-ID `mappings`. Each mapping substitutes the source Sampler's WAV and blends its accents and timing into the target pattern. |

Inspect both files for their Sampler channel IDs. For example, a mapping of `{"source":6,"target":7,"timingAmount":0.8,"velocityAmount":0.75,"maxShiftMs":9,"anchorEveryBeats":4}` borrows reference channel 6 for target channel 7 and holds written four-beat downbeats in place. Timing follows matching sixteenth subdivisions at the target tempo. The millisecond cap uses the saved base tempo. Shared pattern edits affect every use of that pattern. Optional channel labels and playlist lane names keep the edited parts identifiable. Samples are referenced in place, so the source WAVs must stay available.

Set `scope` to `used`, `all`, or `drums` to change the channel selection. Drum roles are inferred from channel and sample names. `channelFilter` matches a substring of a channel name, sample path, or plugin name. `startBeat` and `endBeat` select a zero-based range in quarter-note beats. `includeDetails` returns examples of note placements and automation points.

The reports describe the current saved arrangement. Repeated clips count once per placement, and trimmed clips count the onsets inside the visible window. The counts describe written notes, so they can include muted material. Grid offsets can reflect deliberate syncopation as well as timing feel. Mixer levels and control IDs are returned as stored in the FLP, and sample paths are reported without loading the samples.

Run `npm run build` and `node --test test/saved-project.test.mjs` to check the parser and note placement.

### Production workflow

All seven production tools work locally. Give each write a new absolute output directory. Original projects and audio stay in place. Keep staging directories outside source control. FLPs, sample files, presets, reports and diagnostic snapshots can contain private media or machine paths. Only open trusted FLPs. FL loads their installed plug-ins during native rendering.

| Tool | Use |
|------|-----|
| `verify_render_set` | Scan an existing WAV pass against a saved FLP, bind SHA-256s and optionally null a specific sum. |
| `export_arrangement` | Write a conductor, multitrack song, individual Type 0 MIDI, section map and 24-bit stereo click. |
| `plan_stems` | Compute master-bound imports, substitutions, return candidates, keys and automated direct-print requirements. |
| `package_session` | Recheck a complete manifest, collect FL media and recall data, then build and reread a recording ZIP. |
| `stage_render_project` | Prepare disposable collected copies for mix, pre-master, wet or individual printing. |
| `render_native_batch` | Start a supervised Windows FL command-line queue on copies. |
| `check_render_batch` | Poll by absolute `outputDir` during the run and read persisted results afterward. |

#### Revision checks, guides and native splits

The [production checks guide](PRODUCTION.md) covers the optional schemas and runnable examples for the existing tools. Start with `inspect_saved_project` to obtain the saved revision hash. Use `compare_saved_projects` for cross-lane conflicts, moved sections, insertions and automation releases. `verify_render_set` also checks stereo sections, moving bands, pitched cues and focus recipes. `export_arrangement` can render supplied guide drafts offline.

For separate native parts, declare the file map with `stage_render_project.split` and use the manual FL split step. Verify that specific receipt with `check_render_batch.split`. A successful stereo CLI job only clears its own single-output request. Keep the editor open if it has unsaved work. The CLI waits for an idle host by refusing a busy launch.

#### Verify audio before delivery

Start with `plan_stems` using `projectPath`. The following example verifies a selection. Use the actual saved IDs from your report. Use `channelId` for generators and `insertId` for mixer outputs. The verifier does not infer either from the filename.

```json
{
  "projectPath": "/sessions/cue.flp",
  "renderDir": "/sessions/pass-02",
  "pass": "selection",
  "sampleRate": 48000,
  "requireAligned": true,
  "expected": [
    {"insertId": 5, "file": "Keys bus.wav", "role": "bus"},
    {"insertId": 7, "file": "Room.wav", "role": "return"},
    {"file": "FL direct.wav", "role": "nativePreMaster"}
  ],
  "nullTest": {
    "reference": "FL direct.wav",
    "sum": ["Keys bus.wav", "Room.wav"],
    "samePassAndGain": true,
    "thresholdDb": -100
  }
}
```

* Choose `individual` to require every played source channel, `wet` to require every planned import, `session` for the combined handoff or `mix` for a bounce. `selection` permits partial diagnostics. Specify relative WAV paths inside one directory, including subfolders. An omitted directory uses the existing watcher or latest registry location. Only explicit files are analyzed. Extra WAVs in inspected folders are listed separately.
* Roles include `audible`, `bus`, `return`, `passage`, `alternative`, `key`, `muted`, `tracking`, `nativePreMaster`, `mastered` and `click`. Provide `frames` and `sampleRate` for an external alignment standard. Otherwise the modal lengths and rates are compared. Use `firstFrame` and `toleranceFrames` for a known onset, and `startTick` plus `endTick` for gated audio. A passing or review result includes a replayable `manifest` pinned to the project and WAV hashes. Pass this object to `package_session` so a later resave or swapped file is detected.
* Inspect `status`, `issues`, `missing`, `unexpected`, `files`, `instrumentation` and `disabledEffects`. Frames are zero-based. A null dB value means digital silence. The streaming RIFF reader handles integer PCM 8/16/24/32 and float 32/64. Pending means the file needs a retry after export. Check persistent size mismatches for an interrupted render. Integer rails and missing audible output fail. Float overs, very quiet parts and missing event activity merit review. Sample peaks do not measure intersample peaks.
* A null compares sample-for-sample with no gain fitting or time shift. Supply one known common `gainDb` on the sum if needed. The caller must establish the reference's provenance and matching gain, timing, tail and pass. A `tracking` mix derived from the stems only checks reconstruction. Reserve `nativePreMaster` for a separate FL print before master processing. Independent rerenders can diverge due to free-running effects or random generators. A `mastered` reference is limited to a coarse envelope check. Never use it as the null target.
* Linked controls, written events and saved bypass flags describe possible activity. A bus can hide a missing part. Check individual prints for source coverage. Sample attack, pedals, automation, grouped triggers, time offsets, sidechains and effects can all change audible timing. The tool cannot prove a plug-in was licensed, loaded, or processing correctly, or judge artistic balance.

#### MIDI and routing

Call `export_arrangement` with `projectPath`, `outputDir`, and optionally `sampleRate` (default 48000), `frames` for tail padding and `includeMuted`. Export uses the selected Playlist, PPQ, repeated and offset clips, saved note lengths, velocities, meter changes and markers. Same-pitch overlaps use extra MIDI channels within the part. More than 16 simultaneous voices of one pitch or unrepresentable events fail explicitly. All generated SMFs are reparsed and each click checked. Load the conductor at bar 1. The click accents bar starts and compound eighth-note groups. It stops at the arranged end.

Provide `tempoMap` as ordered `[{"tick":0,"bpm":120},{"tick":384,"bpm":96}]` for a known changing tempo. Base BPM is used otherwise. Suspected tempo automation and implicit loop lengths produce warnings. FL-specific slides, sample playback, controller formulas and arbitrary tempo curves are not translated into MIDI. Check `Sections.json` and the printed audio.

Only import `importTogether`. Keep `alternatives` and sidechain `keys` muted. Check `substitutions` before swapping a bus. A source with an automated direct send can also feed a subgroup. Print just the direct path on the staged extra insert and mute it along with the bus when using the complete member. Curve windows include crossfades and are estimates. Return vs subgroup classification is inferred from enabled destinations and send levels. Printed returns still contain the old performance.

#### Recording packages

Pass `package_session` an unused `outputDir` and a `manifest` with the same fields as the verification request. Set `pass` to `session`, specify `renderDir`, include the complete import set, a tracking mix and a mastered reference, and provide a passing null against the import set. Include individual alternatives by channel ID for complete part coverage. Use `acceptReview: true` only after reviewing warnings. Failed and pending passes cannot be packaged. Audio is copied without normalization or conversion.

The output has a recording guide, inventory, routing, automation, exact source FLP, collected FLP, adjacent samples, MIDI, click and checksums. Missing event-196 sample paths block publication. Optional `sampleRoots` are fallback directories. Files with identical content share a copy. Plug-in-internal libraries and binaries are excluded. Set `includeStates: false` to omit separate recall files. The FLPs themselves still contain saved plug-in state. FST, VST3, Purity FXB and Serum 2 conversions are layout-dependent. Readback confirms data integrity only. AU and AAX recall require compatible installed instruments.

The ZIP is published after every entry passes SHA-256 readback. See `Receipt.json` for the archive digest. An interrupted build may leave a staging tree or a .partial file. Keep it for diagnosis and retry with a fresh directory.

#### Native export

Set `FL_STUDIO_EXE` on the server to the absolute path of a trusted installed Windows FL executable. Initialize WAV export once in FL and close the host. Keep other instances closed throughout the queue. The MIDI bridge has no renderer. The server uses Image-Line's [command-line audio export](https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/fformats_save_export.htm) with `/Ewav /R` and one staged FLP per process. See also the [MIDI scripting API](https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/midi_scripting.htm).

```json
{
  "outputDir": "D:/renders/new-pass",
  "jobs": [
    {"projectPath":"D:/projects/cue.flp","mode":"preMaster","sampleRate":48000,"float32":true},
    {"projectPath":"D:/projects/cue.flp","mode":"mix","sampleRate":48000}
  ],
  "timeoutSeconds":900,
  "retries":1
}
```

Keep the server alive. Poll `check_render_batch` with the same `outputDir`. Progress includes a zero-based job index, attempt, child PID and output bytes. Wait for the final attempts list and `preferencesVerified`. Each retry has its own directory. A zero exit without the required WAV, a short render, invalid samples or a saturated integer print fails. Review the per-attempt JSON for the actual signal metrics. Timeouts terminate only the child started for that disposable copy. A stalled launch can mean a driver, sample or plug-in dialog needs attention.

`sampleRate`, `frames` and `projectHash` are checks. The host supplies its existing sample rate, quality and tail settings. Windows support checks the installed FL version and the recognized export preference layout. `float32: true` opts into a temporary FL 25 WAV format and single-output setting, verified against the file. The runner snapshots the WAV render form and last exported formats, restores changes on handled exits and reads them back. This layout is version-specific. After an external kill, power loss or conflicting FL instance, check Preferences.json and FL's export dialog before resuming. Reverify completed attempts and queue only unfinished jobs in a new folder. No automated recovery writes preferences from an untrusted receipt.

For manual or split printing call `stage_render_project` with `projectPath`, `outputDir` and a mode.

* `mix` preserves routing. `preMaster` replaces the master chain with a neutral strip on a copy. Check the master hardware target, gain and source routing. Use float for hot buses.
* `individual` creates one clean temporary insert per played generator, removing stale mixer links and initializers. See Stage.json for the channel mapping. Temporary fader raw value 6400 provides headroom. Generator processing and performance remain. These are alternatives, not unity replacements for processed stems.
* `wet` keeps processing and redirects supported automated direct sends to separate printable inserts. Mixer rewrites require a recognized FL 25 extended layout, clean current-insert template and up to 62 printable inserts. Unrecognized layouts are rejected.

Use `wetPreMaster` to combine wet route staging with a neutral master so the same split pass can supply an independent reference. Check for a master file and verify that it sums correctly before accepting the set.

For splits, open the staged Session.flp in FL, choose Full song, WAV, Split mixer tracks, appropriate tails, insert effects and delay compensation, and export into an empty directory. The tested CLI emitted a single WAV even with split preferences enabled. Verify every expected output with `verify_render_set`. Compare only equivalent passes and use an actual unprocessed native master for an independent null. Plug-in authorizations, unresolved dependencies and complex routing still need host inspection.

Run `npm test` to build, run the Vitest suite in `tests/`, and exercise the compiled server with Node tests in `test/`. These include saved-project parsing, drum groove edits, render checks and MCP discovery over stdio. The tests use synthetic projects and audio and never launch FL.

## Troubleshooting

### "FL Bridge" not in Controller type dropdown
- Ensure `device_FLBridge.py` has `# name=FL Bridge` as line 1
- Click "Update MIDI scripts" in MIDI settings

### Commands timeout
1. Check Script output (View > Script output)
2. Verify both ports have the same port number
3. Check loopMIDI data counters

### Debug logging
```json
"env": {
  "FL_PORT_TO_FL": "FL Bridge In",
  "FL_PORT_FROM_FL": "FL Bridge Out",
  "FL_DEBUG": "1"
}
```

## Architecture

```
┌─────────────┐    stdio     ┌─────────────┐    MIDI SysEx    ┌─────────────┐
│  Claude AI  │◄────────────►│  MCP Server │◄────────────────►│  FL Studio  │
│             │              │  (Node.js)  │                  │  (Python)   │
└─────────────┘              └─────────────┘                  └─────────────┘
                                   │                                │
                                   ▼                                ▼
                             loopMIDI/IAC                    FL Bridge Script
```

## License

MIT
