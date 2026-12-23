import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";
import npa from "npm-package-arg";
import validateNpmPackageName from "validate-npm-package-name";
import * as yaml from "yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const MARKETPLACE_CATEGORIES = new Set([
  "business",
  "data",
  "development",
  "observability",
  "productivity",
  "search",
  "web-automation",
]);

const SKILL_CATEGORIES = new Set([
  ...MARKETPLACE_CATEGORIES,
  "creative-media",
]);

const PLUGIN_CATEGORIES = new Set([
  ...MARKETPLACE_CATEGORIES,
  "providers",
]);

// Per agentskills/agentskills skills-ref/src/skills_ref/validator.py
const ALLOWED_SKILL_FRONTMATTER_FIELDS = new Set([
  "name",
  "description",
  "license",
  "allowed-tools",
  "metadata",
  "compatibility",
]);

const SAFE_KEBAB_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_IDS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/;
const FULL_GIT_SHA = /^[0-9a-f]{40}$/;

function listVisibleDirectories(rootDir) {
  return fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

function listPluginDirectories(rootDir) {
  const found = [];
  const visit = (rel) => {
    const abs = rel === "" ? rootDir : path.join(rootDir, rel);
    if (fs.existsSync(path.join(abs, "PLUGIN.yaml"))) {
      if (rel !== "") found.push(rel);
      return true;
    }
    let nested = false;
    for (const name of listVisibleDirectories(abs)) {
      if (visit(rel === "" ? name : `${rel}/${name}`)) nested = true;
    }
    if (!nested && rel !== "") found.push(rel);
    return nested;
  };
  visit("");
  return found.sort();
}

function requireNonEmptyString(value, field, context) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${context}: missing required non-empty string field "${field}"`);
  }
  return value;
}

function assertHttpsUrl(value, field, context) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${context}: field "${field}" is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${context}: field "${field}" must use https:// (got ${parsed.protocol})`);
  }
}

