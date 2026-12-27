import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { parseSkillBlock, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext, type SessionEntry, type SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Memory, type Entry, type Kind } from './memory.ts';
import { atomicWrite, storeFor } from './store.ts';
import { createCompressor, DEFAULT_COMPACTOR_FALLBACKS } from './compactor.ts';
import { chatPath, holdChat, instructions, isWindows, loadConfig, saveConfig, type ChatConfig } from './chats.ts';
import { allowSearch, CONTINUITY, IMPORT_GUIDANCE, MASTER, MASTER_NO_SUBAGENTS, modelsHint, SEARCH_DOC, TURN_REFRESHED, VIEW_DOC, VIEW_DOC_NO_SUBAGENTS } from './prompts.ts';
import { anthropicRequest, cachePayload, record } from './cache.ts';
import { saveImages } from './images.ts';
import { asUser, boundedMessage, atWork, branchMemoryEntries, buildContext, chars, logMessage, messageChars, previousExchange, refreshedRun, refreshBudget, refreshFraction, refreshPoint, reportReceipt, REPORT_RECEIPT, REPORT_TYPE, RUN_BOUNDARY, splitContext, textContent, typedText } from './transcript.ts';
import { registerReportRenderer, type ReportDetails } from './report-message.ts';
import { memoryTools, result, searchTool } from './tools.ts';
import { Children, loadedBuiltins, modelsTool, refreshContextFiles, TASKS } from './agents.ts';
import { isActiveRun, type RunInfo } from './runs.ts';
import { exportBrowser } from './browser.ts';
import { Inbox } from './inbox.ts';
import { checkpoint } from './checkpoint.ts';
import { memoryDirectory, pendingImport, prepareImport, runImport, discardImport } from './import/job.ts';
import { chooseImport, showProgress } from './import/ui.ts';
import { UsageLedger } from './usage.ts';
import { oneLine, showInspector, type InspectorPage } from './inspector.ts';
import { showAgentView } from './agent-view.ts';
import { inspectorShortcut, mountNavigation } from './navigation.ts';
import { createHandoffSummarizer } from './handoff.ts';
import { mainTitle, TabTitle } from './title.ts';
import { showModelPicker, showSettings } from './settings-page.ts';
import { showMenu } from './menu.ts';

const BINDING = 'optchat.profile';
const ANCHOR = 'optchat.anchor';

function findAnchor(branch: readonly SessionEntry[]): number | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== 'custom' || entry.customType !== ANCHOR || !record(entry.data)) continue;
    const { base } = entry.data;
    if (typeof base === 'number' && Number.isSafeInteger(base) && base >= 0) return base;
  }
  return undefined;
}

function inferBase(root: readonly Entry[], branchEntries: readonly { kind: Kind; text: string }[]): number {
  if (branchEntries.length === 0) return root.length;
  for (let start = root.length - branchEntries.length; start >= 0; start--) {
    let matches = true;
    for (let j = 0; j < branchEntries.length; j++) {
      const existing = root[start + j];
      const expected = branchEntries[j];
      if (!existing || !expected || existing.kind !== expected.kind || existing.text !== expected.text) {
        matches = false;
        break;
      }
    }
    if (matches) return start;
  }
  return Math.max(0, root.length - branchEntries.length);
}
const toggle = (prompt: string, line: string, on: boolean, after: string) => on === prompt.includes(line) ? prompt : on ? prompt.replace(after, after + line) : prompt.replace(line, '');
/** A report run while idle reuses the last built prompt, so Previous exchange and Memory search changes since then are applied here. */
export const promptFor = (prompt: string, { previousExchange, memorySearch }: ChatConfig, viewDoc = VIEW_DOC) =>
  allowSearch(toggle(toggle(prompt, CONTINUITY, previousExchange, viewDoc), SEARCH_DOC, memorySearch, previousExchange ? viewDoc + CONTINUITY : viewDoc), memorySearch);
interface Active { name: string; dir: string; config: ChatConfig; memory: Memory; inbox: Inbox; children?: Children; usage: UsageLedger; unlock: () => Promise<void> }

/** OptChat's own version, read from the package.json beside src/ (in the checkout and the npm package alike); none if unreadable. */
export const version = ((): string | undefined => {
  try {
    const data: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return data && typeof data === 'object' && 'version' in data && typeof data.version === 'string' ? data.version : undefined;
  } catch { return undefined; }
})();
const brand = version ? `OptChat v${version}` : 'OptChat';

const ANSWER_ROOM = 32_768;
export interface OptChatCapabilities { resolveChat: (event: SessionStartEvent, ctx: ExtensionContext) => { name: string; copied: boolean }; live?: readonly AgentMessage[]; guardedContextPath?: string; subagents?: boolean; viewBudget?: number; transientCustomTypes?: readonly string[]; compactTokens?: number; compactOnColdCache?: boolean }

