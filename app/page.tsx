"use client";

import { useRef, useState } from "react";
import { WavRecorder } from "@/lib/recorder";

type Snap = { raw: string; canonical: string | null; score: number; confident: boolean };
type Med = { name: string; rawName: string; strength?: string; frequency?: string; duration?: string; matched: boolean };
type Reminder = { kind: "dose" | "refill" | "appointment"; medication?: string; at: string; message: string };
type Reading = { source: string; patient_name: string | null; visit_date: string | null; investigations: string[] };
type Fact = { category: string; fact: string; detail: string; source: "both" | "paper" | "spoken" };

type Consult = {
  elapsedMs: number;
  transcript: string;
  detectedLanguage: string | null;
  facts: Fact[];
  conflicts: { topic: string; paper: string; spoken: string }[];
  patient_reported: string[];
  turns: { speaker: "doctor" | "patient" | "other"; text: string }[];
  stats: { total: number; confirmedByBoth: number; spokenOnly: number; paperOnly: number };
};

type Analysis = {
  elapsedMs: number;
  readings: { crosscheckOk: boolean; a: Reading; b: Reading | null };
  patient: { name: string | null; age: string | null; visitDate: string | null };
  provider: { doctor: string | null; hospital: string | null };
  diagnosis: string | null;
  chiefComplaint: string | null;
  vitals: Record<string, string> | null;
  advice: string[];
  investigations: Snap[];
  medications: Med[];
  followUp: string | null;
  schedule: { reminders: Reminder[]; summary: { medication: string; label: string; totalDoses: number; runsOutOn: string | null }[] };
  conflicts: { field: string; readingA: string; readingB: string }[];
  uncertain: string[];
  ocrText: string;
};

const LANGUAGES = [
  { code: "hi-IN", label: "हिन्दी" },
  { code: "kn-IN", label: "ಕನ್ನಡ" },
  { code: "ta-IN", label: "தமிழ்" },
  { code: "te-IN", label: "తెలుగు" },
  { code: "mr-IN", label: "मराठी" },
  { code: "bn-IN", label: "বাংলা" },
  { code: "gu-IN", label: "ગુજરાતી" },
  { code: "en-IN", label: "English" },
];

/** Patient-facing grouping, each with its own accent so the page scans fast. */
const GROUPS: { key: string; icon: string; title: string; cats: string[]; tint: string; ring: string }[] = [
  { key: "meds", icon: "💊", title: "Medicines to take", cats: ["medication"], tint: "bg-rose-50 dark:bg-rose-950/30", ring: "ring-rose-100 dark:ring-rose-900/40" },
  { key: "tests", icon: "🧪", title: "Tests to get done", cats: ["investigation"], tint: "bg-violet-50 dark:bg-violet-950/30", ring: "ring-violet-100 dark:ring-violet-900/40" },
  { key: "diet", icon: "🍽️", title: "Food to avoid", cats: ["diet"], tint: "bg-amber-50 dark:bg-amber-950/30", ring: "ring-amber-100 dark:ring-amber-900/40" },
  { key: "rest", icon: "😴", title: "Rest and activity", cats: ["rest"], tint: "bg-sky-50 dark:bg-sky-950/30", ring: "ring-sky-100 dark:ring-sky-900/40" },
  { key: "warn", icon: "⚠️", title: "Watch out for", cats: ["warning"], tint: "bg-red-50 dark:bg-red-950/30", ring: "ring-red-100 dark:ring-red-900/40" },
  { key: "next", icon: "📅", title: "Next visit", cats: ["followup"], tint: "bg-emerald-50 dark:bg-emerald-950/30", ring: "ring-emerald-100 dark:ring-emerald-900/40" },
  // "diagnosis" is deliberately absent — it gets its own card at the top.
  { key: "other", icon: "📌", title: "Also remember", cats: ["instruction"], tint: "bg-stone-50 dark:bg-stone-900/50", ring: "ring-stone-100 dark:ring-stone-800" },
];

