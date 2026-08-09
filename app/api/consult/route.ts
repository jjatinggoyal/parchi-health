import { NextRequest, NextResponse } from "next/server";
import { transcribeLong, chatJson, salvageArray } from "@/lib/sarvam";

export const maxDuration = 120;

/**
 * Reconcile the written prescription against what was actually said in the room.
 *
 * The two sources fail differently — that is the whole point. Vision misreads
 * handwriting (we measured "Metfomin", "hBAle", "ABS"); speech misses words the
 * doctor mumbled but nails drug names spoken aloud. Agreement across two
 * independent modalities is worth far more than two passes over the same image.
 */
const RECONCILE_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: [
              "medication",
              "investigation",
              "diagnosis",
              "diet",
              "rest",
              "instruction",
              "followup",
              "warning",
            ],
          },
          fact: { type: "string" },
          detail: { type: "string" },
          source: { type: "string", enum: ["both", "paper", "spoken"] },
        },
        required: ["category", "fact", "detail", "source"],
        additionalProperties: false,
      },
    },
    conflicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          topic: { type: "string" },
          paper: { type: "string" },
          spoken: { type: "string" },
        },
        required: ["topic", "paper", "spoken"],
        additionalProperties: false,
      },
    },
    patient_reported: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["facts", "conflicts", "patient_reported"],
  additionalProperties: false,
};

/**
 * Speaker attribution.
 *
 * Sarvam's true diarization lives only on the Batch STT API, which is async and
 * needs the finished file — incompatible with live segment streaming. In a
 * consultation the roles are strongly marked linguistically (one party asks and
 * prescribes, the other reports symptoms), so the LLM separates turns reliably
 * from the transcript alone.
 */
