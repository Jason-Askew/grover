const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const rv = require('ruvector');
const { LLM_MODEL, LLM_BASE_URL, LLM_API_KEY, CONTEXT_MODE } = require('../config');
const { initDb, closePool } = require('../persistence/db');
const { loadIndex } = require('../persistence/index-persistence');
const { retrieve } = require('../retrieval/retrieve');
const { ragAnswer } = require('../llm/rag');
const { scoreCitations, scoreRetrieval, judgeAnswer } = require('../eval/scoring');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const QUESTIONS_DIR = path.join(PROJECT_ROOT, 'eval', 'questions');
const RESULTS_DIR = path.join(PROJECT_ROOT, 'eval', 'results');

const USAGE = `
Usage:
  node grover.js eval run [options]        Run the question set and score answers
  node grover.js eval compare <a> <b>      Compare two result files (b relative to a)
  node grover.js eval report <file>        Re-print the summary of a result file

Run options:
  --index <name>         Index to evaluate (default: ServicesAustralia)
  --questions <file>     JSONL question file (default: eval/questions/<index>.jsonl)
  --limit <n>            Only run the first n questions (after filtering)
  --category <text>      Only questions whose category contains this text
  --ids <a,b,...>        Only these question ids
  --k <n>                Chunks passed to the LLM (default: 8, same as the web UI)
  --no-graph             Disable knowledge graph expansion
  --context <mode>       chunks | pages (default: CONTEXT_MODE env or chunks)
  --concurrency <n>      Questions in flight at once (default: 3)
  --judge-model <name>   Model used for grading (default: EVAL_JUDGE_MODEL or LLM_MODEL)
  --label <text>         Short name added to the result filename
`;

// ── Argument parsing ──

function parseArgs(args) {
  const opts = { positional: [], graph: true, k: 8, concurrency: 3, context: CONTEXT_MODE };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => args[++i];
    switch (a) {
      case '--questions': opts.questions = next(); break;
      case '--limit': opts.limit = parseInt(next(), 10); break;
      case '--category': opts.category = next(); break;
      case '--ids': opts.ids = next().split(',').map(s => s.trim()); break;
      case '--k': opts.k = parseInt(next(), 10); break;
      case '--no-graph': opts.graph = false; break;
      case '--context': opts.context = next() === 'pages' ? 'pages' : 'chunks'; break;
      case '--concurrency': opts.concurrency = Math.max(1, parseInt(next(), 10)); break;
      case '--judge-model': opts.judgeModel = next(); break;
      case '--label': opts.label = next(); break;
      default: opts.positional.push(a);
    }
  }
  return opts;
}

// ── Helpers ──

function loadQuestions(file) {
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('//'))
    .map((l, i) => {
      try { return JSON.parse(l); } catch (e) { throw new Error(`${file}:${i + 1}: invalid JSON (${e.message})`); }
    });
}

function gitInfo() {
  try {
    const commit = execSync('git rev-parse --short HEAD', { cwd: PROJECT_ROOT }).toString().trim();
    const dirty = execSync('git status --porcelain -- src', { cwd: PROJECT_ROOT }).toString().trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: null, dirty: null };
  }
}

const mean = xs => {
  const v = xs.filter(x => typeof x === 'number' && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

const percentile = (xs, p) => {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))];
};

// Single headline number per question: mean of the three answer-quality scores.
function quality(r) {
  if (!r.judge) return null;
  return mean([r.judge.faithfulness, r.judge.relevance, r.judge.completeness]);
}

async function runPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

// ── Single question ──

async function evaluateQuestion(q, index, indexName, opts) {
  const record = { id: q.id, category: q.category || '', question: q.question };
  try {
    const t0 = Date.now();
    const { results, queryVec, mode } = await retrieve(q.question, index, {
      k: opts.k, graphMode: opts.graph, memory: null, indexName, context: opts.context,
    });
    const t1 = Date.now();
    const { answer, usage } = await ragAnswer(q.question, results, null, {
      stream: false, queryVec, domain: indexName,
    });
    const t2 = Date.now();

    record.mode = mode;
    record.sources = results.map(r => ({ file: r.file, pageStart: r.pageStart, pageEnd: r.pageEnd }));
    record.answer = answer;
    record.latencyMs = { retrieve: t1 - t0, generate: t2 - t1, total: t2 - t0 };
    record.usage = usage;
    record.citations = scoreCitations(answer, results.length);
    record.retrieval = scoreRetrieval(results, q.expected_sources);
    record.judge = await judgeAnswer({
      question: q.question, results, answer,
      expectedFacts: q.expected_facts || [], judgeModel: opts.judgeModel,
    });
    record.quality = quality(record);
  } catch (e) {
    record.error = e.message;
  }
  return record;
}

