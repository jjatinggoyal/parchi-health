import { NextRequest, NextResponse } from "next/server";
import { digitise, extract, chatJson } from "@/lib/sarvam";
import { snapInvestigations, snap, looksLikeMedication, stripForm, sameDrug, MOLECULES, type SnapResult } from "@/lib/vocab";
import { buildSchedule, type Medication } from "@/lib/schedule";

export const maxDuration = 120;

/** No "required" key anywhere — the Doc AI extract endpoint rejects it. */
const EXTRACT_SCHEMA = {
  type: "object",
  properties: {
    patient_name: { type: "string", description: "Full name of the patient as handwritten on the form" },
    patient_age: { type: "string", description: "Age of the patient" },
    visit_date: { type: "string", description: "Date of the visit as written" },
    doctor_name: { type: "string", description: "Name of the treating doctor" },
    hospital_name: { type: "string", description: "Name of the hospital or clinic" },
    diagnosis: { type: "string", description: "Diagnosis recorded by the doctor, empty string if not written" },
    chief_complaint: {
      type: "string",
      description: "The presenting complaint or symptoms, often written after C/O. Empty if absent",
    },
    vitals: {
      type: "object",
      description: "Vital signs recorded on the form",
      properties: {
        bp: { type: "string", description: "Blood pressure such as 120/80, empty if absent" },
        pulse: { type: "string", description: "Pulse rate such as 90/min, empty if absent" },
        temperature: { type: "string", description: "Temperature, empty if absent" },
        weight: { type: "string", description: "Body weight, empty if absent" },
      },
    },
    advice: {
      type: "array",
      description: "Non-drug advice such as rest, diet, steam inhalation, gargling or activity restrictions",
      items: { type: "string", description: "A single piece of advice as written" },
    },
    investigations_advised: {
      type: "array",
      description: "Laboratory tests or investigations the doctor advised",
      items: { type: "string", description: "A single investigation or lab test name" },
    },
    medications: {
      type: "array",
      description: "Medicines prescribed to the patient",
      items: {
        type: "object",
        description: "A single prescribed medicine",
        properties: {
          name: { type: "string", description: "Drug or brand name as written" },
          strength: { type: "string", description: "Strength such as 500mg, empty if absent" },
          frequency: { type: "string", description: "Dosing frequency such as OD, BD, TDS or 1-0-1" },
          duration: { type: "string", description: "Duration of the course such as 10 days" },
        },
      },
    },
    next_followup: { type: "string", description: "Next follow up date or interval advised, empty if absent" },
  },
};

