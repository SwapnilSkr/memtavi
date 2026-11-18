import { chunkBody } from "@memtavi/core/compile/chunk";
import { CompileError, extractFacts } from "@memtavi/core/compile/extract";
import { applyPatch, buildPatchMessages, parsePatchResult } from "@memtavi/core/compile/patch";
import { decideMws } from "@memtavi/core/compile/policies/mws";
import { decidePfs } from "@memtavi/core/compile/policies/pfs";
import { promptVersion } from "@memtavi/core/compile/prompts";
import {
  type ExtractedFact,
  extractedFactSchema,
  type PatchResult,
} from "@memtavi/core/compile/schemas";
import { enqueueScoreSnapshot } from "@memtavi/db/health";
import { chatCostUsd, embeddingCostUsd } from "@memtavi/llm/cost";
import { type ChatResult, type EmbeddingResult, ProviderError } from "@memtavi/llm/provider";
import { newId } from "@memtavi/shared/ids";
import { chunkKey, contentHash } from "@memtavi/storage/keys";
import { StorageError } from "@memtavi/storage/types";
import type { PoolClient } from "pg";
import { assertBudget } from "./budget";
import { applyReview } from "./review-apply";
import { type JobContext, JobError, type RoutingEvent } from "./types";

export const PAGE_BODY_MAX_CHARS = 6000;

interface SourceRow {
  content: string;
  body_ref: string | null;
  subject_id: string;
  status: string;
  deleted_at: Date | null;
  awaiting_approval: boolean;
  body_dropped_at: Date | null;
  metadata: Record<string, unknown>;
}

interface PageRow {
  id: string;
  title: string;
  summary: string;
  body: string;
  version: number;
  content_hash: string;
  user_edited_at: Date | null;
  last_compiled_at: Date | null;
  entities: string[];
}

interface ChunkText {
  chunkUuid: string;
  text: string;
}

interface StoredFact {
  id: string;
  ordinal: number;
  fact: ExtractedFact;
  embedding: string | null;
  routeAction: "place" | "review" | "new" | "split" | null;
  pageId: string | null;
}

type Stage = "pending" | "extracted" | "patched" | "completed";

export const CANDIDATES_SQL = `
  SELECT p.id, p.slug, p.entities,
    COALESCE((SELECT v.created_at FROM page_versions v
      WHERE v.tenant_id = p.tenant_id AND v.page_id = p.id AND v.version = 1), 'epoch'::timestamptz) AS "createdAt",
    greatest(0, least(1, 1 - (e.embedding <=> $1::vector))) AS score
  FROM pages p JOIN page_embeddings e ON e.tenant_id = p.tenant_id AND e.page_id = p.id
  WHERE p.tenant_id = $2 AND p.brain_id = $3 AND e.model = $4 AND e.dimensions = 1536
    AND p.status IN ('active', 'contested') AND p.deletion_state = 'active'
  ORDER BY e.embedding <=> $1::vector, "createdAt", p.slug, p.id
  LIMIT 5
`;

export const WEBHOOK_ENQUEUE_SQL = `
  INSERT INTO jobs (tenant_id, brain_id, type, payload, idempotency_key, max_attempts)
  SELECT $1, $2, 'webhook.deliver',
    jsonb_build_object('webhookId', w.id, 'eventId', $3::text),
    'webhook:' || $3::text || ':' || w.id::text,
    5
  FROM webhooks w
  WHERE w.tenant_id = $1 AND w.subject_id = $4 AND w.active = true
    AND $5::text = ANY(w.events)
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
`;

export const ENTITY_PAGES_SQL = `
  SELECT p.id,
    cardinality(ARRAY(SELECT unnest(p.entities) INTERSECT SELECT unnest($1::text[]))) AS overlap
  FROM pages p
  WHERE p.tenant_id = $2 AND p.brain_id = $3
    AND p.status IN ('active', 'contested') AND p.deletion_state = 'active'
    AND p.entities && $1::text[]
    AND ($4::text[] IS NULL OR p.id = ANY($4::text[]))
  ORDER BY overlap DESC, p.slug, p.id
  LIMIT 2
`;

const NEXT_JOB_SQL = `
  INSERT INTO jobs (tenant_id, brain_id, type, payload, idempotency_key, max_attempts)
  VALUES ($1, $2, $3, $4, $5, 5)
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
`;

function normalizeEntities(entities: readonly string[]): string[] {
  return [...new Set(entities.map((entity) => entity.trim().toLowerCase()).filter(Boolean))].slice(
    0,
    20,
  );
}

function rethrow(error: unknown): never {
  if (error instanceof ProviderError || error instanceof StorageError) {
    throw new JobError(error.transient ? "transient" : "permanent", "Compiler provider failed");
  }
  if (error instanceof CompileError || (error instanceof Error && error.name === "ZodError")) {
    throw new JobError("permanent", "Invalid compiler output");
  }
  throw error;
}

