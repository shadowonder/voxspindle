// Executing configured modules (M6): resolve a slot's binding to its registration, bound prompt and LLM service, build
// the module context and run it. Errors name the module, so callers know which stage failed and that later stages
// did not run.
import { createHash } from "node:crypto";
import { FrameworkError, copyJson, isRecord } from "../../contracts/index.js";
import type { AudioDecoderStrategy, Json, ModuleBinding, ModuleContext, ModuleRegistration, ModuleRunners, ModuleSlot, PlanModule, PromptDefinition } from "../../contracts/index.js";
import { decodeAudio } from "../audio/prepare.js";
import { mixdown, resample } from "../audio/pcm.js";
import { decodeWav, encodeWav16, wavLayout } from "../audio/wav.js";
import { internalsOf } from "../configuration/project.js";
import type { ProjectConfiguration } from "../configuration/project.js";
import { defaultImplementations, retiredPromptMessage } from "../configuration/validation.js";


export interface ResolvedModule<K extends ModuleSlot = ModuleSlot> {
  slot: K;
  registration: Extract<ModuleRegistration, { module: K }>;
  binding?: ModuleBinding;
  parameters: { [key: string]: Json };
  prompt?: PromptDefinition;
  serviceId?: string;
  info: PlanModule;
}

const labelOf = (registration: ModuleRegistration) => registration.label ?? registration.implementationId;

/** The executable module for a slot: its binding, else the built-in default (M10). Throws why it cannot run. */
export function resolveModule<K extends ModuleSlot>(configuration: ProjectConfiguration, slot: K): ResolvedModule<K> {
  const operation = `director.${slot}`;
  const { host } = internalsOf(configuration);
  const binding = configuration.modules.get(slot);
  const implementation = binding?.implementation ?? defaultImplementations[slot];
  const registration = host.modules.find(slot, implementation) as Extract<ModuleRegistration, { module: K }> | undefined;
  if (!registration) {
    throw new FrameworkError("DEPENDENCY", operation, `Module "${slot}": implementation "${implementation}" is not available in this Library context`);
  }
  if (registration.runtime !== "available" || typeof registration.run !== "function") {
    throw new FrameworkError("DEPENDENCY", operation, `Module "${slot}": ${labelOf(registration)} has no runtime in this Library context`);
  }
  const parameters = (binding ? copyJson(binding.parameters) : {}) as { [key: string]: Json };
  try { registration.validateParameters?.(copyJson(parameters)); } catch (cause) {
    throw new FrameworkError("VALIDATION", operation, `Module "${slot}": ${cause instanceof Error ? cause.message : "invalid parameters"}`, { cause });
  }
  const info: PlanModule = { slot, implementation, version: registration.version, calls: 0, elapsedMs: 0, diagnostics: [] };
  let prompt: PromptDefinition | undefined;
  // A retired Prompt Template is never run, and silently using the built-in prompt instead would change the module (M10).
  if (binding?.promptId !== undefined) throw new FrameworkError("VALIDATION", operation, retiredPromptMessage(slot, binding.promptId));
  if ((registration.prompt ?? "none") !== "none") {
    if (registration.defaultPrompt) {
      const fallback = registration.defaultPrompt;
      prompt = { id: `default:${implementation}`, name: fallback.name, description: fallback.description, purpose: "general",
        content: fallback.content, variables: copyJson(fallback.variables) as unknown as PromptDefinition["variables"],
        output: copyJson(fallback.output) as unknown as PromptDefinition["output"], settings: { ...(fallback.settings ?? {}) } };
    } else if (registration.prompt === "required") {
      throw new FrameworkError("VALIDATION", operation, `Module "${slot}": ${labelOf(registration)} declares no built-in prompt`);
    }
    if (prompt) info.promptSha256 = createHash("sha256").update(prompt.content).digest("hex");
  }
  let serviceId: string | undefined;
  if ((registration.service ?? "none") !== "none") {
    const llm = internalsOf(configuration).llmOf(binding?.serviceId);
    if (!llm && registration.service === "required") {
      throw new FrameworkError("VALIDATION", operation, `Module "${slot}": ${labelOf(registration)} needs an LLM service with a model ` +
        "(set Director's service and model, or the module's service)");
    }
    if (llm) { serviceId = llm.service.id; info.serviceId = llm.service.id; info.model = llm.model; }
  }
  return { slot, registration, ...(binding && { binding }), parameters, ...(prompt && { prompt }), ...(serviceId && { serviceId }), info };
}

