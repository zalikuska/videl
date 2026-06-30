import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const rootDir = process.cwd();
const baseDir = join(rootDir, "extension");
const yandexDir = join(rootDir, "extension-yandex");
const buildDir = join(rootDir, ".build");

const variants = [
  {
    name: "standard",
    sourceDir: baseDir,
    outputZip: join(rootDir, "videl-extension.zip"),
    overrides: [],
  },
  {
    name: "yandex",
    sourceDir: baseDir,
    outputZip: join(rootDir, "videl-yandex-extension.zip"),
    overrides: [
      "background.js",
      "manifest.json",
      "onboarding.html",
      "onboarding.js",
      "popup.html",
      "popup.js",
    ],
  },
];

async function copyVariantSource(stageDir, sourceDir) {
  await cp(sourceDir, stageDir, { recursive: true });
}

async function applyOverrides(stageDir, overrideFiles) {
  for (const fileName of overrideFiles) {
    await cp(join(yandexDir, fileName), join(stageDir, fileName));
  }
}

function zipDirectory(stageDir, outputZip) {
  const result = spawnSync("zip", ["-qr", outputZip, "."], {
    cwd: stageDir,
    stdio: "pipe",
    encoding: "utf8",
  });

  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(`Failed to create ${outputZip}\n${details}`);
  }
}

async function buildVariant({ name, sourceDir, outputZip, overrides }) {
  const stageDir = join(buildDir, name);
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });

  await copyVariantSource(stageDir, sourceDir);
  if (overrides.length > 0) {
    await applyOverrides(stageDir, overrides);
  }

  await rm(outputZip, { force: true });
  zipDirectory(stageDir, outputZip);
}

await rm(buildDir, { recursive: true, force: true });
await mkdir(buildDir, { recursive: true });

for (const variant of variants) {
  await buildVariant(variant);
}

console.log("Built:");
for (const variant of variants) {
  console.log(`- ${variant.outputZip}`);
}

await rm(buildDir, { recursive: true, force: true });
