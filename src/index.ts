/**
 * pi-voice: Ctrl+Shift+D voice dictation for pi.
 *
 * Ctrl+Shift+D (or /voice-local) toggles recording:
 *   Ctrl+Shift+D #1 -> warm CoreAudio helper (native/capture.swift, AUHAL input unit kept
 *            initialized and idle between recordings; start is ~6 ms instead of
 *            the ~200 ms cold ffmpeg/AVFoundation open) writes 16 kHz mono PCM
 *            (falls back to ffmpeg avfoundation if the helper cannot start)
 *   Ctrl+Shift+D #2 -> stop capture -> run Parakeet ONCE on the finished WAV
 *         -> optional cleanup pass (deepseek-v4.1-flash-1214 on OpenRouter)
 *         -> insert only the final cleaned text into the prompt editor
 *
 * The transcript stays in the prompt editor (never auto-submitted).
 * A live mic-level animation is driven by the captured PCM, so no speech
 * model runs until recording has stopped.
 *
 * The helper binary is built from native/capture.swift on first prewarm and
 * cached at ~/.cache/pi-voice/pi-voice-capture.
 *
 * Env knobs:
 *   PI_VOICE_CLEANUP=0        skip the LLM cleanup pass, insert the raw transcript
 *   PI_VOICE_CAPTURE=ffmpeg   force the ffmpeg avfoundation path (no warm helper)
 *   PI_VOICE_DEVICE=<name>    audio input device name substring (default "AirPods")
 *   PI_VOICE_INPUT=:N         ffmpeg fallback: explicit avfoundation input index
 *   PI_VOICE_FFMPEG=<path>    ffmpeg binary (default "ffmpeg")
 *   PI_VOICE_PARAKEET=<path>  parakeet-mlx binary (default ~/.local/bin/parakeet-mlx)
 *   PARAKEET_MODEL=<repo>     Parakeet model override (passed to parakeet-mlx)
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const HOME = process.env.HOME ?? '';
const PARAKEET_BIN =
  process.env.PI_VOICE_PARAKEET ??
  (existsSync(join(HOME, '.local/bin/parakeet-mlx')) ? join(HOME, '.local/bin/parakeet-mlx') : 'parakeet-mlx');
const FFMPEG_BIN = process.env.PI_VOICE_FFMPEG ?? 'ffmpeg';
const CAPTURE_SOURCE = fileURLToPath(new URL('../native/capture.swift', import.meta.url));
const CAPTURE_BIN = join(HOME, '.cache/pi-voice/pi-voice-capture');
const DEVICE_NAME = process.env.PI_VOICE_DEVICE ?? 'AirPods';
const MAX_RECORD_SECONDS = 120;
const CLEANUP_ENABLED = process.env.PI_VOICE_CLEANUP !== '0';
const CLEANUP_PROVIDER = 'openrouter';
const CLEANUP_MODEL_ID = 'deepseek/deepseek-v4.1-flash-1214';
const CLEANUP_TIMEOUT_MS = 20_000;

const CHILD_ENV = {
  ...process.env,
  PATH: [join(HOME, '.local/bin'), '/opt/homebrew/bin', process.env.PATH ?? ''].join(':'),
};

const CLEANUP_SYSTEM_PROMPT = [
  'You clean up dictated text into the prompt the user intended to write.',
  'Rules:',
  '- Remove filler words, false starts, repetitions and self-corrections; when the speaker corrects themselves (like "no wait, I meant X"), keep only the corrected version.',
  '- Keep the user\'s meaning, wording and language; fix punctuation and casing.',
  '- Fix obvious speech-recognition slips for technical terms when the intended word is clear from context (for example "powerbur" -> "powerbar").',
  '- Do not answer the prompt, do not add or remove content, do not explain. Output only the cleaned text.',
].join('\n');

interface Recording {
  mode: 'warm' | 'ffmpeg';
  ctx: ExtensionContext;
  warm?: WarmCapture;
  chunks?: Buffer[];
  proc?: ChildProcess;
  dir: string;
  wav: string;
  timer: ReturnType<typeof setTimeout>;
  baseText: string;
  sep: string;
  startedAt: number;
  level: number;
  anim: ReturnType<typeof setInterval> | undefined;
  dataOffset?: number | null;
  meterOffset?: number;
}

interface WarmCapture {
  proc: ChildProcess;
  chunks: Buffer[] | null;
  leftover: Buffer;
  levelSink: ((level: number) => void) | null;
  resolveStart: ((ok: boolean) => void) | null;
  resolveStop: (() => void) | null;
  lastError: string;
  exited: boolean;
}

let activeRecording: Recording | null = null;
let transcribing = false;
let processingAnim: ReturnType<typeof setInterval> | undefined;
let cachedInput: string | undefined;
let warmCapture: WarmCapture | null = null;
let warmReady: Promise<WarmCapture> | null = null;
let warmDisabled = process.env.PI_VOICE_CAPTURE === 'ffmpeg';

const WAVE_CHARS = ' .:-=+*#%@';
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function recordingWidgetLines(elapsedMs: number, micLevel: number): string[] {
  const seconds = Math.floor(elapsedMs / 1000);
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const t = elapsedMs / 90;
  const width = 24;
  // Idle wobble always shows the recorder is alive; louder speech pushes the wave up.
  const gain = 0.22 + 0.78 * Math.max(0, Math.min(1, micLevel));
  let wave = '';
  for (let i = 0; i < width; i++) {
    const v = (Math.sin(t * 0.5 + i * 0.6) + 1) / 2;
    const v2 = (Math.sin(t * 0.23 + i * 0.25 + 1.7) + 1) / 2;
    const level = Math.min(1, (v * 0.65 + v2 * 0.35) * gain);
    wave += WAVE_CHARS[Math.min(WAVE_CHARS.length - 1, Math.floor(level * (WAVE_CHARS.length - 1)))];
  }
  return [`* REC ${time}   Ctrl+Shift+D to stop`, `[ ${wave} ]`];
}

function stopRecordingWidget(ctx: ExtensionContext, rec: Recording): void {
  if (rec.anim) {
    clearInterval(rec.anim);
    rec.anim = undefined;
  }
  ctx.ui.setWidget('voice-recording', undefined);
}

function processingWidgetLines(elapsedMs: number, stage: string): string[] {
  const seconds = Math.floor(elapsedMs / 1000);
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const frame = SPINNER_FRAMES[Math.floor(elapsedMs / 90) % SPINNER_FRAMES.length];
  return [`${frame} ${stage} ${time}`, '[ speech to text — waiting for the cleaned transcript… ]'];
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, env: CHILD_ENV, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? 1 : 0;
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
    });
  });
}

async function resolveInputArgument(): Promise<string> {
  if (process.env.PI_VOICE_INPUT) return process.env.PI_VOICE_INPUT;
  if (cachedInput) return cachedInput;
  // ffmpeg exits non-zero on -list_devices; devices print to stderr.
  const { stderr } = await run(FFMPEG_BIN, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], 15_000);
  const audio: { index: number; name: string }[] = [];
  let inAudio = false;
  for (const line of stderr.split('\n')) {
    if (line.includes('AVFoundation audio devices:')) {
      inAudio = true;
      continue;
    }
    if (line.includes('AVFoundation video devices:')) {
      inAudio = false;
      continue;
    }
    if (!inAudio) continue;
    const m = line.match(/\]\s+\[(\d+)\]\s+(.+?)\s*(?:\[uid:|$)/);
    if (m) audio.push({ index: Number(m[1]), name: m[2].trim() });
  }
  if (audio.length === 0) throw new Error('no audio input devices found (avfoundation)');
  const wanted = DEVICE_NAME.toLowerCase();
  const pick = audio.find((d) => d.name.toLowerCase().includes(wanted)) ?? audio[0]!;
  cachedInput = `:${pick.index}`;
  return cachedInput;
}

async function transcribe(wav: string, dir: string): Promise<string> {
  const result = await run(PARAKEET_BIN, ['--output-format', 'txt', '--output-dir', dir, wav], 120_000);
  if (result.code !== 0) {
    throw new Error(`parakeet-mlx failed: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
  }
  const txtPath = join(dir, 'rec.txt');
  if (!existsSync(txtPath)) throw new Error(`parakeet-mlx produced no transcript file (${result.stderr.trim().slice(0, 200)})`);
  return readFileSync(txtPath, 'utf8').trim();
}

async function cleanupTranscript(ctx: ExtensionContext, raw: string): Promise<{ text: string; warning?: string }> {
  const registry = ctx.modelRegistry as unknown as {
    find?: (provider: string, modelId: string) => unknown;
    getApiKeyAndHeaders?: (model: unknown) => Promise<{ ok: boolean; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; error?: string }>;
    streamSimple?: (model: unknown, context: unknown, options: unknown) => { result: () => Promise<{ stopReason?: string; errorMessage?: string; content?: { type?: string; text?: string }[] }> };
  };
  if (!registry || typeof registry.streamSimple !== 'function' || typeof registry.getApiKeyAndHeaders !== 'function') {
    return { text: raw, warning: 'cleanup skipped: model registry unavailable' };
  }
  const model = (registry.find?.(CLEANUP_PROVIDER, CLEANUP_MODEL_ID) ?? ctx.model) as unknown;
  if (!model) return { text: raw, warning: 'cleanup skipped: no model available' };
  let auth: { ok: boolean; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; error?: string };
  try {
    auth = await registry.getApiKeyAndHeaders(model);
  } catch (error) {
    return { text: raw, warning: `cleanup skipped: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!auth.ok) return { text: raw, warning: `cleanup skipped: ${auth.error ?? 'no auth'}` };
  try {
    const request = {
      systemPrompt: CLEANUP_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: raw }], timestamp: Date.now() }],
    };
    const response = await registry
      .streamSimple(model, request, {
        apiKey: auth.apiKey,
        headers: auth.headers,
        env: auth.env,
        maxTokens: 1024,
        temperature: 0,
        reasoning: 'off',
        signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      })
      .result();
    if (response.stopReason === 'error') {
      return { text: raw, warning: `cleanup skipped: ${response.errorMessage ?? 'provider error'}` };
    }
    const text = (response.content ?? [])
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text!)
      .join('')
      .trim();
    return text ? { text } : { text: raw, warning: 'cleanup returned empty text' };
  } catch (error) {
    return { text: raw, warning: `cleanup skipped: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function stopProcess(proc: ChildProcess, graceMs = 2500): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    proc.once('close', done);
    try {
      // SIGINT lets ffmpeg flush and finalize the WAV header.
      proc.kill('SIGINT');
    } catch {
      /* already gone */
    }
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      setTimeout(done, 300);
    }, graceMs);
  });
}

