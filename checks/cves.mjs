// Fails when something this repo pins has a known high or critical flaw, or one nobody has rated.
// Medium ones are shown and don't fail; low ones aren't shown.
//
//   node checks/cves.mjs                  everything pinned, as the weekly run does
//   node checks/cves.mjs --since <ref>    only what changed since then, as a pull request does
//
// It reads package-lock.json, uv.lock, composer.lock, requirements files, .node-version, and in
// workflows the actions, the uv and Node versions, and the Python packages a step installs or runs.
// checks/cves.json names any other program, with the file its version is in, and lists each flaw
// let through, with its reason. The flaws come from osv.dev, and from a
// program's own GitHub advisories.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const OSV = "https://api.osv.dev/v1";
const CONFIG = "checks/cves.json";
const RATINGS = ["LOW", "MODERATE", "HIGH", "CRITICAL"];
const UNRATED = "UNRATED";
const ACTIONS = "GitHub Actions";

const all = (text, pattern) => [...text.matchAll(pattern)].map((match) => match.slice(1));
const pin = (ecosystem) => (match) => ({ ecosystem, name: match[0], version: match[1] });

const READERS = [
  [
    /(^|\/)package-lock\.json$/,
    (text) =>
      Object.entries(JSON.parse(text).packages)
        .filter(([path, { version }]) => path.includes("node_modules/") && version)
        .map(([path, { name, version }]) => ({
          ecosystem: "npm",
          name: name ?? path.split("node_modules/").at(-1),
          version,
        })),
  ],
  [
    /(^|\/)uv\.lock$/,
    (text) =>
      all(
        text,
        /^\[\[package\]\]\r?\nname = "(.+)"\r?\nversion = "(.+)"\r?\nsource = \{ registry/gm,
      ).map(pin("PyPI")),
  ],
  [
    /(^|\/)composer\.lock$/,
    (text) => {
      const lock = JSON.parse(text);
      return [...lock.packages, ...lock["packages-dev"]].map(({ name, version }) => ({
        ecosystem: "Packagist",
        name,
        version: version.replace(/^v/, ""),
      }));
    },
  ],
  [
    /(^|\/)requirements[^/]*\.txt$/,
    (text) => all(text, /^([\w.-]+)(?:\[[^\]]*\])?==([^\s;\\]+)/gm).map(pin("PyPI")),
  ],
  [
    /(^|\/)\.github\/(workflows|actions)\/.*\.ya?ml$/,
    (text) => [
      ...all(text, /uses:\s*([\w.-]+\/[\w.-]+)[\w./-]*@\S+\s+#\s*v?(\d\S*)/g).map(pin(ACTIONS)),
      ...all(text, /()\bnode-version:\s*["']?v?(\d+\.\d+\.\d+)/g).map(node),
      ...all(text, /setup-(uv)@.*(?:\r?\n(?!\s*- ).*)*?\r?\n\s+version:\s*["']?(\d[\w.]*)/g).map(
        pin("PyPI"),
      ),
      // What a step installs or runs by name: pip install pillow==13.0.0, uvx zizmor@1.30.1.
      ...all(text, /(?<=\s)([\w.-]+)(?:\[[^\]]*\])?==(\d[\w.]*)/g).map(pin("PyPI")),
      ...all(text, /\buvx\s+([\w.-]+)@(\d[\w.]*)/g).map(pin("PyPI")),
    ],
  ],
  [/(^|\/)\.node-version$/, (text) => all(text, /^()v?(\d+\.\d+\.\d+)/g).map(node)],
];

function node([, version]) {
  return { ecosystem: "Bitnami", name: "node", version };
}

/** Everything pinned in a set of files, each pin once. `read` gives a file's text. */
export function pins(files, read, programs = []) {
  const found = new Map();
  const add = (each) =>
    found.set([each.ecosystem ?? "GitHub", each.name, each.version].join(" "), each);
  for (const file of files) {
    for (const [pattern, reader] of READERS)
      if (pattern.test(file)) reader(read(file)).forEach(add);
  }
  for (const { github, file, version } of programs) {
    if (!files.includes(file)) throw new Error(`${CONFIG}: ${file}, for ${github}, is gone`);
    const match = read(file).match(new RegExp(version));
    if (!match) throw new Error(`${CONFIG}: no version of ${github} in ${file}`);
    add({ github, name: github, version: match[1] });
  }
  return found;
}

async function ask(url, options) {
  for (let attempt = 1; ; attempt++) {
    const answer = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) }).catch(
      (error) => ({ ok: false, status: error.message }),
    );
    if (answer.ok) return answer.json();
    if (attempt === 4) throw new Error(`${url} answered ${answer.status}`);
    await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
  }
}

