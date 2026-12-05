// A scripted LLM for Director tests: reads the built-in prompts the way a model would and answers from a script.
// Use as the fake speech server's `state.chat`. Every answer is ordinary JSON text, so the Library's validation,
// repair and fallbacks run exactly as with a real model.

const between = (text, start, end) => {
  const from = text.indexOf(start);
  if (from < 0) return "";
  const rest = text.slice(from + start.length);
  const to = end ? rest.indexOf(end) : -1;
  return (to < 0 ? rest : rest.slice(0, to)).trim();
};
const jsonLines = (block) => block && block !== "(none)" ? block.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

/** Which built-in prompt a request carries. */
export function promptKind(prompt) {
  if (prompt.includes("Units to label:")) return "segmentation";
  if (prompt.includes("Speakers to identify")) return "characters";
  if (prompt.includes("You cast voices")) return "voices";
  if (prompt.includes("Lines (with context):")) return "direction";
  return "other";
}

/**
 * script:
 * - speakers: [[RegExp, name]] — a quotation matching the pattern is that speaker's dialogue; other quotations are
 *   dialogue with a null speaker; everything else is narration.
 * - characters: { [mention]: { name, existingId?, aliases?, description?, attributes?, ...topLevel } }
 * - voices: { [characterName]: candidateId | null } — default: the first eligible candidate.
 * - directions: [[RegExp, { emotion, intensity, pace, instruction }]] — default: none for the line.
 * - override(kind, prompt, calls): return a string to answer instead (for broken or hallucinated answers).
 */
export function scriptedDirector(script = {}) {
  const calls = [];
  const answer = (body) => {
    const full = body.messages.at(-1).content;
    // A repair request repeats the prompt and adds why the last answer was unusable.
    const repair = full.indexOf("\n\nYour previous answer could not be used");
    const prompt = repair < 0 ? full : full.slice(0, repair);
    const kind = promptKind(prompt);
    calls.push({ kind, repair: repair >= 0, prompt: full, body });
    const custom = script.override?.(kind, full, calls);
    if (custom !== undefined) return custom;
    if (kind === "segmentation") {
      const units = between(prompt, "Units to label:\n").split("\n").filter(Boolean).map((line) => {
        const at = line.indexOf(": ");
        return { id: line.slice(0, at), text: line.slice(at + 2) };
      });
      return JSON.stringify({ units: units.map(({ id, text }) => {
        const quoted = /^\s*["“「『«]/.test(text);
        if (!quoted) return { id, kind: "narration", speaker: null };
        const found = (script.speakers ?? []).find(([pattern]) => pattern.test(text));
        return { id, kind: "dialogue", speaker: found ? found[1] : null };
      }) });
    }
    if (kind === "characters") {
      const mentions = between(prompt, "Speakers to identify, as the text refers to them:\n", "\n\nText:").split("\n").filter(Boolean);
      const byName = new Map();
      for (const mention of mentions) {
        const entry = script.characters?.[mention] ?? { name: mention };
        const key = entry.existingId ?? entry.name;
        const current = byName.get(key);
        if (current) current.mentions.push(mention);
        else byName.set(key, { mentions: [mention], existingId: null, aliases: [], attributes: {}, ...entry });
      }
      return JSON.stringify({ characters: [...byName.values()] });
    }
    if (kind === "voices") {
      const characters = jsonLines(between(prompt, "Characters:\n", "\n\nCandidates:"));
      return JSON.stringify({ selections: characters.map((character) => {
        const wanted = script.voices && character.name in script.voices ? script.voices[character.name] : character.eligible[0] ?? null;
        return { ref: character.ref, candidate: wanted, reason: "scripted" };
      }) });
    }
    if (kind === "direction") {
      const lines = jsonLines(between(prompt, "Lines (with context):\n", "\n\nFor every line"));
      return JSON.stringify({ directions: lines.map((line) => {
        const found = (script.directions ?? []).find(([pattern]) => pattern.test(line.text));
        return { id: line.id, ...(found ? found[1] : {}) };
      }) });
    }
    return "{}";
  };
  answer.calls = calls;
  return answer;
}
