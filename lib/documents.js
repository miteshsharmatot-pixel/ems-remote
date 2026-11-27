import zlib from "zlib";
import { apiRequest, parseHtml } from "./browser.js";
import { EMS_BASE_URL } from "./config.js";

// The "Company > Documents" page: policies, guides and role descriptions. Listing is one page request; opening a document
// fetches the link with the user's EMS session and returns its text (HTML, text, PDF or Word). Read-only.

const MAX_BYTES = 8 * 1024 * 1024;
const PART_CHARS = 12000;
const REDIRECTS = 4;

// Groups links under the heading above them, so it works for widget, panel or plain heading + list markup.
const parseSections = (d) => {
  const tx = (e) => (e ? e.textContent.replace(/\s+/g, " ").trim() : "");
  const skip = "nav, aside, #left-panel, #header, #ribbon, #shortcut, .breadcrumb";
  const sections = [];
  let cur = null, curEl = null;
  for (const el of d.body.querySelectorAll("h1,h2,h3,h4,h5,h6,.panel-heading,.widget-header,a[href]")) {
    if (el.closest(skip)) continue;
    if (el.tagName !== "A") {
      if (curEl && curEl.contains(el)) continue; // inner h3 of a .panel-heading we already took
      const title = tx(el);
      if (!title) continue;
      const box = el.closest(".jarviswidget,.panel,section") || el.parentElement;
      cur = { title, links: [], text: "", box };
      curEl = el;
      sections.push(cur);
      continue;
    }
    const href = el.getAttribute("href") || "", name = tx(el);
    if (!cur || !name || /^(#|javascript:|mailto:|tel:)/i.test(href)) continue;
    cur.links.push({ name, href });
  }
  for (const s of sections) {
    const t = tx(s.box);
    s.text = t.startsWith(s.title) ? t.slice(s.title.length).trim() : t;
    s.text = s.text.slice(0, 6000);
    delete s.box;
  }
  return sections.filter((s) => s.links.length || s.text.length > 40);
};

export async function listSections(userId, o = {}) {
  const get = o.get || ((u) => ems(userId, u));
  const r = await get("/Home/Documents");
  if (r.status !== 200) throw new Error(`Documents page unavailable (HTTP ${r.status})`);
  return parseHtml(r.body.toString("utf8"), parseSections);
}

export function formatList(sections) {
  if (!sections.length) return "No documents found on the Documents page.";
  const L = [`Company documents (${sections.reduce((n, s) => n + s.links.length, 0)} links). Open one with open="<name>".`];
  for (const s of sections) {
    L.push(`## ${s.title}`);
    if (s.links.length) L.push(...s.links.map((l) => `- ${l.name}`));
    else L.push(`(instructions on the page: open="${s.title}")`);
  }
  return L.join("\n");
}

// ---------------------------------------------------------------- fetching
async function ems(userId, url) {
  const r = await apiRequest(userId, "GET", url);
  return { status: r.status(), headers: r.headers(), body: await r.body() };
}

const privateHost = (h) => /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1)/i.test(h) || !h.includes(".");
async function external(url) {
  const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20000) });
  const len = Number(r.headers.get("content-length") || 0);
  if (len > MAX_BYTES) throw new Error(`File is too large (${Math.round(len / 1048576)} MB).`);
  const body = Buffer.from(await r.arrayBuffer());
  if (body.length > MAX_BYTES) throw new Error("File is too large.");
  return { status: r.status, headers: Object.fromEntries(r.headers), body };
}

/** Fetches a document. Only EMS links are requested with the session; redirects (e.g. to file storage) are followed over https only. */
async function fetchDoc(userId, href, o) {
  const base = new URL(o.base || EMS_BASE_URL);
  let url = new URL(href, base);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Unsupported link type.");
  if (url.host !== base.host) return { link: url.href };
  const get = o.get || ((u) => ems(userId, u));
  const ext = o.external || external;
  let r = await get(url.pathname + url.search);
  for (let i = 0; i < REDIRECTS && r.status >= 300 && r.status < 400; i++) {
    const loc = r.headers["location"];
    if (!loc) break;
    url = new URL(loc, url);
    if (url.host === base.host) r = await get(url.pathname + url.search);
    else {
      if (url.protocol !== "https:" || privateHost(url.hostname)) throw new Error("The document redirects to an address that is not allowed.");
      r = await ext(url.href);
    }
  }
  if (r.status !== 200) throw new Error(`The document could not be downloaded (HTTP ${r.status}).`);
  if (r.body.length > MAX_BYTES) throw new Error("File is too large.");
  return { body: r.body, type: String(r.headers["content-type"] || "").toLowerCase(), disp: String(r.headers["content-disposition"] || ""), url: url.href };
}

