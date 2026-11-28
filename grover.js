#!/usr/bin/env node

const [,, cmd, ...rawArgs] = process.argv;

// Extract --index <name> flag from args
let indexName = null;
const args = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--index' && i + 1 < rawArgs.length) {
    indexName = rawArgs[++i];
  } else {
    args.push(rawArgs[i]);
  }
}

// Strip --index from joined query text for search/ask commands
function queryText() {
  return args.filter((a, i) => a !== '--k' && (i === 0 || args[i - 1] !== '--k')).join(' ');
}

function kValue(def) {
  return parseInt(args.find((_, i) => args[i - 1] === '--k') || String(def), 10);
}

switch (cmd) {
  case 'ingest':
    require('./src/commands/ingest').ingest(indexName).catch(console.error);
    break;
  case 'update':
    require('./src/commands/update').update(indexName).catch(console.error);
    break;
  case 'search':
    require('./src/commands/search').search(queryText(), kValue(5), true, indexName).catch(console.error);
    break;
  case 'ask':
    require('./src/commands/ask').ask(queryText(), kValue(8), indexName).catch(console.error);
    break;
  case 'interactive':
  case 'i':
    require('./src/commands/interactive').interactive(indexName).catch(console.error);
    break;
  case 'serve':
  case 'web': {
    const port = parseInt(args[0], 10) || 3000;
    require('./src/commands/serve').serve(port, indexName).catch(console.error);
    break;
  }
  case 'stats':
    require('./src/commands/stats').stats(indexName).catch(console.error);
    break;
  case 'eval':
    require('./src/commands/eval').evalCommand(args, indexName).catch(e => { console.error(e); process.exitCode = 1; });
    break;
  case 'bootstrap':
    require('./src/commands/bootstrap').bootstrap(args[0]).catch(console.error);
    break;
  default:
    console.log(`
Usage: node grover.js <command> [--index <name>]

Commands:
  ingest              Scan corpus, build vector index + knowledge graph
  update              Only process new/modified/deleted files, rebuild graph
  search "query"      Retrieve matching chunks (add --k 10 for more)
  ask "question"      RAG: retrieve chunks + generate LLM answer
  interactive         Interactive mode — RAG if LLM configured (alias: i)
  serve [port]        Web UI with graph visualization + chat (alias: web)
  stats               Show index and graph statistics
  eval run|compare    Score RAG answers on a question set (run "eval" for options)
  bootstrap [file]    Restore database from seed dump (default: config/grover-seed.dump)

Options:
  --index <name>      Use a named index (e.g. Westpac, ServicesAustralia)
                      Corpus: ./corpus/<name>/  Index: ./index/<name>/

Environment:
  DATABASE_URL        PostgreSQL connection string (default: postgres://grover:grover@localhost:5432/grover)
  OPENAI_API_KEY      Required for RAG (ask command and interactive mode)
  OPENAI_BASE_URL     Override API endpoint (default: https://api.openai.com/v1)
  LLM_MODEL           Override model (default: gpt-4o-mini)
  KEYCLOAK_URL        Keycloak server URL (enables OIDC authentication)
  KEYCLOAK_REALM      Keycloak realm name (default: grover)
  KEYCLOAK_CLIENT_ID  Keycloak client ID (default: grover-web)
  AUTH_SESSION_TTL    Session TTL in ms (default: 86400000 / 24h)
`);
}