export default function optchat(pi: ExtensionAPI, capabilities: OptChatCapabilities) {
  const subagentsEnabled = capabilities.subagents !== false;
  const viewDoc = subagentsEnabled ? VIEW_DOC : VIEW_DOC_NO_SUBAGENTS;
  const transientMessages = new WeakSet<AgentMessage>();
  let active: Active | undefined;
  let recovery: Promise<void> | undefined;
  let run: AgentMessage[] = [];
  let capped = 0;
  let previous: AgentMessage[] = [];
  let inherited: SessionEntry[] = [];
  let logged = 0;
  let turn = 0;
  let view: string | undefined;
  let prompt = '';
  let runStarted = false;
  let compactRequested = false;
  let sessionBase = 0;
  let contextTokens: number | undefined;
  let providerContextTokens: number | undefined;
  let trailingContextChars = 0;
  let fault: string | undefined;
  /** Reports not yet in memory. `count`: how many subagent reports the text joins. `batch`: held while the rest of that spawn runs, not sent yet.
   * `steered`: last sent into a running turn, where Esc or a dequeue can clear it from Pi's queue unseen. */
  let reports: { text: string; count?: number; batch?: string; steered?: boolean }[] = [];
  type Report = (typeof reports)[number];
  let idle = () => true;
  const receipts = new Map<AgentMessage, string>();
  let checkpoints = Promise.resolve();
  let importing = false;
  let stopping = false;
  let importController: AbortController | undefined;
  let importTask: Promise<void> | undefined;
  let unmountNavigation: (() => void) | undefined;
  let inspectorController: AbortController | undefined;
  const shortcut = inspectorShortcut();
  const title = new TabTitle();
  let working = false;
  let untitle: (() => void) | undefined;
  const showTitle = (ctx: ExtensionContext) => {
    if (!subagentsEnabled) return;
    const a = active;
    if (a) title.show(text => ctx.ui.setTitle(text), mainTitle(a.name, working, a.children?.ids.length ?? 0));
  };
  /** Journals written before batches held plain strings. */
  const isPendingReport = (s: unknown): s is string | { text: string; count?: number } =>
    typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.count === undefined || typeof s.count === 'number');
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  const required = () => { if (!active) throw new Error('This chat has no memory open. Restart ypi.'); return active; };
  const status = (ctx: ExtensionContext) => {
    const a = active;
    if (!a) { ctx.ui.setStatus('optchat', undefined); return; }
    // A display only: a broken import journal is refused where it matters, never here.
    let note = '';
    try { note = importing ? ' · importing' : pendingImport(a.dir) ? ' · import paused: /optchat import' : ''; }
    catch { note = ' · import journal invalid'; }
    if (!subagentsEnabled) {
      const problem = a.memory.lastError ? `memory: ${oneLine(a.memory.lastError)}` : note ? `memory${note}` : undefined;
      ctx.ui.setStatus('optchat', problem);
      return;
    }
    ctx.ui.setStatus('optchat', `OptChat: ${a.name} · ${a.memory.root.length} messages · ${a.memory.pending} pending · ${a.children?.ids.length ?? 0} agents${note}`);
  };
  // `steered` describes this process's Pi queue, so it is not journaled.
  const saveReports = () => { if (active) atomicWrite(join(active.dir, 'pending-reports.json'), JSON.stringify(reports, (key, value: unknown) => key === 'steered' ? undefined : value)); };
  const flush = () => {
    if (!active) return;
    while (logged < run.length) {
      const message = run[logged];
      const receipt = receipts.get(message);
      if (!transientMessages.has(message)) logMessage(active.memory, message, receipt); logged++;
      if (receipt && !receipt.startsWith(REPORT_RECEIPT)) active.inbox.acknowledge(receipt);
      receipts.delete(message);
      if (message.role === 'user') {
        const text = textContent(message.content), index = reports.findIndex(r => !r.batch && r.text === text);
        if (index >= 0) { reports.splice(index, 1); saveReports(); }
      }
    }
  };
  // Shown as a dark background box, not as the user's own message. Before this chat has run once there is no
  // built system prompt to reuse, so that rare case still goes through Pi's normal prompt path as a user message.
  const sendReport = (report: Report) => {
    const { text, count } = report;
    report.steered = !idle();
    if (prompt) pi.sendMessage<ReportDetails>({ customType: REPORT_TYPE, content: text, display: true, details: { count } }, { triggerTurn: true, deliverAs: 'steer' });
    else pi.sendUserMessage(text, { deliverAs: 'steer', expandPromptTemplates: false });
  };
  const deliverReport = async (text: string, { once = false, count }: { once?: boolean; count?: number } = {}) => {
    if (once && (active?.memory.root.some(e => e.receipt === reportReceipt(text)) || reports.some(r => r.text === text))) return;
    const report = { text, count };
    reports.push(report); saveReports();
    if (!stopping) sendReport(report);
  };
  const holdReports = (batch: string, texts: string[]) => {
    reports = [...reports.filter(r => r.batch !== batch), ...texts.length ? [{ text: texts.join('\n\n'), count: texts.length, batch }] : []];
    saveReports();
  };
  const emitContext = (tokens: number | undefined) => {
    contextTokens = tokens;
    pi.events.emit('ypi:optchat-context', { tokens: tokens ?? null, compactTokens: capabilities.compactTokens });
  };
  const estimateIdleContextTokens = (a: Active, ctx: ExtensionContext): number => {
    if (a.memory.root.length === 0) return 0;
    const sysPrompt = prompt || ctx.getSystemPrompt();
    return Math.ceil((a.memory.render().length + sysPrompt.length) / 4);
  };
  const stop = async () => {
    pi.events.emit('ypi:optchat-active', { active: false });
    providerContextTokens = undefined;
    trailingContextChars = 0;
    emitContext(undefined);
    inspectorController?.abort(); unmountNavigation?.(); unmountNavigation = undefined;
    stopping = true; importController?.abort(); await importTask?.catch(() => {});
    if (!active) return;
    const old = active;
    try {
      await recovery;
      await old.children?.close(); flush(); if (!pendingImport(old.dir)) old.inbox.recover(old.memory);
      // No checkpoint here: a host may kill Pi a second after asking it to stop (#220). The next turn's checkpoint commits what this wrote.
      await old.memory.close(); await checkpoints;
    } finally {
      await old.memory.close(); await old.unlock(); active = undefined;
      run = []; capped = 0; previous = []; logged = 0; turn = 0; view = undefined; runStarted = false; compactRequested = false; sessionBase = 0; providerContextTokens = undefined; trailingContextChars = 0; contextTokens = undefined; receipts.clear(); prompt = ''; idle = () => true;
      untitle?.(); untitle = undefined; title.clear(); working = false;
    }
  };
  const openChat = async (name: string, ctx: ExtensionContext) => {
    const dir = chatPath(name);
    if (!existsSync(dir)) throw new Error(`Chat ${name} has no folder at ${dir}.`);
    const unlock = await holdChat(storeFor(dir), dir, name, `${name} · PID ${process.pid} · ${hostname()} · ${ctx.cwd}`, warning => ctx.ui.notify(warning, 'warning'));
    let openingMemory: Memory | undefined;
    try {
      const config = loadConfig(dir);
      const sessionId = ctx.sessionManager.getSessionId();
      const usage = new UsageLedger(dir);
      usage.backfill(ctx.sessionManager.getEntries(), sessionId);
      const pending = join(dir, 'pending-reports.json');
      const saved: unknown = subagentsEnabled && existsSync(pending) ? JSON.parse(readFileSync(pending, 'utf8')) : [];
      if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error('Invalid pending report journal.');
      const memory = await Memory.open(memoryDirectory(dir), createCompressor(ctx.modelRegistry, () => config.compactor, message => {
        usage.compression(message, 'compactor', sessionId);
        status(ctx);
      }, () => config.summaryAcceptBytes, undefined, () => config.compactorFallbacks ?? DEFAULT_COMPACTOR_FALLBACKS), warning => { if (!subagentsEnabled && warning.startsWith('Compactor ')) status(ctx); else ctx.ui.notify(warning, 'error'); }, capabilities.viewBudget, config.jobs);
      openingMemory = memory;
      const inbox = new Inbox(dir);
      const recovered = pendingImport(dir) ? 0 : inbox.recover(memory);
      if (recovered) ctx.ui.notify(`Recovered ${recovered} unanswered inputs into ${name}'s memory. Ask to continue them when ready.`, 'info');
      const children = subagentsEnabled ? new Children(memory, ctx.modelRegistry, () => config.subagent, () => `${instructions(dir)}\n\n${IMPORT_GUIDANCE}`,
        deliverReport, text => ctx.ui.notify(text, 'error'), dir, { recoverHistory: true, parentSession: sessionId, usage, builtins: () => loadedBuiltins(pi), settings: () => config, hold: holdReports,
          summarizeHandoff: createHandoffSummarizer(ctx.modelRegistry, () => config.compactor, message => usage.compression(message, 'compactor', sessionId)) }) : undefined;
      const loggedReports = new Set(memory.root.map(e => e.receipt));
      // Reports a crash held back with their unfinished siblings are delivered now, as they are.
      reports = saved.map(s => typeof s === 'string' ? { text: s } : { text: s.text, count: s.count })
        .filter(r => !loggedReports.has(reportReceipt(r.text)));
      if (subagentsEnabled) atomicWrite(pending, JSON.stringify(reports));
      active = { name, dir, config, memory, inbox, children, usage, unlock }; fault = undefined; idle = () => ctx.isIdle();
      providerContextTokens = undefined;
      trailingContextChars = 0;
      pi.events.emit('ypi:optchat-active', { active: true });
      emitContext(estimateIdleContextTokens(active, ctx));
      if (subagentsEnabled && children && ctx.mode === 'tui') unmountNavigation = mountNavigation(ctx, children, memory, shortcut, page => { void inspect(ctx, page); });
      untitle = children?.subscribe(() => showTitle(ctx)); showTitle(ctx);
      status(ctx);
      if (subagentsEnabled) {
        ctx.ui.notify(`${brand} · ${name} · ${memory.root.length} messages\nCompactor: ${config.compactor.provider}/${config.compactor.model} (${config.compactor.thinking})`, 'info');
      }
      const queuedReports = [...reports];
      if (children && !pendingImport(dir)) {
        const recover = (work: Promise<void>, what: string) => work.catch(error => ctx.ui.notify(`${what}: ${errorText(error)}`, 'error'));
        // Only an interactive Pi picks cut-off subagents up: a one-shot headless run would stop them again as it exits.
        recovery = Promise.all([recover(children.recoverHandoffs(), 'Handoff recovery'), ...ctx.mode === 'tui' ? [recover(children.resumeCutOff(), 'Resuming subagents')] : []]).then(() => {});
      }
      if (subagentsEnabled) setImmediate(() => { if (active?.memory === memory && !pendingImport(dir)) for (const r of queuedReports) sendReport(r); });
    } catch (error) {
      untitle?.(); untitle = undefined; title.clear();
      if (active && active.memory === openingMemory) {
        unmountNavigation?.(); unmountNavigation = undefined;
        await active.children?.close(); active = undefined;
      }
      await openingMemory?.close();
      await unlock(); throw error;
    }
  };

  const saveAnchor = () => pi.appendEntry(ANCHOR, { profile: required().name, base: sessionBase });
  const syncMemoryToBranch = async (ctx: ExtensionContext) => {
    const a = active;
    if (!a) return;
    run = [];
    capped = 0;
    logged = 0;
    turn = 0;
    view = undefined;
    previous = [];
    receipts.clear();
    providerContextTokens = undefined;
    trailingContextChars = 0;
    a.inbox.clear();
    const branch = ctx.sessionManager.getBranch();
    const branchEntries = branchMemoryEntries(branch, capabilities.transientCustomTypes);
    const base = Math.min(findAnchor(branch) ?? sessionBase, a.memory.root.length);
    sessionBase = base;
    const target: Array<{ kind: Kind; text: string; date: string; receipt?: string }> = [
      ...a.memory.root.slice(0, base).map(e => ({ kind: e.kind, text: e.text, date: e.date, ...(e.receipt ? { receipt: e.receipt } : {}) })),
      ...branchEntries,
    ];
    let common = 0;
    const limit = Math.min(a.memory.root.length, target.length);
    while (common < limit && a.memory.root[common].kind === target[common].kind && a.memory.root[common].text === target[common].text) {
      common += 1;
    }
    if (common < a.memory.root.length) {
      await a.memory.rewind(common);
    }
    for (let i = common; i < target.length; i++) {
      const entry = target[i];
      a.memory.append(entry.kind, entry.text, entry.date, entry.receipt);
    }
    const dir = a.dir;
    checkpoints = checkpoints.then(() => checkpoint(dir)).catch(error => ctx.ui.notify(`Local checkpoint failed: ${errorText(error)}`, 'error'));
    await checkpoints;
    status(ctx);
    emitContext(estimateIdleContextTokens(a, ctx));
  };

  const resume = (live: readonly AgentMessage[]) => {
    ({ view, run } = splitContext(live));
    logged = run.length;
    inherited = run.map(message => ({ type: 'message', id: '', parentId: null, timestamp: '', message }));
    const last = run.findLast(m => m.role === 'assistant');
    if (last?.usage.totalTokens) emitContext(providerContextTokens = last.usage.totalTokens);
  };
  const history = (ctx: ExtensionContext) => [...inherited, ...ctx.sessionManager.getBranch()];

  pi.on('session_start', async (event, ctx) => {
    stopping = false;
    try {
      const { name, copied } = capabilities.resolveChat(event, ctx);
      await openChat(name, ctx);
      const { memory } = required();
      const branch = ctx.sessionManager.getBranch(), anchor = findAnchor(branch);
      sessionBase = Math.min(anchor ?? inferBase(memory.root, branchMemoryEntries(branch, capabilities.transientCustomTypes)), memory.root.length);
      if (copied) await syncMemoryToBranch(ctx);
      if (copied || anchor === undefined) saveAnchor();
      if (capabilities.live) resume(capabilities.live);
    } catch (error) {
      if (active) await stop().catch(() => {});
      const reason = fault = errorText(error);
      process.once('exit', () => { process.stderr.write(`ypi: ${reason}\n`); });
      if (ctx.mode !== 'tui') process.exit(1);
      ctx.shutdown();
      return;
    }
    // Pi sets its own title once every session_start handler has finished, so put ours back afterwards.
    for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
  });
  pi.on('session_info_changed', () => title.reapply()); // Pi retitles the tab on session renames, just before this.
  pi.on('session_shutdown', stop);
  // Pi shows nothing when a switch is cancelled, so say why and what lets it through.
  const blockSwitch = (command: string, ctx: ExtensionContext) => {
    const children = active?.children, runs = children?.active ? children.ids.flatMap(id => children.live(id)?.info ?? []) : [];
    const label = (run: RunInfo) => !isActiveRun(run) ? 'finishing'
      : run.state === 'paused' ? 'interrupted, waiting for you' : run.state === 'stopping' ? 'stopping' : 'working';
    const it = runs.length === 1 ? 'it' : 'them';
    const how = runs.some(run => run.state === 'paused') ? `Open ${it} in /optchat agents and message ${it} to resume, or press Ctrl+X twice to stop.`
      : `Wait for ${it} to finish, or open ${it} in /optchat agents and press Ctrl+X twice.`;
    const why = importing ? 'while an import is open. Close the import dialog or pause the import (Escape), then try again.'
      : !children?.active ? undefined
      : !runs.length ? 'while agents are starting or finishing. Try again in a moment.'
      : `while ${runs.length === 1 ? '1 agent is' : `${runs.length} agents are`} active: ${runs.map(run => `${run.id} (${label(run)})`).join(', ')}. ${how}`;
    if (!why) return undefined;
    ctx.ui.notify(`${command} is blocked ${why}`, 'warning');
    return { cancel: true };
  };
  pi.on('session_before_switch', (event, ctx) => blockSwitch(event.reason === 'new' ? '/new' : '/resume', ctx));
  pi.on('session_before_fork', (event, ctx) => blockSwitch(event.position === 'at' ? '/clone' : '/fork', ctx));
  pi.on('session_before_tree', (_event, ctx) => blockSwitch('/tree', ctx));
  const memoryHasMore = (memory: Memory, left: readonly SessionEntry[]) =>
    memory.root.length > (findAnchor(left) ?? sessionBase) + branchMemoryEntries(left, capabilities.transientCustomTypes).length;
  pi.on('session_tree', async (event, ctx) => {
    if (!active || importing || pendingImport(active.dir)) return;
    try {
      if (memoryHasMore(active.memory, event.oldLeafId ? ctx.sessionManager.getBranch(event.oldLeafId) : [])) {
        ctx.ui.notify('Memory keeps everything: this chat has messages in it that are not in this file.', 'warning');
      } else await syncMemoryToBranch(ctx);
      saveAnchor();
    } catch (error) {
      fault = errorText(error);
      ctx.ui.notify(`Could not rewind memory: ${fault}`, 'error');
    }
  });
  pi.on('input', async (event, ctx) => {
    if (!active) {
      if (!fault) return { action: 'continue' };
      ctx.ui.notify(fault, 'error'); return { action: 'handled' };
    }
    if (importing || pendingImport(active.dir)) { ctx.ui.notify('This chat has an import in progress. Use /optchat import to resume or discard it.', 'info'); return { action: 'handled' }; }
    if (event.source !== 'extension') {
      try { active.inbox.record(event.text, event.streamingBehavior !== undefined); }
      catch (error) { ctx.ui.notify(`Could not save input: ${errorText(error)}`, 'error'); return { action: 'handled' }; }
    }
    return { action: 'continue' };
  });
  const sentReplies = (ctx: ExtensionContext) =>
    history(ctx).flatMap(e => e.type === 'message' && e.message.role === 'assistant' && e.message.usage.totalTokens > 0 ? [e.message] : []);
  const cachedModel = (ctx: ExtensionContext): ExtensionContext['model'] => {
    if (ctx.model?.api !== 'pi-virtual') return ctx.model;
    const last = sentReplies(ctx).at(-1);
    return last && ctx.modelRegistry.find(last.provider, last.model);
  };
  const cacheCold = (ctx: ExtensionContext): boolean => {
    if (!capabilities.compactOnColdCache) return false;
    const sent = sentReplies(ctx), last = sent.at(-1);
    const granted = sent.findLast(reply => reply.usage.cacheWrite > 0)?.usage.cacheWrite1h ? 'long' : 'short';
    const seconds = cachedModel(ctx)?.promptCache?.[granted];
    return last !== undefined && seconds !== undefined && Date.now() - last.timestamp >= seconds * 1000;
  };
  const effectiveCompactTokens = (ctx: ExtensionContext): number | undefined => {
    const limit = capabilities.compactTokens;
    if (limit === undefined) return undefined;
    const contextWindow = cachedModel(ctx)?.contextWindow ?? ctx.model?.contextWindow;
    return contextWindow !== undefined && contextWindow > 0 ? Math.min(limit, contextWindow - Math.min(ANSWER_ROOM, Math.round(contextWindow / 8))) : limit;
  };
  const usedTokens = () => providerContextTokens === undefined ? 0 : providerContextTokens + Math.ceil(trailingContextChars / 4);
  const charsPerToken = () => usedTokens() > 0 ? Math.min(4, ((view?.length ?? 0) + chars(run)) / usedTokens()) : 4;
  const lastExchange = (ctx: ExtensionContext) => {
    const config = active?.config;
    return config?.previousExchange ? previousExchange(history(ctx), config.previousExchangeKB * 1000) : [];
  };
  const startRun = (ctx: ExtensionContext) => {
    flush(); runStarted = true;
    const compactAt = effectiveCompactTokens(ctx);
    if (compactAt === undefined || view === undefined || cacheCold(ctx) || Math.max((view.length + chars(run) + capped) / 4, usedTokens()) >= compactAt) {
      run = []; capped = 0; logged = 0; view = undefined; providerContextTokens = undefined; trailingContextChars = 0;
      previous = lastExchange(ctx);
    }
    turn = run.length;
    pi.appendEntry(RUN_BOUNDARY, { state: 'start' });
  };
  // A report sent while Pi is idle starts its run without before_agent_start; it reuses the last built prompt.
  pi.on('agent_start', (_event, ctx) => {
    working = true; showTitle(ctx);
    if (active && !runStarted) startRun(ctx);
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (!active) return; // Plain Pi run: leave Pi's own prompt untouched.
    startRun(ctx);
    const a = required();
    // Pi's own prompt sections (AGENTS.md files, skills, cwd) stay; the chat's instructions go last.
    syncSearch(a.config);
    const preamble = subagentsEnabled ? `${MASTER}\n\n${modelsHint(a.config.subagent)}` : MASTER_NO_SUBAGENTS;
    event.systemPromptOptions.customPrompt = allowSearch(`${preamble}\n\n${viewDoc}${a.config.previousExchange ? CONTINUITY : ''}${a.config.memorySearch ? SEARCH_DOC : ''}`, a.config.memorySearch);
    event.systemPromptOptions.sections.instructions = `${instructions(a.dir)}\n\n${IMPORT_GUIDANCE}`;
    const guarded = capabilities.guardedContextPath;
    refreshContextFiles(event.systemPromptOptions, guarded);
    prompt = event.systemPrompt;
  });
  const DUPLICATE_REPORT = '(duplicate report, already delivered)';
  pi.on('message_end', async (event, ctx) => {
    if (!active || !runStarted) return;
    const bounded = boundedMessage(event.message);
    const transientType = bounded.role === 'custom' && capabilities.transientCustomTypes?.includes(bounded.customType) ? bounded.customType : undefined;
    if (transientType && textContent(bounded.content).trim() === '') {
      while (run.length > 0) {
        const last = run.at(-1);
        if (last?.role === 'assistant' && (last.stopReason === 'aborted' || last.stopReason === 'error')) {
          run.pop();
        } else {
          break;
        }
      }
      logged = Math.min(logged, run.length);
      turn = Math.min(turn, run.length);
      if (run.at(-1)?.role === 'assistant') {
        run = [];
        capped = 0;
        logged = 0;
        turn = 0;
        view = undefined;
        providerContextTokens = undefined;
        trailingContextChars = 0;
      }
      if (!run.some(m => m.role === 'user')) {
        const marker: AgentMessage & { optchatTransientType?: string } = {
          role: 'user',
          content: '',
          timestamp: bounded.timestamp,
          optchatTransientType: transientType,
        };
        transientMessages.add(marker);
        run.push(marker);
      }
      return;
    }
    const message: AgentMessage & { optchatTransientType?: string } = bounded.role === 'custom' && transientType
      ? { role: 'user', content: textContent(bounded.content), timestamp: bounded.timestamp, optchatTransientType: transientType }
      : asUser(bounded);
    if (transientType) transientMessages.add(message);
    // Before the message is logged, so the image its text names is already there for zoom; zoom's own images are kept already.
    if (message.role === 'user' || message.role === 'toolResult' && message.toolName !== 'zoom') {
      try { await saveImages(active.memory.store, message.content); }
      catch (error) { ctx.ui.notify(`OptChat could not keep an image: ${errorText(error)}`, 'warning'); }
    }
    if (!active) return;
    if (message.role === 'user' && !transientType) {
      try {
        const text = textContent(message.content);
        // A report is shown as our custom message, or sent as plain text before the first run has a prompt to reuse.
        if (bounded.role === 'custom' && bounded.customType === REPORT_TYPE || reports.some(r => !r.batch && r.text === text)) {
          // A report sent again after a lost steer can still arrive twice (Pi kept the old steer after an abort): drop the extra copy.
          // Copies are counted, so a later report that happens to repeat an earlier text still arrives.
          const receipt = reportReceipt(text), copies = run.slice(logged).filter(m => receipts.get(m) === receipt).length;
          if (reports.filter(r => !r.batch && r.text === text).length <= copies && (copies > 0 || active.memory.root.some(e => e.receipt === receipt)))
            return { message: bounded.role === 'custom' ? { ...bounded, content: DUPLICATE_REPORT, display: false } : { ...message, content: DUPLICATE_REPORT } };
          receipts.set(message, receipt);
        } else {
          // The inbox journaled the typed input: match without image references or Pi's image notes.
          const typed = typedText(message.content), skill = parseSkillBlock(typed.bare);
          let receipt = active.inbox.claim(typed.text) ?? active.inbox.claim(typed.bare)
            ?? (skill ? active.inbox.claimSkill(skill.name, skill.userMessage) : undefined);
          if (!receipt) { active.inbox.record(text); receipt = active.inbox.claim(text); }
          if (receipt) receipts.set(message, receipt);
        }
      } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    run.push(message);
    if (bounded !== event.message) capped += Math.max(0, chars([event.message]) - chars([bounded]));
    const raw = event.message;
    if (raw.role === 'assistant') {
      if (raw.stopReason !== 'error' && raw.stopReason !== 'aborted') {
        const u = raw.usage;
        const total = u.totalTokens || (u.input + u.output + u.cacheRead + u.cacheWrite);
        if (total > 0) {
          providerContextTokens = total;
          trailingContextChars = 0;
          emitContext(total);
        }
      }
    } else {
      trailingContextChars += messageChars(message);
      if (providerContextTokens !== undefined) {
        emitContext(providerContextTokens + Math.ceil(trailingContextChars / 4));
      }
    }
    if (view !== undefined) {
      try { flush(); } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (bounded !== event.message) return { message: bounded };
  });
  pi.on('context_with_system', async (event, ctx) => {
    try {
      if (!active) return; // Plain Pi run: pass context through unmodified.
      const a = required();
      if (importing || pendingImport(a.dir)) throw new Error('The chat is unavailable while importing.');
      if (fault) throw new Error(fault);
      let viewRebuilt = false;
      if (view === undefined) {
        // A misconfigured summarizer retries forever, so say why instead of spinning silently.
        let shown: string | undefined;
        const show = () => {
          const error = a.memory.lastError;
          const text = `Waiting for OptChat summaries…${error ? ` failing: ${oneLine(error)}${error.includes('/optchat') ? '' : ' (see /optchat model)'}` : ''}`;
          if (text !== shown) ctx.ui.setWorkingMessage(shown = text);
        };
        show();
        const unsubscribe = a.memory.onChange(show);
        pi.events.emit('ypi:optchat-compacting', { active: true });
        try { await a.memory.settle(ctx.signal); } finally { unsubscribe(); ctx.ui.setWorkingMessage(); pi.events.emit('ypi:optchat-compacting', { active: false }); }
        view = a.memory.render(); // Capture old history before logging the new input.
        viewRebuilt = true;
        flush();
      }
      // Extensions that run after ours (Pi's built-in MCP adds <mcp_servers>) still change the prompt; send what Pi has now.
      // A prompt without our preamble (a report run started while Pi was idle) keeps the last one we built.
      const current = ctx.getSystemPrompt();
      if (current.startsWith(MASTER.slice(0, 40))) prompt = current;
      // A turn past its budget moves its steps into the view, keeping the task and the last tool call whole (#146).
      const compactLimit = effectiveCompactTokens(ctx);
      const turnBudget = compactLimit !== undefined
        ? Math.max(0, compactLimit * charsPerToken() - view.length)
        : refreshBudget(ctx.model?.contextWindow, refreshFraction(a.config.refreshAt));
      const refresh = refreshPoint(run, turn, turnBudget, compactRequested || compactLimit !== undefined && cacheCold(ctx));
      compactRequested = false;
      if (refresh) {
        const { size } = refresh, began = Date.now();
        const detail = `${Math.round(size / 4000)}k`;
        ctx.ui.setWorkingMessage(`OptChat: moving this turn's ${detail} tokens into memory…`);
        pi.events.emit('ypi:optchat-compacting', { active: true, detail });
        try { flush(); await a.memory.settle(ctx.signal); } finally { ctx.ui.setWorkingMessage(); pi.events.emit('ypi:optchat-compacting', { active: false }); }
        view = a.memory.render(); viewRebuilt = true;
        run = refreshedRun(run, refresh, TURN_REFRESHED); logged = run.length; turn = 0; capped = 0; previous = lastExchange(ctx);
        if (subagentsEnabled) ctx.ui.notify(`OptChat moved ${detail} tokens of this turn into memory (${((Date.now() - began) / 1000).toFixed(1)}s).`, 'info');
      }
      // Built on every call, unlike the view, so it is never out of date; it goes last, after everything cached.
      const messages = buildContext(event.messages, run, view, promptFor(prompt, a.config, viewDoc), previous, subagentsEnabled && a.children ? atWork(a.children.working) : undefined);
      if (viewRebuilt || providerContextTokens === undefined) {
        providerContextTokens = undefined;
        trailingContextChars = 0;
        emitContext(Math.ceil(chars(messages) / 4));
      } else {
        emitContext(providerContextTokens + Math.ceil(trailingContextChars / 4));
      }
      return { messages };
    } catch (error) {
      // Pi catches extension errors. Explicitly abort so it cannot fall back to old context.
      ctx.abort();
      try { flush(); } catch (persistenceError) { fault = errorText(persistenceError); }
      ctx.ui.notify(errorText(error), 'error');
      return { messages: [{ role: 'system', content: 'OptChat context unavailable. Stop.', timestamp: 0 }] };
    }
  });
  pi.on('before_provider_request', (event, ctx) => anthropicRequest(ctx.model, event.payload) ? cachePayload(event.payload) : event.payload);
  pi.on('cache_warming_decision', () => ({ action: 'stop' }));
  const compactNow = async (ctx: ExtensionContext, signal?: AbortSignal): Promise<void> => {
    if (!active) return;
    if (runStarted) { compactRequested = true; return; }
    const a = required();
    const began = Date.now();
    const compactedTokens = Math.round((chars(run) + capped) / 4);
    try {
      flush();
      const label = compactedTokens >= 1000 ? `${Math.round(compactedTokens / 1000)}k` : `${compactedTokens}`;
      ctx.ui.setWorkingMessage(`Compacting ${label} tokens into memory…`);
      pi.events.emit('ypi:optchat-compacting', { active: true, ...(compactedTokens > 0 ? { detail: label } : {}) });
      await a.memory.settle(signal);
      run = [];
      capped = 0;
      logged = 0;
      turn = 0;
      view = undefined;
      providerContextTokens = undefined;
      trailingContextChars = 0;
      status(ctx);
      emitContext(estimateIdleContextTokens(a, ctx));
      const elapsed = ((Date.now() - began) / 1000).toFixed(1);
      const modelLabel = `${a.config.compactor.provider}/${a.config.compactor.model}`;
      if (!subagentsEnabled) return;
      if (compactedTokens > 0) {
        ctx.ui.notify(`Compacted ~${label} tokens into memory (${elapsed}s via ${modelLabel}).`, 'info');
      } else {
        ctx.ui.notify(`Memory is up to date (${elapsed}s via ${modelLabel}).`, 'info');
      }
    } catch (error) {
      ctx.ui.notify(`Compact failed: ${errorText(error)}`, 'error');
    } finally {
      ctx.ui.setWorkingMessage();
      pi.events.emit('ypi:optchat-compacting', { active: false });
    }
  };
  pi.events.on('ypi:optchat-compact', (data: unknown) => {
    if (!active || !record(data)) return;
    const ctx = data.ctx as ExtensionContext | undefined;
    if (!ctx) return;
    void compactNow(ctx);
  });
  pi.on('session_before_compact', async (event, ctx) => {
    if (!active) return;
    if (event.reason !== 'threshold') await compactNow(ctx, event.signal);
    return { cancel: true };
  });
  const collectUsage = (ctx: ExtensionContext) => {
    try { active?.usage.backfill(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId()); }
    catch (error) { ctx.ui.notify(`Could not save usage: ${errorText(error)}`, 'error'); }
  };
  pi.on('turn_end', (_event, ctx) => collectUsage(ctx));
  pi.on('agent_settled', async (_event, ctx) => {
    collectUsage(ctx);
    try { flush(); active?.inbox.dropReturned(); } catch (error) { fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    // A report steered into this run that never reached it (Esc or a dequeue cleared Pi's queue) is sent again, now as its own turn.
    if (active && !fault && !stopping) for (const r of reports) if (r.steered && !r.batch) sendReport(r);
    if (runStarted) pi.appendEntry(RUN_BOUNDARY, { state: 'end' });
    runStarted = false; status(ctx);
    working = false; showTitle(ctx);
    if (compactRequested) { compactRequested = false; await compactNow(ctx); }
    if (active) {
      const dir = active.dir;
      checkpoints = checkpoints.then(() => checkpoint(dir)).catch(error => ctx.ui.notify(`Local checkpoint failed: ${errorText(error)}`, 'error'));
      await checkpoints;
    }
  });
  if (subagentsEnabled) registerReportRenderer(pi);
  const [zoom, date] = memoryTools(() => required().memory, subagentsEnabled ? id => required().children?.transcript(id) : undefined);
  pi.registerTool(zoom); pi.registerTool(date);
  pi.registerTool({ ...searchTool(() => required().memory), defaultActive: false });
  // The tool and its prompt line change together, once per toggle, so the cached prefix is otherwise stable.
  // Synced on save too: a report turn started while idle reuses the tool set without before_agent_start.
  const syncSearch = ({ memorySearch }: ChatConfig) => {
    const tools = pi.getActiveTools();
    if (tools.includes('search') !== memorySearch) pi.setActiveTools(memorySearch ? [...tools, 'search'] : tools.filter(name => name !== 'search'));
  };
  if (subagentsEnabled) {
    pi.registerTool({ name: 'spawn', label: 'Spawn background agents',
      description: 'Start background subagents, returning IDs immediately. Use only when the user asks. Give each task the cwd of the project it works on, so the subagent starts there with that project\'s AGENTS.md. Leave a task\'s model unset for the chat\'s default; name one only when the user asks, with an id from models(). Each receives the current memory view and read-only zoom/date. Whether children may delegate further, and how many agents may run at once, is set per chat. Completion reports arrive automatically; never poll or sleep waiting for them.',
      parameters: Type.Object({ tasks: TASKS }),
      async execute(_id, args, signal, _update, ctx) {
        const text = await required().children!.start(args.tasks, ctx.cwd, signal); status(ctx);
        return result(text);
      },
    });
    pi.registerTool(modelsTool(() => required().children!));
    pi.registerTool({ name: 'tell', label: 'Tell background agent', description: 'Send a message to a subagent. A running one gets it at its next tool boundary. A finished one you started is resumed with its earlier conversation, and its new report arrives automatically.',
      parameters: Type.Object({ id: Type.String(), message: Type.String() }),
      async execute(_id, args) { return result(await required().children!.tell(args.id, args.message)); },
    });
  }

  /** The settings page's options: every model Pi is logged in to, with the thinking levels it takes, sorted so each provider's models sit together. */
  const settingsOptions = (ctx: ExtensionContext, a: Active) => ({ chat: a.name, config: a.config, subagents: subagentsEnabled,
    models: ctx.modelRegistry.getAvailable().map(m => ({ name: `${m.provider}/${m.id}`, thinking: getSupportedThinkingLevels(m) })).sort((x, y) => x.name.localeCompare(y.name)),
    save: (config: ChatConfig) => { saveConfig(a.dir, config); syncSearch(config); } });
  const pickModel = async (ctx: ExtensionContext, role: 'compactor' | 'subagent') => {
    const a = required();
    if (ctx.mode !== 'tui') throw new Error('Choosing a model requires interactive Pi. Edit config.json in the chat directory instead.');
    const choice = await showModelPicker(ctx, role, settingsOptions(ctx, a));
    if (choice) ctx.ui.notify(`${role}: ${choice.provider}/${choice.model} (${choice.thinking}); applies to new calls.`, 'info');
  };
  const inspect = async (ctx: ExtensionContext, page: InspectorPage) => {
    if (inspectorController) return;
    const controller = new AbortController();
    try {
      const a = required();
      if (!subagentsEnabled && page === 'agents') throw new Error('Subagents are disabled.');
      if (ctx.mode !== 'tui') throw new Error('The inspector requires interactive Pi.');
      if (importing) throw new Error('Close the import dialog before opening the inspector.');
      inspectorController = controller;
      const signal = inspectorController.signal;
      const action = await showInspector(ctx, { chat: a.name, session: ctx.sessionManager.getSessionId(), children: a.children, usage: a.usage, memory: a.memory, page, signal,
        context: () => contextTokens,
        refreshUsage: () => { collectUsage(ctx); try { a.children?.collectUsage(); } catch (error) { ctx.ui.notify(`Could not save child usage: ${errorText(error)}`, 'error'); } },
      });
      if (signal.aborted) return;
      if (action === 'model' && subagentsEnabled) await pickModel(ctx, 'subagent');
      else if (action && action !== 'model' && a.children) await showAgentView(ctx, { id: action.open, children: a.children, signal });
    } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
    finally { if (inspectorController === controller) inspectorController = undefined; }
  };
  if (subagentsEnabled) {
    pi.registerShortcut(shortcut, { description: 'Inspect OptChat agents, usage and background activity', handler: ctx => inspect(ctx, 'agents') });
  }
  const optchatCompletions = ['settings', 'model', ...(subagentsEnabled ? ['agents', 'agents model'] : []), 'usage', 'activity', 'instructions', 'browse', 'import'];
  const command = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (importing) throw new Error('Close the import dialog before changing settings.');
    let action = args.trim();
    if (!action) {
      const a = active;
      action = await showMenu(ctx, brand, a && { chat: a.name, messages: a.memory.root.length, pending: a.memory.pending,
        compactor: a.config.compactor, ...(subagentsEnabled ? { agents: a.config.subagent } : {}), error: a.memory.lastError }, subagentsEnabled) ?? '';
    }
    if (action === 'import') {
      const a = required();
      if (!ctx.hasUI) throw new Error('/optchat import requires interactive Pi.');
      if (!ctx.isIdle() || a.children?.active || reports.length) throw new Error('Finish active work and pending reports before importing.');
      importing = true; importController = new AbortController(); let closed = false;
      status(ctx);
      const signal = importController.signal;
      importTask = (async () => {
        let job = pendingImport(a.dir);
        if (job) {
          const selected = await ctx.ui.select(`Paused ${job.mode} import · ${job.added} new messages`, ['Resume import', 'Discard staged import', 'Cancel'], { signal });
          if (selected === 'Discard staged import') {
            if (await ctx.ui.confirm('Discard import?', 'Original memory stays unchanged. Staged summaries will be removed.', { signal })) { signal.throwIfAborted(); discardImport(a.dir); }
            return;
          }
          if (selected !== 'Resume import') return;
        } else {
          const plan = await chooseImport(ctx, a.name, a.memory, `${a.config.compactor.provider}/${a.config.compactor.model} (${a.config.compactor.thinking})`, signal);
          if (!plan) return;
          signal.throwIfAborted();
          flush(); a.inbox.recover(a.memory); await checkpoints; await a.memory.close(); closed = true;
          signal.throwIfAborted();
          job = prepareImport(a.dir, a.memory, plan.entries, plan.mode);
          if (!job) return;
        }
        if (!closed) { await a.memory.close(); closed = true; }
        const compress = createCompressor(ctx.modelRegistry, () => a.config.compactor, message => {
          a.usage.compression(message, 'import', ctx.sessionManager.getSessionId());
        }, () => a.config.summaryAcceptBytes, undefined, () => a.config.compactorFallbacks ?? DEFAULT_COMPACTOR_FALLBACKS);
        const completed = await showProgress(ctx, job, (signal, progress) => runImport(a.dir, compress, signal, a.config.jobs, progress), signal);
        ctx.ui.notify(completed ? `Imported ${job.added} messages into ${a.name}. Previous memory retained at ${job.previous === '.' ? a.dir : join(a.dir, job.previous)}.`
          : 'Import paused. Use /optchat import to resume.', 'info');
      })();
      let failure: unknown;
      try { await importTask; } catch (error) { failure = error; }
      finally { importing = false; importTask = undefined; importController = undefined; ctx.ui.setWidget('optchat-import', undefined); }
      if (closed && !stopping) await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(BINDING, { name: a.name }); } });
      else status(ctx);
      if (failure) throw failure;
      return;
    }
    if (action === 'settings') {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('/optchat settings requires interactive Pi. Edit config.json in the chat directory instead.');
      return showSettings(ctx, settingsOptions(ctx, a));
    }
    if (action === 'model') return pickModel(ctx, 'compactor');
    if (action === 'agents model') {
      if (!subagentsEnabled) throw new Error('Subagents are disabled.');
      return pickModel(ctx, 'subagent');
    }
    if (action === 'agents' || action === 'usage' || action === 'activity') return inspect(ctx, action);
    if (action === 'instructions') {
      const a = required();
      const edited = await ctx.ui.editor(`${a.name} · AGENTS.md`, instructions(a.dir));
      if (edited !== undefined) { atomicWrite(join(a.dir, 'AGENTS.md'), edited); ctx.ui.notify(subagentsEnabled ? 'Saved. Applies to the next turn and newly spawned agents.' : 'Saved. Applies to the next turn.', 'info'); }
      return;
    }
    if (action === 'browse') {
      const a = required(), file = exportBrowser(a.memory, a.name, a.dir);
      // explorer.exe exits 1 even when it opened the file, so only its launch failing counts there.
      if (ctx.hasUI) execFile(isWindows ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [file], error => { if (error && (!isWindows || error.code === 'ENOENT')) ctx.ui.notify(`Open ${file}`, 'info'); });
      ctx.ui.notify(file, 'info'); return;
    }
    const validActions = optchatCompletions.join('|');
    if (action) throw new Error(`Use /optchat [${validActions}].`);
  };
  pi.registerCommand('optchat', { description: `Chat memory settings, models, ${subagentsEnabled ? 'agents, ' : ''}instructions, memory browser, and imports`,
    getArgumentCompletions: prefix => optchatCompletions.filter(s => s.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => { try { await command(args, ctx); } catch (error) { ctx.ui.notify(errorText(error), 'error'); } },
  });
}
