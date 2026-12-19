# Saved revisions and print checks

These options extend existing MCP tools. Run `npm test` to rebuild and run the synthetic suite. The stdio tests start fresh clients with `FL_OFFLINE=1` and exercise the compiled schemas. Reconnect an existing client after rebuilding. Use absolute local paths, fresh destinations and trusted projects. Keep exports, receipts and presets outside the repository.

## Coordinates and identity

* `inspect_saved_project({path})` returns `projectHash`, the lowercase SHA-256 of the bytes parsed. Use these values as `referenceHash` and `targetHash` with `referencePath` and `targetPath`. The optional comparisons require both pins and equal PPQ. Capture unsaved edits first.
* Ticks, insert IDs, channel IDs and FX slots use saved zero-based coordinates. Playlist tracks and bars are one-based. Ranges include their start and exclude the end. A release tests a specific instant. A raw mixer control consists of a device word and a parameter word. Use the saved links to identify it. For instance, slot mix is parameter 7937 (0x1f01). Plug-in parameter IDs are specific to the state being examined.
* The JSON fragments below extend the ordinary calls in the [README](README.md). Replace illustrative IDs, paths and hash placeholders using your own receipts. Each test linked below builds its own input files.

## Compare a revision

Add any combination of the following to `compare_saved_projects`. Use only one of `sections` or `insertions`.

```json
{
  "conflicts": {"tracks":[8,9],"drumChannels":[3],"toleranceTicks":5},
  "sections": [{"sourceStart":3072,"targetStart":0,"lengthTicks":1536}],
  "effectCheck": {
    "insert":2, "allowedSlots":[0], "newChannels":[9,10],
    "parameters":[{"channel":9,"slot":0,"param":32768}],
    "releases":[{"channel":10,"insert":2,"slot":0,"param":7937,"tick":1536,"value":0}]
  }
}
```

* `conflicts.findings` compares enabled placements as a multiset. Optional `tracks` and `patterns` filter additions. Previously sounding notes on other lanes remain in scope. Equal-key overlaps require positive shared duration. Drum proximity applies across keys on each listed channel. Review the pair, origin, duration, bar, tick, separation and time. A flam can be intentional. Changes in velocity alone do not cause a new trigger.
* For an extension, use `"insertions":[{"sourceTick":384,"lengthTicks":768}]` in increasing original coordinates. Insertions shift an attack exactly on the cut. Use an empty array for an unshifted whole-song comparison. `revision.windows` separates exact retention, same-tick changes, possible moves, omissions, additions, duplicates, control points and shifted controls. Matching considers key, channel, duration, velocity and enabled state. `includeDetails` adds retained pairs. Raw channel levels, unresolved IDs and changed link targets appear alongside the windows. Unsupported offsets and possible loops remain unresolved. Repeated identical events can have several plausible pairings.
* `effects` reports eligible instruments, active windows, slot blends, changed state, releases and unexpected edits. Declare each intended parameter change and new controller. A cutoff can remain high while the wet control is dry. Values are normalized saved curve values. Exact knots and supported linear segments can be read. Overlapping controllers, unsupported curves and unrecognized routing need review.
* For one FLP, add `projectHash` and `"routing":{"startTick":0,"endTick":1536,"expectedReturn":{"insert":2,"slot":0,"effect":"Test Delay","inputs":[1]}}` to `inspect_saved_project`. The expected return is optional. Inspect `routing.issues`, active or muted lanes, upstream channel and insert IDs and master paths. Saved routes are potential signal paths. Time-varying send, fader, bypass, sidechain and plug-in behavior can require an isolated print.

See [revision tests](test/revisions.test.mjs).

## Read a pair of WAVs

Use the verification manifest from each print. Keep the candidate's `projectHash`, `renderDir`, `expected[].sha256` and sample grid. Add `analysis` to `verify_render_set` with the reference fields from the other manifest.

