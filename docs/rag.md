# Asking Matn collections

Open **البحث** in the Matn workspace. Select a collection, a provider and a
model ID, then view the retrieved passages before sending the question. Matn
indexes results when the Owner uses **إضافة إلى قاعدة البحث**. Answering a
question uses the already published index, keeps the source Artifact IDs, and
requires separate confirmation for the displayed question, passages, provider
and model. A preview expires after five minutes and can be approved once.

## Answer providers

Set the relevant variables in the Oracle deployment's private `.env` and
recreate the API service. All model base URL settings below have optional
`_MODEL` and `_API_KEY` variants in place of `_URL`. OpenRouter uses
`OPENROUTER_API_KEY` and optional `MATN_RAG_OPENROUTER_MODEL`.
The model ID stays editable in the workspace.

| Provider | Base URL setting | Example reachable from the API container |
| --- | --- | --- |
| Ollama | `MATN_RAG_OLLAMA_URL` | `http://ollama:11434/v1` |
| LM Studio | `MATN_RAG_LM_STUDIO_URL` | `http://lm-studio:1234/v1` |
| Other OpenAI-compatible server | `MATN_RAG_LOCAL_URL` | `http://local-model:8000/v1` |

Use a private network from Oracle to the machine running the model. A
loopback address inside the API container points to the container itself.
OpenRouter has its fixed HTTPS endpoint. Selecting a local provider sends the
question and passages only to its configured endpoint. Failed calls do not
fall back to a different provider.

## External API and MCP

Select a collection in **البحث** and issue its read token. The same token works
with both transports for 30 days. Issuing a replacement or revoking the token
invalidates the previous value for new requests. The Web panel shows the token once.
It is scoped to the selected collection and carries no indexing or model
execution permission.

- **API:** use `POST /api/rag/search` with JSON
  `{"query":"your question"}` and `Authorization: Bearer <token>`. The response
  contains the matching passages and source Artifact references. Use
  `GET /api/rag/source?id=<source-id>` to reread a matching passage.
- **MCP:** use `/api/rag/mcp` as a Streamable HTTP endpoint with the same Bearer
  header. The tools are `search` and `fetch`.
- **ChatGPT Secure MCP Tunnel:** configure the stdio bridge as the tunnel's
  local command. Run `node dist/src/rag/mcp-stdio.js` from the compiled app
  on a host that can reach Matn. Set `MATN_RAG_WEB_URL` to Matn's Web origin
  and provide `MATN_RAG_CLIENT_TOKEN` through private process configuration.
  Create the tunnel in an eligible ChatGPT workspace and select it when
  connecting the MCP server.

Set `MATN_RAG_CITATION_ORIGIN` to the Web origin used by the Owner if citation
links are needed. Result metadata always identifies the Artifact and includes
page references for paginated sources. The Web and API can stay on loopback
when reached through a private tunnel.
