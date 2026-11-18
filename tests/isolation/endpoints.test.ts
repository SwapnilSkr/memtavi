import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp } from "@memtavi/api/app";
import { newId } from "@memtavi/shared/ids";
import { createFakeStore } from "@memtavi/storage/fake";
import { Pool } from "pg";
import { bootstrap } from "../../apps/api/src/bin/bootstrap";

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;

describe.skipIf(!ownerUrl || !appUrl)("endpoint isolation", () => {
  const owner = new Pool({ connectionString: ownerUrl });
  const slugA = `iso-${crypto.randomUUID()}`;
  const slugB = `iso-${crypto.randomUUID()}`;
  const subjectA = crypto.randomUUID();
  const subjectB = crypto.randomUUID();
  const subjectForeign = crypto.randomUUID();
  const previousAppUrl = process.env.APP_DATABASE_URL;
  let db: typeof import("@memtavi/db/client");
  let app: ReturnType<typeof createApp>;
  let keyA = "";
  let tenantA = "";
  let tenantB = "";
  let brainA = "";
  let brainB = "";
  let pageB = "";
  let sourceB = "";
  let changeB = "";
  let connectionB = "";
  let webhookB = "";
  let keyB = "";
  let fixturesAuthorized = false;

  function call(
    path: string,
    options: { method?: string; subject?: string; body?: unknown; key?: string } = {},
  ) {
    const headers = new Headers();
    headers.set("x-api-key", options.key ?? keyA);
    headers.set("x-subject-id", options.subject ?? subjectA);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    return app.handle(
      new Request(`http://localhost${path}`, {
        method: options.method ?? "GET",
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      }),
    );
  }

  beforeAll(async () => {
    const database = await owner.query<{ name: string }>("SELECT current_database() AS name");
    if (!/^memtavi_test(?:_[a-z0-9_]+)?$/.test(database.rows[0]?.name ?? "")) {
      throw new Error("Isolation fixtures require a disposable memtavi_test database");
    }
    process.env.APP_DATABASE_URL = appUrl;
    db = await import("@memtavi/db/client");
    app = createApp({
      ownerPool: owner,
      withTenant: db.withTenant,
      store: createFakeStore(),
      rateLimitPerMinute: 10_000,
    });
    keyA = await bootstrap(owner, "Isolation A", slugA);
    await bootstrap(owner, "Isolation B", slugB);
    fixturesAuthorized = true;
    const tenants = await owner.query<{ id: string; slug: string }>(
      "SELECT id, slug FROM tenants WHERE slug = ANY($1::text[])",
      [[slugA, slugB]],
    );
    tenantA = tenants.rows.find((row) => row.slug === slugA)?.id ?? "";
    tenantB = tenants.rows.find((row) => row.slug === slugB)?.id ?? "";
    const keys = await owner.query<{ id: string; tenant_id: string }>(
      "SELECT id, tenant_id FROM api_keys WHERE tenant_id = ANY($1::uuid[])",
      [[tenantA, tenantB]],
    );
    keyB = keys.rows.find((row) => row.tenant_id === tenantB)?.id ?? "";
    const createdA = await call("/v1/brains", {
      method: "POST",
      body: { name: "Own", slug: `own-${crypto.randomUUID()}` },
    });
    expect(createdA.status).toBe(201);
    brainA = ((await createdA.json()) as { id: string }).id;
    brainB = newId("brain");
    const leftPage = newId("page");
    const rightPage = newId("page");
    const [pageAId, pageBId] = [leftPage, rightPage].sort();
    pageB = pageAId ?? leftPage;
    sourceB = newId("source");
    changeB = newId("change");
    connectionB = newId("connection");
    webhookB = crypto.randomUUID();
    await owner.query("INSERT INTO subject_links (tenant_id, subject_id) VALUES ($1, $2)", [
      tenantB,
      subjectB,
    ]);
    await owner.query(
      "INSERT INTO brains (id, tenant_id, subject_id, name, slug) VALUES ($1, $2, $3, 'Foreign', 'foreign-brain')",
      [brainB, tenantB, subjectB],
    );
    for (const id of [pageAId, pageBId]) {
      await owner.query(
        `INSERT INTO pages (id, tenant_id, subject_id, brain_id, slug, title, summary, body, content_hash)
         VALUES ($1, $2, $3, $4, $5, 'Foreign Only Title', '', '', $5)`,
        [id, tenantB, subjectB, brainB, id === pageB ? "foreign-page" : "foreign-other"],
      );
    }
    await owner.query(
      `INSERT INTO ingest_sources (id, tenant_id, subject_id, brain_id, kind, content, content_hash)
       VALUES ($1, $2, $3, $4, 'note', 'Foreign body', 'foreign-hash')`,
      [sourceB, tenantB, subjectB, brainB],
    );
    await owner.query(
      `INSERT INTO change_events (id, tenant_id, brain_id, page_id, action, change_summary, to_version)
       VALUES ($1, $2, $3, $4, 'created', 'Foreign change', 1)`,
      [changeB, tenantB, brainB, pageB],
    );
    await owner.query(
      `INSERT INTO connections (id, tenant_id, brain_id, page_a_id, page_b_id, similarity, strength, reasoning)
       VALUES ($1, $2, $3, $4, $5, 0.5, 'weak', 'Foreign link')`,
      [connectionB, tenantB, brainB, pageAId, pageBId],
    );
    await owner.query(
      `INSERT INTO webhooks (id, tenant_id, subject_id, url, events, secret_enc)
       VALUES ($1, $2, $3, 'https://example.invalid/hook', '{created}', 'fixture')`,
      [webhookB, tenantB, subjectB],
    );
  });

  afterAll(async () => {
    try {
      if (fixturesAuthorized) {
        const actors = await owner.query<{ created_by: string }>(
          "SELECT created_by FROM api_keys WHERE tenant_id = ANY($1::uuid[])",
          [[tenantA, tenantB]],
        );
        await owner.query("DELETE FROM tenants WHERE id = ANY($1::uuid[])", [[tenantA, tenantB]]);
        await owner.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
          actors.rows.map((row) => row.created_by),
        ]);
      }
    } finally {
      await owner.end();
      if (db) await db.pool.end();
      if (previousAppUrl === undefined) delete process.env.APP_DATABASE_URL;
      else process.env.APP_DATABASE_URL = previousAppUrl;
    }
  });

  test("the caller can read its own brain", async () => {
    const response = await call(`/v1/brains/${brainA}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { id: string }).id).toBe(brainA);
  });

  const foreignBrain: {
    method: string;
    path: (id: string) => string;
    body?: unknown;
  }[] = [
    { method: "GET", path: (id) => `/v1/brains/${id}` },
    { method: "GET", path: (id) => `/v1/brains/${id}/pages` },
    { method: "GET", path: (id) => `/v1/brains/${id}/pages/foreign-page` },
    {
      method: "PATCH",
      path: (id) => `/v1/brains/${id}/pages/foreign-page`,
      body: { title: "should not land" },
    },
    { method: "DELETE", path: (id) => `/v1/brains/${id}/pages/foreign-page?permanent=true` },
    { method: "GET", path: (id) => `/v1/brains/${id}/index` },
    { method: "GET", path: (id) => `/v1/brains/${id}/search?q=foreign` },
    { method: "GET", path: (id) => `/v1/brains/${id}/graph` },
    { method: "GET", path: (id) => `/v1/brains/${id}/connections` },
    {
      method: "PATCH",
      path: (id) => `/v1/brains/${id}/connections/${connectionB}`,
      body: { acked: true },
    },
    { method: "GET", path: (id) => `/v1/brains/${id}/changes` },
    {
      method: "PATCH",
      path: (id) => `/v1/brains/${id}/changes/${changeB}`,
      body: { acked: true },
    },
    { method: "GET", path: (id) => `/v1/brains/${id}/score` },
    { method: "GET", path: (id) => `/v1/brains/${id}/profile` },
    { method: "PATCH", path: (id) => `/v1/brains/${id}/profile`, body: { whoTheyAre: "no" } },
    { method: "GET", path: (id) => `/v1/brains/${id}/export` },
    {
      method: "POST",
      path: (id) => `/v1/brains/${id}/captures`,
      body: { kind: "note", content: "should not land" },
    },
    { method: "GET", path: (id) => `/v1/brains/${id}/sources` },
    { method: "GET", path: (id) => `/v1/brains/${id}/sources/${sourceB}` },
    { method: "GET", path: (id) => `/v1/brains/${id}/sources/${sourceB}/content` },
    { method: "DELETE", path: (id) => `/v1/brains/${id}/sources/${sourceB}` },
  ];

  test.each(foreignBrain)(
    "$method $path is 404 for another tenant's brain",
    async ({ method, path, body }) => {
      const response = await call(path(brainB), {
        method,
        ...(body === undefined ? {} : { body }),
      });
      expect(response.status).toBe(404);
      expect(JSON.stringify(await response.json())).not.toContain("Foreign Only Title");
    },
  );

  test("foreign page, source, change, connection, webhook and key ids are 404", async () => {
    const cases: [string, string, unknown?][] = [
      ["GET", `/v1/brains/${brainA}/pages/foreign-page`],
      ["GET", `/v1/brains/${brainA}/sources/${sourceB}`],
      ["GET", `/v1/brains/${brainA}/sources/${sourceB}/content`],
      ["DELETE", `/v1/brains/${brainA}/sources/${sourceB}`],
      ["PATCH", `/v1/brains/${brainA}/changes/${changeB}`, { acked: true }],
      ["PATCH", `/v1/brains/${brainA}/connections/${connectionB}`, { acked: true }],
      ["DELETE", `/v1/webhooks/${webhookB}`],
      ["DELETE", `/v1/api-keys/${keyB}`],
    ];
    for (const [method, path, body] of cases) {
      const response = await call(path, { method, ...(body === undefined ? {} : { body }) });
      expect(response.status).toBe(404);
      if (response.status !== 204) {
        expect(JSON.stringify(await response.json())).not.toContain("Foreign Only Title");
      }
    }
  });

  test("a foreign subject cannot read or write the caller's brain", async () => {
    const paths = [
      ["GET", `/v1/brains/${brainA}`],
      ["GET", `/v1/brains/${brainA}/pages`],
      ["GET", `/v1/brains/${brainA}/index`],
      ["GET", `/v1/brains/${brainA}/search?q=own`],
      ["GET", `/v1/brains/${brainA}/graph`],
      ["GET", `/v1/brains/${brainA}/connections`],
      ["GET", `/v1/brains/${brainA}/changes`],
      ["GET", `/v1/brains/${brainA}/score`],
      ["GET", `/v1/brains/${brainA}/profile`],
      ["GET", `/v1/brains/${brainA}/export`],
      ["GET", `/v1/brains/${brainA}/sources`],
      ["POST", `/v1/brains/${brainA}/captures`],
      ["PATCH", `/v1/brains/${brainA}/profile`],
    ] as const;
    for (const [method, path] of paths) {
      const body =
        method === "POST"
          ? { kind: "note", content: "other subject" }
          : method === "PATCH"
            ? { whoTheyAre: "other" }
            : undefined;
      const response = await call(path, {
        method,
        subject: subjectForeign,
        ...(body === undefined ? {} : { body }),
      });
      expect(response.status).toBe(404);
    }
  });

  test("foreign rows are unchanged after the denied requests", async () => {
    const page = await owner.query("SELECT title FROM pages WHERE id = $1", [pageB]);
    expect(page.rows[0]?.title).toBe("Foreign Only Title");
    const source = await owner.query("SELECT deleted_at FROM ingest_sources WHERE id = $1", [
      sourceB,
    ]);
    expect(source.rows[0]?.deleted_at).toBeNull();
    const change = await owner.query("SELECT acked_at FROM change_events WHERE id = $1", [changeB]);
    expect(change.rows[0]?.acked_at).toBeNull();
    const connection = await owner.query("SELECT acked_at FROM connections WHERE id = $1", [
      connectionB,
    ]);
    expect(connection.rows[0]?.acked_at).toBeNull();
    const webhook = await owner.query("SELECT id FROM webhooks WHERE id = $1", [webhookB]);
    expect(webhook.rowCount).toBe(1);
    const key = await owner.query("SELECT revoked_at FROM api_keys WHERE id = $1", [keyB]);
    expect(key.rows[0]?.revoked_at).toBeNull();
    const leaked = await owner.query(
      "SELECT count(*)::int AS total FROM ingest_sources WHERE tenant_id = $1 AND content = 'should not land'",
      [tenantB],
    );
    expect(leaked.rows[0]?.total).toBe(0);
  });
});