function payloadOf(job: JobContext["job"]): string {
  const sourceId = job.payload.sourceId;
  if (typeof sourceId !== "string" || !sourceId || job.payload.brainId !== job.brainId) {
    throw new JobError("permanent", "Invalid job payload");
  }
  return sourceId;
}

function stageOf(metadata: Record<string, unknown>, status: string): Stage {
  if (status === "completed") return "completed";
  const stage = metadata.compileStage;
  if (stage === "extracted" || stage === "patched" || stage === "completed") return stage;
  return "pending";
}

async function db<T>(ctx: JobContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const scope = ctx.withTenant;
  if (!scope) throw new JobError("permanent", "Tenant scope is required");
  return scope(ctx.job.tenantId, fn);
}

async function loadSource(
  ctx: JobContext,
  sourceId: string,
): Promise<
  | { outcome: "stop" }
  | { outcome: "run"; stage: Exclude<Stage, "completed">; subjectId: string; body: string }
> {
  const row = await db(ctx, async (client) => {
    const sources = await client.query<SourceRow>(
      `SELECT s.content, s.body_ref, s.subject_id, s.status, s.deleted_at, s.metadata,
         s.awaiting_approval, s.body_dropped_at
       FROM ingest_sources s
       JOIN brains b ON b.tenant_id = s.tenant_id AND b.id = s.brain_id
         AND b.deletion_state = 'active'
       WHERE s.tenant_id = $1 AND s.brain_id = $2 AND s.id = $3`,
      [ctx.job.tenantId, ctx.job.brainId, sourceId],
    );
    return sources.rows[0] ?? null;
  });
  if (
    !row ||
    row.deleted_at ||
    row.body_dropped_at ||
    row.awaiting_approval ||
    row.status === "completed"
  )
    return { outcome: "stop" };
  const stage = stageOf(row.metadata ?? {}, row.status);
  if (stage === "completed") return { outcome: "stop" };
  const store = ctx.store;
  const body = row.body_ref
    ? await new Response(await store.get(row.body_ref)).text()
    : row.content;
  return { outcome: "run", stage, subjectId: row.subject_id, body };
}

async function loadChunks(ctx: JobContext, sourceId: string): Promise<ChunkText[]> {
  const rows = await db(ctx, (client) =>
    client.query<{ id: string; body_ref: string | null }>(
      `SELECT id::text, body_ref FROM source_chunks
       WHERE tenant_id = $1 AND brain_id = $2 AND source_id = $3
       ORDER BY ordinal, id`,
      [ctx.job.tenantId, ctx.job.brainId, sourceId],
    ),
  );
  const chunks: ChunkText[] = [];
  for (const row of rows.rows) {
    if (!row.body_ref) throw new JobError("permanent", "Chunk body is missing");
    chunks.push({
      chunkUuid: row.id,
      text: await new Response(await ctx.store.get(row.body_ref)).text(),
    });
  }
  return chunks;
}

async function loadFacts(ctx: JobContext, sourceId: string): Promise<StoredFact[]> {
  const rows = await db(ctx, (client) =>
    client.query<{
      id: string;
      ordinal: number;
      fact: unknown;
      embedding: string | null;
      routeAction: StoredFact["routeAction"];
      pageId: string | null;
    }>(
      `SELECT id::text, ordinal, fact, embedding::text AS embedding,
         route_action AS "routeAction", page_id AS "pageId"
       FROM extracted_facts
       WHERE tenant_id = $1 AND brain_id = $2 AND source_id = $3
       ORDER BY ordinal, id`,
      [ctx.job.tenantId, ctx.job.brainId, sourceId],
    ),
  );
  return rows.rows.map((row) => {
    const parsed = extractedFactSchema.safeParse(row.fact);
    if (!parsed.success) throw new CompileError();
    return {
      id: row.id,
      ordinal: row.ordinal,
      fact: parsed.data,
      embedding: row.embedding,
      routeAction: row.routeAction,
      pageId: row.pageId,
    };
  });
}

function compilerOf(ctx: JobContext) {
  const compiler = ctx.compiler;
  if (!compiler) throw new JobError("permanent", "Compiler configuration is required");
  return compiler;
}

