import { NextRequest, NextResponse } from "next/server";
import { translate, speak } from "@/lib/sarvam";

export const maxDuration = 60;

/**
 * Build and voice the reminder call the patient would actually receive.
 *
 * Placing a real outbound call needs a deployed Voice Agent plus a provisioned
 * number in the Sarvam dashboard. The script below is what that agent would
 * say, rendered with the same Bulbul voice — so the call can be heard now and
 * wired to telephony without changing a word.
 */
function script(kind: string, medication: string | null, doctor: string | null): string {
  const from = doctor ? `This is a reminder from ${doctor}'s clinic.` : "This is a reminder about your medicines.";

  switch (kind) {
    case "dose":
      return [
        "Namaste.",
        from,
        `It is time to take your ${medication ?? "medicine"}.`,
        "Please take it after food, with water.",
        "Have you taken it? Say yes or no.",
      ].join(" ");

    case "refill":
      return [
        "Namaste.",
        from,
        `Your ${medication ?? "medicine"} will finish in two days.`,
        "Please buy more so you do not miss a dose.",
        "Shall I ask the chemist to keep it ready?",
      ].join(" ");

    case "appointment":
      return [
        "Namaste.",
        from,
        "Your follow-up visit with the doctor is tomorrow.",
        "Please carry this prescription and your test reports.",
        "Would you like me to remind you again in the morning?",
      ].join(" ");

    default:
      return `Namaste. ${from}`;
  }
}

export async function POST(req: NextRequest) {
  try {
    const { kind = "dose", medication = null, doctor = null, language = "hi-IN", speaker = "aditya" } =
      await req.json();

    const english = script(String(kind), medication, doctor);
    const spoken = language === "en-IN" ? english : await translate(english, language);
    const audio = await speak(spoken, language, speaker);

    return NextResponse.json({ audio, spokenText: spoken, englishScript: english });
  } catch (err) {
    const message = err instanceof Error ? err.message : "could not build the call";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