export function validatePluginManifest(raw, dirName, context = `${dirName}/PLUGIN.yaml`) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${context}: manifest must be a YAML mapping`);
  }

  const id = requireNonEmptyString(raw.id, "id", context);
  const name = requireNonEmptyString(raw.name, "name", context);
  const description = requireNonEmptyString(raw.description, "description", context);
  const category = requireNonEmptyString(raw.category, "category", context);
  const author = requireNonEmptyString(raw.author, "author", context);
  const url = requireNonEmptyString(raw.url, "url", context);
  const content = requireNonEmptyString(raw.content, "content", context);

  assertHttpsUrl(url, "url", context);

  if (id !== dirName) {
    throw new Error(`${context}: id "${id}" must match directory path "${dirName}"`);
  }
  if (!PLUGIN_CATEGORIES.has(category)) {
    throw new Error(`${context}: invalid category "${category}"`);
  }
  if (raw.tags !== undefined) {
    throw new Error(`${context}: do not set tags; Kilo derives tags from category`);
  }

  if (content.startsWith("git:")) {
    throw new Error(`${context}: expected an npm registry specifier, got git specifier`);
  }

  if (!validateNpmPackageName(id).validForNewPackages) {
    throw new Error(`${context}: id "${id}" must be a valid npm package name`);
  }

  const spec = npa(content);
  if (
    spec.name !== id ||
    !spec.registry ||
    !["version", "range", "tag"].includes(spec.type)
  ) {
    throw new Error(
      `${context}: content "${content}" must be an npm registry specifier for "${id}" with an optional version, range, or tag`,
    );
  }

  return { id, name, description, category, tags: [category], author, url, content };
}

export function validateMcpManifest(raw, dirName, skillIds, context = `${dirName}/MCP.yaml`) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${context}: manifest must be a YAML mapping`);
  }

  const id = requireNonEmptyString(raw.id, "id", context);
  requireNonEmptyString(raw.name, "name", context);
  requireNonEmptyString(raw.description, "description", context);
  requireNonEmptyString(raw.author, "author", context);
  const url = requireNonEmptyString(raw.url, "url", context);
  const category = requireNonEmptyString(raw.category, "category", context);

  assertHttpsUrl(url, "url", context);

  if (id !== dirName) {
    throw new Error(`${context}: id "${id}" must match directory name "${dirName}"`);
  }
  if (!SAFE_KEBAB_ID.test(id) || RESERVED_IDS.test(id)) {
    throw new Error(`${context}: id "${id}" must be safe lowercase kebab-case`);
  }
  if (!MARKETPLACE_CATEGORIES.has(category)) {
    throw new Error(`${context}: invalid category "${category}"`);
  }
  if (raw.tags !== undefined) {
    throw new Error(`${context}: do not set tags; Kilo derives tags from category`);
  }

  const topLevelParamKeys = new Set();
  if (raw.parameters !== undefined) {
    if (!Array.isArray(raw.parameters) || raw.parameters.length === 0) {
      throw new Error(`${context}: parameters must be a non-empty array when present`);
    }
    for (const param of raw.parameters) {
      requireNonEmptyString(param?.name, "parameters[].name", context);
      const key = requireNonEmptyString(param?.key, "parameters[].key", context);
      topLevelParamKeys.add(key);
    }
  }

  const validateInstallJson = (jsonString, optionParamKeys, label) => {
    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch (err) {
      throw new Error(`${context} (${label}): content must be valid JSON: ${err.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${context} (${label}): content JSON must be an object`);
    }
    const placeholders = [...jsonString.matchAll(/\{\{([A-Z0-9_]+)\}\}/g)].map((m) => m[1]);
    for (const key of placeholders) {
      if (!topLevelParamKeys.has(key) && !optionParamKeys.has(key)) {
        throw new Error(
          `${context} (${label}): placeholder "{{${key}}}" has no matching entry in parameters`,
        );
      }
    }
  };

  if (typeof raw.content === "string") {
    validateInstallJson(raw.content, new Set(), "default");
  } else if (Array.isArray(raw.content) && raw.content.length > 0) {
    for (const option of raw.content) {
      const optName = requireNonEmptyString(option?.name, "content[].name", context);
      const optContent = requireNonEmptyString(option?.content, "content[].content", context);
      const optionParamKeys = new Set();
      if (option.parameters !== undefined) {
        if (!Array.isArray(option.parameters) || option.parameters.length === 0) {
          throw new Error(`${context} (${optName}): option parameters must be a non-empty array`);
        }
        for (const param of option.parameters) {
          requireNonEmptyString(param?.name, "content[].parameters[].name", context);
          const key = requireNonEmptyString(param?.key, "content[].parameters[].key", context);
          optionParamKeys.add(key);
        }
      }
      validateInstallJson(optContent, optionParamKeys, optName);
    }
  } else {
    throw new Error(`${context}: content must be a JSON string or non-empty list of install methods`);
  }

  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills) || raw.skills.length === 0) {
      throw new Error(`${context}: skills must be a non-empty list of skill IDs`);
    }
    const seen = new Set();
    for (const skillId of raw.skills) {
      if (typeof skillId !== "string" || !SAFE_KEBAB_ID.test(skillId) || RESERVED_IDS.test(skillId)) {
        throw new Error(`${context}: skills contains invalid ID "${skillId}"`);
      }
      if (seen.has(skillId)) {
        throw new Error(`${context}: skills contains duplicate ID "${skillId}"`);
      }
      seen.add(skillId);
      if (!skillIds.has(skillId)) {
        throw new Error(`${context}: skills references unknown skill ID "${skillId}"`);
      }
    }
  }

  return { ...raw, tags: [category] };
}

