const fs = require("fs");
const path = require("path");
const matter = require("gray-matter");

/**
 * ClawHub-compatible skill loading.
 * @see https://github.com/openclaw/clawhub/blob/main/docs/skill-format.md
 */

const SKILL_FILENAMES = ["SKILL.md", "skill.md"];

function parseSkillsDirs() {
  const raw = process.env.SKILLS_DIRS || ".clawhub/skills,skills";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => path.resolve(process.cwd(), p));
}

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function findSkillFile(skillDir) {
  for (const name of SKILL_FILENAMES) {
    const fp = path.join(skillDir, name);
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}

function pickOpenclawMetadata(frontmatter) {
  const meta = frontmatter.metadata;
  if (!meta || typeof meta !== "object") return {};
  return meta.openclaw || meta.clawdbot || meta.clawdis || {};
}

function normalizeSkillRecord(skillDir, skillFile, content, data) {
  const folderName = path.basename(skillDir);
  const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : folderName;
  const slug =
    typeof data.slug === "string" && data.slug.trim()
      ? data.slug.trim().toLowerCase()
      : folderName.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") ||
        "skill";

  const openclaw = pickOpenclawMetadata(data);
  const origin = safeReadJson(path.join(skillDir, ".clawhub", "origin.json"));

  return {
    slug,
    name,
    description: typeof data.description === "string" ? data.description : "",
    version: data.version ?? null,
    skillDir,
    skillFile,
    body: content,
    frontmatter: data,
    openclaw,
    origin,
    format: "clawhub",
  };
}

function loadSkillFromDir(skillDir) {
  const skillFile = findSkillFile(skillDir);
  if (!skillFile) return null;
  const raw = fs.readFileSync(skillFile, "utf8");
  const parsed = matter(raw);
  return normalizeSkillRecord(skillDir, skillFile, parsed.content, parsed.data || {});
}

function listSubdirs(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(dir, d.name));
}

function discoverSkills() {
  const roots = parseSkillsDirs();
  const bySlug = new Map();

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;

    const direct = loadSkillFromDir(root);
    if (direct) {
      bySlug.set(direct.slug, direct);
      continue;
    }

    for (const sub of listSubdirs(root)) {
      const skill = loadSkillFromDir(sub);
      if (skill) bySlug.set(skill.slug, skill);
    }
  }

  return Array.from(bySlug.values()).sort((a, b) => a.slug.localeCompare(b.slug));
}

let cache = { mtimeMs: 0, list: [] };

function collectSkillFiles() {
  const files = [];
  for (const root of parseSkillsDirs()) {
    if (!fs.existsSync(root)) continue;
    const direct = findSkillFile(root);
    if (direct) {
      files.push(direct);
      continue;
    }
    for (const sub of listSubdirs(root)) {
      const fp = findSkillFile(sub);
      if (fp) files.push(fp);
    }
  }
  return files;
}

function refreshCacheIfNeeded() {
  const files = collectSkillFiles();
  let maxM = 0;
  for (const fp of files) {
    maxM = Math.max(maxM, fs.statSync(fp).mtimeMs);
  }
  if (!cache.list.length || maxM > cache.mtimeMs) {
    cache = { mtimeMs: maxM, list: discoverSkills() };
  }
  return cache.list;
}

function getSkillBySlug(slug) {
  const list = refreshCacheIfNeeded();
  return list.find((s) => s.slug === slug) || null;
}

function buildSkillInstructionBlock(skill) {
  if (!skill) return "";
  const header = `[ClawHub Skill: ${skill.name} (${skill.slug})]`;
  const body = (skill.body || "").trim();
  return `${header}\n${body}\n`;
}

function wrapWithSkill(skill, text) {
  const block = buildSkillInstructionBlock(skill);
  if (!block) return text;
  return `${block}\n---\n用户任务：\n${text}`;
}

module.exports = {
  parseSkillsDirs,
  discoverSkills,
  refreshCacheIfNeeded,
  getSkillBySlug,
  buildSkillInstructionBlock,
  wrapWithSkill,
};
