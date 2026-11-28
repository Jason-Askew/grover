#!/usr/bin/env bash
# Copy one index (documents, chunks with embeddings, knowledge graph) between databases
# without touching anything else (users, chats, memories, feedback, usage, other indexes).
#
# Typical use: re-ingest locally, export, copy to the server, import, restart grover.
#
# Usage (run from the project root, with the docker compose stack up):
#   ./scripts/index-transfer.sh export <IndexName> <dir>   # writes <dir>/{documents,chunks,graph}.csv.gz
#   ./scripts/index-transfer.sh import <IndexName> <dir>   # replaces that index's rows in one transaction
#
# Import runs in a single transaction: if anything fails, the existing index is left as it was.
# Restart the app afterwards so it reloads the index:  docker compose restart grover

set -euo pipefail

cmd="${1:-}"; index="${2:-}"; dir="${3:-}"
if [[ -z "$cmd" || -z "$index" || -z "$dir" ]]; then
  sed -n '2,14p' "$0"; exit 1
fi
if [[ ! "$index" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "Index name must be alphanumeric (got: $index)"; exit 1
fi

PSQL=(docker compose exec -T postgres psql -U grover -d grover -v ON_ERROR_STOP=1 -q)

case "$cmd" in
  export)
    mkdir -p "$dir"
    "${PSQL[@]}" -c "COPY (SELECT index_name, file, page_count, mtime, url, title FROM documents
                           WHERE index_name = '$index' ORDER BY file) TO STDOUT WITH CSV" | gzip > "$dir/documents.csv.gz"
    "${PSQL[@]}" -c "COPY (SELECT c.index_name, d.file, c.chunk_index, c.total_chunks, c.content, c.preview,
                                  c.page_start, c.page_end, c.pages, c.embedding::text
                           FROM chunks c JOIN documents d ON d.id = c.document_id
                           WHERE c.index_name = '$index' ORDER BY d.file, c.chunk_index) TO STDOUT WITH CSV" | gzip > "$dir/chunks.csv.gz"
    "${PSQL[@]}" -c "COPY (SELECT index_name, data, node_count, edge_count FROM graphs
                           WHERE index_name = '$index') TO STDOUT WITH CSV" | gzip > "$dir/graph.csv.gz"
    echo "Exported '$index' to $dir:"; ls -lh "$dir"/*.csv.gz
    ;;

  import)
    for f in documents chunks graph; do
      [[ -f "$dir/$f.csv.gz" ]] || { echo "Missing $dir/$f.csv.gz"; exit 1; }
    done
    container=$(docker compose ps -q postgres)
    tmp="/tmp/index-transfer-$$"
    docker exec "$container" mkdir -p "$tmp"
    for f in documents chunks graph; do
      gunzip -c "$dir/$f.csv.gz" | docker exec -i "$container" sh -c "cat > $tmp/$f.csv"
    done

    "${PSQL[@]}" <<SQL
BEGIN;

CREATE TEMP TABLE new_documents (index_name text, file text, page_count int, mtime bigint, url text, title text);
CREATE TEMP TABLE new_chunks (index_name text, file text, chunk_index int, total_chunks int, content text,
                              preview text, page_start int, page_end int, pages int, embedding text);
CREATE TEMP TABLE new_graph (index_name text, data jsonb, node_count int, edge_count int);

COPY new_documents FROM '$tmp/documents.csv' WITH CSV;
COPY new_chunks    FROM '$tmp/chunks.csv'    WITH CSV;
COPY new_graph     FROM '$tmp/graph.csv'     WITH CSV;

-- Refuse to import data labelled for a different index
DO \$\$ BEGIN
  IF EXISTS (SELECT 1 FROM new_documents WHERE index_name <> '$index')
     OR EXISTS (SELECT 1 FROM new_chunks WHERE index_name <> '$index')
     OR (SELECT count(*) FROM new_documents) = 0 THEN
    RAISE EXCEPTION 'Import files are empty or not for index $index';
  END IF;
END \$\$;

DELETE FROM chunks    WHERE index_name = '$index';
DELETE FROM documents WHERE index_name = '$index';
DELETE FROM graphs    WHERE index_name = '$index';

INSERT INTO documents (index_name, file, page_count, mtime, url, title)
SELECT index_name, file, page_count, mtime, url, title FROM new_documents;

INSERT INTO chunks (index_name, document_id, chunk_index, total_chunks, content, preview,
                    page_start, page_end, pages, embedding)
SELECT c.index_name, d.id, c.chunk_index, c.total_chunks, c.content, c.preview,
       c.page_start, c.page_end, c.pages, c.embedding::ruvector
FROM new_chunks c JOIN documents d ON d.index_name = c.index_name AND d.file = c.file;

INSERT INTO graphs (index_name, data, node_count, edge_count, created_at)
SELECT index_name, data, node_count, edge_count, now() FROM new_graph;

-- Every chunk must have found its document
DO \$\$ BEGIN
  IF (SELECT count(*) FROM chunks WHERE index_name = '$index') <> (SELECT count(*) FROM new_chunks) THEN
    RAISE EXCEPTION 'Chunk count mismatch after import; rolling back';
  END IF;
END \$\$;

COMMIT;

SELECT '$index' AS index,
       (SELECT count(*) FROM documents WHERE index_name = '$index') AS documents,
       (SELECT count(*) FROM chunks    WHERE index_name = '$index') AS chunks,
       (SELECT node_count FROM graphs  WHERE index_name = '$index') AS graph_nodes;
SQL
    docker exec "$container" rm -rf "$tmp"
    echo "Imported '$index'. Restart the app to reload it:  docker compose restart grover"
    ;;

  *)
    sed -n '2,14p' "$0"; exit 1 ;;
esac
