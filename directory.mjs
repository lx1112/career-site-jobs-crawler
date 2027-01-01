// Builds the directory of company job boards (F4, archive/notes/f4-plan.md) from Common Crawl's URL index:
// every URL crawled under an ATS's board host gives a company slug. Writes jobs/data/boards-cc.json.
//   node jobs/directory.mjs [crawls=3] [minutes=240]
// Stops asking for pages after [minutes] and keeps what it read: the index is slow on some days, and a job killed at its
// 300-minute limit commits nothing (2026-12-01 and 2026-12-04). Workday is read last, after every other system in all
// crawls: it is the largest source and its boards refuse the crawler (notes/workday-challenge.md).
import { mkdirSync, writeFileSync } from "node:fs";

const SOURCES = [
  { ats: "greenhouse", pattern: "boards.greenhouse.io/*", slug: (p) => p[0] },
  { ats: "greenhouse", pattern: "job-boards.greenhouse.io/*", slug: (p) => p[0] },
  { ats: "lever", pattern: "jobs.lever.co/*", slug: (p) => p[0] },
  { ats: "ashby", pattern: "jobs.ashbyhq.com/*", slug: (p) => p[0] },
  { ats: "workable", pattern: "apply.workable.com/*", slug: (p) => p[0] },
  { ats: "smartrecruiters", pattern: "jobs.smartrecruiters.com/*", slug: (p) => p[0] },
  { ats: "recruitee", pattern: "*.recruitee.com", slug: (_p, host) => host.split(".")[0] },
  // Workday boards are tenant.wdN/site (src/jobs/ats.ts workdayParts); the site path is case-sensitive, so only the
  // tenant is lowercased. URLs may carry a locale first (/en-US/site).
  { ats: "workday", pattern: "*.myworkdayjobs.com", keepCase: true, slug: (p, host) => {
    const m = host.toLowerCase().match(/^([\w-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
    const site = /^[a-z]{2}-[A-Z]{2}$/i.test(p[0] ?? "") ? p[1] : p[0];
    if (!m || !site || /^(wday|ccx|api|login)$/i.test(site) || !/^[\w-]{1,80}$/.test(site)) return "";
    return `${m[1]}.${m[2]}/${site}`;
  } },
];
const SKIP = new Set(["", "embed", "api", "v1", "jobs", "assets", "static", "favicon.ico", "robots.txt", "sitemap.xml", "careers", "j", "o", "oauth", "login", "search", "c", "www", "app", "cdn", "help", "support"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const deadline = Date.now() + Number(process.argv[3] ?? 240) * 60_000;
const late = () => Date.now() > deadline;

async function get(url, tries = 6) {
  for (let i = 0; i < tries && !(i && late()); i++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": "onchaincheck-jobs-directory/1.0 (+https://onchaincheck.dev)" }, signal: AbortSignal.timeout(90_000) });
      if (res.ok) return await res.text();
      if (res.status === 404) return "";
    } catch {}
    await sleep(5_000 * 2 ** i);
  }
  throw new Error(`gave up: ${url}`);
}

const nCrawls = Number(process.argv[2] ?? 3);
const crawls = JSON.parse(await get("https://index.commoncrawl.org/collinfo.json")).slice(0, nCrawls).map((c) => c.id);
const boards = new Map(); // "ats:slug" -> hits
const isWorkday = (src) => src.ats === "workday";
const passes = [SOURCES.filter((s) => !isWorkday(s)), SOURCES.filter(isWorkday)];
let skipped = 0;
for (const [crawl, sources] of passes.flatMap((sources) => crawls.map((c) => [c, sources]))) {
  for (const src of sources) {
    if (late()) {
      skipped++;
      console.log(`${crawl} ${src.pattern}: skipped, out of time`);
      continue;
    }
    const base = `https://index.commoncrawl.org/${crawl}-index?url=${encodeURIComponent(src.pattern)}&output=json&fl=url`;
    let pages = 1;
    try {
      pages = JSON.parse(await get(`${base}&showNumPages=true`)).pages ?? 1;
    } catch (e) {
      console.error(`${crawl} ${src.pattern}: page count failed, trying page 0 only`);
    }
    let found = 0;
    for (let page = 0; page < pages; page++) {
      if (late()) {
        skipped++;
        console.log(`${crawl} ${src.pattern}: stopped at page ${page + 1}/${pages}, out of time`);
        break;
      }
      let text = "";
      try {
        text = await get(`${base}&page=${page}`);
      } catch (e) {
        console.error(`${crawl} ${src.pattern} page ${page}: ${e.message}`);
        continue;
      }
      console.log(`${crawl} ${src.pattern}: page ${page + 1}/${pages}`);
      for (const line of text.split("\n")) {
        if (!line) continue;
        let u;
        try {
          u = new URL(JSON.parse(line).url);
        } catch {
          continue;
        }
        const parts = u.pathname.split("/").filter(Boolean);
        const raw = src.slug(parts, u.hostname) ?? "";
        const slug = src.keepCase ? raw : raw.toLowerCase();
        if (!slug || (!src.keepCase && (SKIP.has(slug) || !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(slug)))) continue;
        const key = `${src.ats}:${slug}`;
        if (!boards.has(key)) found++;
        boards.set(key, (boards.get(key) ?? 0) + 1);
      }
      await sleep(1_000);
    }
    console.log(`${crawl} ${src.pattern}: ${pages} pages, ${found} new boards (total ${boards.size})`);
    save(); // after each source, so a stalled index doesn't lose what was read
  }
}
if (!boards.size) throw new Error("no boards read: the index did not answer");
if (skipped) console.log(`out of time: ${skipped} sources skipped or cut short; the next run reads them again`);
const by = {};
for (const b of save()) by[b.ats] = (by[b.ats] ?? 0) + 1;
console.log("boards by ATS:", by);

function save() {
  mkdirSync("jobs/data", { recursive: true });
  // One Workday site per tenant (the most-crawled): a tenant's other sites are mostly internal or duplicate boards.
  const tenants = new Set();
  const list = [...boards.entries()].map(([k, hits]) => ({ ats: k.split(":")[0], slug: k.slice(k.indexOf(":") + 1), hits })).sort((a, b) => b.hits - a.hits)
    .filter((b) => b.ats !== "workday" || (!tenants.has(b.slug.split("/")[0]) && tenants.add(b.slug.split("/")[0])));
  writeFileSync("jobs/data/boards-cc.json", JSON.stringify({ crawls, built: new Date().toISOString(), boards: list }));
  return list;
}
