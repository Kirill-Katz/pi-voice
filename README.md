# pi-voice

Voice dictation for [pi](https://pi.dev) on macOS.

Press **F5** (or run `/voice-local`) to start recording with `ffmpeg`, press **F5** again to stop. The finished WAV is transcribed once with local Parakeet (MLX), optionally cleaned up by an LLM pass, and the final text is inserted into the prompt editor (never auto-submitted).

## Requirements

- `ffmpeg` with AVFoundation input (macOS)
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

1. F5 waits 20 ms, then starts `ffmpeg avfoundation` recording to a 16 kHz mono s16le WAV.
2. During recording a wave animation is driven by the mic level read from the growing WAV in-process — no speech model runs while recording.
3. The second F5 stops ffmpeg (`SIGINT`, so the WAV header is finalized), then runs `parakeet-mlx` once on the complete file.
4. If cleanup is enabled, the raw transcript is cleaned up (filler removal, punctuation, obvious technical-term fixes).
5. Only the final text is inserted into the prompt editor.

## Environment variables

| Variable | Default | Effect |
|---|---|---|
| `PI_VOICE_CLEANUP` | `1` | Set to `0` to skip the LLM cleanup pass |
| `PI_VOICE_DEVICE` | `AirPods` | Audio input device name substring (falls back to first audio device) |
| `PI_VOICE_INPUT` | — | Explicit ffmpeg avfoundation input index, e.g. `:1` |
| `PI_VOICE_FFMPEG` | `ffmpeg` | ffmpeg binary path |
| `PI_VOICE_PARAKEET` | `~/.local/bin/parakeet-mlx` | parakeet-mlx binary path |
| `PI_VOICE_START_DELAY_MS` | `20` | Delay before ffmpeg starts |
| `PARAKEET_MODEL` | `mlx-community/parakeet-tdt-0.6b-v3` | Parakeet model repo |
