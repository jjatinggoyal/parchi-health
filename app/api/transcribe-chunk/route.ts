import { NextRequest, NextResponse } from "next/server";
import { transcribe } from "@/lib/sarvam";

export const maxDuration = 60;

/**
 * Transcribe one live segment of an in-progress consultation.
 *
 * Called repeatedly while recording so the transcript builds up on screen
 * instead of appearing all at once at the end. Segments are kept under the
 * 30-second REST cap by the recorder.
 */
export async function POST(req: NextRequest) {
  try {
    const form = await req.formData();
    const audio = form.get("audio");
    if (!(audio instanceof Blob)) {
      return NextResponse.json({ error: "no audio" }, { status: 400 });
    }

    const index = Number(form.get("index") ?? 0);
    const stt = await transcribe(audio, `segment-${index}.wav`, "codemix");

    return NextResponse.json({
      index,
      transcript: stt.transcript ?? "",
      language: stt.language_code,
    });
  } catch (err) {
    // A dropped segment must never kill the recording — return empty and move on.
    const message = err instanceof Error ? err.message : "transcription failed";
    return NextResponse.json({ index: -1, transcript: "", error: message }, { status: 200 });
  }
}