// ---------------------------------------------------------------- text extraction
const htmlToText = (d) => {
  d.querySelectorAll("script,style,noscript,nav,aside,#left-panel,#header,#ribbon").forEach((e) => e.remove());
  d.querySelectorAll("br").forEach((b) => b.replaceWith("\n"));
  d.querySelectorAll("p,li,h1,h2,h3,h4,h5,h6,tr,div").forEach((e) => e.append("\n"));
  const m = d.querySelector("#content, main, .widget-body") || d.body;
  return m.textContent;
};

function docxText(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("Not a valid Word file.");
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  for (let i = 0; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (name !== "word/document.xml") continue;
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(start, start + csize);
    const xml = (method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: 30 * 1024 * 1024 }) : raw).toString("utf8");
    return xml.replace(/<\/w:p>/g, "\n").replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n").replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  }
  throw new Error("No text found in the Word file.");
}

export async function extractText(buf, type, name = "") {
  const ext = (/\.([a-z0-9]+)(?:["';\s]|$)/i.exec(name) || [])[1]?.toLowerCase() || "";
  if (type.includes("pdf") || ext === "pdf" || buf.subarray(0, 5).toString() === "%PDF-") {
    // the PDF library relies on the global Iterator (Node.js 22+); older servers would fail with a confusing error
    if (typeof Iterator === "undefined") throw new Error(`Reading PDF files needs Node.js 22 or newer on the server (this one is ${process.version}). Open the document in EMS instead.`);
    const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
    const { text } = await pdfText(await getDocumentProxy(new Uint8Array(buf)), { mergePages: true });
    return text;
  }
  if (type.includes("wordprocessingml") || ext === "docx") return docxText(buf);
  if (type.includes("html") || ext === "htm" || ext === "html") return parseHtml(buf.toString("utf8"), htmlToText);
  if (type.startsWith("text/") || ["txt", "md", "csv"].includes(ext)) return buf.toString("utf8");
  throw new Error(`This file type (${type || ext || "unknown"}) cannot be read as text. Open it in EMS instead.`);
}

const clean = (t) => t.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

// ---------------------------------------------------------------- open a document
export async function openDocument(userId, query, part = 1, o = {}) {
  const sections = o.sections || (await listSections(userId, o));
  const q = String(query || "").trim().toLowerCase();
  const all = sections.flatMap((s) => s.links.map((l) => ({ ...l, section: s.title })));
  let hits = all.filter((l) => l.name.toLowerCase() === q);
  if (!hits.length) hits = all.filter((l) => l.name.toLowerCase().includes(q));
  if (hits.length > 1) {
    const seen = new Set(hits.map((h) => h.href));
    if (seen.size > 1) return `More than one document matches "${query}". Be more specific:\n` + hits.slice(0, 8).map((h) => `- ${h.name} (${h.section})`).join("\n");
    hits = [hits[0]];
  }
  if (!hits.length) {
    const sec = sections.find((s) => s.title.toLowerCase().includes(q));
    if (sec) return `## ${sec.title}\n${clean(sec.text)}${sec.links.length ? "\n\nLinks: " + sec.links.map((l) => l.name).join("; ") : ""}`;
    return `No document matches "${query}". Call ems_documents without open to see the list.`;
  }
  const doc = hits[0];
  const f = await fetchDoc(userId, doc.href, o);
  if (f.link) return `"${doc.name}" is a link to another site, which is not opened from here: ${f.link}`;
  let text;
  try { text = clean(await extractText(f.body, f.type, f.disp + " " + f.url)); }
  catch (e) { return `"${doc.name}": ${e.message}`; }
  if (!text) return `"${doc.name}" has no readable text (it may be a scanned image). Open it in EMS instead.`;
  const parts = Math.ceil(text.length / PART_CHARS), n = Math.min(Math.max(1, part), parts);
  return `# ${doc.name} (${doc.section})${parts > 1 ? ` - part ${n} of ${parts}${n < parts ? `, ask again with part=${n + 1} to continue` : ""}` : ""}\n\n` + text.slice((n - 1) * PART_CHARS, n * PART_CHARS);
}
