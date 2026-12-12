import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "voxspindle-consumer-"));
const packageManager = process.env.npm_execpath;
if (!packageManager) throw new Error("Start this check with pnpm test:consumer");

function pnpm(args, cwd) {
  execFileSync(process.execPath, [packageManager, ...args], { cwd, stdio: "inherit" });
}
try {
  const pkg = resolve(root, "library");
  const { name, version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  pnpm(["pack", "--pack-destination", temp], pkg);
  writeFileSync(join(temp, "package.json"), JSON.stringify({
    name: "independent-consumer", private: true, type: "module",
    dependencies: { [name]: `file:./voxspindle-library-${version}.tgz` },
  }));
  const examples = ["headless.ts", "voice-identity.ts", "custom-provider.ts", "providers.ts", "workspace.ts", "director.ts", "scripts.ts",
    "reader.ts", "pregeneration.ts", "speech-runtime.ts", "speech-visibility.ts", "document-reader.ts"];
  for (const example of examples) cpSync(join(root, "examples", example), join(temp, example));
  // Programs in the public documentation marked `<!-- compile: name.ts -->` compile against the package too.
  for (const doc of ["docs/speech-runtime.md"]) {
    for (const [, file, code] of readFileSync(join(root, doc), "utf8").matchAll(/<!-- compile: ([\w.-]+\.ts) -->\n```ts\n([\s\S]*?)```/g)) {
      writeFileSync(join(temp, file), code);
      examples.push(file);
    }
  }
  pnpm(["install", "--offline", "--ignore-scripts", "--store-dir", join(temp, "store")], temp);
  const installed = JSON.parse(readFileSync(join(temp, "node_modules", name, "package.json"), "utf8"));
  if (Object.keys(installed.dependencies ?? {}).length) throw new Error("Unexpected Library runtime dependency");
  // The consumer's TypeScript compiles against the packaged declarations only (strict, NodeNext).
  writeFileSync(join(temp, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext",
    moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: ["node"],
    typeRoots: [join(root, "library/node_modules/@types")] }, files: examples }));
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(temp, "tsconfig.json")], { cwd: temp, stdio: "inherit" });
  console.log("Consumer TypeScript compiled against the packaged declarations");
  // Node strips TypeScript annotations. All runtime resolution starts in the installed consumer.
  execFileSync(process.execPath, ["headless.ts"], { cwd: temp, stdio: "inherit" });
  execFileSync(process.execPath, ["custom-provider.ts"], { cwd: temp, stdio: "inherit" });
  const output = process.env.VOXSPINDLE_EXAMPLE_OUTPUT ? resolve(process.env.VOXSPINDLE_EXAMPLE_OUTPUT) : undefined;
  // Speech runtime (038): incremental reader, pre-generation with reuse after reopening, runtime acceptance. Offline.
  const { VOXSPINDLE_CONSUMER_TTS: _readerTts, ...readerOffline } = process.env;
  execFileSync(process.execPath, ["reader.ts"], { cwd: temp, stdio: "inherit", env: readerOffline });
  execFileSync(process.execPath, ["pregeneration.ts"], { cwd: temp, stdio: "inherit",
    env: { ...process.env, ...(output && { VOXSPINDLE_EXAMPLE_OUTPUT: join(output, "pregeneration") }) } });
  execFileSync(process.execPath, ["speech-runtime.ts"], { cwd: temp, stdio: "inherit" });
  // Execution visibility: manifests, exact Script mapping, unit states, reuse without generating again; a document reader. Offline.
  execFileSync(process.execPath, ["speech-visibility.ts"], { cwd: temp, stdio: "inherit" });
  execFileSync(process.execPath, ["document-reader.ts"], { cwd: temp, stdio: "inherit" });
  // Workspace example: always offline (in-process TTS); live against the local servers when asked.
  const { VOXSPINDLE_CONSUMER_WORKSPACE: liveWorkspace, ...offlineEnv } = process.env;
  execFileSync(process.execPath, ["workspace.ts"], { cwd: temp, stdio: "inherit",
    env: { ...offlineEnv, VOXSPINDLE_EXAMPLE_OUTPUT: output ? join(output, "workspace-offline") : join(temp, "workspace-offline") } });
  if (liveWorkspace) {
    execFileSync(process.execPath, ["workspace.ts"], { cwd: temp, stdio: "inherit",
      env: { ...process.env, VOXSPINDLE_EXAMPLE_OUTPUT: output ? join(output, "workspace-live") : join(temp, "workspace-live") } });
  } else console.log("Live workspace consumer not run: set VOXSPINDLE_CONSUMER_WORKSPACE (pnpm test:consumer:workspace)");
  // Director example: always offline (scripted LLM, in-process TTS); live against Ollama, Qwen3-TTS and MLX Audio when asked.
  const { VOXSPINDLE_CONSUMER_DIRECTOR: liveDirector, ...directorOffline } = process.env;
  execFileSync(process.execPath, ["director.ts"], { cwd: temp, stdio: "inherit",
    env: { ...directorOffline, VOXSPINDLE_EXAMPLE_OUTPUT: output ? join(output, "director-offline") : join(temp, "director-offline") } });
  if (liveDirector) {
    execFileSync(process.execPath, ["director.ts"], { cwd: temp, stdio: "inherit",
      env: { ...process.env, VOXSPINDLE_EXAMPLE_OUTPUT: output ? join(output, "director-live") : join(temp, "director-live") } });
  } else console.log("Live Director consumer not run: set VOXSPINDLE_CONSUMER_DIRECTOR (pnpm test:consumer:director)");
  // Script example: always offline (scripted LLM, in-process TTS); live against the Qwen3-TTS server (and an LLM when reachable) when asked.
  const { VOXSPINDLE_CONSUMER_SCRIPTS: liveScripts, ...scriptsOffline } = process.env;
  execFileSync(process.execPath, ["scripts.ts"], { cwd: temp, stdio: "inherit",
    env: { ...scriptsOffline, VOXSPINDLE_EXAMPLE_OUTPUT: output ? join(output, "scripts-offline") : join(temp, "scripts-offline") } });
  if (liveScripts) {
    execFileSync(process.execPath, ["scripts.ts"], { cwd: temp, stdio: "inherit",
      env: { ...process.env, VOXSPINDLE_EXAMPLE_OUTPUT: output ? join(output, "scripts-live") : join(temp, "scripts-live") } });
  } else console.log("Live Script consumer not run: set VOXSPINDLE_CONSUMER_SCRIPTS (pnpm test:consumer:scripts)");
  // Voice identity example against a live TTS server, when one is named.
  if (process.env.VOXSPINDLE_CONSUMER_TTS) {
    execFileSync(process.execPath, ["voice-identity.ts"], { cwd: temp, stdio: "inherit",
      env: { ...process.env, ...(output && { VOXSPINDLE_EXAMPLE_OUTPUT: output }) } });
    execFileSync(process.execPath, ["reader.ts"], { cwd: temp, stdio: "inherit",
      env: { ...process.env, ...(output && { VOXSPINDLE_EXAMPLE_OUTPUT: join(output, "reader") }) } });
  } else console.log("Live voice identity example not run: set VOXSPINDLE_CONSUMER_TTS (pnpm test:consumer:live)");
  // Cross-provider example against the local servers that are running (each one optional).
  if (process.env.VOXSPINDLE_CONSUMER_PROVIDERS) {
    execFileSync(process.execPath, ["providers.ts"], { cwd: temp, stdio: "inherit",
      env: { ...process.env, ...(output && { VOXSPINDLE_EXAMPLE_OUTPUT: join(output, "providers") }) } });
  } else console.log("Live cross-provider consumer not run: set VOXSPINDLE_CONSUMER_PROVIDERS (pnpm test:consumer:providers)");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