export interface RunOptions {
  signal?: AbortSignal;
  emit?: ModuleContext["emit"];
  direction?: Direction;
}

/**
 * (M7) What the user gave Director for one analysis: Directing Instructions, the Director Context, and whether
 * omissions and context proposals are authorized. Proposals made by modules are collected in `proposals`.
 */
export interface Direction {
  instructions?: string;
  context?: string;
  omissions?: boolean;
  proposeContext?: boolean;
  proposals: { slot: ModuleSlot; text: string }[];
}

/**
 * The prompt a module runs with, and the extra variables it receives. The module's built-in prompt gets short sections
 * before its task, only for what was given: without instructions, context, omissions or proposals it is unchanged.
 */
function directedPrompt(module: ResolvedModule, direction: Direction | undefined): { prompt: PromptDefinition; values: { [name: string]: string } } {
  const prompt = module.prompt!;
  const given = { directingInstructions: direction?.instructions?.trim() ?? "", directorContext: direction?.context?.trim() ?? "" };
  const sections: string[] = [];
  const variables: PromptDefinition["variables"] = [];
  if (given.directingInstructions) {
    sections.push("Directing Instructions from the user (follow them where they concern this task):\n{{directingInstructions}}");
    variables.push({ name: "directingInstructions", description: "Directing Instructions", required: false });
  }
  if (given.directorContext) {
    sections.push("Background about this work (Director Context; use what is relevant):\n{{directorContext}}");
    variables.push({ name: "directorContext", description: "Director Context", required: false });
  }
  if (direction?.omissions && module.slot === "semanticSegmentation") {
    sections.push("The user allows leaving text out. Add \"omit\": true to a unit only when the Directing Instructions say it should " +
      "not be read aloud; never leave out anything else.");
  }
  if (direction?.proposeContext) {
    sections.push("If the text reveals lasting facts about the work that later analysis should know and that the background does not " +
      "already say, add a top-level \"context\" field to your JSON answer with at most two short sentences to add. Otherwise leave it out.");
  }
  if (!sections.length) return { prompt, values: {} };
  const values = Object.fromEntries(variables.map((item) => [item.name, given[item.name as keyof typeof given]]));
  return { prompt: { ...prompt, content: `${sections.join("\n\n")}\n\n${prompt.content}`, variables: [...prompt.variables, ...variables] }, values };
}

/** Record a module's proposed addition to the Director Context, when proposals were asked for. */
function propose(direction: Direction | undefined, slot: ModuleSlot, value: unknown) {
  if (!direction?.proposeContext || typeof value !== "string" || !value.trim()) return;
  const text = value.trim().slice(0, 2000);
  if (!direction.proposals.some((item) => item.text === text) && direction.proposals.length < 20) direction.proposals.push({ slot, text });
}

