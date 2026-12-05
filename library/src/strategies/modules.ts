import { FrameworkError, isRecord } from "../contracts/index.js";
import type { Json, ModuleRegistration } from "../contracts/index.js";
import { builtInRunners, defaultPrompts } from "./director.js";

// Built-in module implementations (M3 configuration, executable since M6). Each validates its parameters statically
// and runs through the typed runner of its slot; the Core validates every result again.

function parameters(module: string, allowed: Record<string, { min: number; max: number; integer?: boolean }>) {
  return (value: Json) => {
    if (!isRecord(value)) throw new FrameworkError("VALIDATION", `${module}.parameters`, "Parameters must be an object");
    for (const [key, item] of Object.entries(value)) {
      const rule = allowed[key];
      if (!rule) {
        throw new FrameworkError("VALIDATION", `${module}.parameters`,
          `Unsupported parameter "${key}". Supported: ${Object.keys(allowed).join(", ") || "none"}`);
      }
      if (typeof item !== "number" || !Number.isFinite(item) || item < rule.min || item > rule.max ||
          (rule.integer && !Number.isInteger(item))) {
        throw new FrameworkError("VALIDATION", `${module}.parameters`,
          `${key} must be ${rule.integer ? "a whole number" : "a number"} between ${rule.min} and ${rule.max}`);
      }
    }
  };
}

// LLM modules: `retries` bounds output repair (an answer that is empty, not JSON or misses the contract is asked for
// again with the reasons; service failures are never retried). `chunkCharacters` bounds the text of one request.
const llmLimits = { retries: { min: 0, max: 2, integer: true }, chunkCharacters: { min: 300, max: 20_000, integer: true } };
const llm = { runtime: "available", service: "required", prompt: "optional", version: "1" } as const;

export const builtInModules: readonly ModuleRegistration[] = Object.freeze(([
  { ...llm, module: "semanticSegmentation", implementationId: "llm-segmentation", label: "LLM semantic segmentation",
    description: "Splits text deterministically into quotations and narration, then asks an LLM which units are dialogue and who speaks.",
    validateParameters: parameters("llm-segmentation", { maxSegmentCharacters: { min: 50, max: 100_000, integer: true }, ...llmLimits }),
    defaultPrompt: defaultPrompts.semanticSegmentation, run: builtInRunners["llm-segmentation"] },
  { module: "semanticSegmentation", implementationId: "quote-segmentation", version: "1", runtime: "available", service: "none",
    prompt: "none", label: "Quotation segmentation", description: "No LLM: quotations are dialogue with an unknown speaker, the rest narration.",
    validateParameters: parameters("quote-segmentation", { maxSegmentCharacters: { min: 50, max: 100_000, integer: true } }),
    run: builtInRunners["quote-segmentation"] },
  { ...llm, module: "characterAnalysis", implementationId: "llm-character-analysis", label: "LLM character analysis",
    description: "Identifies speakers, reusing workspace characters, and proposes attributes the text supports.",
    validateParameters: parameters("llm-character-analysis", llmLimits), defaultPrompt: defaultPrompts.characterAnalysis,
    run: builtInRunners["llm-character-analysis"] },
  { module: "voiceSelection", implementationId: "attribute-matching", version: "1", runtime: "available", service: "none", prompt: "none",
    label: "Attribute matching", description: "Chooses a voice by matching character attributes to intrinsic voice attributes. No LLM.",
    validateParameters: parameters("attribute-matching", { minimumScore: { min: 0, max: 1 } }), run: builtInRunners["attribute-matching"] },
  { ...llm, module: "voiceSelection", implementationId: "llm-voice-selection", label: "LLM voice selection",
    description: "Asks an LLM to choose one of the eligible voices for a character.",
    validateParameters: parameters("llm-voice-selection", llmLimits), defaultPrompt: defaultPrompts.voiceSelection,
    run: builtInRunners["llm-voice-selection"] },
  { ...llm, module: "speechDirection", implementationId: "llm-speech-direction", label: "LLM speech direction",
    description: "Describes each line's delivery with an LLM; the Library maps it onto what each model supports.",
    validateParameters: parameters("llm-speech-direction", llmLimits), defaultPrompt: defaultPrompts.speechDirection,
    run: builtInRunners["llm-speech-direction"] },
  { module: "technicalSegmentation", implementationId: "sentence-chunking", version: "1", runtime: "available", service: "none",
    prompt: "none", label: "Sentence chunking", description: "Splits long text at line, sentence and clause boundaries to fit the TTS input limit.",
    validateParameters: parameters("sentence-chunking", { maxCharacters: { min: 20, max: 100_000, integer: true } }),
    run: builtInRunners["sentence-chunking"] },
  { module: "audioProcessing", implementationId: "wav-concatenation", version: "1", runtime: "available", service: "none", prompt: "none",
    label: "WAV concatenation", description: "Joins generated audio in order as PCM16 WAV with pauses between chunks, lines and paragraphs.",
    validateParameters: parameters("wav-concatenation", { silenceMs: { min: 0, max: 10_000, integer: true },
      paragraphSilenceMs: { min: 0, max: 10_000, integer: true }, chunkSilenceMs: { min: 0, max: 10_000, integer: true },
      speakerSilenceMs: { min: 0, max: 10_000, integer: true }, sentenceSilenceMs: { min: 0, max: 10_000, integer: true } }),
    run: builtInRunners["wav-concatenation"] },
] as ModuleRegistration[]).map((registration) => Object.freeze(registration)));