export function validateSkillFrontmatter(data, dirName, context = `${dirName}/SKILL.md`) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${context}: frontmatter must be a YAML mapping`);
  }

  const unexpectedFields = Object.keys(data).filter(
    (k) => !ALLOWED_SKILL_FRONTMATTER_FIELDS.has(k),
  );
  if (unexpectedFields.length > 0) {
    throw new Error(
      `${context}: unexpected frontmatter fields: ${unexpectedFields.join(", ")}`,
    );
  }

  const name = requireNonEmptyString(data.name, "name", context);
  if (name.length > 64) {
    throw new Error(`${context}: name exceeds 64-char limit (${name.length})`);
  }
  if (!SAFE_KEBAB_ID.test(name)) {
    throw new Error(`${context}: name "${name}" must be lowercase kebab-case`);
  }
  if (name !== dirName) {
    throw new Error(`${context}: name "${name}" must match directory "${dirName}"`);
  }

  const description = requireNonEmptyString(data.description, "description", context);
  if (description.length > 1024) {
    throw new Error(
      `${context}: description exceeds 1024-char limit (${description.length})`,
    );
  }

  if (data.compatibility !== undefined) {
    if (typeof data.compatibility !== "string" || data.compatibility.length > 500) {
      throw new Error(`${context}: compatibility must be a string <= 500 chars`);
    }
  }

  const metadata = data.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error(`${context}: missing required metadata object`);
  }

  const category = requireNonEmptyString(metadata.category, "metadata.category", context);
  if (!SKILL_CATEGORIES.has(category)) {
    throw new Error(`${context}: invalid metadata.category "${category}"`);
  }

  const source = metadata.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(`${context}: contributed skills must declare metadata.source`);
  }

  const repo = requireNonEmptyString(source.repository, "metadata.source.repository", context);
  assertHttpsUrl(repo, "metadata.source.repository", context);
  const srcPath = requireNonEmptyString(source.path, "metadata.source.path", context);
  if (path.isAbsolute(srcPath) || srcPath.split("/").includes("..")) {
    throw new Error(`${context}: invalid metadata.source.path "${srcPath}"`);
  }

  const hasTopLevelLicense = typeof data.license === "string" && data.license.trim().length > 0;
  const hasLicensePath =
    typeof source.license_path === "string" && source.license_path.trim().length > 0;
  if (hasTopLevelLicense === hasLicensePath) {
    throw new Error(
      `${context}: set either license or metadata.source.license_path, not both or neither`,
    );
  }

  const commit = requireNonEmptyString(source.commit, "metadata.source.commit", context);
  if (!FULL_GIT_SHA.test(commit)) {
    throw new Error(`${context}: metadata.source.commit must be a 40-char lowercase Git SHA`);
  }

  return { id: dirName, category, description };
}

describe("Kilo Marketplace Venice submission assets", () => {
  test("plugin manifest passes Kilo plugins/marketplace.yaml rules", () => {
    const pluginsRoot = path.join(ROOT_DIR, "plugins");
    const dirs = listPluginDirectories(pluginsRoot);
    assert.deepEqual(dirs, ["@veniceai/opencode-plugin"]);

    const items = dirs.map((dirName) => {
      const file = path.join(pluginsRoot, dirName, "PLUGIN.yaml");
      const raw = yaml.parse(fs.readFileSync(file, "utf-8"));
      return validatePluginManifest(raw, dirName);
    });

    assert.equal(items.length, 1);
    assert.equal(items[0].id, "@veniceai/opencode-plugin");
    assert.equal(items[0].category, "providers");
    assert.deepEqual(items[0].tags, ["providers"]);
    assert.equal(items[0].content, "@veniceai/opencode-plugin");
  });

  test("MCP server manifest passes Kilo mcps/marketplace.yaml rules", () => {
    const mcpsRoot = path.join(ROOT_DIR, "mcps");
    const skillsRoot = path.join(ROOT_DIR, "skills");
    const skillIds = new Set(listVisibleDirectories(skillsRoot));
    const dirs = listVisibleDirectories(mcpsRoot);
    assert.deepEqual(dirs, ["venice"]);

    const items = dirs.map((dirName) => {
      const file = path.join(mcpsRoot, dirName, "MCP.yaml");
      const raw = yaml.parse(fs.readFileSync(file, "utf-8"));
      return validateMcpManifest(raw, dirName, skillIds);
    });

    assert.equal(items.length, 1);
    assert.equal(items[0].id, "venice");
    assert.equal(items[0].category, "development");
    assert.deepEqual(items[0].tags, ["development"]);
    assert.ok(Array.isArray(items[0].content));
    assert.equal(items[0].content.length, 2);
  });

  test("all Venice skills pass skills-ref and Kilo marketplace rules", () => {
    const skillsRoot = path.join(ROOT_DIR, "skills");
    const dirs = listVisibleDirectories(skillsRoot);
    assert.ok(dirs.length >= 28, `expected at least 28 Venice skills, found ${dirs.length}`);

    const seenNames = new Set();
    for (const dirName of dirs) {
      const skillDir = path.join(skillsRoot, dirName);
      const skillMd = path.join(skillDir, "SKILL.md");
      const licenseFile = path.join(skillDir, "LICENSE");

      assert.ok(
        fs.lstatSync(skillMd, { throwIfNoEntry: false })?.isFile(),
        `${dirName}: missing regular SKILL.md`,
      );
      assert.ok(
        fs.lstatSync(licenseFile, { throwIfNoEntry: false })?.isFile(),
        `${dirName}: missing regular LICENSE file`,
      );

      const { data, content: body } = matter(fs.readFileSync(skillMd, "utf-8"));
      const parsed = validateSkillFrontmatter(data, dirName);
      assert.ok(body.trim().length > 0, `${dirName}: SKILL.md body must not be empty`);
      assert.equal(seenNames.has(parsed.id), false, `duplicate skill ID: ${parsed.id}`);
      seenNames.add(parsed.id);

      // Verify any relative file links inside the skill resolve cleanly
      for (const match of body.matchAll(/\]\((?!https?:\/\/|#|mailto:)([^)#]+)\)/g)) {
        const target = match[1].trim();
        if (!target || target.startsWith("/")) continue;
        const resolved = path.resolve(skillDir, target);
        assert.ok(
          fs.existsSync(resolved),
          `${dirName}/SKILL.md: broken relative link "${target}"`,
        );
      }
    }
  });
});

describe("validator rejects invalid manifests", () => {
  test("rejects plugin with explicit tags or mismatched directory", () => {
    assert.throws(
      () =>
        validatePluginManifest(
          {
            id: "@veniceai/opencode-plugin",
            name: "Venice",
            description: "Desc",
            category: "providers",
            tags: ["providers"],
            author: "Venice AI",
            url: "https://github.com/veniceai/venice-agent-plugins",
            content: "@veniceai/opencode-plugin",
          },
          "@veniceai/opencode-plugin",
        ),
      /do not set tags/,
    );

    assert.throws(
      () =>
        validatePluginManifest(
          {
            id: "@veniceai/opencode-plugin",
            name: "Venice",
            description: "Desc",
            category: "providers",
            author: "Venice AI",
            url: "https://github.com/veniceai/venice-agent-plugins",
            content: "@veniceai/opencode-plugin",
          },
          "opencode-plugin",
        ),
      /must match directory path/,
    );

    assert.throws(
      () =>
        validatePluginManifest(
          {
            id: "@veniceai/opencode-plugin",
            name: "Venice",
            description: "Desc",
            category: "providers",
            author: "Venice AI",
            url: "https://github.com/veniceai/venice-agent-plugins",
            content: "file:../opencode",
          },
          "@veniceai/opencode-plugin",
        ),
      /npm registry specifier/,
    );
  });

  test("rejects MCP with invalid JSON, undeclared placeholder, or invalid category", () => {
    assert.throws(
      () =>
        validateMcpManifest(
          {
            id: "venice",
            name: "Venice",
            description: "Desc",
            author: "Venice AI",
            url: "https://github.com/veniceai/venice-mcp-server",
            category: "providers",
            content: '{"command":"npx"}',
          },
          "venice",
          new Set(),
        ),
      /invalid category/,
    );

    assert.throws(
      () =>
        validateMcpManifest(
          {
            id: "venice",
            name: "Venice",
            description: "Desc",
            author: "Venice AI",
            url: "https://github.com/veniceai/venice-mcp-server",
            category: "development",
            content: '{"command":"npx","env":{"MISSING_KEY":"{{MISSING_KEY}}"}}',
          },
          "venice",
          new Set(),
        ),
      /no matching entry in parameters/,
    );

    assert.throws(
      () =>
        validateMcpManifest(
          {
            id: "venice",
            name: "Venice",
            description: "Desc",
            author: "Venice AI",
            url: "https://github.com/veniceai/venice-mcp-server",
            category: "development",
            content: "{not valid json",
          },
          "venice",
          new Set(),
        ),
      /must be valid JSON/,
    );
  });

  test("rejects skill with both license and license_path, unknown category, or short commit SHA", () => {
    const base = {
      name: "venice-sample",
      description: "Sample Venice skill.",
      metadata: {
        category: "development",
        source: {
          repository: "https://github.com/veniceai/skills",
          path: "skills/venice-sample",
          license_path: "LICENSE",
          ref: "main",
          commit: "0123456789abcdef0123456789abcdef01234567",
        },
      },
    };

    assert.throws(
      () => validateSkillFrontmatter({ ...base, license: "MIT" }, "venice-sample"),
      /not both or neither/,
    );

    assert.throws(
      () =>
        validateSkillFrontmatter(
          { ...base, metadata: { ...base.metadata, category: "unknown" } },
          "venice-sample",
        ),
      /invalid metadata\.category/,
    );

    assert.throws(
      () =>
        validateSkillFrontmatter(
          {
            ...base,
            metadata: {
              ...base.metadata,
              source: { ...base.metadata.source, commit: "abc1234" },
            },
          },
          "venice-sample",
        ),
      /40-char lowercase Git SHA/,
    );

    assert.throws(
      () => validateSkillFrontmatter({ ...base, description: "x".repeat(1025) }, "venice-sample"),
      /1024-char limit/,
    );
  });
});
