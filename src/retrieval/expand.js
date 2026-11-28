/**
 * Expand chunk-level search results into page-level context.
 *
 * Retrieval finds the right pages, but k chunks of ~1,000 characters are only a
 * slice of each page. This groups the retrieved chunks by document and replaces
 * them with the reconstructed page text (in retrieval order), so the model sees
 * the whole page. Long documents (e.g. 300-chunk PDF guides) get a window of
 * neighbouring chunks around each hit instead.
 */

const HEADER_RE = /^(Page: .*\n)?(Section: .*\n)?\n/;

/** Strip the "Page: / Section:" context header added at ingest. */
function stripHeader(text) {
  return text.startsWith('Page: ') || text.startsWith('Section: ') ? text.replace(HEADER_RE, '') : text;
}

/** Join consecutive chunks, removing the overlap between them. */
function joinChunks(chunks) {
  let out = '';
  for (const c of chunks) {
    const text = stripHeader(c.text || '');
    if (!out) { out = text; continue; }
    // Chunks overlap by ~200 chars. Find the position in `out` where the rest of `out`
    // is exactly the start of the next chunk (repeated text like link lists can match
    // the probe earlier, so each candidate is verified).
    const probe = text.slice(0, 40);
    let pos = -1;
    if (probe.length >= 20) {
      for (let i = out.indexOf(probe, Math.max(0, out.length - 600)); i !== -1; i = out.indexOf(probe, i + 1)) {
        if (text.startsWith(out.slice(i))) { pos = i; break; }
      }
    }
    out = pos !== -1 ? out.slice(0, pos) + text : out + '\n\n' + text;
  }
  return out;
}

/** Group a loaded index's records by file, sorted by chunk number (cached on the index). */
function chunksByFile(index) {
  if (!index._chunksByFile) {
    const map = new Map();
    for (const r of index.records) {
      if (!map.has(r.file)) map.set(r.file, []);
      map.get(r.file).push(r);
    }
    for (const list of map.values()) list.sort((a, b) => a.chunk - b.chunk);
    index._chunksByFile = map;
  }
  return index._chunksByFile;
}

/** Merge chunk-index ranges [lo, hi] that overlap or touch. */
function mergeRanges(ranges) {
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

/**
 * @param {Array} results   chunk results from retrieve(), best first
 * @param {Object} index    loaded index (records with text, file, chunk)
 * @param {Object} opts
 *   maxDocs        max distinct pages to include (default 8, i.e. every page in the top k=8)
 *   docCharBudget  max characters per page before falling back to a window (default 8000)
 *   totalCharBudget max characters across all pages (default 48000, ~12k tokens)
 *   window         neighbouring chunks either side of a hit for long docs (default 2)
 */
function expandToPages(results, index, opts = {}) {
  const { maxDocs = 8, docCharBudget = 8000, totalCharBudget = 48000, window = 2 } = opts;
  if (!index || !index.records) return results;
  const byFile = chunksByFile(index);

  // Distinct documents in order of their best-ranked chunk
  const docs = [];
  const seen = new Map();
  for (const r of results) {
    if (!seen.has(r.file)) {
      if (docs.length >= maxDocs) continue;
      seen.set(r.file, { file: r.file, first: r, hits: [] });
      docs.push(seen.get(r.file));
    }
    seen.get(r.file).hits.push(r.chunk);
  }

  const expanded = [];
  let used = 0;
  for (const d of docs) {
    const all = byFile.get(d.file);
    if (!all || !all.length) { expanded.push(d.first); continue; }

    let text = joinChunks(all);
    let pageStart = Math.min(...all.map(c => c.pageStart || 1));
    let pageEnd = Math.max(...all.map(c => c.pageEnd || 1));

    if (text.length > docCharBudget) {
      // Long document: neighbourhoods around each retrieved chunk only
      const ranges = mergeRanges(d.hits.map(h => [Math.max(0, h - window), h + window]));
      const parts = ranges.map(([lo, hi]) => all.filter(c => c.chunk >= lo && c.chunk <= hi));
      const kept = parts.flat();
      text = parts.map(joinChunks).join('\n\n[…]\n\n');
      pageStart = Math.min(...kept.map(c => c.pageStart || 1));
      pageEnd = Math.max(...kept.map(c => c.pageEnd || 1));
    }

    const remaining = totalCharBudget - used;
    if (remaining < 500) break;
    if (text.length > remaining) text = text.slice(0, remaining) + '\n[…]';
    used += text.length;

    const title = (all[0].text || '').match(/^Page: (.*)$/m);
    expanded.push({
      ...d.first,
      text: (title ? `Page: ${title[1]}\n\n` : '') + text,
      pageStart, pageEnd,
      expanded: true,
      chunksUsed: d.hits.length,
    });
  }
  return expanded;
}

module.exports = { expandToPages, joinChunks, stripHeader };