// ---------- warm CoreAudio capture helper ----------

function pcmToWav(pcm: Buffer, rate = 16000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function captureBinaryIsStale(): boolean {
  if (!existsSync(CAPTURE_BIN)) return true;
  if (!existsSync(CAPTURE_SOURCE)) return false;
  try {
    return statSync(CAPTURE_SOURCE).mtimeMs > statSync(CAPTURE_BIN).mtimeMs;
  } catch {
    return false;
  }
}

async function ensureCaptureBinary(): Promise<string> {
  if (!existsSync(CAPTURE_SOURCE)) throw new Error('capture.swift missing');
  if (captureBinaryIsStale()) {
    mkdirSync(dirname(CAPTURE_BIN), { recursive: true });
    const result = await run('swiftc', ['-O', CAPTURE_SOURCE, '-o', CAPTURE_BIN], 120_000);
    if (result.code !== 0 || !existsSync(CAPTURE_BIN)) {
      throw new Error(`swiftc failed: ${(result.stderr || result.stdout).trim().slice(0, 200)}`);
    }
  }
  return CAPTURE_BIN;
}

function sendHelperLine(state: WarmCapture, line: string): void {
  try {
    state.proc.stdin?.write(`${line}\n`);
  } catch {
    /* helper already gone */
  }
}

async function spawnWarmCapture(): Promise<WarmCapture> {
  const binary = await ensureCaptureBinary();
  const proc = spawn(binary, ['--device', DEVICE_NAME], { env: CHILD_ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  const state: WarmCapture = {
    proc,
    chunks: null,
    leftover: Buffer.alloc(0),
    levelSink: null,
    resolveStart: null,
    resolveStop: null,
    lastError: '',
    exited: false,
  };

  let markReady: (() => void) | undefined;
  let failReady: ((error: Error) => void) | undefined;
  const readyPromise = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });

  let stderrBuffer = '';
  const handleStatus = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    if (line === 'READY') {
      markReady?.();
      markReady = undefined;
      failReady = undefined;
      return;
    }
    if (line === 'STARTED') {
      const resolve = state.resolveStart;
      state.resolveStart = null;
      resolve?.(true);
      return;
    }
    if (line === 'STOPPED') {
      const resolve = state.resolveStop;
      state.resolveStop = null;
      resolve?.();
      return;
    }
    if (line.startsWith('ERROR')) state.lastError = line;
  };

  proc.stderr?.on('data', (chunk) => {
    stderrBuffer += String(chunk);
    let index: number;
    while ((index = stderrBuffer.indexOf('\n')) >= 0) {
      const line = stderrBuffer.slice(0, index);
      stderrBuffer = stderrBuffer.slice(index + 1);
      handleStatus(line);
    }
  });

  proc.stdout?.on('data', (chunk: Buffer) => {
    const data = state.leftover.length ? Buffer.concat([state.leftover, chunk]) : chunk;
    const usable = data.length - (data.length % 2);
    state.leftover = usable === data.length ? Buffer.alloc(0) : Buffer.from(data.subarray(usable));
    if (usable === 0) return;
    const pcm = data.subarray(0, usable);
    if (state.levelSink) {
      let sum = 0;
      const count = usable / 2;
      for (let i = 0; i < usable; i += 2) {
        const v = pcm.readInt16LE(i) / 32768;
        sum += v * v;
      }
      state.levelSink(Math.min(1, Math.sqrt(sum / count) * 14));
    }
    if (state.chunks) state.chunks.push(Buffer.from(pcm));
  });

  proc.on('error', (error) => {
    state.lastError = error.message;
    failReady?.(error);
    markReady = undefined;
    failReady = undefined;
    state.resolveStart?.(false);
    state.resolveStart = null;
    state.resolveStop?.();
    state.resolveStop = null;
  });

  proc.on('close', () => {
    state.exited = true;
    if (warmCapture === state) {
      warmCapture = null;
      warmReady = null;
    }
    failReady?.(new Error(state.lastError || 'capture helper exited before READY'));
    markReady = undefined;
    failReady = undefined;
    state.resolveStart?.(false);
    state.resolveStart = null;
    state.resolveStop?.();
    state.resolveStop = null;
    const rec = activeRecording;
    if (rec && rec.mode === 'warm' && rec.warm === state) {
      // Helper died mid-recording: salvage whatever PCM was captured.
      void stopAndTranscribe(rec.ctx).catch(() => {});
    }
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    readyPromise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('capture helper READY timeout')), 4000);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  if (state.exited) throw new Error(state.lastError || 'capture helper exited');
  return state;
}

