
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import pg from "pg";

const LOCAL_ROOT = process.env.RAFT_ROOT || "/app";
const RAW_BASE = "https://raw.githubusercontent.com/cdh66666/cdh-raft/main/";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchText(relPath: string): Promise<string> {
  const localPath = `${LOCAL_ROOT}/${relPath}`;
  if (existsSync(localPath)) return readFileSync(localPath, "utf8");
  const res = await fetch(RAW_BASE + relPath);
  if (!res.ok) throw new Error(`Failed to fetch ${relPath}: HTTP ${res.status}`);
  return res.text();
}

async function waitConnect(url: string, label: string, timeoutMs = 60_000): Promise<pg.Client> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
    try {
      await client.connect();
      await client.query("SELECT 1");
      return client;
    } catch (e) {
      lastErr = e;
      await client.end().catch(() => {});
      await sleep(2000);
    }
  }
  throw new Error(`Timed out waiting for ${label}: ${String(lastErr)}`);
}

async function main() {
  const rwUrl = process.env.RISINGWAVE_DATABASE_URL!;
  const risingwave = await waitConnect(rwUrl, "RisingWave");
  try {
    const existingRes = await risingwave.query<{ name: string }>("SELECT name FROM rw_catalog.rw_relations");
    const existing = new Set(existingRes.rows.map((r) => r.name));
    console.log(`[rw-fast] Existing RisingWave relations: ${existing.size}`);

    if (existing.has("rw_conversation_unread_v4") && existing.has("rw_agent_inbox_v7") && existing.has("rw_inbox_serving_v9")) {
      console.log("[rw-fast] All core serving relations already present.");
      return;
    }

    mkdirSync("/tmp/rw-boot", { recursive: true });
    const manifestCode = await fetchText("scripts/dev/raftdev-risingwave-bootstrap.ts");
    writeFileSync("/tmp/rw-boot/manifest.ts", manifestCode, "utf8");
    const mod = await import("/tmp/rw-boot/manifest.ts");
    const { RISINGWAVE_BOOTSTRAP_ARTIFACTS, buildRisingWaveBootstrapStatements, createdRelationName } = mod;

    const artifacts: Record<string, string> = {};
    for (const a of RISINGWAVE_BOOTSTRAP_ARTIFACTS) {
      artifacts[a.file] = await fetchText(a.file);
    }

    await risingwave.query("ALTER SYSTEM SET barrier_interval_ms = 50").catch(() => {});
    const statements: string[] = buildRisingWaveBootstrapStatements(artifacts);
    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i];
      const name = createdRelationName(stmt);
      // Skip 081 shadow/parallel comparison views (not read by server)
      if (name && (name.includes("_jcm_") || name.startsWith("rw_joint_entry") || name.startsWith("rw_joint_human") || name.startsWith("rw_human_channel") || name.startsWith("rw_joint_channel_members_v1") || name.startsWith("rw_joint_channel_admissions_v1") || name.startsWith("rw_joint_membership_"))) {
        continue;
      }
      if (name && existing.has(name)) {
        continue;
      }
      try {
        await risingwave.query(stmt);
        if (name) {
          existing.add(name);
          console.log(`[rw-fast] created ${name}`);
        }
      } catch (e: any) {
        if (String(e?.message || e).includes("exists")) continue;
        console.warn(`[rw-fast] warn on ${name || i}: ${e?.message || e}`);
      }
    }
    await risingwave.query("ALTER SYSTEM SET barrier_interval_ms = 1000").catch(() => {});
    console.log("[rw-fast] Done!");
  } finally {
    await risingwave.end().catch(() => {});
  }
}

main().then(() => process.exit(0), (err) => {
  console.error("[rw-fast] FAILED:", err);
  process.exit(1);
});
