const { LLM_API_KEY, LLM_BASE_URL, LLM_MODEL } = require('../config');

const DEBUG = process.env.GROVER_DEBUG === '1';
const LLM_TIMEOUT_MS = 60000;

// Per-model request adjustments learned from API errors. Newer OpenAI models
// reject `max_tokens` (use `max_completion_tokens`) and non-default temperatures.
const modelQuirks = new Map();

function fetchLLM(messages, stream = true, opts = {}) {
  if (!LLM_API_KEY) {
    throw new Error('OPENAI_API_KEY not set. Export it: export OPENAI_API_KEY=sk-...');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

  const model = opts.model || LLM_MODEL;
  const quirks = modelQuirks.get(model) || {};
  const body = { model, messages, stream };

  if (!quirks.noTemperature) body.temperature = opts.temperature ?? 0.2;
  if (quirks.maxCompletionTokens) body.max_completion_tokens = opts.maxTokens || 2048;
  else body.max_tokens = opts.maxTokens || 2048;

  if (stream) {
    body.stream_options = { include_usage: true };
  }

  return fetch(`${LLM_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${LLM_API_KEY}`,
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  }).finally(() => clearTimeout(timeout));
}

/**
 * Send a request, adapting once per rejected parameter (max_tokens, temperature)
 * and remembering the adjustment for that model.
 */
async function requestLLM(messages, stream, opts = {}) {
  const model = opts.model || LLM_MODEL;
  for (let attempt = 0; attempt < 3; attempt++) {
    // Snapshot what this request was sent with: concurrent requests may learn the
    // same adjustment first, and this one must still retry rather than give up.
    const sent = { ...(modelQuirks.get(model) || {}) };
    const response = await fetchLLM(messages, stream, opts);
    if (response.ok) return response;

    const err = await response.text();
    let param = null;
    try { param = JSON.parse(err).error?.param || null; } catch { /* not JSON */ }

    const quirks = { ...(modelQuirks.get(model) || {}) };
    if (response.status === 400 && param === 'max_tokens' && !sent.maxCompletionTokens) {
      quirks.maxCompletionTokens = true;
    } else if (response.status === 400 && param === 'temperature' && !sent.noTemperature) {
      quirks.noTemperature = true;
    } else {
      throw new Error(`LLM API error (${response.status}): ${err.slice(0, 200)}`);
    }
    modelQuirks.set(model, quirks);
    if (DEBUG) console.error(`[debug] Adjusting request for ${model}:`, quirks);
  }
  throw new Error(`LLM API error: request for ${model} rejected after parameter adjustments`);
}

async function streamSSE(response, onToken) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullResponse = '';
  let buffer = '';
  let usage = null;

  function processLines(lines) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data: ')) continue;
      const data = trimmed.slice(6);
      if (data === '[DONE]') continue;

      try {
        const parsed = JSON.parse(data);
        if (parsed.usage) {
          usage = parsed.usage;
        }
        const token = parsed.choices?.[0]?.delta?.content || '';
        if (token) {
          fullResponse += token;
          onToken(token);
        }
      } catch (e) {
        if (DEBUG) console.error('[debug] SSE parse error:', e.message);
      }
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    processLines(lines);
  }

  // Flush remaining bytes from decoder and process any leftover buffer
  buffer += decoder.decode();
  if (buffer.trim()) {
    processLines(buffer.split('\n'));
  }

  return { content: fullResponse, usage };
}

async function callLLM(messages, { stream = true, model, temperature, maxTokens } = {}) {
  const response = await requestLLM(messages, stream, { model, temperature, maxTokens });

  if (!stream) {
    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';
    return { content, usage: data.usage || null };
  }

  return streamSSE(response, token => process.stdout.write(token));
}

async function callLLMStream(messages, onToken) {
  const response = await requestLLM(messages, true);

  return streamSSE(response, onToken);
}

module.exports = { callLLM, callLLMStream };