async function ledger(ctx: JobContext, result: ChatResult | EmbeddingResult): Promise<void> {
  const compiler = compilerOf(ctx);
  const chat = "text" in result;
  const input = result.usage.inputTokens;
  const output = "outputTokens" in result.usage ? result.usage.outputTokens : 0;
  const costUsd = chat
    ? chatCostUsd(input, output, compiler.chatPrices)
    : embeddingCostUsd(input, compiler.embeddingPrices);
  const values = [
    ctx.job.tenantId,
    ctx.job.brainId,
    ctx.job.id,
    chat ? "openrouter" : "openai",
    result.model,
    chat ? "chat" : "embedding",
    input,
    output,
    costUsd,
  ];
  if (ctx.recordUsage) {
    await ctx.recordUsage({
      provider: chat ? "openrouter" : "openai",
      model: result.model,
      kind: chat ? "chat" : "embedding",
      inputTokens: input,
      outputTokens: output,
      costUsd,
    });
    return;
  }
  await db(ctx, (client) =>
    client.query(
      `INSERT INTO usage_ledger
       (tenant_id, brain_id, job_id, provider, model, kind, input_tokens, output_tokens, cost_usd)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      values,
    ),
  );
}

async function embedTexts(ctx: JobContext, texts: readonly string[]): Promise<EmbeddingResult> {
  const { embeddingProvider, embeddingModel } = compilerOf(ctx);
  await db(ctx, (client) => assertBudget(client, ctx.job.tenantId));
  const result = await embeddingProvider.embed(texts);
  await ledger(ctx, result);
  if (
    result.model !== embeddingModel ||
    result.dimensions !== 1536 ||
    result.vectors.length !== texts.length ||
    result.vectors.some(
      (vector) =>
        vector.length !== 1536 ||
        vector.some((value) => !Number.isFinite(value)) ||
        vector.every((value) => value === 0),
    )
  ) {
    throw new JobError("permanent", "Invalid compiler embedding");
  }
  return result;
}

async function setStage(ctx: JobContext, sourceId: string, stage: Stage): Promise<void> {
  await db(ctx, (client) =>
    client.query(
      `UPDATE ingest_sources
       SET metadata = metadata || jsonb_build_object('compileStage', $4::text), last_error = NULL
       WHERE tenant_id = $1 AND brain_id = $2 AND id = $3`,
      [ctx.job.tenantId, ctx.job.brainId, sourceId, stage],
    ),
  );
}

async function enqueue(
  ctx: JobContext,
  sourceId: string,
  type: string,
  key: string,
): Promise<void> {
  await db(ctx, (client) =>
    client.query(NEXT_JOB_SQL, [
      ctx.job.tenantId,
      ctx.job.brainId,
      type,
      JSON.stringify({ sourceId, brainId: ctx.job.brainId }),
      key,
    ]),
  );
}

async function extractStage(ctx: JobContext, sourceId: string): Promise<"stop" | "continue"> {
  const loaded = await loadSource(ctx, sourceId);
  if (loaded.outcome === "stop") return "stop";
  if (loaded.stage !== "pending") return "continue";
  const { chatProvider, chatModel, chatPrices } = compilerOf(ctx);
  let chunks = await loadChunks(ctx, sourceId);
  if (chunks.length === 0) {
    const drafted: {
      ordinal: number;
      text: string;
      bodyRef: string;
      charStart: number;
      charEnd: number;
    }[] = [];
    for (const [ordinal, chunk] of chunkBody(loaded.body).entries()) {
      const bodyRef = chunkKey({
        tenantId: ctx.job.tenantId,
        sourceId,
        body: chunk.text,
        ordinal,
      });
      await ctx.store.put(bodyRef, chunk.text, "text/plain; charset=utf-8");
      drafted.push({
        ordinal,
        text: chunk.text,
        bodyRef,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
      });
    }
    chunks = await db(ctx, async (client) => {
      const saved: ChunkText[] = [];
      for (const item of drafted) {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO source_chunks
           (id, tenant_id, brain_id, source_id, ordinal, text, body_ref, char_start, char_end, token_count)
           VALUES ($9::uuid, $1, $2, $3, $4, NULL, $5, $6, $7, $8) RETURNING id`,
          [
            ctx.job.tenantId,
            ctx.job.brainId,
            sourceId,
            item.ordinal,
            item.bodyRef,
            item.charStart,
            item.charEnd,
            Math.ceil(item.text.length / 4),
            contentHash(item.bodyRef).slice(0, 32),
          ],
        );
        const chunkUuid = inserted.rows[0]?.id;
        if (!chunkUuid) throw new JobError("permanent", "Chunk write failed");
        saved.push({ chunkUuid, text: item.text });
      }
      await client.query(
        `UPDATE ingest_sources SET status = 'compiling', chunk_uuids = $4, last_error = NULL
         WHERE tenant_id = $1 AND brain_id = $2 AND id = $3`,
        [ctx.job.tenantId, ctx.job.brainId, sourceId, saved.map((chunk) => chunk.chunkUuid)],
      );
      return saved;
    });
  } else {
    await db(ctx, (client) =>
      client.query(
        `UPDATE ingest_sources SET status = 'compiling', last_error = NULL
         WHERE tenant_id = $1 AND brain_id = $2 AND id = $3 AND status <> 'completed'`,
        [ctx.job.tenantId, ctx.job.brainId, sourceId],
      ),
    );
  }
  const facts: ExtractedFact[] = [];
  for (let start = 0; start < chunks.length; start += 8) {
    await db(ctx, (client) => assertBudget(client, ctx.job.tenantId));
    const extraction = await extractFacts(
      {
        chat: async (request) => {
          const response = await chatProvider.chat(request);
          await ledger(ctx, response);
          return response;
        },
      },
      chunks.slice(start, start + 8),
      {
        model: chatModel,
        promptVersion: promptVersion("extract"),
        ...(chatPrices ? { prices: chatPrices } : {}),
      },
    );
    facts.push(...extraction.facts.filter((fact) => decideMws(fact).band !== "source_only"));
  }
  await db(ctx, async (client) => {
    for (const [ordinal, fact] of facts.entries()) {
      await client.query(
        `INSERT INTO extracted_facts (tenant_id, brain_id, source_id, ordinal, fact)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, source_id, ordinal) DO NOTHING`,
        [ctx.job.tenantId, ctx.job.brainId, sourceId, ordinal, JSON.stringify(fact)],
      );
    }
    await client.query(
      `UPDATE ingest_sources
       SET metadata = metadata || jsonb_build_object('compileStage', 'extracted'), last_error = NULL
       WHERE tenant_id = $1 AND brain_id = $2 AND id = $3`,
      [ctx.job.tenantId, ctx.job.brainId, sourceId],
    );
  });
  return "continue";
}