async function primeWarmInput(state: WarmCapture): Promise<void> {
  // Bluetooth input devices (AirPods) deliver ~0.8 s of zero-filled PCM on
  // their first start after switching out of A2DP playback. Start and discard
  // one short capture as soon as the helper is ready so the first real Ctrl+Shift+D
  // recording begins with actual audio instead of cutting the first words.
  let resolveSound: (() => void) | undefined;
  const heard = new Promise<void>((resolve) => {
    resolveSound = resolve;
  });
  state.chunks = null;
  state.levelSink = (level) => {
    if (level > 0) resolveSound?.();
  };
  try {
    const ok = await warmStartCapture(state);
    if (ok) await Promise.race([heard, delay(1500)]);
  } catch {
    /* best effort */
  } finally {
    state.levelSink = null;
    await warmStopCapture(state);
  }
}

function ensureWarmCapture(): Promise<WarmCapture> {
  if (warmCapture && !warmCapture.exited) return warmReady ?? Promise.resolve(warmCapture);
  if (warmDisabled) return Promise.reject(new Error('warm capture unavailable'));
  if (!warmReady) {
    warmReady = spawnWarmCapture()
      .then(async (state) => {
        warmCapture = state;
        await primeWarmInput(state);
        return state;
      })
      .catch((error) => {
        warmReady = null;
        warmDisabled = true;
        throw error;
      });
  }
  return warmReady;
}

