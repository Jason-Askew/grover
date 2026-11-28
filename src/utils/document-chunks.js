const path = require('path');
const { extractPdfText, chunkPages } = require('./pdf');
const { parseMarkdown, chunkText } = require('./markdown');

// Headings that are page furniture rather than content sections.
const IGNORED_HEADINGS = /^(on this page|related links|contact us|share this page|in this section)$/i;

/**
 * Turn a scraped page title into a breadcrumb.
 * "Who can get Carer Payment - Carer Payment - Services AustraliaServices Australia"
 *   → "Carer Payment › Who can get Carer Payment"
 */
function cleanTitle(title) {
  if (!title) return '';
  const parts = title
    .split(/\s+-\s+/)
    .map(p => p.trim())
    .filter(p => p && !/^services australia/i.test(p));
  // Drop a trailing part that just repeats the page name
  const unique = parts.filter((p, i) => parts.indexOf(p) === i);
  return unique.reverse().join(' › ');
}

/**
 * Fallback title from the file path for documents without metadata (e.g. PDFs).
 * "bom/fx/foreign-exchange-pds.pdf" → "BOM › FX › foreign exchange pds"
 */
function titleFromPath(relPath) {
  const parts = relPath.split(path.sep);
  const file = parts.pop()
    .replace(/\.(pdf|md)$/gi, '')
    .replace(/\.(pdf|md)$/gi, '')
    .replace(/^sites--default--files--[\d-]+--/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  const dirs = parts.map(d => (d.length <= 4 ? d.toUpperCase() : d.replace(/[-_]+/g, ' ')));
  return [...dirs, file].filter(Boolean).join(' › ');
}

/** Markdown headings with their character offsets. */
function findHeadings(text) {
  const headings = [];
  const re = /^#{1,6}\s+(.+?)\s*#*\s*$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const heading = m[1].replace(/[*_`[\]]/g, '').trim();
    if (heading && !IGNORED_HEADINGS.test(heading)) headings.push({ offset: m.index, heading });
  }
  return headings;
}

/** Nearest heading at or before `offset`. */
function sectionAt(headings, offset) {
  let section = '';
  for (const h of headings) {
    if (h.offset <= offset) section = h.heading; else break;
  }
  return section;
}

/**
 * Prefix each chunk with its page title and section heading so it can be found
 * (vector + BM25) and attributed even when the chunk text never names the topic.
 */
function addContext(chunks, pageTitle, headings) {
  return chunks.map(c => {
    const section = headings.length ? sectionAt(headings, c.start ?? 0) : '';
    const lines = [];
    if (pageTitle) lines.push(`Page: ${pageTitle}`);
    if (section && !pageTitle.toLowerCase().endsWith(section.toLowerCase())) lines.push(`Section: ${section}`);
    const header = lines.length ? lines.join('\n') + '\n\n' : '';
    return { ...c, raw: c.text, text: header + c.text };
  });
}

/**
 * Extract and chunk one corpus file. Returns null if the file has no usable text.
 * Each chunk: { text (with context header), raw (original chunk text), pageStart, pageEnd }
 */
function loadDocumentChunks(filePath, relPath) {
  const isMd = filePath.toLowerCase().endsWith('.md');

  if (isMd) {
    const md = parseMarkdown(filePath);
    const allText = md.pages.map(p => p.text).join(' ').trim();
    if (allText.length < 20) return null;
    const pageTitle = cleanTitle(md.title) || titleFromPath(relPath);
    const cleaned = allText.replace(/\n{3,}/g, '\n\n').trim();
    const chunks = addContext(chunkText(allText), pageTitle, findHeadings(cleaned));
    return { chunks, numPages: 1, url: md.url || '', title: md.title || '' };
  }

  const pdf = extractPdfText(filePath);
  const allText = pdf.pages.map(p => p.text).join(' ').trim();
  if (allText.length < 20) return null;
  const chunks = addContext(chunkPages(pdf.pages), titleFromPath(relPath), []);
  return { chunks, numPages: pdf.numPages, url: '', title: '' };
}

module.exports = { loadDocumentChunks, cleanTitle, titleFromPath };
