import { NextRequest, NextResponse } from "next/server";
import { translate, speak } from "@/lib/sarvam";

export const maxDuration = 60;

/**
 * Build the spoken summary, translate it into the patient's language, and
 * return base64 WAV. Bulbul speaks code-mixed text natively, so drug names can
 * stay in Latin script inside a Kannada sentence and still read correctly.
 */
export async function POST(req: NextRequest) {
  try {
    const { text, language = "kn-IN", speaker = "ritu" } = await req.json();
    if (!text || typeof text !== "string") {
      return NextResponse.json({ error: "text is required" }, { status: 400 });
    }

    const translated = language === "en-IN" ? text : await translate(text, language);
    const audio = await speak(translated, language, speaker);

    return NextResponse.json({ audio, spokenText: translated });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