async function recordPage(
  client: PoolClient,
  ctx: JobContext,
  subjectId: string,
  sourceId: string,
  page: PageRow,
  pageFacts: readonly ExtractedFact[],
  previousVersion: number | null,
  contradictions: PatchResult["contradictions"],
  changed: boolean,
  splitFrom?: PageRow,
): Promise<void> {
  if (changed) {
    await client.query(
      `INSERT INTO page_versions
       (tenant_id, page_id, version, title, summary, body, ingest_source_id, actor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'compiler')`,
      [ctx.job.tenantId, page.id, page.version, page.title, page.summary, page.body, sourceId],
    );
    const eventId = newId("change");
    const action = splitFrom ? "split" : previousVersion === null ? "created" : "updated";
    const changeSummary = splitFrom
      ? `Split from ${splitFrom.title} (${splitFrom.id})`
      : previousVersion === null
        ? pageFacts[0]?.claim
        : `${pageFacts[0]?.claim} (${pageFacts.length} facts)`;
    await client.query(
      `INSERT INTO change_events
       (id, tenant_id, brain_id, page_id, action, change_summary, from_version, to_version, ingest_source_id, contradictions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        eventId,
        ctx.job.tenantId,
        ctx.job.brainId,
        page.id,
        action,
        changeSummary,
        previousVersion,
        page.version,
        sourceId,
        JSON.stringify(contradictions),
      ],
    );
    await client.query(WEBHOOK_ENQUEUE_SQL, [
      ctx.job.tenantId,
      ctx.job.brainId,
      eventId,
      subjectId,
      action,
    ]);
  }
  await client.query(
    `INSERT INTO page_sources (tenant_id, page_id, ingest_source_id, chunk_uuids)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (page_id, ingest_source_id) DO UPDATE SET chunk_uuids = ARRAY(
       SELECT DISTINCT chunk FROM unnest(page_sources.chunk_uuids || EXCLUDED.chunk_uuids) AS chunk ORDER BY chunk)
     WHERE page_sources.tenant_id = $1`,
    [
      ctx.job.tenantId,
      page.id,
      sourceId,
      [...new Set(pageFacts.map((fact) => fact.evidence.chunkUuid))].sort(),
    ],
  );
}

async function createPage(
  client: PoolClient,
  ctx: JobContext,
  subjectId: string,
  sourceId: string,
  pageFacts: readonly ExtractedFact[],
  title: string,
  pageType: "entity" | "topic",
  entities: string[],
  suffixKey: string | number,
  splitFrom?: PageRow,
): Promise<PageRow> {
  const first = pageFacts[0];
  if (!first) throw new JobError("permanent", "Missing page facts");
  const sources = [
    ...new Set(
      pageFacts.map(
        ({ evidence }) =>
          `- ${evidence.chunkUuid}:${evidence.charStart}-${evidence.charEnd} ${JSON.stringify(evidence.quote)}`,
      ),
    ),
  ]
    .sort()
    .join("\n");
  const pageBody = `${pageFacts.map((fact) => fact.claim).join("\n\n")}\n\n## Sources\n${sources}`;
  const page: PageRow = {
    id: newId("page"),
    title,
    summary: first.claim,
    body: pageBody,
    version: 1,
    content_hash: contentHash(`${title}\n${first.claim}\n${pageBody}`),
    user_edited_at: null,
    last_compiled_at: null,
    entities,
  };
  const baseSlug =
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "topic";
  const suffix = contentHash(`${sourceId}\n${suffixKey}\n${first.claim}`).slice(0, 12);
  let attempt = 0;
  while (true) {
    const slug =
      attempt === 0 ? baseSlug : `${baseSlug}-${suffix}${attempt > 1 ? `-${attempt}` : ""}`;
    const inserted = await client.query(
      `INSERT INTO pages
       (id, tenant_id, subject_id, brain_id, slug, title, summary, body, page_type, content_hash, last_compiled_at, entities)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10, $9, now(), $11)
       ON CONFLICT (brain_id, slug) WHERE deletion_state = 'active' DO NOTHING`,
      [
        page.id,
        ctx.job.tenantId,
        subjectId,
        ctx.job.brainId,
        slug,
        title,
        first.claim,
        page.body,
        page.content_hash,
        pageType,
        entities,
      ],
    );
    if (inserted.rowCount) break;
    attempt += 1;
  }
  await recordPage(client, ctx, subjectId, sourceId, page, pageFacts, null, [], true, splitFrom);
  return page;
}

async function embedOutstanding(ctx: JobContext, sourceId: string): Promise<void> {
  const { embeddingModel } = compilerOf(ctx);
  const pages = await db(ctx, (client) =>
    client.query<{
      id: string;
      title: string;
      summary: string;
      body: string;
      content_hash: string;
    }>(
      `SELECT p.id, p.title, p.summary, p.body, p.content_hash
       FROM pages p
       JOIN page_sources s ON s.tenant_id = p.tenant_id AND s.page_id = p.id
       WHERE s.tenant_id = $1 AND s.ingest_source_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM page_embeddings e
           WHERE e.tenant_id = p.tenant_id AND e.page_id = p.id
             AND e.model = $3 AND e.content_hash = p.content_hash
         )
       ORDER BY p.id`,
      [ctx.job.tenantId, sourceId, embeddingModel],
    ),
  );
  for (const page of pages.rows) {
    const result = await embedTexts(ctx, [`${page.title}\n${page.summary}\n${page.body}`]);
    const vector = result.vectors[0];
    if (!vector) throw new JobError("permanent", "Missing page embedding");
    await db(ctx, async (client) => {
      await client.query(
        `INSERT INTO page_embeddings (tenant_id, page_id, model, dimensions, embedding, content_hash)
         VALUES ($1, $2, $3, $4, $5::vector, $6)
         ON CONFLICT (page_id, model) DO UPDATE SET embedding = EXCLUDED.embedding,
           dimensions = EXCLUDED.dimensions, content_hash = EXCLUDED.content_hash
         WHERE page_embeddings.tenant_id = $1`,
        [
          ctx.job.tenantId,
          page.id,
          embeddingModel,
          result.dimensions,
          JSON.stringify(vector),
          page.content_hash,
        ],
      );
      await client.query("UPDATE pages SET embedding_model = $3 WHERE tenant_id = $1 AND id = $2", [
        ctx.job.tenantId,
        page.id,
        embeddingModel,
      ]);
    });
  }
}

async function patchStage(ctx: JobContext, sourceId: string): Promise<"stop" | "continue"> {
  const loaded = await loadSource(ctx, sourceId);
  if (loaded.outcome === "stop") return "stop";
  if (loaded.stage === "pending") throw new JobError("transient", "Extract is incomplete");
  if (loaded.stage !== "extracted") return "continue";
  const { chatProvider, chatModel, embeddingModel } = compilerOf(ctx);
  const subjectId = loaded.subjectId;
  let facts = await loadFacts(ctx, sourceId);
  const missing = facts.filter((fact) => fact.embedding === null);
  if (missing.length > 0) {
    const vectors = (
      await embedTexts(
        ctx,
        missing.map((fact) => fact.fact.claim),
      )
    ).vectors;
    await db(ctx, async (client) => {
      for (const [index, fact] of missing.entries()) {
        const vector = vectors[index];
        if (!vector) throw new JobError("permanent", "Missing fact embedding");
        await client.query(
          `UPDATE extracted_facts SET embedding = $3::vector
           WHERE tenant_id = $1 AND id = $2`,
          [ctx.job.tenantId, fact.id, JSON.stringify(vector)],
        );
      }
    });
    facts = await loadFacts(ctx, sourceId);
  }
  const routing: RoutingEvent[] = [];
  const unrouted = facts.filter((fact) => fact.routeAction === null);
  for (const stored of unrouted) {
    await embedOutstanding(ctx, sourceId);
    const event = await db(ctx, async (client) => {
      await client.query(
        "SELECT id FROM brains WHERE tenant_id = $1 AND id = $2 FOR NO KEY UPDATE",
        [ctx.job.tenantId, ctx.job.brainId],
      );
      {
        const fact = stored.fact;
        const entities = normalizeEntities(fact.entities);
        if (!stored.embedding) throw new JobError("permanent", "Missing fact embedding");
        const candidates = await client.query<{
          id: string;
          slug: string;
          createdAt: Date;
          score: number;
          entities: string[];
        }>(CANDIDATES_SQL, [stored.embedding, ctx.job.tenantId, ctx.job.brainId, embeddingModel]);
        let decision = decidePfs(
          candidates.rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
        );
        let placedPageId = decision.action === "place" ? decision.pageId : null;
        let reason: RoutingEvent["reason"] = decision.action === "new" ? "new" : "score";
        let entityOverlap = 0;
        if (decision.action !== "place" && entities.length > 0) {
          const matches = await client.query<{ id: string; overlap: number }>(ENTITY_PAGES_SQL, [
            entities,
            ctx.job.tenantId,
            ctx.job.brainId,
            decision.action === "review" ? candidates.rows.map((row) => row.id) : null,
          ]);
          const first = matches.rows[0];
          const second = matches.rows[1];
          entityOverlap = first?.overlap ?? 0;
          if (
            first &&
            (decision.action === "review" ? !second : first.overlap > (second?.overlap ?? 0))
          ) {
            placedPageId = first.id;
            decision = { ...decision, action: "place", pageId: first.id };
            reason = "entity";
          }
        } else if (placedPageId !== null) {
          const chosen = candidates.rows.find((row) => row.id === placedPageId);
          entityOverlap = normalizeEntities(chosen?.entities ?? []).filter((entity) =>
            entities.includes(entity),
          ).length;
        }
        let pageId = placedPageId;
        if (decision.action === "review") {
          await client.query(
            `INSERT INTO routing_reviews
             (tenant_id, brain_id, ingest_source_id, fact, candidate_page_ids, best_gap)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              ctx.job.tenantId,
              ctx.job.brainId,
              sourceId,
              JSON.stringify(fact),
              decision.candidateIds,
              decision.gap,
            ],
          );
        } else if (decision.action === "new") {
          const title =
            fact.entities.find((entity) => entity.trim())?.trim() ??
            fact.claim.trim().slice(0, 120);
          const created = await createPage(
            client,
            ctx,
            subjectId,
            sourceId,
            [fact],
            title,
            entities.length > 0 ? "entity" : "topic",
            entities,
            stored.ordinal,
          );
          pageId = created.id;
        }
        await client.query(
          `UPDATE extracted_facts SET route_action = $3, page_id = $4
           WHERE tenant_id = $1 AND id = $2`,
          [ctx.job.tenantId, stored.id, decision.action, pageId],
        );
        return {
          sourceId,
          factClaim: fact.claim,
          action: decision.action,
          reason,
          entityOverlap,
          best: decision.best,
          second: decision.second,
          gap: decision.gap,
          candidateCount: candidates.rows.length,
          candidateIds: candidates.rows.map((row) => row.id),
          ...(decision.action === "place" && pageId ? { chosenPageId: pageId } : {}),
        };
      }
    });
    routing.push(event);
  }
  facts = await loadFacts(ctx, sourceId);
  const chunks = await loadChunks(ctx, sourceId);
  const groups = new Map<string, StoredFact[]>();
  for (const fact of facts) {
    if (fact.routeAction !== "place" || !fact.pageId) continue;
    const group = groups.get(fact.pageId) ?? [];
    group.push(fact);
    groups.set(fact.pageId, group);
  }
  for (const [pageId, group] of [...groups].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const pageFacts = group.map((item) => item.fact);
    const prepared = await db(ctx, async (client) => {
      const found = await client.query<PageRow>(
        `SELECT id, title, summary, body, version, content_hash, user_edited_at, last_compiled_at, entities
         FROM pages WHERE tenant_id = $1 AND brain_id = $2 AND id = $3
         AND deletion_state = 'active' AND status IN ('active', 'contested') FOR UPDATE`,
        [ctx.job.tenantId, ctx.job.brainId, pageId],
      );
      const existing = found.rows[0];
      if (!existing) throw new JobError("transient", "Routing page changed");
      const userEdited = existing.user_edited_at !== null;
      const estimatedSize =
        existing.body.length +
        pageFacts.reduce((total, fact) => total + fact.claim.length + 200, 0);
      if (!userEdited && estimatedSize > PAGE_BODY_MAX_CHARS) {
        const frequencies = new Map<string, number>();
        for (const fact of pageFacts) {
          for (const entity of new Set(
            fact.entities.map((item) => item.trim().toLowerCase()).filter(Boolean),
          )) {
            if (entity !== existing.title.trim().toLowerCase()) {
              frequencies.set(entity, (frequencies.get(entity) ?? 0) + 1);
            }
          }
        }
        const secondary = [...frequencies].sort(
          ([left, a], [right, b]) => b - a || (left < right ? -1 : left > right ? 1 : 0),
        )[0]?.[0];
        const title = secondary ?? `${existing.title} — ${pageFacts[0]?.claim.slice(0, 60)}`;
        const sibling = await createPage(
          client,
          ctx,
          subjectId,
          sourceId,
          pageFacts,
          title,
          secondary ? "entity" : "topic",
          normalizeEntities(pageFacts.flatMap((fact) => fact.entities)),
          pageId,
          existing,
        );
        await client.query(
          `UPDATE extracted_facts SET route_action = 'split', page_id = $3
           WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [ctx.job.tenantId, group.map((fact) => fact.id), sibling.id],
        );
        return { kind: "split" as const, siblingId: sibling.id };
      }
      return { kind: "patch" as const, existing, userEdited };
    });
    if (prepared.kind === "split") {
      for (const event of routing) {
        if (event.action === "place" && event.chosenPageId === pageId) {
          event.reason = "split";
          event.chosenPageId = prepared.siblingId;
        }
      }
      continue;
    }
    await db(ctx, (client) => assertBudget(client, ctx.job.tenantId));
    const response = await chatProvider.chat({
      model: chatModel,
      temperature: 0,
      responseFormat: "json",
      messages: buildPatchMessages(prepared.existing, pageFacts, {
        userEdited: prepared.userEdited,
        promptVersion: promptVersion("patch"),
      }),
    });
    await ledger(ctx, response);
    const parsed = parsePatchResult(response.text);
    for (const { evidence } of parsed.contradictions) {
      const text = chunks.find((chunk) => chunk.chunkUuid === evidence.chunkUuid)?.text;
      if (
        text === undefined ||
        evidence.charEnd <= evidence.charStart ||
        evidence.charEnd > text.length ||
        text.slice(evidence.charStart, evidence.charEnd) !== evidence.quote
      ) {
        throw new CompileError();
      }
    }
    const patch = applyPatch(prepared.existing, parsed, {
      userEdited: prepared.userEdited,
      facts: pageFacts,
    });
    await db(ctx, async (client) => {
      const found = await client.query<PageRow>(
        `SELECT id, title, summary, body, version, content_hash, user_edited_at, last_compiled_at, entities
         FROM pages WHERE tenant_id = $1 AND brain_id = $2 AND id = $3
         AND deletion_state = 'active' AND status IN ('active', 'contested') FOR UPDATE`,
        [ctx.job.tenantId, ctx.job.brainId, pageId],
      );
      const existing = found.rows[0];
      if (!existing || existing.version !== prepared.existing.version) {
        throw new JobError("transient", "Routing page changed");
      }
      const contradictions = patch.contradictions;
      const changed = patch.changed || contradictions.length > 0;
      const page = {
        ...existing,
        title: patch.title,
        summary: patch.summary,
        body: patch.body,
        version: existing.version + (changed ? 1 : 0),
        entities: normalizeEntities([
          ...existing.entities,
          ...pageFacts.flatMap((fact) => normalizeEntities(fact.entities)),
        ]),
      };
      page.content_hash = contentHash(`${page.title}\n${page.summary}\n${page.body}`);
      if (changed) {
        await client.query(
          `UPDATE pages SET title = $4, summary = $5, body = $6, version = $7, content_hash = $8,
           status = CASE WHEN $9 THEN 'contested'::page_status ELSE status END,
           last_compiled_at = CASE WHEN $10 THEN last_compiled_at ELSE now() END,
           entities = $11
           WHERE tenant_id = $1 AND brain_id = $2 AND id = $3`,
          [
            ctx.job.tenantId,
            ctx.job.brainId,
            page.id,
            page.title,
            page.summary,
            page.body,
            page.version,
            page.content_hash,
            contradictions.length > 0,
            prepared.userEdited,
            page.entities,
          ],
        );
      } else {
        await client.query(
          `UPDATE pages SET entities = $4 WHERE tenant_id = $1 AND brain_id = $2 AND id = $3`,
          [ctx.job.tenantId, ctx.job.brainId, page.id, page.entities],
        );
      }
      await recordPage(
        client,
        ctx,
        subjectId,
        sourceId,
        page,
        pageFacts,
        existing.version,
        contradictions,
        changed,
      );
      await client.query(
        `UPDATE extracted_facts SET route_action = 'applied'
         WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
        [ctx.job.tenantId, group.map((fact) => fact.id)],
      );
    });
  }
  await setStage(ctx, sourceId, "patched");
  for (const event of routing) ctx.onRouting?.(event);
  return "continue";
}

async function embedStage(ctx: JobContext, sourceId: string): Promise<"stop" | "continue"> {
  const loaded = await loadSource(ctx, sourceId);
  if (loaded.outcome === "stop") return "stop";
  if (loaded.stage === "pending" || loaded.stage === "extracted") {
    throw new JobError("transient", "Patch is incomplete");
  }
  const { embeddingModel } = compilerOf(ctx);
  const pages = await db(ctx, (client) =>
    client.query<PageRow>(
      `SELECT p.id, p.title, p.summary, p.body, p.version, p.content_hash,
         p.user_edited_at, p.last_compiled_at, p.entities
       FROM pages p
       JOIN page_sources s ON s.tenant_id = p.tenant_id AND s.page_id = p.id
       WHERE s.tenant_id = $1 AND s.ingest_source_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM page_embeddings e
           WHERE e.tenant_id = p.tenant_id AND e.page_id = p.id
             AND e.model = $3 AND e.content_hash = p.content_hash
         )
       ORDER BY p.id`,
      [ctx.job.tenantId, sourceId, embeddingModel],
    ),
  );
  for (const page of pages.rows) {
    const result = await embedTexts(ctx, [`${page.title}\n${page.summary}\n${page.body}`]);
    const vector = result.vectors[0];
    if (!vector) throw new JobError("permanent", "Missing page embedding");
    await db(ctx, async (client) => {
      await client.query(
        `INSERT INTO page_embeddings (tenant_id, page_id, model, dimensions, embedding, content_hash)
         VALUES ($1, $2, $3, $4, $5::vector, $6)
         ON CONFLICT (page_id, model) DO UPDATE SET embedding = EXCLUDED.embedding,
         dimensions = EXCLUDED.dimensions, content_hash = EXCLUDED.content_hash
         WHERE page_embeddings.tenant_id = $1 AND page_embeddings.content_hash IS DISTINCT FROM EXCLUDED.content_hash`,
        [
          ctx.job.tenantId,
          page.id,
          embeddingModel,
          result.dimensions,
          JSON.stringify(vector),
          page.content_hash,
        ],
      );
      await client.query("UPDATE pages SET embedding_model = $3 WHERE tenant_id = $1 AND id = $2", [
        ctx.job.tenantId,
        page.id,
        embeddingModel,
      ]);
    });
  }
  await db(ctx, async (client) => {
    const affected = await client.query<{ page_id: string }>(
      `SELECT DISTINCT page_id FROM page_sources
       WHERE tenant_id = $1 AND ingest_source_id = $2 ORDER BY page_id`,
      [ctx.job.tenantId, sourceId],
    );
    const claims = await client.query<{ claim: string }>(
      `SELECT fact->>'claim' AS claim FROM extracted_facts
       WHERE tenant_id = $1 AND brain_id = $2 AND source_id = $3
       ORDER BY ordinal, id`,
      [ctx.job.tenantId, ctx.job.brainId, sourceId],
    );
    const pageIds = affected.rows.map((row) => row.page_id);
    await client.query(
      `UPDATE ingest_sources SET status = 'completed', compiled_at = now(), affected_page_ids = $4,
         metadata = metadata || $5::jsonb, last_error = NULL, summary = $6
       WHERE tenant_id = $1 AND brain_id = $2 AND id = $3`,
      [
        ctx.job.tenantId,
        ctx.job.brainId,
        sourceId,
        pageIds,
        JSON.stringify({
          compileStage: "completed",
          compilerPrompts: { extract: promptVersion("extract"), patch: promptVersion("patch") },
        }),
        claims.rows
          .map((row) => row.claim)
          .join("\n")
          .slice(0, 4_000),
      ],
    );
    if (pageIds.length > 0) {
      await client.query(
        `INSERT INTO jobs (tenant_id, brain_id, type, payload, idempotency_key)
         VALUES ($1, $2, 'connections.discover', $3, $4)
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
        [
          ctx.job.tenantId,
          ctx.job.brainId,
          JSON.stringify({ brainId: ctx.job.brainId, pageIds }),
          `connections:${sourceId}`,
        ],
      );
    }
    await enqueueScoreSnapshot(client, ctx.job.tenantId, ctx.job.brainId);
  });
  return "continue";
}

async function guarded(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    rethrow(error);
  }
}

async function serialize(
  ctx: JobContext,
  sourceId: string,
  work: () => Promise<void>,
): Promise<void> {
  await db(ctx, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [sourceId]);
    await work();
  });
}