/** Run a resolved module with its typed input. Failures carry the module's slot as their operation. */
export async function runModule<K extends ModuleSlot>(configuration: ProjectConfiguration, module: ResolvedModule<K>,
  input: Parameters<ModuleRunners[K]>[0], options: RunOptions = {}): Promise<Awaited<ReturnType<ModuleRunners[K]>>> {
  const operation = `director.${module.slot}`;
  const { host, runPrompt } = internalsOf(configuration);
  const started = performance.now();
  const decoder = host.runtime?.audioDecoder();
  const directed = module.prompt && directedPrompt(module as unknown as ResolvedModule, options.direction);
  if (directed && directed.prompt !== module.prompt) module.info.promptSha256 = createHash("sha256").update(directed.prompt.content).digest("hex");
  const context: ModuleContext = {
    slot: module.slot,
    parameters: Object.freeze(copyJson(module.parameters) as { [key: string]: Json }),
    ...(options.signal && { signal: options.signal }),
    ...(options.emit && { emit: options.emit }),
    ...(directed && {
      prompt: async (variables: { [name: string]: string }, check?: (output: Json) => string[]) => {
        const retries = typeof module.parameters.retries === "number" ? module.parameters.retries : 0;
        const result = await runPrompt(operation, directed.prompt, { ...variables, ...directed.values }, { retries, ...(module.serviceId && { serviceId: module.serviceId }),
          ...(options.signal && { signal: options.signal }), ...(check && { check }), onAttempt: () => { module.info.calls++; } });
        if (result.attempts > 1) module.info.diagnostics.push(`An answer was repaired after ${result.attempts - 1} unusable answer(s)`);
        if (isRecord(result.output)) propose(options.direction, module.slot, result.output.context);
        return { output: result.output, text: result.text, model: result.model, elapsedMs: result.elapsedMs, attempts: result.attempts,
          ...(result.finishReason && { finishReason: result.finishReason }) };
      },
    }),
    audio: audioContext(decoder, module.parameters, options.signal).audio,
    ...(host.runtime?.splitter && { splitter: host.runtime.splitter }),
    log: (message: string) => { if (typeof message === "string" && module.info.diagnostics.length < 200) module.info.diagnostics.push(message.slice(0, 500)); },
  };
  try {
    const run = module.registration.run as unknown as (input: unknown, context: ModuleContext) => Promise<unknown>;
    const output = await run(input, context);
    if (!isRecord(output)) throw new FrameworkError("VALIDATION", operation, `${labelOf(module.registration)} returned no result`);
    if (Array.isArray(output.diagnostics)) for (const item of output.diagnostics) context.log(String(item));
    propose(options.direction, module.slot, output.context);
    return output as Awaited<ReturnType<ModuleRunners[K]>>;
  } catch (cause) {
    if (cause instanceof FrameworkError) {
      if (cause.operation === operation) throw cause;
      throw new FrameworkError(cause.code, operation, `${labelOf(module.registration)} failed: ${cause.message}`,
        { cause, ...(cause.issues && { issues: cause.issues }), ...(cause.status !== undefined && { status: cause.status }) });
    }
    throw new FrameworkError("PROVIDER", operation, `${labelOf(module.registration)} failed: ${cause instanceof Error ? cause.message : "unknown error"}`, { cause });
  } finally {
    module.info.elapsedMs += Math.round(performance.now() - started);
  }
}

/** A module context for running an audio processing runner without a configuration (`vox.audio.concatenate`). */
export function audioContext(decoder: AudioDecoderStrategy | undefined, parameters: { [key: string]: Json }, signal?: AbortSignal): ModuleContext {
  const operation = "audio.concatenate";
  return { slot: "audioProcessing", parameters: Object.freeze({ ...parameters }), ...(signal && { signal }),
    audio: {
      decode: async (bytes: Uint8Array) => {
        const layout = wavLayout(bytes);
        if (layout?.supported) return decodeWav(operation, bytes, layout);
        if (!decoder) throw new FrameworkError("DEPENDENCY", operation, "Only WAV audio can be decoded in this context");
        return (await decodeAudio(decoder, bytes, signal)).audio;
      },
      resample: (pcm, sampleRate, channels) => {
        const mixed = pcm.channels.length === channels ? pcm : mixdown(pcm, channels);
        return mixed.sampleRate === sampleRate ? mixed : resample(mixed, sampleRate);
      },
      encodeWav: (pcm) => encodeWav16(pcm),
    },
    log: () => {} };
}
