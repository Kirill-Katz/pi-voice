/**
 * pi-voice: F5 voice dictation for pi.
 *
 * F5 (or /voice-local) toggles recording:
 *   F5 #1 -> wait 20 ms -> ffmpeg avfoundation records 16 kHz mono s16le WAV
 *   F5 #2 -> stop ffmpeg -> run Parakeet ONCE on the finished WAV
 *         -> optional cleanup pass (deepseek-v4.1-flash-1214 on OpenRouter)
 *         -> insert only the final cleaned text into the prompt editor
 *
 * The transcript stays in the prompt editor (never auto-submitted).
 * A live mic-level animation is computed in-process from the growing WAV,
 * so no speech model runs until recording has stopped.
 *
 * Env knobs:
 *   PI_VOICE_CLEANUP=0        skip the LLM cleanup pass, insert the raw transcript
 *   PI_VOICE_DEVICE=<name>    audio input device name substring (default "AirPods")
 *   PI_VOICE_INPUT=:N         explicit avfoundation input index (skips device list)
 *   PI_VOICE_FFMPEG=<path>    ffmpeg binary (default "ffmpeg")
 *   PI_VOICE_PARAKEET=<path>  parakeet-mlx binary (default ~/.local/bin/parakeet-mlx)
 *   PI_VOICE_START_DELAY_MS   delay before ffmpeg starts (default 20)
 *   PARAKEET_MODEL=<repo>     Parakeet model override (passed to parakeet-mlx)
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const HOME = process.env.HOME ?? '';
const PARAKEET_BIN =
  process.env.PI_VOICE_PARAKEET ??
  (existsSync(join(HOME, '.local/bin/parakeet-mlx')) ? join(HOME, '.local/bin/parakeet-mlx') : 'parakeet-mlx');
const FFMPEG_BIN = process.env.PI_VOICE_FFMPEG ?? 'ffmpeg';
const DEVICE_NAME = process.env.PI_VOICE_DEVICE ?? 'AirPods';
const START_DELAY_MS = Number(process.env.PI_VOICE_START_DELAY_MS ?? 20) || 0;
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
  ctx: ExtensionContext;
  proc: ChildProcess;
  dir: string;
  wav: string;
  timer: ReturnType<typeof setTimeout>;
  baseText: string;
  sep: string;
  startedAt: number;
  level: number;
  anim: ReturnType<typeof setInterval> | undefined;
  dataOffset: number | null;
  meterOffset: number;
}

let activeRecording: Recording | null = null;
let transcribing = false;
let processingAnim: ReturnType<typeof setInterval> | undefined;
let cachedInput: string | undefined;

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
  return [`* REC ${time}   F5 to stop`, `[ ${wave} ]`];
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

// ---------- live mic level from the growing WAV ----------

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
  if (size <= rec.meterOffset) return;
  if (rec.dataOffset === null) {
    rec.dataOffset = findDataOffset(rec.wav);
    if (rec.dataOffset === null) return;
  }
  const start = Math.max(rec.meterOffset, rec.dataOffset);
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
  const rms = Math.sqrt(sum / count);
  rec.level = Math.max(0, Math.min(1, rms * 14));
}

// ---------- record / stop / transcribe ----------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  if (START_DELAY_MS > 0) await delay(START_DELAY_MS);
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
  ctx.ui.setStatus('voice', '● recording — F5 to stop');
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
    ctx.ui.notify('Voice: recording… (F5 or /voice-local to stop)', 'info');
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
    await stopProcess(rec.proc);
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

export default function (pi: ExtensionAPI) {
  const toggle = async (ctx: ExtensionContext) => {
    if (activeRecording) await stopAndTranscribe(ctx);
    else await startRecording(ctx);
  };

  pi.registerCommand('voice-local', {
    description: 'Toggle local dictation: record, then insert the cleaned transcript on stop',
    handler: async (_args, ctx) => {
      await toggle(ctx);
    },
  });

  pi.registerShortcut('f5', {
    description: 'Toggle local Parakeet dictation (fn+F5 on Mac)',
    handler: async (ctx) => {
      await toggle(ctx);
    },
  });

  pi.on('session_shutdown', async (_event, ctx) => {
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
      await stopProcess(rec.proc);
      try {
        rmSync(rec.dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
}
