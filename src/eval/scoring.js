const { callLLM } = require('../llm/client');
const { formatContext } = require('../utils/formatting');

// ── Deterministic checks ──

/**
 * Inspect [Source N] citations in an answer against the number of sources supplied.
 */
function scoreCitations(answer, sourceCount) {
  const cited = new Set();
  for (const m of answer.matchAll(/\[Source\s+(\d+(?:\s*,\s*\d+)*)\]/gi)) {
    for (const n of m[1].split(',')) cited.add(parseInt(n, 10));
  }
  const invalid = [...cited].filter(n => n < 1 || n > sourceCount);
  return {
    cited: [...cited].sort((a, b) => a - b),
    hasCitation: cited.size > 0,
    invalidCitations: invalid,
  };
}

/**
 * Retrieval hit-rate against expected source files (substring match on file path).
 * Returns null when the question has no expected sources.
 */
function scoreRetrieval(results, expectedSources) {
  if (!expectedSources || expectedSources.length === 0) return null;
  const files = results.map(r => (r.file || '').toLowerCase());
  const ranks = expectedSources.map(exp => {
    const idx = files.findIndex(f => f.includes(exp.toLowerCase()));
    return idx === -1 ? null : idx + 1;
  });
  const found = ranks.filter(r => r !== null);
  return {
    hit: found.length > 0,
    recall: found.length / expectedSources.length,
    firstRank: found.length ? Math.min(...found) : null,
    reciprocalRank: found.length ? 1 / Math.min(...found) : 0,
  };
}

// ── LLM judge ──

const JUDGE_SYSTEM = `You are a strict evaluator of a retrieval-augmented question answering system.
You are given a user question, the numbered source excerpts the system retrieved, and the system's answer.
Optionally you are given reference facts that a correct answer should contain.

Score each dimension as an integer from 1 (very poor) to 5 (excellent):
- context_sufficiency: Do the retrieved sources contain the information needed to fully answer the question? Judge the sources only, not the answer.
- faithfulness: Is every factual claim in the answer supported by the sources? Penalise any claim, figure, date or condition not found in the sources, even if it might be true.
- relevance: Does the answer directly address what was asked, without padding or drifting off-topic?
- completeness: Does the answer cover all the important parts of the question that a well-informed answer would cover?

Also report:
- abstained: true if the answer mainly says it cannot answer or the information is not available.
- unsupported_claims: short list of specific claims in the answer not supported by the sources (empty if none).
- facts: only if reference facts are given, one entry per reference fact, in order, with "covered": true if the answer states it (paraphrase is fine; contradicting it is not covered).
- rationale: one or two sentences explaining the main weaknesses.

Respond with ONLY a JSON object, no markdown fences, in exactly this shape:
{"context_sufficiency":n,"faithfulness":n,"relevance":n,"completeness":n,"abstained":bool,"unsupported_claims":[],"facts":[{"fact":"...","covered":bool}],"rationale":"..."}`;

function parseJson(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
  throw new Error('Judge did not return JSON');
}

function clampScore(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : null;
}

async function judgeAnswer({ question, results, answer, expectedFacts = [], judgeModel }) {
  const factsBlock = expectedFacts.length
    ? `\n\nReference facts:\n${expectedFacts.map((f, i) => `${i + 1}. ${f}`).join('\n')}`
    : '\n\nReference facts: (none provided — return "facts": [])';

  const user = `Question: ${question}\n\nRetrieved sources:\n\n${formatContext(results)}${factsBlock}\n\n---\n\nSystem answer:\n${answer}`;

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { content, usage } = await callLLM(
        [{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: user }],
        { stream: false, model: judgeModel, temperature: 0, maxTokens: 4000 },
      );
      const j = parseJson(content);
      const facts = Array.isArray(j.facts) ? j.facts : [];
      return {
        contextSufficiency: clampScore(j.context_sufficiency),
        faithfulness: clampScore(j.faithfulness),
        relevance: clampScore(j.relevance),
        completeness: clampScore(j.completeness),
        abstained: !!j.abstained,
        unsupportedClaims: Array.isArray(j.unsupported_claims) ? j.unsupported_claims : [],
        factRecall: expectedFacts.length
          ? facts.filter(f => f && f.covered).length / expectedFacts.length
          : null,
        facts,
        rationale: j.rationale || '',
        usage,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

module.exports = { scoreCitations, scoreRetrieval, judgeAnswer };
