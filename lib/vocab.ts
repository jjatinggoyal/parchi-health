/**
 * Vocabulary snapping.
 *
 * Handwriting OCR on prescriptions is unreliable in exactly one useful way: the
 * target words come from a closed set. We measured Sarvam Vision returning
 * "hBAle" for HbA1c and "ABS" for FBS on a real prescription, with the API
 * reporting 1.0 confidence on both. Snapping noisy tokens onto a known
 * vocabulary recovers most of that.
 */

/** Common OPD investigations. Aliases are what doctors actually scribble. */
export const LAB_TESTS: { canonical: string; aliases: string[] }[] = [
  { canonical: "FBS (Fasting Blood Sugar)", aliases: ["fbs", "abs", "fbg", "fasting blood sugar", "fasting sugar"] },
  { canonical: "PPBS (Post Prandial Blood Sugar)", aliases: ["ppbs", "pp sugar", "post prandial"] },
  { canonical: "HbA1c", aliases: ["hba1c", "hbale", "hbaic", "hb a1c", "glycated haemoglobin", "a1c"] },
  { canonical: "CBC (Complete Blood Count)", aliases: ["cbc", "complete blood count", "haemogram", "hemogram"] },
  { canonical: "Fasting Lipid Profile", aliases: ["fasting lipid profile", "lipid profile", "fasting lipid", "lipid"] },
  { canonical: "Urine Routine", aliases: ["urine routine", "urine r/m", "urine", "ur routine", "usine routine"] },
  { canonical: "LFT (Liver Function Test)", aliases: ["lft", "liver function"] },
  { canonical: "KFT (Kidney Function Test)", aliases: ["kft", "rft", "kidney function", "renal function"] },
  { canonical: "TSH", aliases: ["tsh", "thyroid", "thyroid profile"] },
  { canonical: "Serum Creatinine", aliases: ["creatinine", "s. creatinine", "sr creatinine"] },
  { canonical: "Vitamin D", aliases: ["vitamin d", "vit d", "25 oh vitamin d"] },
  { canonical: "Vitamin B12", aliases: ["vitamin b12", "vit b12", "b12"] },
  { canonical: "Serum Electrolytes", aliases: ["electrolytes", "s. electrolytes", "na k cl"] },
  { canonical: "ECG", aliases: ["ecg", "ekg"] },
  { canonical: "Chest X-Ray", aliases: ["chest x ray", "cxr", "x ray chest", "xray chest"] },
  { canonical: "USG Abdomen", aliases: ["usg abdomen", "ultrasound abdomen", "usg", "sonography"] },
  { canonical: "2D Echo", aliases: ["2d echo", "echo", "echocardiography"] },
  { canonical: "Uric Acid", aliases: ["uric acid", "s. uric acid"] },
  { canonical: "ESR", aliases: ["esr"] },
  { canonical: "CRP", aliases: ["crp", "c reactive protein"] },
];

/** Common Indian molecules. Enough to cover most chronic-care OPD scripts. */
export const MOLECULES: { canonical: string; aliases: string[] }[] = [
  { canonical: "Metformin", aliases: ["metformin", "metfomin", "glycomet", "metfor"] },
  { canonical: "Telmisartan", aliases: ["telmisartan", "telma", "telmisatan", "telmi"] },
  { canonical: "Amlodipine", aliases: ["amlodipine", "amlong", "amlo"] },
  { canonical: "Atorvastatin", aliases: ["atorvastatin", "atorva", "storvas"] },
  { canonical: "Rosuvastatin", aliases: ["rosuvastatin", "rosuvas", "crestor"] },
  { canonical: "Pantoprazole", aliases: ["pantoprazole", "pan 40", "pantop", "pantocid"] },
  { canonical: "Glimepiride", aliases: ["glimepiride", "glimi", "amaryl"] },
  { canonical: "Losartan", aliases: ["losartan", "losar"] },
  { canonical: "Thyroxine", aliases: ["thyroxine", "eltroxin", "thyronorm", "levothyroxine"] },
  { canonical: "Paracetamol", aliases: ["paracetamol", "pcm", "dolo", "crocin"] },
  { canonical: "Amoxicillin", aliases: ["amoxicillin", "amoxil", "mox"] },
  { canonical: "Azithromycin", aliases: ["azithromycin", "azithral", "azee"] },
  { canonical: "Cetirizine", aliases: ["cetirizine", "cetzine", "alerid"] },
  { canonical: "Aspirin", aliases: ["aspirin", "ecosprin", "asa"] },
  { canonical: "Clopidogrel", aliases: ["clopidogrel", "clopilet", "plavix"] },
  { canonical: "Vitamin D3", aliases: ["vitamin d3", "cholecalciferol", "calcirol", "uprise d3"] },
  // Brands seen on real Indian OPD scripts — doctors write the brand, not the molecule.
  { canonical: "Cefixime (Cerom-CV)", aliases: ["cerom", "cerom cv", "cefixime", "ceromcv"] },
  { canonical: "Paracetamol (Pyrigesic)", aliases: ["pyrigesic", "pyrigesic 650", "pirigesic"] },
  { canonical: "Pantoprazole (Pantop)", aliases: ["pantop", "pantop 40", "pantap"] },
  { canonical: "Ascoril LS (cough syrup)", aliases: ["ascoril", "ascoril ls", "askoril"] },
  { canonical: "Montelukast (Emlukast)", aliases: ["emlukast", "emelukast", "montelukast", "montek", "emlukast fx"] },
  { canonical: "Betadine gargle", aliases: ["betadine", "betadine gargle", "povidone iodine"] },
  { canonical: "Steam inhalation", aliases: ["steam inhalation", "steam", "karvol", "xl vapo", "vaporub"] },
];