export default function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [language, setLanguage] = useState("hi-IN");
  const [error, setError] = useState<string | null>(null);

  const [consented, setConsented] = useState(false);
  const [recording, setRecording] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [consult, setConsult] = useState<Consult | null>(null);
  const [liveSegments, setLiveSegments] = useState<string[]>([]);
  const [transcriptSeconds, setTranscriptSeconds] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioBusy, setAudioBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [nowPlaying, setNowPlaying] = useState<string | null>(null);
  const [spokenText, setSpokenText] = useState<string | null>(null);

  const recorderRef = useRef<WavRecorder | null>(null);
  const liveRef = useRef<string[]>([]);
  const recordingRef = useRef(false);

  /* ------------------------------------------------------------------ audio */

  function stopAudio() {
    const a = audioRef.current;
    if (a) {
      a.pause();
      a.currentTime = 0;
    }
    setPlaying(false);
    setNowPlaying(null);
  }

  function togglePause() {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      void a.play();
      setPlaying(true);
    } else {
      a.pause();
      setPlaying(false);
    }
  }

  async function playBase64(b64: string, label: string) {
    const a = audioRef.current;
    if (!a) return;
    a.src = `data:audio/wav;base64,${b64}`;
    setNowPlaying(label);
    setPlaying(true);
    await a.play();
  }

  /* -------------------------------------------------------------- recording */

  async function startRecording() {
    setError(null);
    setLiveSegments([]);
    liveRef.current = [];
    try {
      const rec = new WavRecorder();
      await rec.startStreaming(async (wav, index) => {
        try {
          const fd = new FormData();
          fd.append("audio", wav, `segment-${index}.wav`);
          fd.append("index", String(index));
          const res = await fetch("/api/transcribe-chunk", { method: "POST", body: fd });
          const body = await res.json();
          if (body.transcript) {
            liveRef.current = [...liveRef.current, body.transcript];
            setLiveSegments(liveRef.current);
          }
        } catch {
          /* a dropped segment must not stop the recording */
        }
      }, 12);
      recorderRef.current = rec;
      recordingRef.current = true;
      setRecording(true);
    } catch {
      setError("Could not use the microphone. Please allow access and try again.");
    }
  }

  async function stopRecording() {
    const rec = recorderRef.current;
    if (!rec) return;
    const seconds = Math.round(rec.seconds);
    rec.stop();
    recorderRef.current = null;
    recordingRef.current = false;
    setRecording(false);

    const transcript = liveRef.current.join(" ").trim();
    if (!transcript) {
      setError("We could not hear anything. Please try recording again.");
      return;
    }
    setTranscriptSeconds(seconds);
    await reconcile(transcript, seconds, analysis);
  }

  async function reconcile(transcript: string, seconds: number, withAnalysis: Analysis | null) {
    setReconciling(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("transcript", transcript);
      fd.append("segments", String(liveRef.current.length));
      fd.append("seconds", String(seconds));
      if (withAnalysis) fd.append("analysis", JSON.stringify(withAnalysis));
      const res = await fetch("/api/consult", { method: "POST", body: fd });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Something went wrong");
      setConsult(body);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not put this together");
    } finally {
      setReconciling(false);
    }
  }

  /* ----------------------------------------------------------- prescription */

  function onPick(f: File | null) {
    if (!f) return;
    const isPdf = f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf");
    setFile(f);
    setPreview(isPdf ? null : URL.createObjectURL(f));
    setAnalysis(null);
    setError(null);
    void analyze(f);
  }

  async function analyze(picked?: File) {
    const target = picked ?? file;
    if (!target) return;
    setLoading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", target);
      const res = await fetch("/api/analyze", { method: "POST", body: fd });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not read the prescription");
      setAnalysis(body);

      // If a recording is still running, do NOT reconcile yet — doing so would
      // set `consult` mid-recording and unmount the stop button.
      const transcript = liveRef.current.join(" ").trim();
      if (transcript && !recordingRef.current) await reconcile(transcript, transcriptSeconds, body);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setLoading(false);
    }
  }

  /* ------------------------------------------------------------ narration */

  function buildSummary(): string {
    if (consult?.facts.length) return consult.facts.map((f) => `${f.fact}. ${f.detail}`).join(" ");
    if (!analysis) return "";
    const parts: string[] = [];
    const tests = analysis.investigations.filter((i) => i.canonical).map((i) => i.canonical);
    if (tests.length) parts.push(`The doctor has asked for these tests: ${tests.join(", ")}.`);
    for (const m of analysis.medications) {
      parts.push(`Take ${m.name}${m.frequency ? `, ${m.frequency}` : ""}${m.duration ? `, for ${m.duration}` : ""}.`);
    }
    return parts.join(" ");
  }

  async function readAloud() {
    const text = buildSummary();
    if (!text) return;
    setAudioBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, language }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not read this out");
      setSpokenText(body.spokenText);
      await playBase64(body.audio, "summary");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read this out");
    } finally {
      setAudioBusy(false);
    }
  }

  async function playReminderCall(r: Reminder) {
    setAudioBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/reminder-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: r.kind,
          medication: r.medication ?? null,
          doctor: analysis?.provider.doctor ?? null,
          language,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not play the call");
      setSpokenText(body.spokenText);
      await playBase64(body.audio, r.at);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not play the call");
    } finally {
      setAudioBusy(false);
    }
  }

  /* ----------------------------------------------------------------- derived */

  const hasResults = Boolean(consult?.facts.length || analysis);
  const grouped = GROUPS.map((g) => ({
    ...g,
    items: (consult?.facts ?? []).filter((f) => g.cats.includes(f.category)),
  })).filter((g) => g.items.length > 0);

  const diagnosisText =
    (analysis?.diagnosis && analysis.diagnosis.trim()) ||
    (consult?.facts.find((f) => f.category === "diagnosis")?.fact ?? "") ||
    "";

  const vitalsList = Object.entries(analysis?.vitals ?? {}).filter(([, v]) => v && String(v).trim());

  const needsChecking = [
    ...(consult?.conflicts ?? []).map((c) => `${c.topic}: was it “${c.paper}” or “${c.spoken}”?`),
    ...(analysis?.conflicts ?? []).map((c) => `Is the ${c.field.replace("_", " ")} “${c.readingA}” or “${c.readingB}”?`),
  ];

  const steps = [
    { label: "Conversation", done: Boolean(consult), active: recording },
    { label: "Prescription", done: Boolean(analysis), active: loading },
  ];

  return (
    <main className="mx-auto min-h-screen max-w-xl px-5 py-8 pb-32">
      {/* Header */}
      <header className="mb-6 flex items-center gap-3">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500 to-emerald-500 text-lg shadow-lg shadow-sky-500/20">
          <span>🩺</span>
        </div>
        <div>
          <h1 className="text-[22px] font-semibold leading-tight tracking-tight">Parchi</h1>
          <p className="text-[13px] text-[color:var(--muted)]">Understand what your doctor told you</p>
        </div>
      </header>

      {/* Progress */}
      <div className="mb-5 flex gap-2">
        {steps.map((s) => (
          <div key={s.label} className="flex-1">
            <div
              className={`h-1.5 rounded-full transition-all duration-500 ${
                s.done ? "bg-emerald-500" : s.active ? "bg-sky-400 shimmer" : "bg-[color:var(--border)]"
              }`}
            />
            <div className="mt-1.5 flex items-center gap-1 text-[11px] text-[color:var(--muted)]">
              {s.done && <span className="text-emerald-500">✓</span>}
              {s.label}
            </div>
          </div>
        ))}
      </div>

      {/* Record */}
      {(!consult || recording) && (
        <section className="card rise p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-[17px] font-semibold">Record your visit</h2>
              <p className="mt-1 text-[13px] leading-relaxed text-[color:var(--muted)]">
                {analysis
                  ? "Your doctor said more than they wrote. Record it and we'll add what's missing."
                  : "Doctors say much more than they write down."}
              </p>
            </div>
            <span className="text-2xl">🎙️</span>
          </div>

          <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-xl bg-[color:var(--background)] p-3 text-[13px] text-[color:var(--muted)]">
            <input
              type="checkbox"
              checked={consented}
              onChange={(e) => setConsented(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-emerald-600"
            />
            <span>My doctor and I both agree to this being recorded.</span>
          </label>

          <button
            onClick={recording ? stopRecording : startRecording}
            disabled={!consented || reconciling}
            className={`mt-4 flex w-full items-center justify-center gap-2.5 rounded-2xl px-4 py-4 text-[15px] font-medium transition-all disabled:opacity-40 ${
              recording
                ? "halo bg-rose-600 text-white"
                : "bg-gradient-to-br from-stone-900 to-stone-800 text-white shadow-lg shadow-stone-900/15 active:scale-[0.99] dark:from-white dark:to-stone-200 dark:text-stone-900"
            }`}
          >
            {recording ? (
              <>
                <span className="h-3 w-3 rounded-sm bg-white" />
                Stop and finish
              </>
            ) : reconciling ? (
              "Putting it together…"
            ) : (
              <>
                <span className="h-3 w-3 rounded-full bg-rose-500" />
                Start recording
              </>
            )}
          </button>

          {recording && (
            <div className="mt-3 flex items-center gap-2 text-[13px] font-medium text-rose-600">
              <span className="eq flex items-end gap-[3px]">
                <span /><span /><span />
              </span>
              Listening…
            </div>
          )}

          {liveSegments.length > 0 && (
            <div className="mt-3 max-h-32 overflow-y-auto rounded-xl bg-[color:var(--background)] p-3.5 text-[13px] leading-relaxed text-[color:var(--muted)]">
              {liveSegments.join(" ")}
              {recording && <span className="ml-0.5 animate-pulse">▌</span>}
            </div>
          )}
        </section>
      )}

      {/* Prescription */}
      <section className="card rise mt-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[17px] font-semibold">
              {analysis ? "Prescription added" : "Add your prescription"}
            </h2>
            <p className="mt-1 text-[13px] leading-relaxed text-[color:var(--muted)]">
              Take a photo when the doctor hands it to you.
            </p>
          </div>
          <span className="text-2xl">{analysis ? "✅" : "📄"}</span>
        </div>

        {(preview || file) && (
          <div className="mt-4 flex items-center gap-3 rounded-xl bg-[color:var(--background)] p-3">
            {preview ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={preview} alt="prescription" className="h-14 w-14 rounded-lg object-cover ring-1 ring-[color:var(--border)]" />
            ) : (
              <span className="text-2xl">📕</span>
            )}
            <span className="truncate text-[13px] text-[color:var(--muted)]">{file?.name}</span>
          </div>
        )}

        {loading && (
          <div className="mt-3 space-y-2">
            <div className="shimmer h-3 w-2/3 rounded-full" />
            <div className="shimmer h-3 w-1/2 rounded-full" />
            <p className="pt-1 text-[13px] text-[color:var(--muted)]">Reading the handwriting…</p>
          </div>
        )}

        <div className="mt-4 grid grid-cols-2 gap-2">
          <label className="cursor-pointer rounded-xl border border-[color:var(--border)] px-4 py-3.5 text-center text-[14px] font-medium transition-colors hover:bg-[color:var(--background)]">
            <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => onPick(e.target.files?.[0] ?? null)} />
            📷 Take photo
          </label>
          <label className="cursor-pointer rounded-xl border border-[color:var(--border)] px-4 py-3.5 text-center text-[14px] font-medium transition-colors hover:bg-[color:var(--background)]">
            <input type="file" accept="image/*,application/pdf,.pdf" className="hidden" onChange={(e) => onPick(e.target.files?.[0] ?? null)} />
            📎 Choose file
          </label>
        </div>
      </section>

      {error && (
        <p className="rise mt-4 rounded-2xl bg-red-50 px-4 py-3.5 text-[14px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
          {error}
        </p>
      )}

      {/* Visit summary */}
      {hasResults && (diagnosisText || analysis?.chiefComplaint || vitalsList.length > 0) && (
        <section className="rise mt-6 overflow-hidden rounded-[1.25rem] bg-gradient-to-br from-sky-500 to-emerald-600 p-[1px] shadow-lg shadow-sky-500/10">
          <div className="rounded-[1.2rem] bg-[color:var(--card)] p-5">
            <div className="text-[11px] font-semibold uppercase tracking-widest text-sky-600 dark:text-sky-400">
              {diagnosisText ? "Diagnosis" : "Why you came in"}
            </div>
            <p className="mt-1.5 text-[19px] font-medium leading-snug">{diagnosisText || analysis?.chiefComplaint}</p>
            {vitalsList.length > 0 && (
              <div className="mt-3.5 flex flex-wrap gap-2">
                {vitalsList.map(([k, v]) => (
                  <span key={k} className="rounded-lg bg-[color:var(--background)] px-2.5 py-1.5 text-[12px]">
                    <span className="text-[color:var(--muted)]">{k.toUpperCase()}</span>{" "}
                    <span className="font-semibold">{v}</span>
                  </span>
                ))}
              </div>
            )}
            {analysis?.patient.visitDate && (
              <div className="mt-3 text-[12px] text-[color:var(--muted)]">
                {analysis.provider.doctor ? `${analysis.provider.doctor} · ` : ""}
                {analysis.patient.visitDate}
              </div>
            )}
          </div>
        </section>
      )}

      {/* The plan */}
      {grouped.length > 0 && (
        <section className="mt-6">
          <h2 className="px-1 text-[17px] font-semibold">What you need to do</h2>
          <div className="mt-3 space-y-3">
            {grouped.map((g, gi) => (
              <div
                key={g.key}
                className={`card rise p-4 ring-1 ${g.ring}`}
                style={{ animationDelay: `${gi * 60}ms` }}
              >
                <div className="flex items-center gap-2.5">
                  <span className={`flex h-8 w-8 items-center justify-center rounded-xl text-[15px] ${g.tint}`}>
                    {g.icon}
                  </span>
                  <h3 className="text-[14px] font-semibold">{g.title}</h3>
                  <span className="ml-auto rounded-full bg-[color:var(--background)] px-2 py-0.5 text-[11px] text-[color:var(--muted)]">
                    {g.items.length}
                  </span>
                </div>
                <ul className="mt-3 space-y-3">
                  {g.items.map((f, n) => (
                    <li key={n} className="border-l-2 border-[color:var(--border)] pl-3">
                      <div className="text-[15px] font-medium leading-snug">{f.fact}</div>
                      {f.detail && <div className="mt-0.5 text-[13px] leading-relaxed text-[color:var(--muted)]">{f.detail}</div>}
                      {f.source === "spoken" && (
                        <div className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-sky-50 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:bg-sky-950/50 dark:text-sky-300">
                          🎙️ said aloud, not on the paper
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Prescription-only fallback */}
      {!grouped.length && analysis && (
        <section className="card rise mt-6 p-5">
          <h2 className="text-[15px] font-semibold">From your prescription</h2>
          <ul className="mt-3 space-y-2.5">
            {analysis.medications.map((m, n) => (
              <li key={n} className="flex gap-2.5">
                <span>💊</span>
                <div>
                  <div className="text-[15px] font-medium">{m.name}</div>
                  <div className="text-[13px] text-[color:var(--muted)]">
                    {[m.strength, m.frequency, m.duration].filter(Boolean).join(" · ")}
                  </div>
                </div>
              </li>
            ))}
            {analysis.investigations.filter((i) => i.canonical).map((i, n) => (
              <li key={`t${n}`} className="flex gap-2.5">
                <span>🧪</span>
                <span className="text-[15px]">{i.canonical}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Confirm */}
      {needsChecking.length > 0 && (
        <section className="rise mt-4 rounded-[1.25rem] border border-amber-200 bg-amber-50 p-5 dark:border-amber-900/50 dark:bg-amber-950/30">
          <div className="flex items-center gap-2">
            <span>🤔</span>
            <h2 className="text-[14px] font-semibold text-amber-900 dark:text-amber-200">Please double-check these</h2>
          </div>
          <p className="mt-1 text-[12px] text-amber-800/80 dark:text-amber-300/80">
            The handwriting wasn&apos;t clear, so we&apos;d rather ask than guess.
          </p>
          <ul className="mt-3 space-y-2 text-[14px] text-amber-900 dark:text-amber-200">
            {needsChecking.map((q, n) => (
              <li key={n} className="rounded-lg bg-white/60 px-3 py-2 dark:bg-black/20">{q}</li>
            ))}
          </ul>
        </section>
      )}

      {/* Listen */}
      {hasResults && (
        <section className="card rise mt-4 p-5">
          <div className="flex items-center gap-2">
            <span>🔊</span>
            <h2 className="text-[15px] font-semibold">Listen in your language</h2>
          </div>
          <div className="mt-3.5 flex flex-wrap gap-1.5">
            {LANGUAGES.map((l) => (
              <button
                key={l.code}
                onClick={() => setLanguage(l.code)}
                className={`rounded-full px-3.5 py-1.5 text-[14px] transition-all ${
                  language === l.code
                    ? "bg-stone-900 text-white shadow-md shadow-stone-900/15 dark:bg-white dark:text-stone-900"
                    : "bg-[color:var(--background)] text-[color:var(--muted)] hover:bg-[color:var(--border)]"
                }`}
              >
                {l.label}
              </button>
            ))}
          </div>
          <button
            onClick={readAloud}
            disabled={audioBusy}
            className="mt-4 w-full rounded-2xl bg-gradient-to-br from-sky-600 to-sky-700 px-4 py-4 text-[15px] font-medium text-white shadow-lg shadow-sky-600/20 transition-transform active:scale-[0.99] disabled:opacity-50"
          >
            {audioBusy && nowPlaying === null ? "Getting it ready…" : "Read it to me"}
          </button>
        </section>
      )}

      {/* Reminders */}
      {analysis && analysis.schedule.reminders.length > 0 && (
        <section className="card rise mt-4 p-5">
          <div className="flex items-center gap-2">
            <span>⏰</span>
            <h2 className="text-[15px] font-semibold">We&apos;ll call to remind you</h2>
          </div>
          <p className="mt-1 text-[12px] text-[color:var(--muted)]">Tap any reminder to hear the call.</p>
          <ul className="mt-3.5 space-y-2">
            {analysis.schedule.reminders.slice(0, 5).map((r, n) => (
              <li key={n} className="flex items-center gap-3 rounded-xl bg-[color:var(--background)] p-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[color:var(--card)] text-[15px]">
                  {r.kind === "dose" ? "💊" : r.kind === "refill" ? "🔁" : "🩺"}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px]">{r.message}</div>
                  <div className="text-[12px] text-[color:var(--muted)]">
                    {new Date(r.at).toLocaleString("en-IN", { weekday: "short", hour: "numeric", minute: "2-digit" })}
                  </div>
                </div>
                <button
                  onClick={() => playReminderCall(r)}
                  disabled={audioBusy}
                  className="shrink-0 rounded-full bg-emerald-600 px-3.5 py-2 text-[12px] font-medium text-white shadow-md shadow-emerald-600/20 transition-transform active:scale-95 disabled:opacity-40"
                >
                  📞 Hear it
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Technical detail */}
      {(consult || analysis) && (
        <details className="card rise mt-4 p-5">
          <summary className="cursor-pointer text-[14px] font-medium text-[color:var(--muted)]">
            How we checked this
          </summary>

          {consult && (
            <div className="mt-4">
              <p className="text-[12px] leading-relaxed text-[color:var(--muted)]">
                We read the prescription twice using different methods, then compared both against what was said out
                loud. Anything only one source knew is marked, and anything they disagreed on is asked about rather
                than guessed.
              </p>
              <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                {[
                  { n: consult.stats.confirmedByBoth, l: "on paper & said", c: "text-emerald-600 dark:text-emerald-400", bg: "bg-emerald-50 dark:bg-emerald-950/30" },
                  { n: consult.stats.spokenOnly, l: "only said aloud", c: "text-sky-600 dark:text-sky-400", bg: "bg-sky-50 dark:bg-sky-950/30" },
                  { n: consult.stats.paperOnly, l: "only on paper", c: "", bg: "bg-[color:var(--background)]" },
                ].map((s) => (
                  <div key={s.l} className={`rounded-xl p-3 ${s.bg}`}>
                    <div className={`text-xl font-semibold ${s.c}`}>{s.n}</div>
                    <div className="mt-0.5 text-[10px] uppercase tracking-wide text-[color:var(--muted)]">{s.l}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {consult?.turns?.length ? (
            <div className="mt-4 space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-widest text-[color:var(--muted)]">
                Who said what
              </div>
              {consult.turns.map((t, n) => (
                <div key={n} className={`flex ${t.speaker === "patient" ? "justify-end" : ""}`}>
                  <div
                    className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed ${
                      t.speaker === "doctor"
                        ? "rounded-bl-md bg-sky-50 text-sky-900 dark:bg-sky-950/50 dark:text-sky-200"
                        : "rounded-br-md bg-[color:var(--background)]"
                    }`}
                  >
                    <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide opacity-50">
                      {t.speaker === "doctor" ? "Doctor" : t.speaker === "patient" ? "You" : "Other"}
                    </div>
                    {t.text}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {analysis && (
            <div className="mt-4 grid grid-cols-2 gap-2 border-t border-[color:var(--border)] pt-3 text-[12px] text-[color:var(--muted)]">
              <div>Doctor: {analysis.provider.doctor ?? "—"}</div>
              <div>Visit: {analysis.patient.visitDate ?? "—"}</div>
            </div>
          )}
        </details>
      )}

      <footer className="mt-8 px-1 text-[11px] leading-relaxed text-[color:var(--muted)]">
        We don&apos;t diagnose or give medical advice. We only repeat what your doctor said and wrote, in your
        language. Always follow your doctor. Your recording and photo are processed and discarded, never stored.
      </footer>

      {/* Player */}
      {nowPlaying !== null && (
        <div className="fixed inset-x-0 bottom-0 border-t border-[color:var(--border)] bg-[color:var(--card)]/95 px-5 py-3 backdrop-blur-xl">
          <div className="mx-auto flex max-w-xl items-center gap-3">
            <button
              onClick={togglePause}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-sky-600 to-sky-700 text-white shadow-lg shadow-sky-600/25 transition-transform active:scale-95"
              aria-label={playing ? "Pause" : "Play"}
            >
              {playing ? "❚❚" : "▶"}
            </button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[12px] font-medium">
                {playing && (
                  <span className="eq flex items-end gap-[3px] text-sky-600">
                    <span /><span /><span />
                  </span>
                )}
                {playing ? "Playing" : "Paused"}
              </div>
              <div className="truncate text-[12px] text-[color:var(--muted)]">{spokenText ?? ""}</div>
            </div>
            <button onClick={stopAudio} className="shrink-0 px-1 text-[color:var(--muted)]" aria-label="Stop">
              ✕
            </button>
          </div>
        </div>
      )}

      <audio
        ref={audioRef}
        className="hidden"
        onEnded={() => { setPlaying(false); setNowPlaying(null); }}
        onPause={() => setPlaying(false)}
        onPlay={() => setPlaying(true)}
      />
    </main>
  );
}