```json
{
  "analysis":{
    "reference":{"projectPath":"/sessions/a.flp","projectHash":"<FLP SHA-256>","renderDir":"/sessions/a","file":"Mix.wav","sha256":"<WAV SHA-256>"},
    "candidateFile":"Mix.wav","kind":"full",
    "windows":[{"name":"Build","startBar":5,"endBar":9}],
    "protectedHz":[35,110],"maxLossDb":0.5,"floorDb":-85,
    "anchors":[{"tick":1536,"hz":300},{"tick":3072,"hz":2000}],"minSweepDb":3,
    "releases":[{"channel":10,"insert":2,"slot":0,"param":7937,"tick":3072,"value":0}]
  }
}
```

Use equal-rate stereo, matching PPQ and aligned song starts. You can use `startTick` and `endTick` in place of bars, plus `referenceStartTick` for a moved passage with matching time intervals. Provide separate step `tempoMap` values when needed. Equal frame counts are required unless `allowDifferentTails` is explicitly enabled. Both files must cover every selected interval. Run separate comparisons with `kind` set to `full` and `isolated` to distinguish masking.

`measurements.windows` sums stereo powers in Hann windows of 200 ms every 40 ms for protected lows. `maxLossDb` applies to the worst above-floor window. Optional linearly interpolated Hz anchors use 100 ms every 20 ms from 0.85 to 1.17 times the center. `minSweepDb` applies to the median change. The result includes aggregate, median, 90th percentile, extremes and times. It also reports K-weighted stereo loudness, median three-second LUFS in sections at least three seconds long, and final half-second RMS. The filter starts at each window boundary. Values below the power floor of the log calculation are limited to −200 dB. Missing reference energy or an unresolved clock yields an inconclusive review. No FL knob-to-Hz conversion is assumed.

### Pitched attacks and echoes

For a pinned project and candidate file, add to that WAV's expectation

```json
{"cues":[{"channelId":3,"sourceHash":"<sample SHA-256>","onsetTick":96,
 "playbackRatio":1.122462048,"repeatTicks":72,"repeats":2,
 "toleranceFrames":100,"sides":["either","left","right"]}]}
```

`cueChecks` reads the saved channel's local WAV and searches bounded windows per side. It interpolates the supplied playback ratio (0.5 through 2) and compares normalized correlations with neighboring lags. A regularized matched filter offers a second timing estimate when accompaniment dominates. The search radius is the larger of twice the tolerance and 25 ms capped at 2,048 frames for the time-based term. Up to 32 cues per file and 128 events per request are supported. Low scores, periodic material, unsupported sources, mistiming and side mismatches flag listening points. A weak match does not prove a missing part. See [audio tests](test/analysis.test.mjs).

## Verify one native split

1. Run `plan_stems`. Call `stage_render_project` with `mode` set to `individual` or `wetPreMaster`, a new `outputDir`, and the following optional declaration. For an individual pass, use every played `channelId` instead of `insertId`. For wet prints, list every `importTogether` ID including each planned direct passage.

   ```json
   {"split":{"sourceHash":"<original FLP SHA-256>","sampleRate":48000,"thresholdDb":-110,
     "master":"Master.wav","files":[{"insertId":2,"file":"Bus.wav"},{"insertId":4,"file":"Direct.wav"}]}}
   ```
2. Keep the returned hashes and `Split.json`. Check the mapping between original IDs and staged inserts. Manually print the staged Session.flp in FL with a neutral master. Use a single native split pass, identical gain, full song length and tails. Assign only the specified parts and separate native master to the fresh `Splits` folder. Preserve the user's export preferences. A lone CLI mix leaves the pass waiting. No unattended native split is claimed.
3. After the writer closes, call `check_render_batch` with the stage `outputDir` and `split` containing the returned `sourceHash`, `stagedHash`, `receiptHash`, plus `samePassAndGain:true` and `writerClosed:true`. Only attest what you observed. Provenance depends on the operator. Windows adds an exclusive-open check.
4. Inspect `progress`, `state`, the neutral master hash, time-window residuals and `receipt.manifest`. Investigate review findings. Replay the manifest in `verify_render_set` for WAV identity and null checks. Repeat the split check with the original pins to revalidate staging. Only a complete verified set can issue a receipt. Do not use a mastered bounce or a sum derived from the same stems as an independent reference.

See [split tests](test/split.test.mjs).

## Assemble vocal guides

Use `export_arrangement` with the usual `projectPath`, new `outputDir` and a `guide` object. This selects guide output. The example assumes a two-bar score at 96 PPQ and 120 BPM.

