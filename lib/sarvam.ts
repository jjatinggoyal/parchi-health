/**
 * Thin Sarvam AI client.
 *
 * Every call here was verified live against api.sarvam.ai before being written.
 * Notes that cost us time, so they are recorded:
 *  - digitise output_format must be "md" or "html" (not "markdown")
 *  - extract schemas reject the "required" key at any level
 *  - /doc-ai results come back gzipped
 *  - speech-to-text auto-detect is language_code="unknown"; the realtime WS uses "auto"
 */

const BASE = "https://api.sarvam.ai";

function key(): string {
  const k = process.env.SARVAM_API_KEY;
  if (!k) throw new Error("SARVAM_API_KEY is not set");
  return k;
}

function authHeaders(extra: Record<string, string> = {}) {
  return { "api-subscription-key": key(), ...extra };
}

async function asJson(res: Response) {
  // Doc AI responses are gzipped; undici usually decompresses, but not always.
  const buf = Buffer.from(await res.arrayBuffer());
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    const { gunzipSync } = await import("node:zlib");
    return JSON.parse(gunzipSync(buf).toString("utf8"));
  }
}

/* ------------------------------------------------------------------ Doc AI */

export type DocAiPipeline = "digitise" | "extract";

async function startJob(pipeline: DocAiPipeline, form: FormData) {
  const res = await fetch(`${BASE}/doc-ai/v1/job/${pipeline}`, {
    method: "POST",
    headers: authHeaders(),
    body: form,
  });
  if (!res.ok) throw new Error(`${pipeline} failed ${res.status}: ${await res.text()}`);
  return (await res.json()) as { job_id: string; status: string };
}

async function awaitJob(jobId: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  const terminal = ["completed", "partially_completed", "failed", "rejected"];
  while (Date.now() < deadline) {
    const res = await fetch(`${BASE}/doc-ai/v1/job/${jobId}/status`, { headers: authHeaders() });
    const body = await res.json();
    if (terminal.includes(String(body.status).toLowerCase())) return body;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`job ${jobId} timed out`);
}

async function jobResults(jobId: string) {
  const res = await fetch(`${BASE}/doc-ai/v1/job/${jobId}/results`, { headers: authHeaders() });
  if (!res.ok) throw new Error(`results failed ${res.status}`);
  return asJson(res);
}

/** Full-page OCR. Returns flattened text plus the raw layout blocks. */
export async function digitise(file: Blob, filename: string, contentType = "mixed") {
  const form = new FormData();
  form.append("file", file, filename);
  form.append("auto_orient", "true");
  form.append("output_format", "md");
  form.append("language", "en-IN");
  form.append("content_type", contentType);

  const job = await startJob("digitise", form);
  await awaitJob(job.job_id);
  const out = await jobResults(job.job_id);

  const blocks = out?.documents?.[0]?.pages?.[0]?.blocks ?? [];
  const text = blocks
    .slice()
    .sort((a: { reading_order: number }, b: { reading_order: number }) => a.reading_order - b.reading_order)
    .map((b: { text: string }) => b.text)
    .join("\n");

  return { text, blocks };
}

/**
 * Schema-driven field extraction.
 * The schema must not contain "required" anywhere, and every property needs a
 * non-empty description — the API rejects it otherwise.
 */
export async function extract(file: Blob, filename: string, schema: object) {
  const form = new FormData();
  form.append("file", file, filename);
  form.append("auto_orient", "true");
  form.append("language", "en-IN");
  form.append("schema", JSON.stringify(schema));

  const job = await startJob("extract", form);
  await awaitJob(job.job_id);
  const out = await jobResults(job.job_id);

  return { result: out?.result ?? {}, annotations: out?.annotations ?? {} };
}

/* ------------------------------------------------------------------- Text */

export async function translate(input: string, target: string, source = "en-IN") {
  if (!input.trim()) return input;
  const res = await fetch(`${BASE}/translate`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      input,
      source_language_code: source,
      target_language_code: target,
      // Colloquial reads far better than formal when it is going to be spoken aloud.
      mode: "modern-colloquial",
      model: "mayura:v1",
    }),
  });
  if (!res.ok) return input; // never block the pipeline on a translation failure
  const body = await res.json();
  return body.translated_text ?? input;
}

export async function speak(text: string, languageCode: string, speaker = "ritu") {
  const res = await fetch(`${BASE}/text-to-speech`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      text: text.slice(0, 2400), // bulbul:v3 caps at 2500 chars
      language_code: languageCode,
      model: "bulbul:v3",
      speaker,
      speech_sample_rate: 22050,
    }),
  });
  if (!res.ok) throw new Error(`tts failed ${res.status}: ${await res.text()}`);
  const body = await res.json();
  return (body.audios ?? []).join("") as string; // base64 wav
}

export async function transcribe(audio: Blob, filename = "clip.wav", mode = "transcribe") {
  const form = new FormData();
  form.append("file", audio, filename);
  form.append("model", "saaras:v3");
  form.append("language_code", "unknown"); // NOT "auto" on this endpoint
  form.append("mode", mode);

  const res = await fetch(`${BASE}/speech-to-text`, { method: "POST", headers: authHeaders(), body: form });
  if (!res.ok) throw new Error(`stt failed ${res.status}: ${await res.text()}`);
  return (await res.json()) as { transcript: string; language_code: string | null };
}

