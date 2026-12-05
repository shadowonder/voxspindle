// Live LLM integration through the configured Prompt mechanism. Run with `pnpm test:live`. Requires the
// Human-managed Ollama server. An unreachable service is reported as SKIPPED, never as a pass.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createVoxSpindle } from "../../dist/index.js";

const endpoint = process.env.VOXSPINDLE_LIVE_LLM_ENDPOINT ?? "http://localhost:11434/v1";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(process.env.VOXSPINDLE_LIVE_OUTPUT ?? join(root, "workspace/m4-live"));
const story = "天气雾蒙蒙的，一个年轻人牵着小姑娘走在街道上。\n\n“哥，我饿了。”小姑娘低声说道。\n\n“别急，我们马上就到了。”约翰回答。";
const schema = { type: "object", required: ["characters"], additionalProperties: false, properties: {
  characters: { type: "array", minItems: 1, items: { type: "object", required: ["name", "gender", "age"], additionalProperties: false,
    properties: { name: { type: "string", minLength: 1 }, gender: { enum: ["male", "female", "unknown"] },
      age: { enum: ["child", "young", "adult", "elderly", "unknown"] } } } } } };
const content = "阅读下面的文本，找出其中出现的所有人物（包括说话的人和被提到的人）。只输出一个 JSON 对象，不要输出其他内容。格式：\n" +
  "{\"characters\":[{\"name\":\"名字或称呼\",\"gender\":\"male|female|unknown\",\"age\":\"child|young|adult|elderly|unknown\"}]}\n\n文本：\n{{text}}";

async function reachable() {
  try {
    const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(3000) });
    return response.ok ? undefined : `GET ${endpoint}/models answered HTTP ${response.status}`;
  } catch (cause) { return `${endpoint} is unreachable (${cause.cause?.code ?? cause.message})`; }
}
const blocker = await reachable();

test("live LLM: connectivity, discovery, structured character prompt, text prompt and a real error",
  { skip: blocker ? `SKIPPED — live LLM unavailable: ${blocker}` : false, timeout: 1_800_000 }, async () => {
    await mkdir(output, { recursive: true });
    const results = { endpoint, startedAt: new Date().toISOString(), checks: [] };
    const vox = await createVoxSpindle();
    try {
      const config = vox.configurations.create({ name: "M3 live LLM" });
      config.services.create({ id: "ollama", name: "Local Ollama", kind: "llm", implementation: "openai-chat", endpoint, timeoutMs: 600_000 });
      const models = await config.services.models("ollama");
      assert(models.length > 0, "discovery lists at least one model");
      const model = process.env.VOXSPINDLE_LIVE_LLM_MODEL ?? models[0];
      config.services.update("ollama", { model });
      const probe = await config.services.test("ollama");
      assert.equal(probe.available, true, probe.diagnostics.join(" "));
      results.checks.push({ check: "discovery and connectivity", models, chosen: model, diagnostics: probe.diagnostics, elapsedMs: probe.elapsedMs });

      config.director.update({ enabled: true, serviceId: "ollama", settings: { temperature: 0.1 } });
      config.prompts.create({ id: "characters", name: "Character identification", purpose: "characterAnalysis", content,
        variables: [{ name: "text", description: "Source text" }], output: { format: "json", schema }, settings: { maxTokens: 2048 } });
      config.modules.set("characterAnalysis", { implementation: "llm-character-analysis", promptId: "characters" });
      assert.equal(config.validate().valid, true, JSON.stringify(config.validate().issues));
      const structured = await config.prompts.test("characters", { variables: { text: story } });
      results.checks.push({ check: "structured character prompt", prompt: config.prompts.get("characters"), model: structured.model,
        settings: structured.settings, elapsedMs: structured.elapsedMs, finishReason: structured.finishReason, usage: structured.usage,
        outputValid: structured.outputValid, outputIssues: structured.outputIssues, output: structured.output, text: structured.text });
      console.log(`  structured: valid=${structured.outputValid} in ${structured.elapsedMs} ms → ${JSON.stringify(structured.output ?? structured.text)}`);
      // The Library must parse and check the real answer; whether the model satisfies the contract is reported, not assumed.
      assert.equal(typeof structured.text, "string");
      assert(structured.text.length > 0, "the model answered");
      if (!structured.outputValid) console.log(`  model did not satisfy the contract: ${structured.outputIssues.join("; ")}`);

      config.prompts.create({ id: "ping", name: "Ping", content: "Reply with exactly one word: pong", settings: { maxTokens: 256 } });
      const text = await config.prompts.test("ping");
      results.checks.push({ check: "text prompt", model: text.model, elapsedMs: text.elapsedMs, text: text.text, outputValid: text.outputValid });
      assert.equal(text.outputValid, true);

      const missing = await config.prompts.test("ping", { model: "no-such-model:latest" }).catch((error) => error);
      results.checks.push({ check: "missing model error", code: missing.code, status: missing.status, message: missing.message });
      assert.equal(missing.code, "DEPENDENCY");
      assert.equal(missing.status, 404);

      // Disabled Director: Director prompts are refused locally, without a request.
      config.director.update({ enabled: false });
      await assert.rejects(config.prompts.test("characters", { variables: { text: story } }), { code: "CONFLICT" });
      results.checks.push({ check: "Director disabled", result: "characters prompt refused locally (CONFLICT)" });
    } finally {
      await vox.close();
      results.finishedAt = new Date().toISOString();
      await writeFile(join(output, "llm-results.json"), `${JSON.stringify(results, null, 2)}\n`).catch(() => {});
    }
  });