function prewarmCapture(): void {
  if (process.platform !== 'darwin' || warmDisabled) return;
  void ensureWarmCapture().catch(() => {
    /* fall back to ffmpeg on Ctrl+Shift+D */
  });
}

function warmStartCapture(state: WarmCapture): Promise<boolean> {
  if (state.exited) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      state.resolveStart = null;
      resolve(ok);
    };
    state.resolveStart = finish;
    timer = setTimeout(() => finish(false), 1500);
    sendHelperLine(state, 'start');
  });
}

function warmStopCapture(state: WarmCapture): Promise<void> {
  if (state.exited) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      state.resolveStop = null;
      resolve();
    };
    state.resolveStop = finish;
    timer = setTimeout(finish, 800);
    sendHelperLine(state, 'stop');
  });
}

function shutdownWarmCapture(): void {
  const state = warmCapture;
  warmCapture = null;
  warmReady = null;
  if (!state || state.exited) return;
  sendHelperLine(state, 'quit');
  const proc = state.proc;
  setTimeout(() => {
    try {
      if (proc.exitCode === null) proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }, 300).unref?.();
}

// ---------- live mic level from the growing ffmpeg WAV ----------

function findDataOffset(path: string): number | null {
  try {
    const fd = openSync(path, 'r');
    const head = Buffer.alloc(4096);
    const n = readSync(fd, head, 0, 4096, 0);
    closeSync(fd);
    if (n < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    const marker = head.subarray(0, n).indexOf('data');
    if (marker < 0 || marker + 8 > n) return null;
    return marker + 8;
  } catch {
    return null;
  }
}

function updateLevelFromWav(rec: Recording): void {
  let size: number;
  try {
    size = statSync(rec.wav).size;
  } catch {
    return;
  }
  const meterOffset = rec.meterOffset ?? 0;
  if (size <= meterOffset) return;
  if (rec.dataOffset == null) {
    rec.dataOffset = findDataOffset(rec.wav);
    if (rec.dataOffset == null) return;
  }
  const start = Math.max(meterOffset, rec.dataOffset);
  if (size <= start) return;
  const length = Math.min(size - start, 64 * 1024);
  const buffer = Buffer.alloc(length);
  let fd: number;
  try {
    fd = openSync(rec.wav, 'r');
    readSync(fd, buffer, 0, length, start);
    closeSync(fd);
  } catch {
    return;
  }
  const usable = length - (length % 2);
  rec.meterOffset = start + usable;
  if (usable === 0) return;
  let sum = 0;
  const count = usable / 2;
  for (let i = 0; i < usable; i += 2) {
    const v = buffer.readInt16LE(i) / 32768;
    sum += v * v;
  }
  rec.level = Math.max(0, Math.min(1, Math.sqrt(sum / count) * 14));
}

// ---------- record / stop / transcribe ----------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startWarmRecording(
  ctx: ExtensionContext,
  baseText: string,
  sep: string,
  dir: string,
  wav: string,
): Promise<boolean> {
  if (process.platform !== 'darwin' || warmDisabled) return false;
  let state: WarmCapture;
  try {
    state = await ensureWarmCapture();
  } catch {
    return false;
  }
  const chunks: Buffer[] = [];
  state.chunks = chunks;
  state.leftover = Buffer.alloc(0);
  const timer = setTimeout(() => {
    void stopAndTranscribe(ctx);
  }, MAX_RECORD_SECONDS * 1000);
  const rec: Recording = {
    mode: 'warm',
    ctx,
    warm: state,
    chunks,
    dir,
    wav,
    timer,
    baseText,
    sep,
    startedAt: Date.now(),
    level: 0,
    anim: undefined,
  };
  state.levelSink = (level) => {
    if (activeRecording === rec) rec.level = level;
  };
  const ok = await warmStartCapture(state);
  if (!ok) {
    clearTimeout(timer);
    if (state.chunks === chunks) state.chunks = null;
    state.levelSink = null;
    return false;
  }
  rec.startedAt = Date.now();
  activeRecording = rec;
  ctx.ui.setStatus('voice', '● recording — Ctrl+Shift+D to stop');
  const paint = () => ctx.ui.setWidget('voice-recording', recordingWidgetLines(Date.now() - rec.startedAt, rec.level));
  paint();
  rec.anim = setInterval(paint, 100);
  ctx.ui.notify('Voice: recording… (Ctrl+Shift+D or /voice-local to stop)', 'info');
  return true;
}

async function startRecording(ctx: ExtensionContext): Promise<void> {
  if (transcribing) {
    ctx.ui.notify('Voice: still transcribing the previous recording…', 'warning');
    return;
  }
  if (activeRecording) {
    await stopAndTranscribe(ctx);
    return;
  }
  const baseText = ctx.ui.getEditorText();
  const sep = baseText.length > 0 && !/\s$/.test(baseText) ? ' ' : '';
  const dir = mkdtempSync(join(tmpdir(), 'pi-voice-'));
  const wav = join(dir, 'rec.wav');
  if (await startWarmRecording(ctx, baseText, sep, dir, wav)) return;
  // Fallback: cold ffmpeg avfoundation capture.
  let device: string;
  try {
    device = await resolveInputArgument();
  } catch (error) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    ctx.ui.notify(`Voice: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return;
  }
  const proc = spawn(
    FFMPEG_BIN,
    ['-hide_banner', '-loglevel', 'error', '-f', 'avfoundation', '-i', device, '-ac', '1', '-ar', '16000', '-sample_fmt', 's16', '-flush_packets', '1', '-y', wav],
    { env: CHILD_ENV, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  proc.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const timer = setTimeout(() => {
    void stopAndTranscribe(ctx);
  }, MAX_RECORD_SECONDS * 1000);
  const rec: Recording = {
    mode: 'ffmpeg',
    ctx,
    proc,
    dir,
    wav,
    timer,
    baseText,
    sep,
    startedAt: Date.now(),
    level: 0,
    anim: undefined,
    dataOffset: null,
    meterOffset: 0,
  };
  activeRecording = rec;
  ctx.ui.setStatus('voice', '● recording — Ctrl+Shift+D to stop');
  const paint = () => {
    updateLevelFromWav(rec);
    if (activeRecording === rec) ctx.ui.setWidget('voice-recording', recordingWidgetLines(Date.now() - rec.startedAt, rec.level));
  };
  paint();
  rec.anim = setInterval(paint, 100);
  await delay(700);
  if (activeRecording === rec && proc.exitCode !== null) {
    // ffmpeg died immediately (permission, bad device, missing binary)
    activeRecording = null;
    clearTimeout(timer);
    stopRecordingWidget(ctx, rec);
    ctx.ui.setStatus('voice', undefined);
    ctx.ui.notify(`Voice: recorder failed (${stderr.trim().split('\n').pop() || 'ffmpeg exited'})`, 'error');
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return;
  }
  if (activeRecording === rec) {
    ctx.ui.notify('Voice: recording… (Ctrl+Shift+D or /voice-local to stop)', 'info');
  }
}

async function stopAndTranscribe(ctx: ExtensionContext): Promise<void> {
  const rec = activeRecording;
  if (!rec) return;
  activeRecording = null;
  clearTimeout(rec.timer);
  transcribing = true;
  stopRecordingWidget(ctx, rec);

  // Show an animated processing indicator; the editor is untouched until the
  // transcript has been transcribed AND cleaned up.
  const startedAt = Date.now();
  let stage = 'transcribing';
  const paintProcessing = () => ctx.ui.setWidget('voice-processing', processingWidgetLines(Date.now() - startedAt, stage));
  const stopProcessing = () => {
    if (processingAnim) {
      clearInterval(processingAnim);
      processingAnim = undefined;
    }
    ctx.ui.setWidget('voice-processing', undefined);
  };
  ctx.ui.setStatus('voice', '… transcribing');
  paintProcessing();
  processingAnim = setInterval(paintProcessing, 100);
  try {
    if (rec.mode === 'warm') {
      const state = rec.warm;
      if (state) {
        await warmStopCapture(state);
        state.chunks = null;
        state.levelSink = null;
      }
      const chunks = rec.chunks ?? [];
      writeFileSync(rec.wav, pcmToWav(Buffer.concat(chunks)));
    } else {
      if (rec.proc) await stopProcess(rec.proc);
    }
    let size = 0;
    try {
      size = statSync(rec.wav).size;
    } catch {
      /* missing */
    }
    if (size < 2000) {
      ctx.ui.notify('Voice: no audio captured — check microphone permission or PI_VOICE_DEVICE', 'warning');
      return;
    }
    const raw = await transcribe(rec.wav, rec.dir);
    if (!raw) {
      ctx.ui.notify('Voice: no speech detected', 'warning');
      return;
    }
    let text = raw;
    let warning: string | undefined;
    if (CLEANUP_ENABLED) {
      stage = 'cleaning up';
      ctx.ui.setStatus('voice', '… cleaning up');
      paintProcessing();
      const result = await cleanupTranscript(ctx, raw);
      text = result.text;
      warning = result.warning;
    }
    stopProcessing();
    ctx.ui.setEditorText(rec.baseText + rec.sep + text);
    if (warning) ctx.ui.notify(`Voice: inserted transcript (${warning})`, 'warning');
    else ctx.ui.notify('Voice: transcript inserted into the prompt', 'info');
  } catch (error) {
    ctx.ui.notify(`Voice failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    stopProcessing();
    transcribing = false;
    ctx.ui.setStatus('voice', undefined);
    try {
      rmSync(rec.dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// Pi's TUI handles Shift+Ctrl+D as its global /debug shortcut before extension
// shortcuts reach the editor, so a registered ctrl+shift+d shortcut never fires
// there. Intercept the raw key sequence before the TUI sees it; the sequence
// encodings mirror Pi's matchesKey() checks for shift+ctrl+d.
function matchesCtrlShiftD(data: string): boolean {
  let match = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/.exec(data);
  if (match) {
    const codepoint = Number(match[1]);
    const modifier = (match[4] ? Number(match[4]) : 1) - 1;
    const eventType = match[5] ? Number(match[5]) : 1;
    if (eventType === 3) return false;
    const effectiveModifier = modifier & ~(64 + 128);
    return (codepoint === 100 || codepoint === 68) && effectiveModifier === 1 + 4;
  }
  match = /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
  if (match) {
    const codepoint = Number(match[2]);
    const modifier = Number(match[1]) - 1;
    return (codepoint === 100 || codepoint === 68) && modifier === 1 + 4;
  }
  return false;
}

export default function (pi: ExtensionAPI) {
  prewarmCapture();
  const toggle = async (ctx: ExtensionContext) => {
    if (activeRecording) await stopAndTranscribe(ctx);
    else await startRecording(ctx);
  };
  let stopTerminalInput: (() => void) | undefined;

  pi.on('session_start', (_event, ctx) => {
    stopTerminalInput?.();
    stopTerminalInput = ctx.ui.onTerminalInput((data) => {
      if (!matchesCtrlShiftD(data)) return undefined;
      void toggle(ctx);
      return { consume: true };
    });
  });

  pi.registerCommand('voice-local', {
    description: 'Toggle local dictation: record, then insert the cleaned transcript on stop',
    handler: async (_args, ctx) => {
      await toggle(ctx);
    },
  });

  pi.registerShortcut('ctrl+shift+d', {
    description: 'Toggle local Parakeet dictation (Ctrl+Shift+D)',
    handler: async (ctx) => {
      await toggle(ctx);
    },
  });

  pi.on('session_shutdown', async (_event, ctx) => {
    stopTerminalInput?.();
    stopTerminalInput = undefined;
    shutdownWarmCapture();
    if (processingAnim) {
      clearInterval(processingAnim);
      processingAnim = undefined;
      ctx?.ui.setWidget('voice-processing', undefined);
    }
    if (activeRecording) {
      const rec = activeRecording;
      activeRecording = null;
      clearTimeout(rec.timer);
      stopRecordingWidget(ctx, rec);
      if (rec.mode === 'warm') {
        if (rec.warm) {
          rec.warm.chunks = null;
          rec.warm.levelSink = null;
          sendHelperLine(rec.warm, 'stop');
        }
      } else if (rec.proc) {
        await stopProcess(rec.proc);
      }
      try {
        rmSync(rec.dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}