/**
 * Strip the dosage form doctors prefix every line with. Vision reads "Tab" as
 * "Tas" often enough that leaving it in blocks every brand match.
 */
export function stripForm(name: string): string {
  return (name ?? "")
    .replace(/^\s*(tabs?|tas|tab\.|cap|caps?|syp|syrup|inj|oint|susp|sol|drops?|lotion)\b[\s.]*/i, "")
    .replace(/^\s*\d+\s*[.)]\s*/, "") // leading list numbers
    .trim();
}

function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Collapse characters that handwriting OCR routinely confuses, so that
 * "hBAle" and "hba1c" land near each other.
 */
function phoneticKey(s: string): string {
  return normalise(s)
    .replace(/\s/g, "")
    .replace(/[aeiou]/g, "")
    .replace(/1/g, "l")
    .replace(/0/g, "o")
    .replace(/5/g, "s")
    .replace(/ph/g, "f")
    .replace(/(.)\1+/g, "$1");
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

/**
 * Are these two OCR readings the same drug?
 * The ensemble deliberately reads the page twice, so "Ascoril LS" and
 * "Sypl. Ascoril BS. 5w" arrive as separate entries for one medicine.
 */
export function sameDrug(a: string, b: string): boolean {
  const x = stripForm(a);
  const y = stripForm(b);
  if (!x || !y) return false;
  if (similarity(normalise(x), normalise(y)) >= 0.6) return true;
  if (similarity(phoneticKey(x), phoneticKey(y)) >= 0.7) return true;
  // One reading is often a prefix of the noisier one.
  const nx = normalise(x);
  const ny = normalise(y);
  const [short, long] = nx.length <= ny.length ? [nx, ny] : [ny, nx];
  return short.length >= 5 && long.includes(short);
}

export type SnapResult = {
  raw: string;
  canonical: string | null;
  score: number;
  /** True when we are confident enough to show it without asking the patient. */
  confident: boolean;
};

/** Snap one noisy token onto the nearest known vocabulary entry. */
export function snap(raw: string, vocab: { canonical: string; aliases: string[] }[]): SnapResult {
  const n = normalise(raw);
  const p = phoneticKey(raw);
  let best: { canonical: string; score: number } | null = null;

  for (const entry of vocab) {
    for (const alias of entry.aliases) {
      const direct = similarity(n, normalise(alias));
      const phonetic = similarity(p, phoneticKey(alias)) * 0.9; // slightly discount
      const score = Math.max(direct, phonetic);
      if (!best || score > best.score) best = { canonical: entry.canonical, score };
    }
  }

  if (!best || best.score < 0.5) return { raw, canonical: null, score: best?.score ?? 0, confident: false };
  return { raw, canonical: best.canonical, score: best.score, confident: best.score >= 0.78 };
}

/** Address and letterhead noise that OCR happily hands back as clinical data. */
const NOISE = /\b(path|road|nagar|marg|street|park|jaipur|delhi|mumbai|bengaluru|bangalore|pin|rajasthan|hospital|clinic|centre|center|e-?mail|phone|regd)\b/i;

/**
 * Does this look like a real prescribed medicine, or did we scrape the footer?
 * On a real prescription this pipeline confidently returned the hospital's
 * street address as a drug, so the check earns its keep.
 */
export function looksLikeMedication(
  name: string,
  fields: { strength?: string; frequency?: string; duration?: string }
): boolean {
  const n = (name ?? "").trim();
  if (!n || n.length > 40) return false;
  if (NOISE.test(n)) return false;
  if (/\d{5,}/.test(n)) return false; // pincodes, phone numbers

  const blob = [fields.strength, fields.frequency, fields.duration].filter(Boolean).join(" ");
  if (NOISE.test(blob) || blob.length > 60) return false;

  // Either it resolves to a known molecule, or it carries pharmaceutical shape.
  if (snap(n, MOLECULES).score >= 0.5) return true;
  return /\b(\d+\s*(mg|ml|mcg|gm|g|iu)|tab|cap|syp|inj|od|bd|tds|tid|qid|hs|sos|\d-\d-\d)\b/i.test(blob || n);
}

/** Reject fragments that are clearly not investigation names. */
function plausibleTest(s: string): boolean {
  const t = s.trim();
  return t.length >= 2 && t.length <= 45 && !NOISE.test(t) && !/\d{5,}/.test(t);
}

/**
 * Split a run-on OCR line into candidate tokens, then snap each.
 * Vision emitted "hBAle Fasting Lipid Bop lipase Report" as one string, so we
 * cannot assume one test per line.
 */
export function snapInvestigations(rawItems: string[]): SnapResult[] {
  const out: SnapResult[] = [];
  const seen = new Set<string>();

  for (const item of rawItems) {
    if (!plausibleTest(item)) continue;

    const candidates = [item, ...item.split(/[,/;]|\s{2,}/)].map((s) => s.trim()).filter(plausibleTest);
    let matchedAny = false;

    for (const c of candidates) {
      const r = snap(c, LAB_TESTS);
      if (!r.canonical) continue;
      matchedAny = true;
      if (!seen.has(r.canonical)) {
        seen.add(r.canonical);
        out.push(r);
      }
    }

    // Nothing matched. Surface it only if it is a near-miss for a real test —
    // worth asking the patient about. Pure OCR noise ("Naive", "Bop urie")
    // scores near zero against everything and is dropped rather than shown as
    // a suspected investigation.
    if (!matchedAny && item.length <= 25) {
      const near = snap(item, LAB_TESTS);
      const k = item.toLowerCase();
      if (near.score >= 0.35 && !seen.has(k)) {
        seen.add(k);
        out.push({ raw: item, canonical: null, score: near.score, confident: false });
      }
    }
  }
  return out;
}
