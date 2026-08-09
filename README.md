# Parchi

**Understand what your doctor told you — in your own language.**

Built for Sarvam BuildIn' Hours, Bengaluru, 9 August 2026.

A prescription is lossy compression of a consultation. The doctor speaks a few hundred
words and writes twelve. Everything about *how* to take the medicine, what to avoid
eating, what to watch for, and when to come back is spoken aloud and never written down.

Parchi captures both, reconciles them, and gives the patient back the complete picture —
spoken in their own language.

## How it works

```
consultation audio ──► Saaras v3 (codemix) ──┐
                       streamed live          │
                                              ├──► Sarvam-105B reconciliation
prescription photo ──► Sarvam Vision ─────────┘        │
                       Extract + Digitise              ▼
                       (two independent readings)   provenance-tagged plan
                                                       │
                                                       ▼
                            Mayura + Bulbul v3 ──► spoken in 8 languages
                                                       │
                                                       ▼
                                              derived reminder calls
```

Every fact is tagged with where it came from:

| | |
|---|---|
| **on paper & said aloud** | highest confidence |
| **only said aloud** | would have been lost — diet, rest, warnings |
| **only on paper** | written but never explained |
| **disagreement** | we ask the patient rather than guess |

## Why two readings of the same page

Sarvam Vision returns `confidence: 1.0` on answers that are wrong. Measured on a real
handwritten prescription, four different extraction paths produced four different visit
years, and `FBS` was variously read as `ABS`. Self-reported confidence is not usable as a
gate.

So the pipeline never trusts a single reading:

1. **Ensemble** — Extract (schema-driven) and Digitise (full OCR) run in parallel
2. **Vocabulary snapping** — lab tests and drug names are a closed set, so noisy tokens
   are snapped phonetically onto known terms (`hBAle` → `HbA1c`, `ABS` → `FBS`)
3. **Cross-modal check** — the consultation audio is an *independent* modality with a
   different error distribution, so agreement across the two is worth far more than two
   passes over one image
4. **Ask the human** — whatever still disagrees is surfaced as a question

## Sarvam APIs used

| API | Role |
|---|---|
| Sarvam Vision — Extract + Digitise | handwritten prescriptions across 22 Indian scripts |
| Saaras v3 (`codemix`) | code-mixed Hindi/English consultation speech |
| Sarvam-105B | reconciliation, structured extraction, speaker attribution |
| Mayura (`modern-colloquial`) | translation that sounds spoken, not written |
| Bulbul v3 | narration and reminder calls in 8 languages |
| Transliteration | phonetic matching for vocabulary snapping |

## Running locally

```bash
echo "SARVAM_API_KEY=your_key" > .env
npm install
npm run dev
```

## Notes on the Sarvam API

Discovered while building, recorded so the next person doesn't lose the time:

- `digitise` `output_format` must be `md` or `html` — not `markdown`
- `extract` schemas reject the `required` key at any level
- Doc AI results come back gzipped
- Speech-to-text auto-detect is `language_code="unknown"`; the realtime WebSocket uses `auto`
- On the Starter tier, `sarvam-105b` caps `max_tokens` at 4096 and hard-fails above it
- Document AI is limited to 10 req/min on **every** tier, including paid
- Speaker diarization exists only on the Batch STT API, not on REST or realtime

## Disclaimer

Parchi does not diagnose and does not give medical advice. It repeats what the doctor
said and wrote, in the patient's language, and verifies they understood. Recordings and
photos are processed in memory and discarded.