```json
{"guide":{
  "projectHash":"<saved FLP SHA-256>",
  "backing":{"path":"/sessions/band.wav","sha256":"<WAV SHA-256>","sampleRate":48000,"frames":192000},
  "drafts":[{
    "notes":[{"startTick":432,"endTick":672,"key":72,"velocity":96}],
    "sections":[{"name":"Intro","startTick":0,"endTick":384,"rest":true},
      {"name":"Hook","startTick":384,"endTick":768,"expectedFirstTick":432,"expectedKeys":[72]}]
  }],
  "loop":{"startBar":2,"endBar":3},"planOnly":true
}}
```

For an audio and MIDI session without an FLP, omit both `projectPath` and `guide.projectHash`. Supply top-level `"tempoMap":[{"tick":0,"bpm":120}]` and add `"grid":{"ppq":96,"endTick":768,"meters":[{"tick":0,"numerator":4,"denominator":4}]}` inside `guide`. Both maps start at zero. Each meter may include a section name.

Review `plans`, source ranges and issues first. Turn off `planOnly` to write. Cover the whole Playlist in order, including instrumental ranges. Each vocal section needs an attack. Keep notes monophonic, entirely inside their sections. Use an explicit `source` object with absolute MIDI `path`, `sha256` and source `startTick` to copy an equal-length range into a section. Repeat that instruction for each repeat. Source MIDI must match PPQ. Pin expected pitches, first tick and `expectedCount` where the version matters. Optional `lyrics:[{"tick":432,"text":"word"}]` annotations preserve note timing.

One or two supplied drafts generate editable MIDI, isolated 24-bit stereo sine guides and previews with the full backing tail. Short notes can lack reliable pitch estimates. Two drafts also produce a local blind player with randomized order, reset and private reveal. Specify `order` as `AB` or `BA` for repeatable testing. The loop or full comparison uses identical backing samples and one gain per mix. Decoded levels must match within 0.2 LU. Fourfold interpolated peak estimates, pitch checks, MIDI readback and residual guide correlation run before optional `archive:true` ZIP verification. Optional `mp3:true` requires FFmpeg on PATH and a 32, 44.1 or 48 kHz backing. Give the comparison at least 400 ms of signal. In-memory intervals are limited to 32 million stereo frames. Use [guide tests](test/guides.test.mjs) for complete examples.

## Edit automation and stage a solo

Pass the following `automation` object to `stage_render_project` in `mix` mode or to an individual `render_native_batch.jobs[]` entry.

```json
{"automation":{"sourceHash":"<saved FLP SHA-256>",
  "edits":[{"channel":5,"insert":1,"slot":0,"param":7937,
    "points":[{"tick":0,"value":0},{"tick":288,"value":0.75},{"tick":480,"value":0},{"tick":768,"value":0}]}],
  "releases":[{"channel":5,"insert":1,"slot":0,"param":7937,"tick":480,"value":0}],
  "focus":{"channels":[2],"startTick":288,"endTick":576,"prerollTicks":96}
}}
```

Each edit replaces one existing, enabled, singly linked linear curve with ordered absolute points spanning both clip boundaries. Omit `focus` for a full-length edit. For matched solos, stage one focus with empty `edits` and one with the requested edit. Use separate fresh directories. The copy retains routing and links and rebases pattern trims and active automation, including delayed sends. Include sufficient preroll for held notes and effect history. Focus supports one constant-meter FL 25 Playlist with known tempo, selected pattern instruments and unambiguous linear clips. Unsupported shapes, ambiguous links or failed releases block editing. Processing history and free-running plug-ins can change a solo's sound.

Native jobs require an idle Windows host, insert and master processing, and a single-output profile. The job rechecks the staged recipe before issuing a print manifest. For an existing pinned mix, add `focusProof:{sourcePath,automation,offsetTick}` to `verify_render_set`. The optional offset locates one excerpt in a longer A/B print. It checks the actual render FLP's enabled notes, links, mixer, instrument state, active curves, timing and WAV coverage. Keep the paired hashes from the render itself. A WAV alone cannot establish the controller settings used. See [focused print tests](test/focus.test.mjs).
