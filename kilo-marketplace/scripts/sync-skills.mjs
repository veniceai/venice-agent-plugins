#!/usr/bin/env node
/**
 * Sync Venice skills from a local checkout of veniceai/skills (or clone it)
 * into kilo-marketplace/skills/ with Kilo Marketplace metadata.source frontmatter
 * and LICENSE files matching Kilo-Org/kilo-marketplace's update-skills.ts conventions.
 *
 * Usage:
 *   node scripts/sync-skills.mjs --source /path/to/veniceai-skills --commit <40-char-sha> [--ref main]
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const TARGET_SKILLS_DIR = path.join(ROOT_DIR, "skills");

const SOURCE_REPOSITORY = "https://github.com/veniceai/skills";
const DEFAULT_REF = "main";
const AUTHOR = "Venice AI";

const SKILL_CATEGORIES = {
  "venice-api-keys": "development",
  "venice-api-overview": "development",
  "venice-audio-music": "creative-media",
  "venice-audio-speech": "creative-media",
  "venice-audio-transcription": "development",
  "venice-audio-voice-changer": "creative-media",
  "venice-augment": "search",
  "venice-auth": "development",
  "venice-billing": "business",
  "venice-characters": "development",
  "venice-chat": "development",
  "venice-create-audio": "creative-media",
  "venice-create-image": "creative-media",
  "venice-create-video": "creative-media",
  "venice-crypto-rpc": "development",
  "venice-decisions": "development",
  "venice-embeddings": "data",
  "venice-errors": "development",
  "venice-explainer-video": "creative-media",
  "venice-image-edit": "creative-media",
  "venice-image-generate": "creative-media",
  "venice-models": "development",
  "venice-product-photoshoot": "creative-media",
  "venice-responses": "development",
  "venice-text-routing": "development",
  "venice-video": "creative-media",
  "venice-x402": "business",
  "venice-youtube-thumbnail": "creative-media",
};

function parseArgs(argv) {
  const args = { source: undefined, commit: undefined, ref: DEFAULT_REF };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--source") args.source = argv[++i];
    else if (token === "--commit") args.commit = argv[++i];
    else if (token === "--ref") args.ref = argv[++i];
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

function ensureFinalNewline(text) {
  return `${text.replace(/(?:\r?\n)+$/, "")}\n`;
}

function normalizeTextWhitespace(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      normalizeTextWhitespace(entryPath);
      continue;
    }
    if (!entry.isFile()) continue;
    const raw = fs.readFileSync(entryPath);
    if (raw.includes(0)) continue;
    const text = raw.toString("utf-8");
    const normalized = ensureFinalNewline(
      text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, ""),
    );
    if (normalized !== text) {
      fs.writeFileSync(entryPath, normalized);
    }
  }
}

function cloneUpstream(ref) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "venice-skills-sync-"));
  execFileSync(
    "git",
    ["clone", "--depth", "1", "--branch", ref, `${SOURCE_REPOSITORY}.git`, tempDir],
    { stdio: "inherit" },
  );
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: tempDir,
    encoding: "utf-8",
  }).trim();
  return { dir: tempDir, commit, cleanup: true };
}

function main() {
  const { source, commit: explicitCommit, ref } = parseArgs(process.argv.slice(2));

  let sourceRoot;
  let commit;
  let shouldCleanup = false;

  if (source) {
    sourceRoot = path.resolve(source);
    commit = explicitCommit;
    if (!commit) {
      commit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: sourceRoot,
        encoding: "utf-8",
      }).trim();
    }
  } else {
    const cloned = cloneUpstream(ref);
    sourceRoot = cloned.dir;
    commit = explicitCommit ?? cloned.commit;
    shouldCleanup = cloned.cleanup;
  }

  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`Invalid commit SHA (must be 40 lowercase hex chars): ${commit}`);
  }

  try {
    const upstreamSkillsDir = path.join(sourceRoot, "skills");
    const licenseSrc = path.join(sourceRoot, "LICENSE");
    if (!fs.existsSync(licenseSrc)) {
      throw new Error(`Missing LICENSE file in source repo: ${licenseSrc}`);
    }

    const skillDirs = fs
      .readdirSync(upstreamSkillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort();

    fs.mkdirSync(TARGET_SKILLS_DIR, { recursive: true });

    for (const skillName of skillDirs) {
      const category = SKILL_CATEGORIES[skillName];
      if (!category) {
        throw new Error(
          `No Kilo category mapped for skill "${skillName}". Add it to SKILL_CATEGORIES in scripts/sync-skills.mjs.`,
        );
      }

      const srcDir = path.join(upstreamSkillsDir, skillName);
      const dstDir = path.join(TARGET_SKILLS_DIR, skillName);
      fs.rmSync(dstDir, { recursive: true, force: true });
      fs.cpSync(srcDir, dstDir, { recursive: true });
      fs.copyFileSync(licenseSrc, path.join(dstDir, "LICENSE"));

      const skillMdPath = path.join(dstDir, "SKILL.md");
      const raw = fs.readFileSync(skillMdPath, "utf-8");
      const { data: upstreamFrontmatter, content: body } = matter(raw);

      const frontmatter = {
        ...upstreamFrontmatter,
        name: skillName,
        metadata: {
          ...(upstreamFrontmatter.metadata ?? {}),
          category,
          author: AUTHOR,
          source: {
            repository: SOURCE_REPOSITORY,
            path: `skills/${skillName}`,
            license_path: "LICENSE",
            ref,
            commit,
          },
        },
      };
      // Kilo's update-skills.ts removes top-level `license` when `metadata.source.license_path` is set.
      delete frontmatter.license;

      fs.writeFileSync(
        skillMdPath,
        ensureFinalNewline(matter.stringify(body, frontmatter)),
      );
      normalizeTextWhitespace(dstDir);
      console.log(`Synced ${skillName} (${category})`);
    }

    console.log(`\nSynced ${skillDirs.length} Venice skills at ${commit}`);
  } finally {
    if (shouldCleanup) {
      fs.rmSync(sourceRoot, { recursive: true, force: true });
    }
  }
}

main();
