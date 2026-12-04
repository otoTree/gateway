import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

describe("historical media route migration", () => {
  it("preserves the original adapter and project when later channel configuration changes", async () => {
    const db = new PGlite();
    try {
      const journal = JSON.parse(readFileSync(resolve("drizzle/meta/_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string }> };
      for (const entry of journal.entries.filter((e) => e.idx < 19)) for (const statement of readFileSync(resolve(`drizzle/${entry.tag}.sql`), "utf8").split("--> statement-breakpoint").filter((s) => s.trim())) await db.exec(statement);
      await db.exec(`
        INSERT INTO accounts(id,name,type,status,billing_mode) VALUES ('customer','Customer','customer','active','prepaid');
        INSERT INTO providers(id,name,slug,base_url,auth_mode,secret_ref,config) VALUES ('channel','Channel','official','https://ark.example/api/v3','bearer','secret-value','{"upstreamAccountKey":"original-account","projectName":"original-project"}');
        INSERT INTO gateway_models(id,model_key,display_name,capability) VALUES ('model','public-video','Video','video');
        INSERT INTO model_adapters(id,gateway_model_id,provider_id,adapter_key,model_key,display_name,capability,endpoint,poll) VALUES ('adapter','model','channel','route','original-model','Video','video','/create','{"endpoint":"/original/{taskId}"}');
        INSERT INTO generation_tasks(id,account_id,request_id,task_type,provider,model,model_adapter_key,status,provider_task_id,billing_status,estimated_credits,pricing_rule_snapshot) VALUES ('task','customer','request','video','official','public-video','route','processing','accepted','reserved',10,'{"unitCredits":2}');
      `);
      await db.exec(readFileSync(resolve("drizzle/0019_historical_route_snapshots.sql"), "utf8"));
      await db.exec(`UPDATE model_adapters SET model_key='changed',poll='{"endpoint":"/changed"}';`);
      const result = await db.query<{ route_snapshot: Record<string, unknown> }>("SELECT route_snapshot FROM generation_tasks WHERE id='task'");
      const snapshot = result.rows[0]!.route_snapshot;
      expect(snapshot).toMatchObject({ providerId: "channel", upstreamAccountKey: "original-account", projectName: "original-project", adapter: { adapterKey: "route", modelKey: "original-model", poll: { endpoint: "/original/{taskId}" } }, pricingRule: { unitCredits: 2 } });
      expect(JSON.stringify(snapshot)).not.toContain("secret-value");
    } finally { await db.close(); }
  });
});