// ── Summaries ──

function summarise(records) {
  const ok = records.filter(r => !r.error);
  const withRetrieval = ok.filter(r => r.retrieval);
  const withFacts = ok.filter(r => r.judge && r.judge.factRecall !== null);
  return {
    questions: records.length,
    errors: records.length - ok.length,
    quality: mean(ok.map(r => r.quality)),
    contextSufficiency: mean(ok.map(r => r.judge.contextSufficiency)),
    faithfulness: mean(ok.map(r => r.judge.faithfulness)),
    relevance: mean(ok.map(r => r.judge.relevance)),
    completeness: mean(ok.map(r => r.judge.completeness)),
    abstainRate: ok.length ? ok.filter(r => r.judge.abstained).length / ok.length : null,
    unsupportedClaimsPerAnswer: mean(ok.map(r => r.judge.unsupportedClaims.length)),
    citationRate: ok.length ? ok.filter(r => r.citations.hasCitation).length / ok.length : null,
    invalidCitations: ok.reduce((n, r) => n + r.citations.invalidCitations.length, 0),
    factRecall: mean(withFacts.map(r => r.judge.factRecall)),
    factQuestions: withFacts.length,
    retrievalHitRate: withRetrieval.length ? withRetrieval.filter(r => r.retrieval.hit).length / withRetrieval.length : null,
    retrievalMRR: mean(withRetrieval.map(r => r.retrieval.reciprocalRank)),
    retrievalQuestions: withRetrieval.length,
    latencyP50Ms: percentile(ok.map(r => r.latencyMs.total), 50),
    latencyP95Ms: percentile(ok.map(r => r.latencyMs.total), 95),
    answerTokens: ok.reduce((n, r) => n + ((r.usage && r.usage.total_tokens) || 0), 0),
    judgeTokens: ok.reduce((n, r) => n + ((r.judge.usage && r.judge.usage.total_tokens) || 0), 0),
  };
}

const METRICS = [
  ['quality', 'Quality (mean of F/R/C, 1-5)', 'score'],
  ['contextSufficiency', 'Context sufficiency (1-5)', 'score'],
  ['faithfulness', 'Faithfulness (1-5)', 'score'],
  ['relevance', 'Relevance (1-5)', 'score'],
  ['completeness', 'Completeness (1-5)', 'score'],
  ['factRecall', 'Fact recall', 'pct'],
  ['retrievalHitRate', 'Retrieval hit rate', 'pct'],
  ['retrievalMRR', 'Retrieval MRR', 'score'],
  ['abstainRate', 'Abstain rate', 'pct', true],
  ['unsupportedClaimsPerAnswer', 'Unsupported claims / answer', 'score', true],
  ['citationRate', 'Answers with citations', 'pct'],
  ['invalidCitations', 'Invalid citations', 'int', true],
  ['latencyP50Ms', 'Latency p50 (ms)', 'int', true],
  ['latencyP95Ms', 'Latency p95 (ms)', 'int', true],
  ['errors', 'Errors', 'int', true],
];

function fmt(v, kind) {
  if (v === null || v === undefined) return '—';
  if (kind === 'pct') return (v * 100).toFixed(1) + '%';
  if (kind === 'int') return String(Math.round(v));
  return v.toFixed(2);
}