const TURNS_SCHEMA = {
  type: "object",
  properties: {
    turns: {
      type: "array",
      items: {
        type: "object",
        properties: {
          speaker: { type: "string", enum: ["doctor", "patient", "other"] },
          text: { type: "string" },
        },
        required: ["speaker", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["turns"],
  additionalProperties: false,
};

const TURNS_SYSTEM = `Split an Indian doctor-patient consultation transcript into speaker turns.

The transcript has no speaker labels — infer them from what is said:
- doctor  : asks diagnostic questions, explains causes, prescribes, gives instructions
- patient : describes symptoms, answers questions, asks what to avoid
- other   : an attendant or family member, only when clearly a third person

Preserve the original wording exactly, including code-mixed Hindi/English. Do not
translate, summarise or reorder. Merge consecutive sentences by the same speaker
into one turn.`;

type Turns = { turns: { speaker: "doctor" | "patient" | "other"; text: string }[] };

type Reconciled = {
  facts: { category: string; fact: string; detail: string; source: "both" | "paper" | "spoken" }[];
  conflicts: { topic: string; paper: string; spoken: string }[];
  patient_reported: string[];
};

const SYSTEM = `You reconcile an Indian OPD consultation against the written prescription from the same visit.

You receive two independent sources:
  PAPER  — fields extracted by OCR from the handwritten prescription. OCR mangles
           handwriting: drug names, dates and free text are often wrong.
  SPOKEN — a transcript of the consultation. Code-mixed Hindi/English is normal.
           Speech is reliable for drug names and instructions said aloud, but the
           doctor may not have voiced everything they wrote.

Produce one merged, patient-facing picture:
- source "both"   : the fact appears in BOTH sources. Highest confidence. Prefer the
                    SPOKEN spelling of drug names, since OCR misreads handwriting.
- source "paper"  : written but never said aloud.
- source "spoken" : said aloud but never written. These matter most — instructions
                    like "after food", warnings and diet advice are almost never
                    written down, and are exactly what the patient forgets.

Capture EVERYTHING actionable, not just the drugs. Doctors give most of their real
guidance verbally and none of it reaches the prescription pad. Look specifically for:
- diet     : foods to eat or avoid ("no cold water", "avoid fried food", "drink warm liquids")
- rest     : rest, time off work, activity limits
- warning  : symptoms that mean come back urgently, or side effects to expect
- followup : when to return, and what to bring
Create a fact for each of these whenever the doctor mentions them, even in passing.
- conflicts       : the two sources genuinely contradict each other (different dose,
                    frequency or duration). Do not invent conflicts from silence —
                    one source being quiet is not a contradiction.
- patient_reported: symptoms or concerns the PATIENT stated, not the doctor.

Write "fact" and "detail" in plain English a non-medical adult understands. Never add
clinical advice that is not present in one of the sources.

Be compact. At most 10 facts. Keep "fact" under 12 words and "detail" under 20 words.
Merge related instructions about the same medicine into one fact rather than splitting
them across several.`;

export async function POST(req: NextRequest) {
  try {
    const form = await req.formData();
    const audio = form.get("audio");
    const liveTranscript = form.get("transcript");
    const started = Date.now();

    // Two entry points: a finished recording to transcribe here, or a transcript
    // already assembled live from streamed segments. The live path skips STT
    // entirely, so "Finish" returns in the time one LLM call takes.
    let stt: { transcript: string; language_code: string | null; chunks: number; durationSec: number };

    if (typeof liveTranscript === "string" && liveTranscript.trim()) {
      stt = {
        transcript: liveTranscript.trim(),
        language_code: (form.get("language") as string) || null,
        chunks: Number(form.get("segments") ?? 0),
        durationSec: Number(form.get("seconds") ?? 0),
      };
    } else if (audio instanceof Blob) {
      // codemix keeps English drug names in Latin script inside Hindi speech,
      // which is exactly how Indian doctors talk. Real consultations run minutes,
      // so this splits past the 30s REST cap and stitches the pieces.
      stt = await transcribeLong(audio, (audio as File).name || "consult.wav", "codemix");
    } else {
      return NextResponse.json({ error: "provide audio or a transcript" }, { status: 400 });
    }

    const priorRaw = form.get("analysis");
    const prior = typeof priorRaw === "string" && priorRaw ? JSON.parse(priorRaw) : null;

    const paperSummary = prior
      ? JSON.stringify(
          {
            investigations: (prior.investigations ?? [])
              .map((i: { canonical: string | null; raw: string }) => i.canonical ?? i.raw)
              .filter(Boolean),
            medications: prior.medications ?? [],
            diagnosis: prior.diagnosis ?? null,
            chiefComplaint: prior.chiefComplaint ?? null,
            vitals: prior.vitals ?? null,
            advice: prior.advice ?? [],
            followUp: prior.followUp ?? null,
          },
          null,
          1
        )
      : "(no prescription was photographed — rely on the transcript alone)";

    const prompt = `PAPER (OCR of the prescription):\n${paperSummary}\n\nSPOKEN (consultation transcript):\n${stt.transcript}`;

    // Attribution does not depend on the reconciliation, so start it now and
    // collect it later — running the two LLM calls in series doubled latency.
    const turnsPromise = chatJson<Turns>(TURNS_SYSTEM, stt.transcript, TURNS_SCHEMA, "speaker_turns", 4000)
      .then((t) => t.turns ?? [])
      .catch((e) => {
        const err = e as Error & { raw?: string };
        return err.raw ? (salvageArray(err.raw, "turns") as Turns["turns"]) : [];
      });

    let merged: Reconciled = { facts: [], conflicts: [], patient_reported: [] };
    let reconcileError: string | null = null;

    // Two distinct failure modes, both seen in production:
    //   1. transient "fetch failed" right after the parallel STT uploads → pause and retry
    //   2. finish_reason=length → the answer genuinely exceeds Starter's 4096 cap
    // Shrinking max_tokens makes (2) worse, so hold the budget at the ceiling and
    // ask for a shorter answer instead. If it still truncates, salvage the facts
    // that did complete rather than showing the user nothing.
    // Asking for the wider category set makes the answer long enough to overflow
    // Starter's 4096-token ceiling on the first try, so lead with the compact
    // instruction rather than discovering truncation and retrying.
    const BRIEF =
      '\n\nIMPORTANT: return at most 9 facts. Keep every "detail" under 14 words. ' +
      "Merge related instructions about the same medicine into a single fact.";
    const BRIEFER =
      '\n\nIMPORTANT: return at most 6 facts. Keep every "detail" under 10 words. ' +
      "Prioritise medications, diet and follow-up over everything else.";

    for (const [attempt, extra] of [BRIEF, BRIEFER, BRIEFER].entries()) {
      try {
        merged = await chatJson<Reconciled>(
          SYSTEM + extra,
          prompt,
          RECONCILE_SCHEMA,
          "consultation_reconciliation",
          4000
        );
        reconcileError = null;
        break;
      } catch (e) {
        const err = e as Error & { raw?: string };
        reconcileError = err.message ?? "reconciliation failed";

        if (err.raw) {
          const facts = salvageArray(err.raw, "facts") as Reconciled["facts"];
          if (facts.length) {
            merged = {
              facts,
              conflicts: salvageArray(err.raw, "conflicts") as Reconciled["conflicts"],
              patient_reported: [],
            };
            reconcileError = `recovered ${facts.length} facts from a truncated response`;
          }
        }
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      }
    }

    // Kicked off before the reconciliation; collect it now.
    const turns = await turnsPromise;

    const spokenOnly = merged.facts.filter((f) => f.source === "spoken");

    return NextResponse.json({
      elapsedMs: Date.now() - started,
      transcript: stt.transcript,
      detectedLanguage: stt.language_code,
      audio: { seconds: Math.round(stt.durationSec), chunks: stt.chunks },
      turns,
      reconcileError,
      ...merged,
      stats: {
        total: merged.facts.length,
        confirmedByBoth: merged.facts.filter((f) => f.source === "both").length,
        spokenOnly: spokenOnly.length,
        paperOnly: merged.facts.filter((f) => f.source === "paper").length,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
