# pi-voice

Voice dictation for [pi](https://pi.dev) on macOS.

Press **Ctrl+Shift+D** (or run `/voice-local`) to start recording, press **Ctrl+Shift+D** again to stop. The finished WAV is transcribed once with local Parakeet (MLX), optionally cleaned up by an LLM pass, and the final text is inserted into the prompt editor (never auto-submitted).

## Requirements

- macOS with Swift (`swiftc` from Xcode Command Line Tools) for the warm CoreAudio helper
- `ffmpeg` with AVFoundation input (fallback capture path)
- [parakeet-mlx](https://github.com/senstella/parakeet-mlx) CLI in `~/.local/bin` (or on `PATH`):
  `uv tool install parakeet-mlx`
- Optional cleanup pass: an OpenRouter model available in Pi (`deepseek/deepseek-v4.1-flash-1214`)

## Install

```sh
pi install git:github.com/Kirill-Katz/pi-voice
```

Or load a local checkout without copying:

```sh
pi install ~/dev/pi-voice
```

## Flow

1. At Pi startup a warm CoreAudio helper (`native/capture.swift`, compiled once to `~/.cache/pi-voice/pi-voice-capture`) initializes an AUHAL input unit and sits idle. It then runs one short, discarded prime capture: AirPods deliver ~0.85 s of zero-filled PCM on their first start after A2DP playback while switching to HFP input, so priming once at startup keeps the first real Ctrl+Shift+D recording from cutting the first words.
2. Ctrl+Shift+D sends `start` to the helper: `AudioOutputUnitStart` begins capturing real 16 kHz mono s16le audio in **~14–24 ms** on primed AirPods (buffer frame size is lowered to 128 frames while active; built-in mic is ~45–55 ms due to hardware start latency). If the helper is unavailable, it falls back to `ffmpeg avfoundation` (~235 ms to first audio).
3. During recording a wave animation is driven by the captured PCM level in-process — no speech model runs while recording.
4. The second Ctrl+Shift+D stops capture, writes the WAV, and runs `parakeet-mlx` once on the complete file.
5. If cleanup is enabled, the raw transcript is cleaned up (filler removal, punctuation, obvious technical-term fixes).
6. Only the final text is inserted into the prompt editor.

## Environment variables

| Variable | Default | Effect |
|---|---|---|
| `PI_VOICE_CLEANUP` | `1` | Set to `0` to skip the LLM cleanup pass |
| `PI_VOICE_CAPTURE` | `warm` | Set to `ffmpeg` to force the ffmpeg fallback path |
| `PI_VOICE_DEVICE` | `AirPods` | Audio input device name substring (falls back to default/first audio device) |
| `PI_VOICE_INPUT` | — | ffmpeg fallback: explicit avfoundation input index, e.g. `:1` |
| `PI_VOICE_FFMPEG` | `ffmpeg` | ffmpeg binary path |
| `PI_VOICE_PARAKEET` | `~/.local/bin/parakeet-mlx` | parakeet-mlx binary path |
| `PARAKEET_MODEL` | `mlx-community/parakeet-tdt-0.6b-v3` | Parakeet model repo |
