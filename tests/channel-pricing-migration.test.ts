import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

describe("channel model pricing migration", () => {
  it("copies inherited prices, preserves overrides and historical snapshots, and moves reserves out of channel configuration", async () => {
    const db = new PGlite();
    try {
      const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as { entries: Array<{ idx: number; tag: string }> };
      for (const entry of journal.entries.filter((item) => item.idx < 20)) for (const sql of readFileSync(`drizzle/${entry.tag}.sql`, "utf8").split("--> statement-breakpoint").filter((value) => value.trim())) await db.exec(sql);
      await db.exec(`
        INSERT INTO providers(id,name,slug,base_url,auth_mode,secret_ref) VALUES ('provider','Provider','provider','https://example.com','none','');
        INSERT INTO gateway_models(id,model_key,display_name,capability) VALUES ('model','public-video','Video','video');
        INSERT INTO model_adapters(id,gateway_model_id,provider_id,adapter_key,model_key,display_name,capability,endpoint,parameter_schema) VALUES
          ('a','model','provider','main','upstream-a','Video','video','/create','{"reserveCreditsPerSecond":0.8}'),
          ('b','model','provider','backup','upstream-b','Video','video','/create','{"reserveCreditsPerSecond":2}');
        INSERT INTO pricing_rules(id,model,capability,pricing_mode,billing_unit,output_credits_per_million_tokens,metadata) VALUES ('legacy','public-video','video','token','second',70,'{"videoTokenPricing":{"480p":{"withoutVideoInput":70,"withVideoInput":42}}}');
        INSERT INTO pricing_rules(id,model,model_adapter_key,capability,pricing_mode,billing_unit,unit_credits) VALUES ('custom','public-video','backup','video','unit','second',3);
        INSERT INTO accounts(id,name,type,status,billing_mode) VALUES ('account','Account','customer','active','prepaid');
        INSERT INTO generation_tasks(id,account_id,request_id,task_type,provider,model,model_adapter_key,status,billing_status,pricing_rule_id,pricing_rule_snapshot) VALUES ('task','account','request','video','provider','public-video','main','processing','reserved','legacy','{"pricingMode":"token","outputCreditsPerMillionTokens":70}');
      `);
      const migration = readFileSync("drizzle/0020_channel_model_pricing.sql", "utf8");
      for (const sql of migration.split("--> statement-breakpoint").filter((value) => value.trim())) await db.exec(sql);
      const prices = (await db.query<{ id: string; model_adapter_key: string | null; status: string; unit_credits: string; metadata: Record<string, unknown> }>("SELECT * FROM pricing_rules")).rows;
      expect(prices.filter((rule) => rule.status === "active")).toHaveLength(2);
      expect(prices.find((rule) => rule.model_adapter_key === "main")).toMatchObject({ metadata: { videoReserveCreditsPerSecond: 0.8, videoTokenPricing: { "480p": { withoutVideoInput: 70, withVideoInput: 42 } } } });
      expect(prices.find((rule) => rule.id === "custom")).toMatchObject({ unit_credits: "3.000000000", metadata: { videoReserveCreditsPerSecond: 2 } });
      expect(prices.find((rule) => rule.id === "legacy")?.status).toBe("disabled");
      expect((await db.query<{ parameter_schema: object }>("SELECT parameter_schema FROM model_adapters")).rows.every((row) => !("reserveCreditsPerSecond" in row.parameter_schema))).toBe(true);
      expect((await db.query("SELECT pricing_rule_id,pricing_rule_snapshot FROM generation_tasks WHERE id='task'")).rows[0]).toEqual({ pricing_rule_id: "legacy", pricing_rule_snapshot: { pricingMode: "token", outputCreditsPerMillionTokens: 70 } });
    } finally { await db.close(); }
  });
});
