import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  createEventBus,
  discoverAndLoadExtensions,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const ROOT = resolvePath(import.meta.dirname, "..");
const PI_IDLE_TIMEOUT_MS = 500;
const MODEL_SILENCE_MS = 1500;

const dispatcherModule = z.object({
  configureHttpDispatcher: z.function({ input: [z.number().optional()], output: z.void() }),
});

const noop = () => undefined;

async function loadPiDispatcher() {
  const path = join(
    ROOT,
    "node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js",
  );
  const loaded: unknown = await import(pathToFileURL(path).href);
  return dispatcherModule.parse(loaded);
}

async function startSilentModel(): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"thinking":"planning a large write"}\n\n');
    setTimeout(() => {
      response.end('data: {"toolCall":"write"}\n\n');
    }, MODEL_SILENCE_MS);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return { server, url: `http://127.0.0.1:${String(port)}/stream` };
}

async function readStream(url: string): Promise<string> {
  try {
    const response = await fetch(url);
    return await response.text();
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = z.object({ code: z.string() }).safeParse(cause);
    return code.success ? code.data.code : String(error);
  }
}

async function bootYpiExtension(dir: string, settings: Record<string, unknown>) {
  const loaded = await discoverAndLoadExtensions(
    [join(ROOT, "src", "generation-timeout.ts")],
    dir,
    join(dir, "agent"),
    createEventBus(),
  );
  assert.deepEqual(loaded.errors, []);
  const modelRuntime = await ModelRuntime.create({
    refreshOnCreate: false,
    allowModelNetwork: false,
    modelsPath: null,
  });
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    dir,
    SessionManager.inMemory(dir),
    new ModelRegistry(modelRuntime),
  );
  runner.bindCore(
    {
      sendMessage: noop,
      sendUserMessage: noop,
      appendEntry: noop,
      setSessionName: noop,
      getSessionName: () => undefined,
      setLabel: noop,
      getActiveTools: () => [],
      getAllTools: () => [],
      setActiveTools: noop,
      refreshTools: noop,
      getCommands: () => [],
      setModel: () => Promise.resolve(false),
      getThinkingLevel: () => "medium",
      setThinkingLevel: noop,
      getSettings: () => settings,
    },
    {
      getModel: () => undefined,
      getScopedModels: () => [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      getSignal: () => undefined,
      abort: noop,
      shutdown: noop,
      hasPendingMessages: () => false,
      getContextUsage: () => undefined,
      compact: noop,
      getSystemPrompt: () => "",
      getSystemPromptOptions: () => ({ selectedTools: [], cwd: dir, contextFiles: [], skills: [] }),
      executeTool: () => Promise.reject(new Error("not used")),
      getCallableTools: () => [],
    },
  );
  return runner;
}

void test("a model that goes silent past Pi's idle timeout while writing a large tool call still completes under ypi", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-generation-timeout-"));
  const { configureHttpDispatcher } = await loadPiDispatcher();
  const { server, url } = await startSilentModel();
  try {
    configureHttpDispatcher(PI_IDLE_TIMEOUT_MS);
    assert.equal(await readStream(url), "UND_ERR_BODY_TIMEOUT");

    const runner = await bootYpiExtension(dir, {});
    await runner.emitBeforeProviderRequest({});
    assert.match(await readStream(url), /"toolCall":"write"/u);

    configureHttpDispatcher(PI_IDLE_TIMEOUT_MS);
    await runner.emitBeforeProviderRequest({});
    assert.match(await readStream(url), /"toolCall":"write"/u);
  } finally {
    configureHttpDispatcher();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("an explicit httpIdleTimeoutMs setting keeps Pi's own idle timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ypi-generation-timeout-"));
  const { configureHttpDispatcher } = await loadPiDispatcher();
  const { server, url } = await startSilentModel();
  try {
    configureHttpDispatcher(PI_IDLE_TIMEOUT_MS);
    const runner = await bootYpiExtension(dir, { httpIdleTimeoutMs: PI_IDLE_TIMEOUT_MS });
    await runner.emitBeforeProviderRequest({});
    assert.equal(await readStream(url), "UND_ERR_BODY_TIMEOUT");
  } finally {
    configureHttpDispatcher();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
