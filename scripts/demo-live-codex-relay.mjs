import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const [dataDir, workspacePath, runId, codexBinPath] = process.argv.slice(2);
if (!dataDir || !workspacePath || !runId || !path.isAbsolute(dataDir) || !path.isAbsolute(workspacePath) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(runId)) {
  throw new Error("Usage: node --experimental-strip-types demo-live-codex-relay.mjs <absolute dataDir> <absolute workspacePath> <runId>");
}

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const load = (relative) => import(pathToFileURL(path.join(repoRoot, relative)).href);
const [
  { CodexAdapter },
  { CodexProcessRunner },
  { CodexHandshakeCoordinator },
  { RelayDatabase },
  { RunStore },
  { RunController }
] = await Promise.all([
  load("packages/adapters/codex/src/codex-adapter.ts"),
  load("packages/adapters/codex/src/runner.ts"),
  load("packages/adapters/codex/src/handshake.ts"),
  load("packages/controller/src/run/db.ts"),
  load("packages/controller/src/run/store.ts"),
  load("packages/controller/src/run/engine.ts")
]);

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(workspacePath, { recursive: true });

const db = new RelayDatabase({ dbPath: path.join(dataDir, "relay.db") });
const store = new RunStore(db);
const runner = new CodexProcessRunner({
  binPath: codexBinPath,
  cwd: workspacePath,
  onStderr: (line) => console.error("[codex app-server stderr]", line)
});
const sendRequest = runner.sendRequest.bind(runner);
const demoInstructions = [
  "This is a text-only Relay display run. Do not invoke shell, filesystem, or other environment tools.",
  "For the read-only preparation ACK, copy the hash values from the supplied manifest into the ACK fields.",
  "Do not claim to have independently reread workspace files. The controller will validate the ACK values, session, model, state transition, and lease CAS."
].join("\n");

runner.sendRequest = async (method, params, timeoutMs) => {
  let nextParams = params || {};
  if (method === "thread/start") {
    nextParams = {
      ...nextParams,
      sandbox: "read-only",
      ephemeral: true,
      environments: [],
      developerInstructions: demoInstructions
    };
  } else if (method === "turn/start") {
    nextParams = { ...nextParams, environments: [] };
  }
  const result = await sendRequest(method, nextParams, timeoutMs);
  if (method === 'thread/start') {
    console.log('[codex effective model]', JSON.stringify({ model: result.model, effort: result.reasoningEffort }));
    if (result.model !== 'gpt-6-luna' || result.reasoningEffort !== 'low') {
      throw new Error('Model/effort mismatch; refusing to start inference');
    }
  }
  return result;
};

const adapter = new CodexAdapter({ runner });
const controller = new RunController({
  store,
  dataDir,
  adapter,
  adapterName: "codex",
  createCoordinator: (deps) =>
    new CodexHandshakeCoordinator(deps.stateMachine, deps.leaseManager, deps.workspaceKey),
  quiescenceTimeoutMs: 300000,
  settleTimeoutMs: 5000
});

let cursor = 0;
let timer;
let exitCode = 1;
const showEvents = () => {
  for (const event of store.listEvents(runId, cursor)) {
    cursor = event.eventId;
    console.log(
      "[agent-relay event]",
      event.type,
      JSON.stringify(Object.assign({ sessionId: event.sessionId }, event.payload || {}))
    );
  }
};

try {
  controller.startRun({
    runId,
    goal: "Codex CLI 两阶段文本 Relay 演示",
    workspacePath,
    model: { provider: "openai", model: "gpt-6-luna", effort: "low" },
    initialUserMessage: "纯文本演示，不调用工具、不读写文件。完成阶段一后交接到新 Codex 线程；阶段二确认继承的标记。",
    tasks: [
      {
        taskId: "demo-epoch-1",
        requirementId: "codex-relay-demo",
        title: "阶段一：生成 BLUE 标记",
        description: "只返回 UNIT_RESULT；evidenceHash 使用 demo-epoch-1；summary 必须是 RELAY_DEMO_TOKEN=BLUE。不要调用工具。"
      },
      {
        taskId: "demo-epoch-2",
        requirementId: "codex-relay-demo",
        title: "阶段二：确认交接标记",
        description: "确认继承 RELAY_DEMO_TOKEN=BLUE 后，只返回 UNIT_RESULT；evidenceHash 使用 demo-epoch-2；summary 必须是 RELAY_DEMO_COMPLETE=GREEN。不要调用工具。",
        dependencies: ["demo-epoch-1"]
      }
    ]
  });

  console.log("[agent-relay] real RunController + CodexAdapter + CodexHandshakeCoordinator");
  console.log("[agent-relay] codex app-server --stdio; threads are read-only, ephemeral, and have no environment access");
  console.log("[agent-relay] run started:", runId);
  timer = setInterval(showEvents, 250);

  for (let index = 0; index < 10; index += 1) {
    const outcome = await controller.tick();
    console.log("[agent-relay tick]", JSON.stringify(outcome));
    if (outcome.kind !== "unit_executed" && outcome.kind !== "handoff_performed") break;
  }

  showEvents();
  const run = store.getRun(runId);
  const events = store.listEvents(runId, 0);
  const handoffs = events.filter((event) => event.type === "handoff_completed");
  const completedUnits = events.filter((event) => event.type === "unit_completed");
  const chain = store.listChain(runId);
  const handoff = handoffs[0]?.payload || {};
  const verified =
    run?.state === "COMPLETED" &&
    completedUnits.length === 2 &&
    handoffs.length === 1 &&
    typeof handoff.fromSessionId === "string" &&
    typeof handoff.toSessionId === "string" &&
    handoff.fromSessionId !== handoff.toSessionId;

  console.log("[agent-relay] final state:", run?.state);
  console.log("[agent-relay] completed units:", completedUnits.length + "/2");
  console.log("[agent-relay] completed handoffs:", handoffs.length);
  console.log("[agent-relay] session transition:", handoff.fromSessionId, "->", handoff.toSessionId);
  console.log("[agent-relay] session chain:", JSON.stringify(chain, null, 2));
  console.log("[agent-relay] acceptance:", verified ? "PASS" : "FAIL");
  if (verified) exitCode = 0;
} catch (error) {
  console.error("[agent-relay] demo error:", error?.stack || String(error));
} finally {
  if (timer) clearInterval(timer);
  const diagnostics = store.listChain(runId).map(link => ({
    sessionId: link.nextSessionId,
    ...adapter.getSessionDiagnostics(link.nextSessionId)
  }));
  fs.writeFileSync(path.join(dataDir, 'codex-diagnostics.json'), JSON.stringify(diagnostics, null, 2));
  try {
    await adapter.shutdown();
  } catch (error) {
    console.error("[agent-relay] shutdown:", String(error));
  }
  db.close();
  console.log("[agent-relay] demo process finished; runtime data is under the temporary directory.");
}

process.exitCode = exitCode;