export async function extractCapture(ctx: JobContext): Promise<void> {
  await guarded(async () => {
    const sourceId = payloadOf(ctx.job);
    await serialize(ctx, sourceId, async () => {
      if ((await extractStage(ctx, sourceId)) === "continue") {
        await enqueue(ctx, sourceId, "capture.patch", `patch:${sourceId}`);
      }
    });
  });
}

export async function patchCapture(ctx: JobContext): Promise<void> {
  await guarded(async () => {
    const sourceId = payloadOf(ctx.job);
    await serialize(ctx, sourceId, async () => {
      if ((await patchStage(ctx, sourceId)) === "continue") {
        await enqueue(ctx, sourceId, "capture.embed", `embed:${sourceId}`);
      }
    });
  });
}

export async function embedCapture(ctx: JobContext): Promise<void> {
  await guarded(async () => {
    const sourceId = payloadOf(ctx.job);
    await serialize(ctx, sourceId, () => embedStage(ctx, sourceId).then(() => undefined));
  });
}

export async function compileCapture(ctx: JobContext): Promise<void> {
  if (ctx.job.type === "review.apply") {
    await applyReview(ctx);
    return;
  }
  await guarded(async () => {
    const sourceId = payloadOf(ctx.job);
    await serialize(ctx, sourceId, async () => {
      if ((await extractStage(ctx, sourceId)) === "stop") return;
      if ((await patchStage(ctx, sourceId)) === "stop") return;
      await embedStage(ctx, sourceId);
    });
  });
}
