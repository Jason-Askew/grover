# Grover evaluation harness

Runs a fixed question set through the real retrieval + answer pipeline (the same code
the web UI uses, in-process), then grades each answer with an LLM judge plus a few
deterministic checks. Use it to measure any change to chunking, embeddings, retrieval,
prompts or models before shipping it.

## Running

Needs the database (local `docker compose up -d postgres` is enough) and `OPENAI_API_KEY`.

```bash
# Full run (writes eval/results/<timestamp>_<index>_<label>.json)
node grover.js eval run --index ServicesAustralia --label baseline

# Quick iteration on a subset
node grover.js eval run --category "Age Pension"
node grover.js eval run --ids sa-003,sa-005 --k 12

# Try a different answer model or context mode (judge stays fixed)
LLM_MODEL=gpt-5.4-mini node grover.js eval run --context pages --label pages-54mini

# Compare two runs (B relative to A): metric deltas + biggest per-question changes
node grover.js eval compare <a.json> <b.json>

# Re-print a saved summary
node grover.js eval report <file.json>
```

When running from the host against Docker Postgres, point `DATABASE_URL` at
`localhost:5432` (the `.env` value uses the `postgres` service hostname).

Set `EVAL_JUDGE_MODEL` (or `--judge-model`) to a model **stronger than the answer model**.
A judge that is the same small model as the answerer grades almost everything 5/5.
Keep the judge fixed when comparing runs; `compare` warns if they differ.

## Question files

`eval/questions/<index>.jsonl`, one JSON object per line:

```json
{"id":"sa-003","index":"ServicesAustralia","category":"Age Pension",
 "question":"What is the assets test free area for a single homeowner on Age Pension?",
 "expected_facts":["The free area for a single homeowner is $X"],
 "expected_sources":["assets-test-for-age-pension"]}
```

- `expected_facts` (optional): short statements a correct answer must contain. Enables
  **fact recall**, the only metric that checks answers against ground truth rather than
  against whatever was retrieved. Filling these in is the highest-value next step.
- `expected_sources` (optional): substrings of corpus file paths that should be retrieved.
  Enables **retrieval hit rate** and **MRR**.

Questions without either still get the judge scores below.

## Metrics

| Metric | Meaning |
|---|---|
| Quality | Mean of faithfulness, relevance, completeness (1–5). Headline number. |
| Context sufficiency | Did retrieval surface what's needed to answer? Low = retrieval problem. |
| Faithfulness | Every claim supported by the retrieved sources (hallucination check). |
| Relevance / Completeness | Answers what was asked / covers the important parts. |
| Fact recall | Share of `expected_facts` stated in the answer. |
| Retrieval hit rate / MRR | Expected sources found in the top k / how high they rank. |
| Abstain rate | Answers that mostly say "not in the sources". |
| Unsupported claims / answer | Specific claims the judge could not find in the sources. |
| Citations | Answers with `[Source N]` citations; citations pointing at non-existent sources. |

Low context sufficiency with high faithfulness means the model is behaving but retrieval is
starving it; high context sufficiency with low completeness points at the prompt or model.

Judge scores are relative, not absolute: compare runs with the same judge and question set.