/* -------------------------------------------------------------------- LLM */

/**
 * Transcribe audio of any length.
 *
 * The REST speech endpoint hard-caps at 30 seconds, but real consultations run
 * for minutes. Split the WAV on the PCM boundary, transcribe the pieces in
 * parallel, and stitch. Non-WAV input falls back to a single call.
 */
export async function transcribeLong(
  audio: Blob,
  filename = "clip.wav",
  mode = "codemix",
  chunkSeconds = 25
): Promise<{ transcript: string; language_code: string | null; chunks: number; durationSec: number }> {
  const buf = Buffer.from(await audio.arrayBuffer());
  const wav = parseWav(buf);

  if (!wav) {
    const one = await transcribe(audio, filename, mode);
    return { ...one, chunks: 1, durationSec: 0 };
  }

  const bytesPerSecond = wav.sampleRate * wav.channels * (wav.bitsPerSample / 8);
  const durationSec = wav.data.length / bytesPerSecond;

  if (durationSec <= 29) {
    const one = await transcribe(audio, filename, mode);
    return { ...one, chunks: 1, durationSec };
  }

  const chunkBytes = Math.floor(chunkSeconds * bytesPerSecond);
  const slices: Buffer[] = [];
  for (let offset = 0; offset < wav.data.length; offset += chunkBytes) {
    slices.push(wav.data.subarray(offset, Math.min(offset + chunkBytes, wav.data.length)));
  }

  const results = await Promise.all(
    slices.map((pcm, i) => {
      // Buffer is not a BlobPart under strict TS — hand Blob a plain Uint8Array.
      const bytes = new Uint8Array(wrapWav(pcm, wav.sampleRate, wav.channels, wav.bitsPerSample));
      const blob = new Blob([bytes], { type: "audio/wav" });
      return transcribe(blob, `part-${i}.wav`, mode).catch(() => ({ transcript: "", language_code: null }));
    })
  );

  return {
    transcript: results.map((r) => r.transcript).filter(Boolean).join(" ").trim(),
    language_code: results.find((r) => r.language_code)?.language_code ?? null,
    chunks: slices.length,
    durationSec,
  };
}

type WavInfo = { sampleRate: number; channels: number; bitsPerSample: number; data: Buffer };

/** Minimal RIFF walk — enough to find fmt and data, tolerant of extra chunks. */
function parseWav(buf: Buffer): WavInfo | null {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  let offset = 12;
  let fmt: { sampleRate: number; channels: number; bitsPerSample: number } | null = null;

  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === "fmt ") {
      fmt = {
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data" && fmt) {
      return { ...fmt, data: buf.subarray(body, Math.min(body + size, buf.length)) };
    }
    offset = body + size + (size % 2); // chunks are word-aligned
  }
  return null;
}

function wrapWav(pcm: Buffer, sampleRate: number, channels: number, bitsPerSample: number): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((channels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function chatJson<T>(
  system: string,
  user: string,
  schema: object,
  name: string,
  // Starter tier caps sarvam-105b at 4096; anything higher is a hard 400.
  maxTokens = 4000
): Promise<T> {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      model: "sarvam-105b",
      // Long reconciliations overflowed 3000 tokens and returned truncated JSON,
      // which failed to parse. Give it room.
      max_tokens: maxTokens,
      // Reasoning is on by default and its tokens eat max_tokens, which can
      // return content:null. We do not need it for extraction.
      reasoning_effort: null,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_schema", json_schema: { name, strict: true, schema } },
    }),
  });
  if (!res.ok) throw new Error(`chat failed ${res.status}: ${await res.text()}`);
  const body = await res.json();
  const choice = body?.choices?.[0];
  const content = choice?.message?.content;
  if (!content) {
    throw new Error(
      `chat returned no content (finish_reason=${choice?.finish_reason}); reasoning may have consumed max_tokens`
    );
  }
  try {
    return JSON.parse(content) as T;
  } catch {
    // Attach the raw text so callers can salvage a truncated response instead
    // of losing every fact the model did manage to emit.
    const err = new Error(
      `chat returned unparseable JSON (finish_reason=${choice?.finish_reason}, ` +
        `${content.length} chars, completion_tokens=${body?.usage?.completion_tokens}) — likely truncated`
    ) as Error & { raw?: string };
    err.raw = content;
    throw err;
  }
}

/**
 * Recover the complete objects from a truncated JSON array.
 *
 * Starter tier caps sarvam-105b at 4096 output tokens, and a busy consultation
 * genuinely overflows it. The response is a valid prefix, so walk it and keep
 * every element that closed cleanly.
 */
export function salvageArray(raw: string, key: string): unknown[] {
  const start = raw.indexOf(`"${key}"`);
  if (start === -1) return [];
  const open = raw.indexOf("[", start);
  if (open === -1) return [];

  const out: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let elementStart = -1;

  for (let i = open + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') inString = !inString;
    if (inString) continue;

    if (ch === "{") {
      if (depth === 0) elementStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && elementStart !== -1) {
        try {
          out.push(JSON.parse(raw.slice(elementStart, i + 1)));
        } catch {
          /* skip the malformed element */
        }
        elementStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  return out;
}