/** The IDs osv.dev has for each pin. */
async function osvIds(asked) {
  const ids = asked.map(() => []);
  let queries = asked.map(({ ecosystem, name, version }, index) => ({
    index,
    // osv.dev matches no version of an action, so all of its flaws are asked for and sorted here.
    query: { package: { ecosystem, name }, ...(ecosystem !== ACTIONS && { version }) },
  }));
  while (queries.length) {
    const now = queries.splice(0, 1000);
    const { results } = await ask(`${OSV}/querybatch`, {
      method: "POST",
      body: JSON.stringify({ queries: now.map(({ query }) => query) }),
    });
    const more = [];
    results.forEach(({ vulns = [], next_page_token: next }, at) => {
      ids[now[at].index].push(...vulns.map(({ id }) => id));
      if (next) more.push({ ...now[at], query: { ...now[at].query, page_token: next } });
    });
    queries = [...more, ...queries];
  }
  return ids;
}

const rating = (text) => {
  const word = String(text ?? "").toUpperCase();
  return word === "MEDIUM" ? "MODERATE" : word;
};

/** Below zero when version a comes before b, zero when they're the same, above when after. */
function compare(a, b) {
  const [left, right] = [a, b].map((text) => text.replace(/^v/, "").split(/[.+-]/).map(Number));
  if ([...left, ...right].some(Number.isNaN)) throw new Error(`can't compare ${a} with ${b}`);
  const length = Math.max(left.length, right.length);
  for (let at = 0; at < length; at++) {
    const order = (left[at] ?? 0) - (right[at] ?? 0);
    if (order) return order;
  }
  return 0;
}

/** Whether a version is inside a range as GitHub writes it, such as ">= 1.2, < 1.4.1". */
export function inRange(version, range) {
  return range.split(",").every((part) => {
    const [, sign, bound] = part.trim().match(/^([<>]=?|=)?\s*(\S+)$/) ?? [];
    if (!bound) throw new Error(`can't read the version range ${range}`);
    const order = compare(version, bound);
    return { "<": order < 0, "<=": order <= 0, ">": order > 0, ">=": order >= 0 }[sign] ?? !order;
  });
}

/** Whether an osv.dev record of an action's flaw covers this version of it. */
export function covers({ affected }, { name, version }) {
  return affected
    .filter((each) => each.package?.name.toLowerCase() === name.toLowerCase())
    .filter(({ database_specific: about }) => {
      // Where GitHub's advisories give the last affected version when they name no fixed one.
      const known = about?.last_known_affected_version_range;
      return !known || inRange(version, known);
    })
    .flatMap(({ ranges }) => ranges ?? [])
    .some(({ events }) => {
      const from = events.find(({ introduced }) => introduced)?.introduced ?? "0";
      const fixed = events.find((event) => event.fixed)?.fixed;
      const last = events.find((event) => event.last_affected)?.last_affected;
      return (
        compare(version, from) >= 0 &&
        (!fixed || compare(version, fixed) < 0) &&
        (!last || compare(version, last) <= 0)
      );
    });
}

async function githubFlaws({ github, version }) {
  const token = process.env.GITHUB_TOKEN;
  const advisories = await ask(
    `https://api.github.com/repos/${github}/security-advisories?per_page=100`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  );
  return advisories
    .filter(({ vulnerabilities }) =>
      vulnerabilities.some(({ vulnerable_version_range: range }) =>
        (range ?? "").split(";").some((each) => each.trim() && inRange(version, each)),
      ),
    )
    .map(({ ghsa_id: id, cve_id: cve, severity, summary }) => ({
      ids: [id, cve].filter(Boolean),
      severity: rating(severity),
      summary,
    }));
}

/** One entry for each flaw, however many databases list it, with the worst rating any gives. */
async function osvFlaws(asked, ids, record) {
  const flaws = [];
  for (const id of ids) {
    const found = await record(id);
    if (found.withdrawn) continue;
    if (asked.ecosystem === ACTIONS && !covers(found, asked)) continue;
    const names = [id, ...(found.aliases ?? [])];
    const same = flaws.find((flaw) => names.some((name) => flaw.ids.includes(name)));
    const flaw = same ?? { ids: [], severity: "", summary: "" };
    if (!same) flaws.push(flaw);
    flaw.ids = [...new Set([...flaw.ids, ...names])];
    flaw.summary ||= found.summary ?? (found.details ?? "").split("\n")[0].slice(0, 120);
    worsen(flaw, found);
  }
  for (const flaw of flaws.filter(({ severity }) => !severity)) {
    // Some databases don't rate; GitHub's record of the same flaw usually does.
    for (const id of flaw.ids.filter((each) => each.startsWith("GHSA-"))) {
      // One it has no record of leaves the flaw unrated, which fails.
      worsen(flaw, await record(id).catch(() => ({ id })));
    }
  }
  return flaws;
}