function printSummary(run) {
  const s = run.summary;
  const c = run.config;
  console.log(`\n  Run:        ${run.id}`);
  console.log(`  Index:      ${c.index}   k=${c.k}   graph=${c.graph}   context=${c.context || 'chunks'}`);
  console.log(`  Models:     answer=${c.model}   judge=${c.judgeModel}`);
  console.log(`  Code:       ${c.git.commit || 'unknown'}${c.git.dirty ? ' (uncommitted changes in src/)' : ''}`);
  console.log(`  Questions:  ${s.questions}  (fact refs: ${s.factQuestions}, source refs: ${s.retrievalQuestions})\n`);

  for (const [key, label, kind] of METRICS) {
    console.log(`  ${label.padEnd(32)} ${fmt(s[key], kind)}`);
  }

  // Per-category quality
  const byCat = {};
  for (const r of run.results) if (!r.error) (byCat[r.category] ||= []).push(r);
  const cats = Object.entries(byCat)
    .map(([cat, rs]) => ({ cat, n: rs.length, q: mean(rs.map(r => r.quality)), ctx: mean(rs.map(r => r.judge.contextSufficiency)) }))
    .sort((a, b) => a.q - b.q);
  if (cats.length > 1) {
    console.log('\n  By category (lowest quality first):');
    console.log(`    ${'Category'.padEnd(34)} ${'n'.padStart(3)}  Quality  Context`);
    for (const c2 of cats) {
      console.log(`    ${c2.cat.slice(0, 34).padEnd(34)} ${String(c2.n).padStart(3)}  ${fmt(c2.q).padStart(7)}  ${fmt(c2.ctx).padStart(7)}`);
    }
  }

  // Weakest answers
  const worst = run.results.filter(r => !r.error).sort((a, b) => a.quality - b.quality).slice(0, 8);
  if (worst.length) {
    console.log('\n  Weakest answers:');
    for (const r of worst) {
      console.log(`    ${r.id}  Q=${fmt(r.quality)} ctx=${r.judge.contextSufficiency}  ${r.question}`);
      if (r.judge.rationale) console.log(`           ${r.judge.rationale}`);
    }
  }

  const errs = run.results.filter(r => r.error);
  if (errs.length) {
    console.log('\n  Errors:');
    for (const r of errs.slice(0, 10)) console.log(`    ${r.id}  ${r.error}`);
  }
  console.log('');
}

// ── Subcommands ──

async function runEval(indexName, opts) {
  if (!LLM_API_KEY) {
    console.error('OPENAI_API_KEY is not set — the eval needs an LLM for both answering and grading.');
    return;
  }
  indexName = indexName || 'ServicesAustralia';
  const qFile = opts.questions || path.join(QUESTIONS_DIR, `${indexName}.jsonl`);
  if (!fs.existsSync(qFile)) {
    console.error(`No question file at ${qFile}`);
    return;
  }

  let questions = loadQuestions(qFile);
  if (opts.ids) questions = questions.filter(q => opts.ids.includes(q.id));
  if (opts.category) questions = questions.filter(q => (q.category || '').toLowerCase().includes(opts.category.toLowerCase()));
  if (opts.limit) questions = questions.slice(0, opts.limit);
  if (!questions.length) { console.error('No questions match the filters.'); return; }

  await initDb();
  try {
    const index = await loadIndex(null, indexName);
    if (!index) { console.error(`Index "${indexName}" has no chunks in the database.`); return; }
    await rv.initOnnxEmbedder();

    const judgeModel = opts.judgeModel || process.env.EVAL_JUDGE_MODEL || LLM_MODEL;
    const config = {
      index: indexName, questionsFile: path.relative(PROJECT_ROOT, qFile),
      k: opts.k, graph: opts.graph, context: opts.context, model: LLM_MODEL, judgeModel, baseUrl: LLM_BASE_URL,
      git: gitInfo(), filters: { ids: opts.ids || null, category: opts.category || null, limit: opts.limit || null },
    };

    console.log(`Evaluating ${questions.length} questions on "${indexName}" (${index.records.length} chunks)`);
    console.log(`  answer model: ${LLM_MODEL}   judge model: ${judgeModel}   concurrency: ${opts.concurrency}\n`);
    if (judgeModel === LLM_MODEL) {
      console.log('  Note: the judge is the same model as the answerer. Set EVAL_JUDGE_MODEL to a stronger model for less biased grading.\n');
    }

    // Answers are logged as they finish; the pool keeps them in question order in the output.
    let done = 0;
    const startedAt = new Date();
    const results = await runPool(questions, opts.concurrency, async (q) => {
      const r = await evaluateQuestion(q, index, indexName, opts);
      done++;
      const status = r.error ? `ERROR ${r.error.slice(0, 80)}` : `Q=${fmt(r.quality)} ctx=${r.judge.contextSufficiency}`;
      console.log(`  [${String(done).padStart(3)}/${questions.length}] ${r.id.padEnd(8)} ${status}`);
      return r;
    });

    const stamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const id = [stamp, indexName, opts.label].filter(Boolean).join('_');
    const run = { id, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), config, summary: summarise(results), results };

    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    const outFile = path.join(RESULTS_DIR, `${id}.json`);
    fs.writeFileSync(outFile, JSON.stringify(run, null, 2));

    printSummary(run);
    console.log(`  Results written to ${path.relative(PROJECT_ROOT, outFile)}\n`);
  } finally {
    await closePool();
  }
}