/** Same shape, pulled from the digitise text instead — this is the second opinion. */
const CROSSCHECK_SCHEMA = {
  type: "object",
  properties: {
    patient_name: { type: "string" },
    visit_date: { type: "string" },
    investigations_advised: { type: "array", items: { type: "string" } },
    medications: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          strength: { type: "string" },
          frequency: { type: "string" },
          duration: { type: "string" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  required: ["patient_name", "visit_date", "investigations_advised", "medications"],
  additionalProperties: false,
};

type CrossCheck = {
  patient_name: string;
  visit_date: string;
  investigations_advised: string[];
  medications: Medication[];
};

function disagree(a: string | undefined, b: string | undefined): boolean {
  const norm = (s?: string) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false; // one side silent is not a conflict
  return x !== y;
}

export async function POST(req: NextRequest) {
  try {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof Blob)) {
      return NextResponse.json({ error: "no file uploaded" }, { status: 400 });
    }
    const filename = (file as File).name || "prescription.jpg";
    const started = Date.now();

    // Two independent readings of the same page, in parallel.
    // On a real prescription these disagreed on the visit year, on FBS vs ABS,
    // and on whether a urine test was ordered at all.
    const [extracted, digitised] = await Promise.all([
      extract(file, filename, EXTRACT_SCHEMA),
      digitise(file, filename, "mixed"),
    ]);

    const primary = extracted.result as Record<string, unknown>;

    // Second opinion over the OCR text.
    let second: CrossCheck | null = null;
    try {
      second = await chatJson<CrossCheck>(
        "You extract structured clinical data from OCR text of an Indian hospital OPD form. " +
          "The OCR is imperfect on handwriting. Return exactly what the text supports; do not invent fields.",
        `OCR TEXT:\n\n${digitised.text}`,
        CROSSCHECK_SCHEMA,
        "opd_crosscheck"
      );
    } catch {
      second = null; // the ensemble degrades to a single reading rather than failing
    }

    // Snap noisy tokens onto the closed clinical vocabulary.
    const rawInvestigations = [
      ...((primary.investigations_advised as string[]) ?? []),
      ...(second?.investigations_advised ?? []),
    ];
    const investigations = snapInvestigations(rawInvestigations);

    const rawMeds = [
      ...((primary.medications as Medication[]) ?? []),
      ...(second?.medications ?? []),
    ].filter((m) => m?.name && looksLikeMedication(m.name, m));

    const medications = rawMeds.map((m) => {
      // "Tas CEROM" must become "CEROM" before it can match anything.
      const bare = stripForm(m.name);
      const s: SnapResult = snap(bare, MOLECULES);
      return {
        ...m,
        name: s.confident ? s.canonical! : bare || m.name,
        rawName: m.name,
        matched: s.confident,
        score: s.score,
      };
    });

    // Dedupe fuzzily. The ensemble reads the page twice on purpose, so the same
    // drug arrives twice with different OCR damage ("Ascoril LS" vs
    // "Sypl. Ascoril BS. 5w"). Keep the resolved reading, drop its noisy twin.
    const uniqueMeds: typeof medications = [];
    for (const m of [...medications].sort((a, b) => Number(b.matched) - Number(a.matched) || b.score - a.score)) {
      const dup = uniqueMeds.some((k) => sameDrug(k.rawName, m.rawName) || sameDrug(k.name, m.name));
      if (!dup) uniqueMeds.push(m);
    }

    // Where the two readings disagree, we ask the patient instead of guessing.
    const conflicts: { field: string; readingA: string; readingB: string }[] = [];
    if (second) {
      if (disagree(primary.patient_name as string, second.patient_name)) {
        conflicts.push({
          field: "patient_name",
          readingA: String(primary.patient_name ?? ""),
          readingB: second.patient_name,
        });
      }
      if (disagree(primary.visit_date as string, second.visit_date)) {
        conflicts.push({
          field: "visit_date",
          readingA: String(primary.visit_date ?? ""),
          readingB: second.visit_date,
        });
      }
    }

    const uncertain = [
      ...investigations.filter((i) => !i.confident).map((i) => i.raw),
      ...uniqueMeds.filter((m) => !m.matched).map((m) => m.rawName),
    ];

    const schedule = buildSchedule(uniqueMeds, { followUp: (primary.next_followup as string) ?? null });

    return NextResponse.json({
      elapsedMs: Date.now() - started,
      // Always expose both readings, agreeing or not. The ensemble is the point,
      // and the two do not always disagree — the panel must still show its work.
      readings: {
        crosscheckOk: second !== null,
        a: {
          source: "Vision Extract (schema)",
          patient_name: (primary.patient_name as string) ?? null,
          visit_date: (primary.visit_date as string) ?? null,
          investigations: (primary.investigations_advised as string[]) ?? [],
        },
        b: second
          ? {
              source: "Vision Digitise → Sarvam-105B",
              patient_name: second.patient_name,
              visit_date: second.visit_date,
              investigations: second.investigations_advised,
            }
          : null,
      },
      patient: {
        name: primary.patient_name ?? null,
        age: primary.patient_age ?? null,
        visitDate: primary.visit_date ?? null,
      },
      provider: { doctor: primary.doctor_name ?? null, hospital: primary.hospital_name ?? null },
      diagnosis: primary.diagnosis ?? null,
      chiefComplaint: primary.chief_complaint ?? null,
      vitals: (primary.vitals as Record<string, string>) ?? null,
      advice: (primary.advice as string[]) ?? [],
      investigations,
      medications: uniqueMeds,
      followUp: primary.next_followup ?? null,
      schedule,
      conflicts,
      uncertain,
      ocrText: digitised.text,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