function worsen(flaw, { id, database_specific: about }) {
  const severity = id.startsWith("MAL-") ? "CRITICAL" : rating(about?.severity);
  if (RATINGS.indexOf(severity) > RATINGS.indexOf(flaw.severity)) flaw.severity = severity;
}

/** Every flaw in the pins: `{pin, ids, severity, summary}`. */
export async function flaws(found) {
  const asked = [...found.values()];
  const osv = asked.filter(({ github }) => !github);
  const ids = await osvIds(osv);
  const records = new Map();
  const record = (id) => {
    if (!records.has(id)) records.set(id, ask(`${OSV}/vulns/${encodeURIComponent(id)}`));
    return records.get(id);
  };
  const lists = await Promise.all([
    ...osv.map(async (each, at) => [each, await osvFlaws(each, ids[at], record)]),
    ...asked.filter(({ github }) => github).map(async (each) => [each, await githubFlaws(each)]),
  ]);
  return lists.flatMap(([{ name, version }, each]) =>
    each.map((flaw) => ({
      pin: `${name} ${version}`,
      ...flaw,
      severity: flaw.severity || UNRATED,
    })),
  );
}

/** Sorts the flaws into what fails, what is only shown, and what is let through for no flaw. */
export function judge(found, accepted) {
  for (const { id, reason } of accepted) {
    if (!id || !reason?.trim()) throw new Error(`${CONFIG}: ${id || "an entry"} has no reason`);
  }
  const allowed = new Set(accepted.map(({ id }) => id));
  const open = found.filter(({ ids }) => !ids.some((id) => allowed.has(id)));
  const matched = new Set(found.flatMap(({ ids }) => ids));
  return {
    failing: open.filter(({ severity }) => ["HIGH", "CRITICAL", UNRATED].includes(severity)),
    shown: open.filter(({ severity }) => severity === "MODERATE"),
    unused: [...allowed].filter((id) => !matched.has(id)),
  };
}

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const names = (text) => text.split("\0").filter(Boolean);

export async function main(args) {
  const since = args[0] === "--since" ? args[1] : undefined;
  if (args.length && !since) throw new Error("usage: node checks/cves.mjs [--since <ref>]");
  const { programs = [], accepted = [] } = existsSync(CONFIG)
    ? JSON.parse(readFileSync(CONFIG, "utf8"))
    : {};
  const tracked = names(git("ls-files", "-z")).filter((file) => existsSync(file));
  const found = pins(tracked, (file) => readFileSync(file, "utf8"), programs);
  if (!found.size) throw new Error("found nothing pinned, so nothing was checked");
  if (since) {
    const before = names(git("ls-tree", "-r", "-z", "--name-only", since));
    // A program's file may not have held its version yet.
    const then = programs.filter(
      ({ file, version }) =>
        before.includes(file) && new RegExp(version).test(git("show", `${since}:${file}`)),
    );
    const old = pins(before, (file) => git("show", `${since}:${file}`), then);
    for (const key of old.keys()) found.delete(key);
  }
  const { failing, shown, unused } = judge(await flaws(found), accepted);
  const line = ({ pin: what, ids, severity, summary }) =>
    `  ${severity} ${what}: ${summary} (${ids.find((id) => id.startsWith("CVE-")) ?? ids[0]})`;
  console.log(`${found.size} pinned versions checked${since ? `, changed since ${since}` : ""}.`);
  const medium = Map.groupBy(shown, (flaw) => flaw.pin);
  for (const [what, each] of medium)
    console.log(`  Medium, for judgment: ${each.length} in ${what}`);
  if (failing.length) {
    console.log(
      ["To fix, or to list in checks/cves.json with a reason:", ...failing.map(line)].join("\n"),
    );
  }
  const stale = since ? [] : unused;
  if (stale.length)
    console.log(`${CONFIG} lets through flaws nothing has now: ${stale.join(", ")}`);
  return failing.length || stale.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