function readRun(file) {
  const resolved = fs.existsSync(file) ? file : path.join(RESULTS_DIR, file);
  return JSON.parse(fs.readFileSync(resolved, 'utf8'));
}

function compareRuns(fileA, fileB) {
  const a = readRun(fileA);
  const b = readRun(fileB);
  const desc = r => `${r.config.model}, k=${r.config.k}, graph=${r.config.graph}, context=${r.config.context || 'chunks'}`;
  console.log(`\n  A: ${a.id}  (${desc(a)})`);
  console.log(`  B: ${b.id}  (${desc(b)})`);
  if (a.config.judgeModel !== b.config.judgeModel) {
    console.log(`  Warning: different judge models (${a.config.judgeModel} vs ${b.config.judgeModel}) — scores are not directly comparable.`);
  }

  // Summaries are recomputed over the questions both runs contain, so runs over
  // different subsets (e.g. a filtered run vs a full run) are compared like for like.
  const idsA = new Set(a.results.map(r => r.id));
  const idsB = new Set(b.results.map(r => r.id));
  const shared = new Set([...idsA].filter(id => idsB.has(id)));
  const sumA = summarise(a.results.filter(r => shared.has(r.id)));
  const sumB = summarise(b.results.filter(r => shared.has(r.id)));
  if (shared.size < idsA.size || shared.size < idsB.size) {
    console.log(`  Comparing the ${shared.size} questions present in both runs (A has ${idsA.size}, B has ${idsB.size}).`);
  }

  console.log(`\n  ${'Metric'.padEnd(32)} ${'A'.padStart(9)} ${'B'.padStart(9)} ${'Δ'.padStart(9)}`);
  for (const [key, label, kind, lowerIsBetter] of METRICS) {
    const va = sumA[key];
    const vb = sumB[key];
    let delta = '';
    if (typeof va === 'number' && typeof vb === 'number') {
      const d = vb - va;
      const better = lowerIsBetter ? d < 0 : d > 0;
      const sign = d > 0 ? '+' : '';
      delta = Math.abs(d) < 1e-9 ? '0' : `${sign}${fmt(d, kind)}${better ? ' ✓' : ' ✗'}`;
    }
    console.log(`  ${label.padEnd(32)} ${fmt(va, kind).padStart(9)} ${fmt(vb, kind).padStart(9)} ${delta.padStart(9)}`);
  }

  // Per-question changes, matched by id
  const byId = new Map(a.results.map(r => [r.id, r]));
  const pairs = b.results
    .filter(r => byId.has(r.id) && !r.error && !byId.get(r.id).error)
    .map(r => ({ id: r.id, question: r.question, qa: byId.get(r.id).quality, qb: r.quality }))
    .map(p => ({ ...p, d: p.qb - p.qa }));

  const errored = shared.size - pairs.length;
  console.log(`\n  ${pairs.length} questions compared${errored ? ` (${errored} skipped: errored in one run)` : ''}`);
  console.log(`  Improved: ${pairs.filter(p => p.d > 0.01).length}   Regressed: ${pairs.filter(p => p.d < -0.01).length}   Same: ${pairs.filter(p => Math.abs(p.d) <= 0.01).length}`);

  const show = (title, list) => {
    if (!list.length) return;
    console.log(`\n  ${title}:`);
    for (const p of list) console.log(`    ${p.id.padEnd(8)} ${fmt(p.qa)} → ${fmt(p.qb)}  ${p.question}`);
  };
  show('Biggest regressions', pairs.filter(p => p.d < -0.01).sort((x, y) => x.d - y.d).slice(0, 8));
  show('Biggest improvements', pairs.filter(p => p.d > 0.01).sort((x, y) => y.d - x.d).slice(0, 8));
  console.log('');
}

async function evalCommand(args, indexName) {
  const opts = parseArgs(args);
  const [sub, ...rest] = opts.positional;
  switch (sub) {
    case 'run':
      return runEval(indexName, opts);
    case 'compare':
      if (rest.length !== 2) { console.log(USAGE); return; }
      return compareRuns(rest[0], rest[1]);
    case 'report':
      if (rest.length !== 1) { console.log(USAGE); return; }
      return printSummary(readRun(rest[0]));
    default:
      console.log(USAGE);
  }
}

module.exports = { evalCommand };
