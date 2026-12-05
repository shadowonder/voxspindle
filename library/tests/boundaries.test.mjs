import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const boundaries = {
  contracts: [], core: ["contracts"], providers: ["contracts"], strategies: ["contracts"],
  sdk: ["contracts", "core", "providers", "strategies"], "index.ts": ["sdk", "contracts"],
};

function checkImports(sourceRoot, check) {
  for (const file of readdirSync(sourceRoot, { recursive: true }).filter((name) => /\.[cm]?tsx?$/.test(name))) {
    const source = ts.createSourceFile(file, readFileSync(resolve(sourceRoot, file), "utf8"), ts.ScriptTarget.Latest);
    function visit(node) {
      let specifier;
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) specifier = node.moduleSpecifier;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        specifier = node.arguments[0];
        assert(specifier, file);
      }
      if (specifier) {
        assert(ts.isStringLiteralLike(specifier), file);
        const name = specifier.text;
        assert(!isAbsolute(name) && !name.startsWith("file:"), file);
        const target = name.startsWith(".") ? resolve(sourceRoot, file, "..", name) : undefined;
        if (target) assert(target.startsWith(sourceRoot + sep), file);
        check(file, name, target && target.slice(sourceRoot.length + 1).split(sep)[0]);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

test("single Library package enforces logical dependencies and stays independent of Studio", () => {
  const manifest = JSON.parse(readFileSync(resolve(root, "library/package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.exports), ["."]);
  for (const key of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    assert.deepEqual(Object.keys(manifest[key] ?? {}), []);
  }
  checkImports(resolve(root, "library/src"), (file, name, target) => {
    const from = file.split(sep)[0];
    if (target) assert(from === target || boundaries[from].includes(target), `${file}: ${name}`);
    else assert(from === "core" && name.startsWith("node:"), `${file}: ${name}`);
  });
});

test("Studio Host uses the public Library and renderer imports stay unprivileged", () => {
  const manifest = JSON.parse(readFileSync(resolve(root, "studio/package.json"), "utf8"));
  assert.equal(manifest.dependencies["@voxspindle/library"], "workspace:*");
  checkImports(resolve(root, "studio/src"), (file, name, target) => {
    const from = file.split(sep)[0];
    if (name.startsWith("@voxspindle/")) assert(from === "host" && name === "@voxspindle/library", file);
    if (from !== "host") {
      if (target) assert(target !== "host", file);
      else assert(["react", "react-dom/client", "electrobun/view"].includes(name), file);
    }
  });
});
