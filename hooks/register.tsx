// Claude Code Mods 2.1.296+. No host Node APIs run inside the Mod sandbox.
import { atom, read } from 'claude-code';
import type { EngineInterface, Register, Timer } from 'claude-code';
import type { TestProgressDiagnostic, TestProgressJob, TestProgressPanel } from '../types';
import { ACTIVE, labels, validateEnvelope, parseCommand, visibleModuleIds, moduleTitle, countSummary, diagnosticText,
  sanitizeText, sanitizeTail, plainTail, ansiSpans, statusGlyph, progressBar, progressSvg, outcomeText, summaryCounts, finishedWithFailure, compactPercent, compactCounts, clock,
  configStatus, SORTS, sortLabels, nextSort, sortModuleIds } from '../runner/module-presentation.mjs';

type $ = EngineInterface;
type Action = 'list' | 'start' | 'status' | 'logs' | 'cancel' | 'help' | 'paths';
const PANE = 'claude-test-progress';
const NARROW_COLUMNS = 60;
// Columns the band leaves free at the right, where the host draws its collapse control.
const BAND_RESERVE = 6;
const IDLE_POLL_TICKS = 10;
const LOG_ROWS = 12;
const empty = (): TestProgressPanel => ({ identity: '', generation: 0, sessionOwner: '', modules: {}, jobs: {},
  stateDiagnostics: {}, workspace: null, busy: false, lastError: '', registrationError: '', selectedLogs: null,
  logTail: [], logTop: null, chooseLogs: false, showHelp: false, sort: 'order', seenRuns: [], collector: null });
// The host holds what the pane draws, so a hot reload keeps the selection, the seen runs and the collector Node.
const panel = atom({ plugin: 'test-progress', key: 'panel' } as const, empty());
// Working copy: hooks change it, then publish it; drawings read the host's value and redraw when it changes.
let p = empty(), hydrated = false, published = '';
// Collector calls run one at a time; commands and buttons wait instead of being dropped.
let queue: Promise<unknown> = Promise.resolve(), queued = 0, idleTicks = 0, timer: Timer | null = null;
const errorText = (error: unknown) => String(error instanceof Error ? error.message : error);
async function hydrate($: $) {
  if (hydrated) return;
  const held = await read($, panel);
  if (!hydrated) {
    p = { ...empty(), ...held, busy: false };
    if (!SORTS.includes(p.sort)) p.sort = 'order';
    hydrated = true; published = JSON.stringify(p);
  }
}
async function publish($: $) {
  hydrated = true;
  const next = JSON.stringify(p);
  if (next === published) return;
  published = next;
  await $.state.set({ plugin: 'test-progress', key: 'panel' }, JSON.parse(next) as TestProgressPanel);
}
const visible = () => visibleModuleIds(p.modules, p.jobs, p.stateDiagnostics);
const enabled = () => visible().filter(id => p.modules[id]?.enabled);
const catalogue = () => JSON.stringify({ modules: p.modules, moduleConfig: p.workspace?.moduleConfig,
  stateBlocked: p.workspace?.stateBlocked, stateDiagnostics: p.stateDiagnostics });
const actionProjection = () => JSON.stringify({ catalogue: catalogue(), jobs: Object.keys(p.jobs).sort().map(id => {
  const job = p.jobs[id]!;
  return [id, job.runId, job.status, !!job.recoveryRequired, !!job.cancellable];
}) });
// Labels alone read best; a label shared by two visible modules gets its ID.
function displayNames() {
  const ids = visible(), count: Record<string, number> = {};
  for (const id of ids) { const label = p.modules[id]?.label ?? id; count[label] = (count[label] ?? 0) + 1; }
  return Object.fromEntries(ids.map(id => {
    const label = p.modules[id]?.label ?? id;
    return [id, (count[label] ?? 0) > 1 && label !== id ? `${label} (${id})` : label];
  }));
}
// The log shows a window of LOG_ROWS lines; with no top of its own it follows the end.
function logWindow() {
  const max = Math.max(0, p.logTail.length - LOG_ROWS);
  return { top: p.logTop === null ? max : Math.min(Math.max(0, p.logTop), max), max };
}
const closeLogs = () => { p.selectedLogs = null; p.logTail = []; p.logTop = null; };
const diagnostics = (id: string): TestProgressDiagnostic[] => [...(p.modules[id]?.diagnostics ?? []), ...(p.stateDiagnostics[id] ?? [])];
function serialized<T>(task: () => Promise<T>): Promise<T> {
  queued += 1;
  const run = queue.then(task).finally(() => { queued -= 1; });
  queue = run.catch(() => {});
  return run;
}
const liveJobs = () => Object.values(p.jobs).some(job => ACTIVE.has(job.status) || job.recoveryRequired);
// Idle, a query starts a Node only when something it read changed. Each answer names its sources
// (the state directory and the configuration files and module folders); every IDLE_CHECK_TICKS
// seconds the Mod compares them through the host's file system, with a query at least every
// IDLE_REFRESH_TICKS seconds (ten after a failed one). Without sources, or if the file system
// refuses, the panel polls every IDLE_POLL_TICKS seconds instead.
const IDLE_CHECK_TICKS = 2;
const IDLE_REFRESH_TICKS = 300;
const absolutePath = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0') &&
  (value.startsWith('/') || /^[a-z]:\\/i.test(value));
let sources: { identity: string; state: string; paths: string[] } | null = null;
let baseline: string | null = null, refreshTicks = 0;
function rememberSources(value: { state?: unknown; paths?: unknown } | undefined) {
  const paths = Array.isArray(value?.paths) ? value.paths : null;
  sources = absolutePath(value?.state) && paths && paths.length <= 256 && paths.every(absolutePath)
    ? { identity: p.identity, state: value.state, paths } : null;
}
async function fingerprint($: $) {
  const current = sources;
  if (!current || current.identity !== p.identity) return null;
  try {
    const rows = (await $.fs.list(current.state)).map(entry => `${entry.name}|${entry.kind}|${entry.size}|${entry.mtimeMs}`).sort();
    for (const path of current.paths) {
      const info = await $.fs.stat(path).catch(() => null);
      // A folder counts by presence: its own time moves with every file a test writes in it.
      rows.push(`${path}|${!info ? 'absent' : info.kind === 'dir' ? 'dir' : `${info.kind}|${info.size}|${info.mtimeMs}`}`);
    }
    return rows.join('\n');
  } catch { return null; }
}
// Poll every second only while something can change without us: an unseen identity or a live job.
async function pollDue($: $) {
  if (!p.workspace || liveJobs()) { idleTicks = 0; return true; }
  const ticks = ++idleTicks, refresh = --refreshTicks <= 0;
  if (!refresh && ticks % IDLE_CHECK_TICKS) return false;
  const print = refresh ? null : await fingerprint($);
  const due = refresh || (print === null ? ticks >= IDLE_POLL_TICKS : print !== baseline);
  if (due) idleTicks = 0;
  return due;
}
// While a job is live, one collector started once streams each status change (`watch`),
// instead of a Node started every second. A watcher that stops answering, or one the host
// cannot start, falls back to the per-second query.
const WATCH_STALE_MS = 5000;
const WATCH_RETRY_MS = 60000;
type Watcher = { identity: string; logs: string; seenAt: number; stop: () => void };
let watcher: Watcher | null = null, watchBlockedUntil = 0;
function stopWatcher() {
  const current = watcher;
  watcher = null;
  current?.stop();
}
function applyEnvelope(data: ReturnType<typeof validateEnvelope>) {
  p.modules = data.modules; p.jobs = data.jobs; p.workspace = data.workspace; p.stateDiagnostics = data.stateDiagnostics;
  rememberSources(data.sources);
  const selected = p.selectedLogs && p.jobs[p.selectedLogs.id];
  if (p.selectedLogs && selected?.runId === p.selectedLogs.runId && Array.isArray(selected.logTail)) p.logTail = sanitizeTail(selected.logTail);
}
async function applyWatched($: $, self: Watcher, line: string) {
  if (watcher !== self) return;
  await synchronizeIdentity($);
  if (p.identity !== self.identity) { stopWatcher(); return; }
  let data;
  try { data = validateEnvelope(JSON.parse(line)); } catch { return; }
  applyEnvelope(data);
  await recordHistory($, self.identity.split('\n')[0] ?? '', data.jobs);
  p.lastError = data.ok ? '' : data.error ?? 'O coletor encerrou a observação.';
  if (await paneShown($)) acknowledge();
  else await autoOpen($);
  await publish($);
}
// True while a watcher for this identity and log selection runs or was just started.
function watch($: $, logs: string) {
  const direct = p.collector?.identity === p.identity ? p.collector : null;
  if (!direct || Date.now() < watchBlockedUntil) return false;
  if (watcher?.identity === p.identity && watcher.logs === logs) return true;
  stopWatcher();
  const [cwd = '', owner = ''] = p.identity.split('\n');
  let stream: ReturnType<$['process']['spawn']>;
  try {
    // A 1 MB young generation keeps this long-lived Node small (LONG_LIVED_NODE_FLAGS).
    stream = $.process.spawn({ argv: [direct.path, '--max-semi-space-size=1', `${$.plugin.root}/runner/cli.mjs`, 'watch',
      '--cwd', cwd, '--owner', owner, '--module', logs], env: { TEST_PROGRESS_NODE_SOURCE: direct.source } });
  } catch { watchBlockedUntil = Date.now() + WATCH_RETRY_MS; return false; }
  const self: Watcher = { identity: p.identity, logs, seenAt: Date.now(),
    stop: () => { void stream.return({ code: null, signal: null }).catch(() => {}); } };
  watcher = self;
  void (async () => {
    let buffer = '', lines = 0;
    try {
      for await (const chunk of stream) {
        if (watcher !== self) break;
        if (chunk.stream !== 'stdout') continue;
        buffer += chunk.text;
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          lines++; self.seenAt = Date.now();
          await serialized(() => applyWatched($, self, line));
        }
      }
    } catch { /* The per-second query takes over. */ }
    finally {
      if (watcher === self) watcher = null;
      if (!lines) watchBlockedUntil = Date.now() + WATCH_RETRY_MS;
    }
  })();
  return true;
}
const validCollector = (value: { path?: unknown; source?: unknown } | undefined): value is { path: string; source: string } =>
  typeof value?.path === 'string' && !value.path.includes('\0') && (value.path.startsWith('/') || /^[a-z]:\\/i.test(value.path)) &&
  typeof value.source === 'string' && /^[\w-]{1,32}$/.test(value.source);
// The bootstrap's Node is kept between sessions for the same folder, PATH and override, so a new
// session queries it directly instead of starting PowerShell or bash first. A Node that no longer
// answers is forgotten, and that query goes through the bootstrap.
const COLLECTORS = 'collectors';
async function collectorKey($: $, cwd: string) {
  try {
    const [path, override] = await Promise.all([$.env.get('PATH').then(value => value ?? $.env.get('Path')), $.env.get('TEST_PROGRESS_NODE')]);
    return JSON.stringify([cwd, path ?? null, override ?? null]);
  } catch { return null; }
}
const collectorsOf = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? { ...value } as Record<string, { path?: unknown; source?: unknown }> : {};
async function storedCollectors($: $) {
  return collectorsOf(await $.store.get(COLLECTORS).catch(() => undefined));
}
// Read-modify-write of one store key that sessions share; `change` answers the new value, or undefined to
// leave the key as it is. From Claude Code 2.1.333 the write lands only while the key stands at the version
// it was read at, and a session that lost the race reads again; an older engine writes as before, the last
// writer winning. A failed read rejects with nothing written: an empty read written back would erase the rest.
const STORE_TRIES = 3;
async function changeStore($: $, key: string, change: (value: unknown) => unknown) {
  if (!await engineAtLeast($, 2001333)) {
    const next = change(await $.store.get(key));
    if (next !== undefined) await $.store.set(key, next);
    return;
  }
  for (let tries = 0; tries < STORE_TRIES; tries++) {
    const held = await $.store.get(key, { isVersioned: true });
    const next = change(held.value);
    if (next === undefined) return;
    if ((await $.store.set(key, next, { ifVersion: held.version })).isSet) return;
  }
  throw new Error(`${key}: outras sessões gravaram ao mesmo tempo ${STORE_TRIES} vezes`);
}
async function rememberedCollector($: $, key: string | null) {
  if (!key) return null;
  const value = (await storedCollectors($))[key];
  if (!validCollector(value)) return null;
  p.collector = { identity: p.identity, path: value.path, source: value.source };
  return p.collector;
}
async function keepCollector($: $, key: string | null, value: { path: string; source: string }) {
  if (!key) return;
  // The newest 32 folders stay; each entry is a path and a source label.
  await changeStore($, COLLECTORS, stored => {
    const kept = Object.entries(collectorsOf(stored)).filter(([entry]) => entry !== key).slice(-31);
    return Object.fromEntries([...kept, [key, { path: value.path, source: value.source }]]);
  }).catch(() => {});
}
async function forgetCollector($: $, key: string | null) {
  if (!key) return;
  await changeStore($, COLLECTORS, stored => {
    const all = collectorsOf(stored);
    if (!(key in all)) return undefined;
    delete all[key];
    return all;
  }).catch(() => {});
}
// Run history: each finished run (completed or failed) of a folder, kept between sessions in the store,
// because the collector's state lives under the temp folder and only per session. The tool's history
// action answers it as named series, a shape the built-in easel mod charts under the result unasked.
// Cancelled and error runs say nothing about the suite and stay out.
const HISTORY = 'history', HISTORY_RUNS = 50, HISTORY_FOLDERS = 32;
type HistoryRun = { runId: string; endedAt: string; status: 'completed' | 'failed'; passed: number; failed: number; skipped: number; durationMs: number | null };
type HistoryFolder = Record<string, HistoryRun[]>;
const recorded = new Set<string>();
const historyOf = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, HistoryFolder> : {};
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
function historyRun(job: TestProgressJob): HistoryRun | null {
  if (job.status !== 'completed' && job.status !== 'failed') return null;
  const ended = Date.parse(job.endedAt ?? ''), started = Date.parse(job.startedAt ?? '');
  if (!Number.isFinite(ended)) return null;
  return { runId: job.runId, endedAt: new Date(ended).toISOString(), status: job.status, passed: count(job.passed),
    failed: count(job.failed), skipped: count(job.skipped), durationMs: Number.isFinite(started) && ended >= started ? ended - started : null };
}
// Writes only runs this module has not recorded yet, so the once-a-second refresh reads the store once per run.
// A failed read writes nothing: an empty read written back would erase every folder. Before Claude Code
// 2.1.333 two sessions writing at the same moment can still lose one run, and it is not written again.
async function recordHistory($: $, cwd: string, jobs: Record<string, TestProgressJob>) {
  if (!cwd) return;
  const fresh = Object.values(jobs).flatMap(job => {
    const run = historyRun(job), key = `${cwd}\n${job.moduleId}\n${job.runId}`;
    return run && !recorded.has(key) ? [{ key, moduleId: job.moduleId, run }] : [];
  });
  if (!fresh.length) return;
  for (const { key } of fresh) recorded.add(key);
  try {
    await changeStore($, HISTORY, stored => {
      const all = historyOf(stored);
      const folder: HistoryFolder = { ...all[cwd] };
      for (const { moduleId, run } of fresh) {
        const runs = Array.isArray(folder[moduleId]) ? folder[moduleId].filter(item => item?.runId !== run.runId) : [];
        folder[moduleId] = [...runs, run].sort((a, b) => a.endedAt.localeCompare(b.endedAt)).slice(-HISTORY_RUNS);
      }
      // The newest 32 folders stay, the one just written last.
      const kept = Object.entries(all).filter(([entry]) => entry !== cwd).slice(-(HISTORY_FOLDERS - 1));
      return Object.fromEntries([...kept, [cwd, folder]]);
    });
  } catch (error) {
    for (const { key } of fresh) recorded.delete(key);
    $.ui.log(`Histórico não gravado: ${errorText(error)}`, { to: 'debug' });
  }
}
async function historyAnswer($: $, moduleId: string) {
  const folder = historyOf(await $.store.get(HISTORY).catch(() => undefined))[await $.session.cwd()] ?? {};
  const modules = (moduleId === 'all' ? Object.keys(folder).sort() : [moduleId])
    .flatMap(id => { const runs = folder[id]; return Array.isArray(runs) && runs.length ? [{ id, runs }] : []; });
  if (!modules.length) return `Sem histórico ${moduleId === 'all' ? 'neste diretório' : `do módulo ${moduleId}`}: ` +
    'só execuções concluídas (completed ou failed) entram, a partir desta versão do Test Progress.';
  const metrics = ['passed', 'failed', 'skipped'] as const;
  const series = modules.flatMap(({ id, runs }) => metrics
    // Skipped tests are drawn only where some run had any.
    .filter(metric => metric !== 'skipped' || runs.some(run => run[metric] > 0))
    .map(metric => ({ name: moduleId === 'all' ? `${id} ${metric}` : metric, data: runs.map(run => [run.endedAt, run[metric]]) })));
  return JSON.stringify({ series });
}
const duration = (ms: number | undefined) => typeof ms === 'number' ? `${Math.floor(ms / 1000)}s` : 'desconhecida';
function startAllowed(id: string) {
  const job = p.jobs[id];
  return !p.busy && p.workspace?.moduleConfig?.status === 'valid' && !p.workspace?.stateBlocked &&
    !p.stateDiagnostics['*']?.length && p.modules[id]?.enabled === true && p.modules[id]?.directoryPresent === true &&
    !diagnostics(id).length && !(job && ACTIVE.has(job.status)) && !job?.recoveryRequired;
}
const allAllowed = () => enabled().length > 0 && enabled().every(startAllowed);
const failedIds = () => enabled().filter(id => finishedWithFailure(p.jobs[id]));
const failedAllowed = () => failedIds().length > 0 && failedIds().every(startAllowed);
// Opening or using the pane acknowledges the runs it shows, so the band can step aside.
function acknowledge() {
  const seen = new Set(p.seenRuns);
  for (const job of Object.values(p.jobs)) seen.add(job.runId);
  if (seen.size !== p.seenRuns.length) p.seenRuns = [...seen].slice(-200);
}
function shortSummary(id: string) {
  const job = p.jobs[id];
  if (!job) return `${moduleTitle(id, p.modules[id])}: sem execução`;
  const counts = compactCounts(job).map(count => count.text).join(' ');
  return `${moduleTitle(id, p.modules[id])}: ${statusGlyph(job).glyph} ${compactPercent(job)} · ${labels[job.status] ?? job.status}${counts ? ` · ${counts}` : ''}`;
}
function textSummary() {
  const rows = ['Test Progress', ...(p.sessionOwner ? [`owner=${p.sessionOwner}`] : [])];
  for (const id of visible()) {
    const job = p.jobs[id];
    rows.push(shortSummary(id), `  linguagem=${p.modules[id]?.language ?? 'não informada'}`);
    if (!p.modules[id]?.enabled) rows.push('  Módulo removido/desativado.');
    for (const item of diagnostics(id)) rows.push(`  Diagnóstico: ${diagnosticText(item)}`);
    if (!job) continue;
    rows.push(`  ${countSummary(job)}; passed=${job.passed ?? 0}, failed=${job.failed ?? 0}, skipped=${job.skipped ?? 0}`,
      `  origem=${job.source}; fase=${job.phase}; exitCode=${job.exitCode ?? 'ainda desconhecido'}`,
      `  duração=${duration(job.elapsedMs)}; último sinal do executor=${job.heartbeatAt ?? 'ainda não observado'}`,
      `  última saída=${job.lastOutputAt ?? 'não observada'}; último progresso reconhecido=${job.lastProgressAt ?? 'não observado'}`,
      `  runId=${job.runId}; log=${job.logPath ?? 'não disponível'}`);
    if (job.collectorRuntime) rows.push(`  Node coletor=${job.collectorRuntime.version} (${job.collectorRuntime.source})`);
    if (job.nodeRuntime) rows.push(`  Node da suíte=${job.nodeRuntime.version} (${job.nodeRuntime.source}); .nvmrc=${job.nodeRuntime.nvmrc ?? 'ausente'}`);
    if (job.error) rows.push(`  ${job.error}`);
  }
  if (!visible().length) rows.push('Nenhum módulo ativado neste workspace.', 'Configure .claude/test-progress.json; consulte /test-progress help.');
  rows.push(`Cadastro: ${configStatus[p.workspace?.moduleConfig?.status ?? ''] ?? 'não consultado'} · .claude/test-progress.json`);
  if (p.workspace?.error) rows.push(`Configuração: ${p.workspace.error}`);
  for (const item of p.workspace?.moduleConfig?.diagnostics ?? []) rows.push(`Configuração: ${diagnosticText(item)}`);
  for (const item of p.stateDiagnostics['*'] ?? []) rows.push(`Estado: ${diagnosticText(item)}`);
  if (p.lastError) rows.push(`Erro: ${p.lastError}`);
  if (p.registrationError) rows.push(`Registro: ${p.registrationError}`);
  return rows.join('\n');
}
async function synchronizeIdentity($: $) {
  await hydrate($);
  const cwd = await $.session.cwd(), owner = await $.session.id();
  const key = `${cwd}\n${owner}`;
  if (p.identity !== key) {
    // A new identity starts clean, but the collector Node it bootstrapped, the registration outcome and the ordering stay.
    p = { ...empty(), identity: key, generation: p.generation + 1, sessionOwner: owner,
      registrationError: p.registrationError, collector: p.collector, busy: p.busy, sort: p.sort };
  }
  return { cwd, owner, generation: p.generation };
}
async function collect($: $, action: Action = 'status', moduleId = 'all'): Promise<unknown> {
  const context = await synchronizeIdentity($);
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(context.cwd);
  // After one bootstrap, call the Node it selected directly: no shell, no PATH/nvm probing.
  let key: string | null | undefined;
  const keyOf = async () => key === undefined ? (key = await collectorKey($, context.cwd)) : key;
  const direct = p.collector?.identity === p.identity ? p.collector : await rememberedCollector($, await keyOf());
  // What the files looked like before this query; an answer makes it the idle baseline.
  const print = await fingerprint($);
  const settle = (ok: boolean) => { baseline = print; refreshTicks = ok ? IDLE_REFRESH_TICKS : IDLE_POLL_TICKS; };
  let argv: string[];
  if (direct) argv = [direct.path, `${$.plugin.root}/runner/cli.mjs`, action,
    '--cwd', context.cwd, '--owner', context.owner, '--module', moduleId];
  else if (windows) {
    const override = await $.env.get('TEST_PROGRESS_POWERSHELL'), systemRoot = await $.env.get('SystemRoot');
    argv = [override || (systemRoot ? `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe'),
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${$.plugin.root}/scripts/run-collector.ps1`,
      '-Action', action, '-Cwd', context.cwd, '-Owner', context.owner, '-Module', moduleId];
  } else argv = ['bash', `${$.plugin.root}/scripts/run-collector.sh`, action,
    '--cwd', context.cwd, '--owner', context.owner, '--module', moduleId];
  const init = { timeoutMs: action === 'start' ? 60000 : windows ? 15000 : 5000,
    ...(direct ? { env: { TEST_PROGRESS_NODE_SOURCE: direct.source } } : {}) };
  // A stale cached Node falls back to the bootstrap once; a start is never repeated.
  const fallback = async () => { p.collector = null; await forgetCollector($, await keyOf()); return !!direct && action !== 'start'; };
  const changed = () => new Error('A sessão mudou durante a consulta. Atualize para ver os jobs desta sessão.');
  let response;
  try { response = await $.process.run(argv, init); }
  catch (error) {
    await synchronizeIdentity($);
    if (context.generation !== p.generation) throw changed();
    if (direct && await fallback()) return collect($, action, moduleId);
    settle(false);
    throw error;
  }
  await synchronizeIdentity($);
  if (context.generation !== p.generation) throw changed();
  let raw: unknown;
  try { raw = JSON.parse(response.stdout.trim()); }
  catch {
    if (direct && await fallback()) return collect($, action, moduleId);
    settle(false);
    throw new Error(sanitizeText(response.stderr).trim().slice(0, 1024) || `Coletor retornou resposta inválida (exit ${response.exitCode}); requer Node 14+ local.`);
  }
  let data;
  try { data = validateEnvelope(raw); } catch (error) { settle(false); throw error; }
  if (!direct && validCollector(data.collector)) {
    p.collector = { identity: p.identity, path: data.collector.path, source: data.collector.source };
    await keepCollector($, await keyOf(), p.collector);
  }
  // Error envelopes still carry the valid catalogue and persistent jobs.
  applyEnvelope(data);
  await recordHistory($, context.cwd, data.jobs);
  settle(data.ok && response.exitCode === 0);
  if (!data.ok || response.exitCode !== 0) {
    const actionErrors = Object.entries(data.actionResults ?? {}).filter(([, result]) => !result.ok)
      .map(([id, result]) => `${id}: ${result.error ?? 'ação recusada'}`).join('\n');
    // The envelope rides along: the model tool answers with it, catalogue and diagnostics included.
    throw Object.assign(new Error(data.error ?? (actionErrors || `Coletor encerrou com código ${response.exitCode}.`)), { envelope: data });
  }
  p.lastError = '';
  return data;
}
type Expected = { generation: number; projection: string };
function perform($: $, action: Action, moduleId = 'all', expected: Expected | null = null) {
  return serialized(() => performNow($, action, moduleId, expected));
}
// The collector starts one ID or all; a rerun of the failed modules starts each in turn after one check.
function startFailed($: $, expected: Expected) {
  return serialized(async () => {
    await hydrate($);
    p.busy = true; await publish($);
    try {
      await synchronizeIdentity($);
      await collect($, 'status');
      if (p.generation !== expected.generation || actionProjection() !== expected.projection) throw new Error('O cadastro ou a execução mudou. Revise os módulos antes de agir.');
      p.busy = false;
      const ids = failedIds(), allowed = failedAllowed();
      p.busy = true;
      if (!allowed) throw new Error('Início indisponível. Confira os diagnósticos e jobs ativos.');
      for (const id of ids) await collect($, 'start', id);
    } catch (error) { p.lastError = errorText(error); }
    finally { p.busy = false; await publish($); }
  });
}
async function performNow($: $, action: Action, moduleId: string, expected: Expected | null) {
  await hydrate($);
  p.busy = true; await publish($);
  try {
    await synchronizeIdentity($);
    if (expected && (p.generation !== expected.generation || actionProjection() !== expected.projection)) throw new Error('A seleção mudou. Atualize o painel antes de agir.');
    if (expected && ['start', 'cancel', 'logs'].includes(action)) {
      // Refresh before rendered actions; never act on a renamed module or a replaced run silently.
      await collect($, 'status');
      if (p.generation !== expected.generation || actionProjection() !== expected.projection) throw new Error('O cadastro ou a execução mudou. Revise o módulo antes de agir.');
      if (action === 'start') {
        p.busy = false;
        const allowed = moduleId === 'all' ? allAllowed() : startAllowed(moduleId);
        p.busy = true;
        if (!allowed) throw new Error('Início indisponível. Confira os diagnósticos e jobs ativos.');
      }
    }
    await collect($, action, moduleId);
    if (action === 'logs') {
      const job = p.jobs[moduleId];
      if (moduleId === 'all') { closeLogs(); p.chooseLogs = true; }
      else if (job) { p.selectedLogs = { id: moduleId, runId: job.runId }; p.logTail = sanitizeTail(job.logTail); p.logTop = null; p.chooseLogs = false; }
    }
  } catch (error) { p.lastError = errorText(error); }
  finally { p.busy = false; await publish($); }
}
const HELP = [
  '/test-progress — abre ou fecha o painel; não inicia testes.',
  '/test-progress list — lista módulos ativados, IDs, linguagens e diagnósticos.',
  '/test-progress start <id|all> — inicia explicitamente os módulos ativados.',
  '/test-progress status [id|all] — consulta o estado.',
  '/test-progress logs [id|all] — consulta os logs; escolha um ID no painel.',
  '/test-progress cancel [id|all] — cancela jobs ativos/recuperáveis desta sessão.',
  '/test-progress help | paths — ajuda e caminhos instalados.',
  'Acrescente --text para resposta textual, inclusive no modo headless.',
  'Cadastro: <diretório da sessão>/.claude/test-progress.json.',
  'Windows: PowerShell 5.1/7; cancelamento da árvore por Job Object.',
  'Percentual = testes resolvidos / testes conhecidos. Total parcial pode crescer.',
  'Cobertura de código e estimativa de tempo não são calculadas.',
].join('\n');
const LEGEND = ['● rodando  ✓ ok  ✗ falhou  ■ cancelado  ! erro ou órfão  ○ sem execução',
  '▶ iniciar  ↻ reinicia os com erro  ■ cancelar  nome abre o log  × fecha o log  ~ total parcial',
  '⇅ ordena: cadastro → nome → recentes → atenção (falhas primeiro)',
  'A roda do mouse rola o log aberto; ↓ volta ao fim.',
  'S/E/T: módulos com sucesso / com erro / total',
  '✓ passaram  ✗ falharam  ⊘ ignorados',
  '/test-progress help lista os comandos.'];
// The app's wheel scrolls its pane, not the log's window (see the log header).
const APP_SCROLL = '↑ volta uma página do log aberto; ↓ volta ao fim.';
function textLogs(moduleId: string) {
  const ids = moduleId === 'all' ? Object.keys(p.jobs).sort() : [moduleId];
  return ids.flatMap(id => { const job = p.jobs[id]; return job ? [`LOGS · ${id} · ${job.runId}\n${plainTail(job.logTail).join('\n')}`] : []; }).join('\n\n');
}
// The app surfaces read a command's text as Markdown, which eats Windows backslashes and pairs of _ or *.
// A fence keeps it as written; the terminal prints it as is.
async function verbatim($: $, text: string) {
  try {
    const surfaces = await $.session.surfaces();
    if (!surfaces.length || surfaces.includes('terminal')) return text;
  } catch { return text; }
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(run => run.length + 1)));
  // The app writes the command's name before the text, so the fence opens on a line of its own.
  return `\n${fence}text\n${text}\n${fence}`;
}
// A Windows toast; title and text arrive through the environment, never the script.
const WINDOWS_TOAST = [
  "$m = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "$x = $m::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$t = $x.GetElementsByTagName('text')",
  "[void]$t.Item(0).AppendChild($x.CreateTextNode($env:TEST_PROGRESS_NOTIFY_TITLE))",
  "[void]$t.Item(1).AppendChild($x.CreateTextNode($env:TEST_PROGRESS_NOTIFY_TEXT))",
  // Under the Claude app's own ID where the desktop app is installed, else PowerShell's.
  "$p = Get-AppxPackage -Name Claude -ErrorAction SilentlyContinue | Select-Object -First 1",
  "$id = if ($p) { $p.PackageFamilyName + '!Claude' } else { '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe' }",
  "$m::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))",
].join('; ');
// Only where the session draws on no terminal: there the terminal's channel already wrote, or chose not to.
async function systemNotify($: $, title: string, text: string) {
  try {
    const surfaces = await $.session.surfaces();
    if (!surfaces.length || surfaces.includes('terminal')) return false;
    const cwd = await $.session.cwd();
    let argv: string[];
    if (/^[a-z]:[\\/]|^\\\\/i.test(cwd)) {
      const systemRoot = await $.env.get('SystemRoot');
      argv = [systemRoot ? `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe',
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_TOAST];
    } else argv = ['notify-send', '--app-name=Test Progress', title, text];
    const result = await $.process.run(argv, { timeoutMs: 15000,
      env: { TEST_PROGRESS_NOTIFY_TITLE: title, TEST_PROGRESS_NOTIFY_TEXT: text } });
    return result.exitCode === 0;
  } catch { return false; }
}
// Typeahead for the command's arguments, read from the last published state: nothing waits on the collector.
type Suggestion = { text: string; label?: string; description?: string };
const ACTIONS: [Action, string][] = [['start', 'Inicia um módulo ou todos'], ['status', 'Consulta o estado'],
  ['logs', 'Consulta o log de um módulo'], ['cancel', 'Cancela a execução ativa'], ['list', 'Lista módulos e IDs'],
  ['help', 'Comandos do Test Progress'], ['paths', 'Caminhos instalados']];
const cancellable = (id: string) => { const job = p.jobs[id]; return !!job && (ACTIVE.has(job.status) || !!job.recoveryRequired && !!job.cancellable); };
function moduleSuggestions(action: Action): Suggestion[] {
  const names = displayNames();
  const row = (id: string): Suggestion => {
    const job = p.jobs[id], state = job && ACTIVE.has(job.status) ? ' · em execução' : job?.recoveryRequired ? ' · órfão' : '';
    return { text: id, description: `${names[id] ?? id}${state}` };
  };
  // Starts reach enabled modules only; a cancel, the runs it can stop; status and logs, all the pane shows.
  const ids = action === 'start' ? enabled() : action === 'cancel' ? visible().filter(cancellable) : visible();
  const all = action === 'start' ? enabled().length > 0 : action === 'cancel' ? ids.length > 0 : true;
  return [...ids.map(row), ...all ? [{ text: 'all', description: action === 'start' ? 'Todos os módulos ativados' : 'Todos os módulos' }] : []];
}
function argumentSuggestions(before: string, token: string): Suggestion[] | null {
  const words = before.trim().split(/\s+/);
  if (words[0] !== '/test-progress') return null;
  if (token.startsWith('-')) return words.includes('--text') ? [] : [{ text: '--text', description: 'Resposta em texto' }];
  const args = words.slice(1).filter(word => word !== '--text');
  const wanted = token.toLowerCase(), prefix = (text: string) => text.toLowerCase().startsWith(wanted);
  // A module is found by its ID's start or the start of a word in its label.
  const named = (id: string) => prefix(id) || (p.modules[id]?.label ?? '').split(/[^\p{L}\p{N}-]+/u).some(prefix);
  if (!args.length) {
    // Cancel only while a run of this session can be stopped.
    const live = visible().some(cancellable);
    const actions = ACTIONS.filter(([action]) => prefix(action) && (action !== 'cancel' || live)).map(([text, description]) => ({ text, description }));
    // A module named here completes the whole command: its log while it runs, else a start.
    const names = displayNames();
    const shortcuts = visible().filter(named).flatMap((id): Suggestion[] => {
      const job = p.jobs[id];
      if (job && ACTIVE.has(job.status)) return [{ text: `logs ${id}`, label: names[id] ?? id, description: `logs ${id} · em execução` }];
      return p.modules[id]?.enabled ? [{ text: `start ${id}`, label: names[id] ?? id, description: `start ${id}` }] : [];
    });
    return [...actions, ...shortcuts];
  }
  const action = args[0] as Action;
  if (args.length > 1 || !['start', 'status', 'logs', 'cancel'].includes(action)) return [];
  return moduleSuggestions(action).filter(row => prefix(row.text) || row.text !== 'all' && named(row.text));
}
// A dim hint after the caret on the command's draft: the modules an action reaches, once the action
// is typed whole, or the rest of the one row the typed start names. The bare command keeps the
// engine's own argument hint. Paint only: Enter sends what was typed, Tab takes the row.
const MODULE_ACTIONS: readonly string[] = ['start', 'status', 'logs', 'cancel'];
// One line: as many IDs as fit, how many more, then `all`.
const HINT_WIDTH = 60;
function moduleList(action: Action): string {
  const rows = moduleSuggestions(action).map(row => row.text);
  const all = rows.at(-1) === 'all' ? ['all'] : [], ids = all.length ? rows.slice(0, -1) : rows;
  const shown: string[] = [];
  for (const id of ids) {
    if (shown.length && [...shown, id, '…+99', ...all].join(' | ').length > HINT_WIDTH) break;
    shown.push(id);
  }
  const more = ids.length - shown.length;
  return [...shown, ...more ? [`…+${more}`] : [], ...all].join(' | ');
}
function promptHint(text: string): string {
  const start = text.search(/\S*$/), token = text.slice(start);
  const rows = argumentSuggestions(text.slice(0, start), token);
  if (!rows?.length) return '';
  const args = text.slice(0, start).trim().split(/\s+/).slice(1).filter(word => word !== '--text');
  if (!token) return args.length === 1 && MODULE_ACTIONS.includes(args[0]!) ? moduleList(args[0] as Action) : '';
  // An action typed whole already says what follows it: its modules, past the space still to type.
  if (!args.length && MODULE_ACTIONS.includes(token)) {
    const list = moduleList(token as Action);
    return list ? ` ${list}` : '';
  }
  const wanted = token.toLowerCase(), matches = rows.filter(row => row.text.toLowerCase().startsWith(wanted));
  return matches.length === 1 ? matches[0]!.text.slice(token.length) : '';
}
// virtualText came with 2.1.300; set in session.start.
let canHint = false;
async function paneShown($: $) {
  try { return (await $.ui.panes()).some(pane => pane.id === PANE && pane.isShown); } catch { return false; }
}
// Runs whose failure already opened the pane once; closing it keeps it closed for those runs.
const autoOpened = new Set<string>();
// Once nothing is running, unseen failures open the pane on the first failed module's log, without
// taking the keyboard. Passing runs never open it. Runs only by the tick, inside its serialized task.
// The host may hold the pane until the terminal is wide enough; the band still reports meanwhile.
async function autoOpen($: $) {
  if (Object.values(p.jobs).some(job => ACTIVE.has(job.status))) return;
  const failed = visible().filter(id => { const job = p.jobs[id]; return !!job && finishedWithFailure(job) &&
    !p.seenRuns.includes(job.runId) && !autoOpened.has(job.runId); });
  if (!failed.length) return;
  for (const id of failed) autoOpened.add(p.jobs[id]!.runId);
  // A native notification reaches the person away from the terminal, or where the pane waits for width.
  // Their own channel and Notification hooks decide; a refusal or a missing channel changes nothing here.
  const names = displayNames();
  const notice = failed.map(id => { const count = p.jobs[id]!.failed ?? 0; return `${names[id] ?? id} (${count ? `${count} ✗` : 'erro'})`; });
  // With no terminal (the desktop app) only Notification hooks run and nothing native is written:
  // the system's own notifier stands in, and a toast in the app where none answers.
  const text = `Falharam: ${notice.join(', ')}`;
  void Promise.resolve().then(() => $.ui.notify(text, { title: 'Test Progress' })).catch(() => null)
    .then(async sent => { if (!sent?.isSent && !await systemNotify($, 'Test Progress', text)) $.ui.toast(text, { timeoutMs: 10000 }); })
    .catch(() => {});
  try {
    if ((await $.ui.panes()).some(pane => pane.id === PANE)) return;
    const first = failed[0]!;
    await collect($, 'logs', first);
    const job = p.jobs[first];
    if (job) { p.selectedLogs = { id: first, runId: job.runId }; p.logTail = sanitizeTail(job.logTail); p.logTop = null; p.chooseLogs = false; }
    await $.ui.open({ id: PANE, title: 'Test Progress' });
  } catch { /* No pane in this surface: the band and the command remain. */ }
}
// The model's own tool: the same collector, queue and state as the pane, without Bash. Its schema is
// listed from the first prompt (isDeferred: false); the run-tests skill stays as the Bash fallback.
const TOOL = 'tests', TOOL_NAME = 'mcp__test-progress__tests', TOOL_TITLE = 'Test Progress';
const TOOL_ACTIONS = ['list', 'start', 'status', 'logs', 'cancel', 'history'] as const;
type ToolAction = typeof TOOL_ACTIONS[number];
const TOOL_SPEC = {
  name: TOOL,
  description: 'Roda e acompanha pelo coletor do Test Progress as suítes cadastradas em .claude/test-progress.json, ' +
    'no mesmo estado do painel e da faixa desta sessão, sem Bash. Use para a suíte inteira de um módulo, a pedido ' +
    'ou para conferir uma mudança; não para um teste ou arquivo isolado. list: módulos, IDs, labels e diagnósticos. ' +
    'start: inicia um ID ou all; um módulo em preparing/running não reinicia, acompanhe-o. status: repita, espaçado ' +
    'pelo porte da suíte, até jobs.<id>.status sair de preparing/running; relate passed, failed, skipped, total e ' +
    'exitCode. logs: jobs.<id>.logTail, para citar falhas. cancel: cancela; confirme com status. Responde o JSON do ' +
    'coletor. history: as últimas 50 execuções concluídas de um ID ou de all neste diretório, guardadas entre sessões, como ' +
    'séries de passed, failed e skipped por fim da execução. A partir de 3 execuções o Claude Code pode desenhar o ' +
    'gráfico embaixo do resultado sem avisar você: não diga se houve gráfico; resuma em poucas linhas a última ' +
    'execução e a tendência de cada módulo. Diagnóstico, cadastro ou recoveryRequired: carregue a skill test-progress:configure.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: TOOL_ACTIONS },
    module: { type: 'string', description: 'ID do módulo ou "all" (padrão). list ignora.' },
  } },
  isDeferred: false,
};
const SUBAGENT_REFUSAL = 'Este agente roda em outro diretório que o painel desta sessão, e a ferramenta só atende o ' +
  'diretório do painel. Carregue a skill test-progress:run-tests e rode o coletor pelo Bash com o seu próprio --cwd.';
// Before 2.1.296 a subagent's $ answers the session's folder, so its own folder is unknown: refuse it the same way.
const SUBAGENT_UNKNOWN = 'Esta versão do Claude Code não informa o diretório de um subagente, e a ferramenta só atende o ' +
  'diretório do painel. Carregue a skill test-progress:run-tests e rode o coletor pelo Bash com o seu próprio --cwd.';
// Whether the engine is at least 2.1.<patch>; the desktop app runs its own, which may lag.
async function engineAtLeast($: $, since: number) {
  try {
    const [major = 0, minor = 0, patch = 0] = ((await $.session.version()).base ?? '').split(/[.-]/).map(Number);
    return major * 1e6 + minor * 1e3 + patch >= since;
  } catch { return false; }
}
const knowsAgentFolder = ($: $) => engineAtLeast($, 2001296);
// What the model reads: the collector's envelope without the Mod's own bookkeeping (Node path, watched files),
// and for one module only that module's entry and job, so a status loop does not repeat the whole catalogue.
function toolAnswer(data: ReturnType<typeof validateEnvelope>, moduleId: string) {
  const { collector: _collector, sources: _sources, ...rest } = data;
  if (moduleId === 'all') return JSON.stringify(rest);
  const only = <T,>(record: Record<string, T>) => moduleId in record ? { [moduleId]: record[moduleId] } : {};
  return JSON.stringify({ ...rest, modules: only(rest.modules), jobs: only(rest.jobs),
    stateDiagnostics: { ...only(rest.stateDiagnostics), ...(rest.stateDiagnostics['*'] ? { '*': rest.stateDiagnostics['*'] } : {}) } });
}
// Why a start the pane would refuse is refused, in words the model can act on; empty when it may start.
function startRefusals(moduleId: string) {
  const config = p.workspace?.moduleConfig?.status;
  if (config !== 'valid') return [`Cadastro ${configStatus[config ?? ''] ?? 'não consultado'}: confira .claude/test-progress.json com a skill test-progress:configure.`];
  if (p.workspace?.stateBlocked || p.stateDiagnostics['*']?.length) return ['Estado do coletor bloqueado: veja stateDiagnostics e carregue test-progress:configure.'];
  const ids = moduleId === 'all' ? enabled() : [moduleId];
  if (!ids.length) return ['Nenhum módulo ativado neste workspace.'];
  return ids.flatMap(id => {
    const module = p.modules[id], job = p.jobs[id];
    if (!module) return [`${id}: módulo não cadastrado; use action "list".`];
    if (!module.enabled) return [`${id}: módulo desativado no cadastro.`];
    if (job && ACTIVE.has(job.status)) return [`${id}: já está ${labels[job.status] ?? job.status} (${job.runId}); acompanhe com status.`];
    if (job?.recoveryRequired) return [`${id}: run anterior requer recuperação; carregue test-progress:configure.`];
    if (!module.directoryPresent || diagnostics(id).length) return [`${id}: tem diagnósticos (${diagnostics(id).map(diagnosticText).join('; ') || 'diretório ausente'}).`];
    return [];
  });
}
// start and cancel run or stop commands from a file the model can edit: the person's permission rules
// for this tool decide, and an "ask" asks them. Reading (list, status, logs) needs no permission.
async function toolPermission($: $, tool: string, input: { action: ToolAction; module: string }) {
  let verdict;
  try { verdict = await $.tool.check({ tool, input }); }
  catch (error) { return `Permissão não confirmada: ${errorText(error)}`; }
  if (verdict.decision === 'allow') return null;
  if (verdict.decision === 'deny') return `Recusado pelas regras de permissão: ${verdict.reason ?? TOOL_NAME}.`;
  const target = input.module === 'all' ? 'de todos os módulos' : `do módulo ${input.module}`;
  const question = input.action === 'start' ? `Iniciar os testes ${target} pelo Test Progress?` : `Cancelar os testes ${target}?`;
  try {
    const answer = await $.ui.ask(question, { header: 'Testes', options: ['Permitir', 'Recusar'] });
    return answer === 'Permitir' ? null : 'A pessoa recusou.';
  } catch {
    return `Sem confirmação da pessoa (diálogo fechado ou sessão sem interface). Libere ${TOOL_NAME} nas permissões ou use o painel.`;
  }
}
function serveTool($: $, action: Exclude<ToolAction, 'history'>, moduleId: string) {
  return serialized(async () => {
    await hydrate($);
    p.busy = true; await publish($);
    try {
      if (action === 'start') {
        // Refresh first, then refuse exactly what the pane's start button would.
        await collect($, 'status');
        const refusals = startRefusals(moduleId);
        if (refusals.length) return { deny: refusals.join('\n') };
      }
      return { result: toolAnswer(await collect($, action, moduleId) as ReturnType<typeof validateEnvelope>, moduleId) };
    } catch (error) {
      p.lastError = errorText(error);
      const envelope = (error as { envelope?: ReturnType<typeof validateEnvelope> }).envelope;
      return envelope ? { result: toolAnswer(envelope, moduleId) } : { deny: p.lastError };
    } finally { p.busy = false; await publish($); }
  });
}
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await hydrate($);
    canHint = await engineAtLeast($, 2001300);
    timer?.cancel();
    timer = $.clock.every(1000, () => {
      // A waiting command already refreshes state; never stack ticks behind it.
      if (queued) return;
      void serialized(async () => {
        try {
          await synchronizeIdentity($);
          if (watcher && watcher.identity !== p.identity) stopWatcher();
          if (await pollDue($)) {
            // Every query returns the whole catalogue and all jobs; only a live selected run re-reads its log.
            const selected = p.selectedLogs, job = selected && p.jobs[selected.id];
            const live = !!selected && !!job && ACTIVE.has(job.status);
            const streaming = liveJobs() && watch($, live ? selected.id : 'all');
            if (streaming && watcher && Date.now() - watcher.seenAt > WATCH_STALE_MS) stopWatcher();
            if (!streaming || !watcher) await collect($, live ? 'logs' : 'status', live ? selected.id : 'all');
          }
        } catch (error) { p.lastError = errorText(error); }
        if (await paneShown($)) acknowledge();
        else await autoOpen($);
        await publish($);
      });
    });
    await perform($, 'status');
    try {
      // Keep one generic hint; no catalogue updates overwrite another command's registration.
      const existing = (await $.command.list()).find(command => command.name === 'test-progress');
      if (existing && (existing.source !== 'plugin' || existing.plugin !== 'test-progress')) {
        throw new Error('O comando test-progress já existe; origem não pertence a este plugin.');
      }
      await $.command.register({ name: 'test-progress', description: 'Painel de execução de testes em segundo plano',
        argumentHint: '[list|start|status|logs|cancel|help|paths] [id|all] [--text]', immediate: true });
      p.registrationError = '';
    } catch (error) { p.registrationError = errorText(error); }
    // Without the tool the run-tests skill still works through Bash.
    // From 2.1.333 the transcript names the tool by its title.
    const traits = await engineAtLeast($, 2001333) ? { title: TOOL_TITLE } : {};
    await $.tool.register({ ...TOOL_SPEC, ...traits }).catch(error => $.ui.log(`Ferramenta ${TOOL_NAME} indisponível: ${errorText(error)}`, { to: 'debug' }));
    await publish($);
    return next(e);
  });
  on('session.end', async ($, e, next) => {
    // The plugin was turned off or uninstalled (Claude Code 2.1.333+) and the session goes on without it:
    // stop the poll and the watcher, and leave the panel's last state alone.
    if (e.reason === 'unload') {
      timer?.cancel(); timer = null;
      stopWatcher();
      return next(e);
    }
    // Poll survives clear/resume/branch; workers and timer aren't cancelled here.
    stopWatcher();
    await hydrate($);
    p = { ...empty(), generation: p.generation + 1, registrationError: p.registrationError, collector: p.collector, sort: p.sort };
    await publish($);
    return next(e);
  });
  on('command.run', { command: 'test-progress' }, async ($, e, next) => {
    const answer = await (async () => {
      await hydrate($);
      // A name match alone isn't ownership: register() can have failed, or another
      // command can have replaced our name since startup. Preserve its full result.
      if (p.registrationError) return next(e);
      try {
        const current = (await $.command.list()).find(command => command.name === 'test-progress');
        if (!current || current.source !== 'plugin' || current.plugin !== 'test-progress') {
          p.registrationError = 'O comando test-progress está indisponível ou pertence a outra origem.';
          await publish($);
          return next(e);
        }
      } catch (error) {
        p.registrationError = `Não foi possível confirmar a origem do comando: ${errorText(error)}`;
        await publish($);
        return next(e);
      }
      let command;
      try { command = parseCommand(e.args); } catch (error) { return { text: errorText(error) }; }
      if (command.action === 'help') return { text: HELP };
      if (command.action === 'paths') return { text: [`Plugin: ${$.plugin.root}`,
        `Rails: ${$.plugin.root}/adapters/rails/run.rb`, `Python: ${$.plugin.root}/adapters/python/run.py`,
        `Karma: ${$.plugin.root}/adapters/karma/reporter.cjs`, `JUnit: ${$.plugin.root}/adapters/junit/pom.xml`,
        `Ruby / RSpec: ${$.plugin.root}/adapters/ruby/run.rb`,
        `Playwright: ${$.plugin.root}/adapters/playwright/reporter.cjs`, `Exemplos: ${$.plugin.root}/config.example.json`].join('\n') };
      // A bare /test-progress toggles: an open pane closes, a closed one refreshes and opens.
      if (!String(e.args ?? '').trim()) {
        try {
          if ((await $.ui.panes()).some(pane => pane.id === PANE)) { await $.ui.close({ id: PANE }); return {}; }
        } catch { /* No pane record: open as usual. */ }
      }
      await perform($, command.action, command.moduleId);
      if (command.text || command.action === 'list') return { text: textSummary() + (command.action === 'logs' ? `\n${textLogs(command.moduleId)}` : '') };
      try {
        const placement = await $.ui.open({ id: PANE, title: 'Test Progress', focus: true, closeOnEscape: true });
        if (!placement.isPlaced) return { text: `${textSummary()}\nPainel aguardando espaço: ${placement.reason}` };
        acknowledge(); await publish($);
      } catch (error) { return { text: `${textSummary()}\nPainel indisponível: ${errorText(error)}` }; }
      return {};
    })();
    // Another command's run (ref) passes untouched; our own text is plain, so it stays verbatim everywhere.
    return answer.ref === undefined && answer.text ? { ...answer, text: await verbatim($, answer.text) } : answer;
  });
  on('prompt.autocomplete', async ($, e, next) => {
    const below = await next(e);
    // Other drafts, and a command name this plugin does not own, keep only what lies beneath.
    if (!e.text.startsWith('/test-progress ')) return below;
    await hydrate($);
    if (p.registrationError) return below;
    const mine = argumentSuggestions(e.text.slice(0, e.start), e.token);
    return mine?.length ? { suggestions: [...below.suggestions, ...mine] } : below;
  });
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e);
    if (!canHint || !box.text.startsWith('/test-progress ') || box.cursor !== box.text.length) return box;
    await hydrate($);
    if (p.registrationError) return box;
    const hint = promptHint(box.text);
    if (!hint) return box;
    const at = box.text.length;
    return { ...box, decorations: [...box.decorations ?? [], { start: at, end: at, virtualText: hint, dimColor: true }] };
  });
  // A RegExp matcher: the literal name type-checks only once the generated MCP types declare this tool.
  on('tool.call', { tool: /^mcp__test-progress__tests$/ }, async ($, e) => {
    const input = e as unknown as { action?: unknown; module?: unknown; agentId?: string };
    const action = TOOL_ACTIONS.find(name => name === input.action);
    if (!action) return { deny: `action deve ser ${TOOL_ACTIONS.join(', ')}.` };
    let moduleId = 'all';
    try {
      if (input.module !== undefined && typeof input.module !== 'string') throw new Error('module deve ser um ID ou "all".');
      if (action !== 'list') moduleId = parseCommand(`${action === 'history' ? 'status' : action} ${input.module ?? 'all'}`).moduleId;
    } catch (error) { return { deny: errorText(error) }; }
    // History only reads the store for the asking agent's folder: no collector, no pane identity, no permission.
    if (action === 'history') return { result: await historyAnswer($, moduleId) };
    if (input.agentId) {
      // A subagent's $ answers its own folder (2.1.296); another folder would replace the pane's identity.
      if (!await knowsAgentFolder($)) return { deny: SUBAGENT_UNKNOWN };
      await hydrate($);
      const [panelCwd] = p.identity.split('\n');
      if (!panelCwd || await $.session.cwd() !== panelCwd) return { deny: SUBAGENT_REFUSAL };
    }
    if (action === 'start' || action === 'cancel') {
      const refusal = await toolPermission($, e.tool, { action, module: moduleId });
      if (refusal) return { deny: refusal };
    }
    return serveTool($, action, moduleId);
  });
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    // Reading the host's value subscribes this drawing; each publish redraws it.
    await read($, panel);
    await hydrate($);
    const elements = $.ui.resolve(e);
    const { Box, Text, Button } = elements;
    // The terminal lays out in character cells; the app surfaces draw native buttons and a proportional font.
    const Svg = e.surface !== 'terminal' && 'Svg' in elements ? elements.Svg : null;
    const expected = { generation: p.generation, projection: actionProjection() };
    const guarded = (fn: () => Promise<void> | void) => async () => {
      await synchronizeIdentity($);
      if (p.generation !== expected.generation || actionProjection() !== expected.projection) {
        p.lastError = 'A seleção mudou. Tente de novo.'; await publish($); return;
      }
      acknowledge();
      await fn();
      await publish($);
    };
    const bodyColumns = typeof e.props?.bodyColumns === 'number' ? e.props.bodyColumns : 80;
    const narrow = bodyColumns < NARROW_COLUMNS;
    // While a dialog or a field covers the prompt (2.1.323+; older engines and their generated types
    // omit the prop), the legend leaves out the line that sends the person to type /test-progress there.
    const promptCovered = !!e.props && 'isPromptCovered' in e.props && e.props.isPromptCovered === true;
    const legend = (Svg ? LEGEND.map(line => line.startsWith('A roda') ? APP_SCROLL : line) : LEGEND)
      .filter(line => !(promptCovered && line.startsWith('/test-progress')));
    // Button has no disabled prop in the native API. Dim and guard instead of inventing HTML attributes.
    const button = (key: string, label: string, action: Action, id = 'all', allowed = true) =>
      <Button key={key} label={label} plain dimColor={p.busy || !allowed}
        onPress={guarded(async () => { if (allowed) await perform($, action, id, expected); })} />;
    const local = (key: string, label: string, fn: () => void) => <Button key={key} label={label} plain onPress={guarded(fn)} />;
    const names = displayNames();
    const toggleLogs = (id: string) => guarded(async () => {
      if (p.selectedLogs?.id === id && !p.chooseLogs) { closeLogs(); return; }
      await perform($, 'logs', id, expected);
    });
    // ▶/■ leads the row, in a fixed cell so names stay aligned when a module has neither.
    const runControl = (id: string) => {
      const module = p.modules[id], job = p.jobs[id];
      return <Box key="run" width={Svg ? undefined : 1} flexShrink={0}>{job && (ACTIVE.has(job.status) || job.recoveryRequired && job.cancellable) ? button(`cancel-${id}`, '■', 'cancel', id) :
        module?.enabled ? button(`start-${id}`, '▶', 'start', id, startAllowed(id)) : null}</Box>;
    };
    const progress = (id: string, cells: number) => {
      const job = p.jobs[id];
      if (!job) return [<Text key="none" color="inactive">—</Text>];
      if (job.recoveryRequired) return [<Text key="orphan" color="error">órfão: processo ainda vivo</Text>];
      const counts = compactCounts(job).map(count => <Text key={count.text} color={count.color}>{`${count.text} `}</Text>);
      if (!ACTIVE.has(job.status)) {
        const outcome = outcomeText(job);
        return [...counts, <Text key="outcome" color={outcome.color}>{outcome.text}</Text>];
      }
      const stopping = job.phase === 'cancellation-requested';
      const bar = progressBar(job, cells);
      const pct = compactPercent(job);
      return [
        Svg ? <Box key="bar" flexShrink={0} paddingRight={1}><Svg source={progressSvg(job, cells * 8, stopping)}
          alt={pct === '—' ? 'total desconhecido' : `${pct} concluído`} /></Box> :
        <Box key="bar" flexDirection="row" width={cells + 1}>
          {bar.done ? <Text key="done" color={stopping ? 'inactive' : 'suggestion'}>{bar.done}</Text> : null}
          <Text key="rest" color="subtle">{bar.rest}</Text>
        </Box>,
        <Box key="pct" width={7}><Text dimColor={stopping}>{pct}</Text></Box>,
        ...(stopping ? [<Text key="stopping" color="inactive">parando…</Text>] : counts),
      ];
    };
    // The runner's own colors win; a line without any keeps the dim tail and the red error guess.
    const logLine = (line: string, key: string) => {
      const spans = ansiSpans(line);
      const text = spans.map(span => span.text).join('');
      if (!spans.some(span => span.style)) return /\b(ERROR|FAIL(ED|URE)?)\b/.test(text) ?
        <Text key={key} wrap="truncate-end" color="error">{`│ ${text}`}</Text> :
        <Text key={key} wrap="truncate-end" dimColor>{`│ ${text}`}</Text>;
      return <Text key={key} wrap="truncate-end">
        <Text dimColor>{'│ '}</Text>
        {spans.map((span, j) => span.style ? <Text key={`s${j}`} {...span.style}>{span.text}</Text> : <Text key={`s${j}`} dimColor>{span.text}</Text>)}
      </Text>;
    };
    const logBlock = (id: string) => {
      const selected = p.selectedLogs;
      if (selected?.id !== id) return [];
      const job = p.jobs[id];
      const changed = job?.runId !== selected.runId;
      const { top, max } = logWindow(), total = p.logTail.length;
      const lines = p.logTail.slice(top, top + LOG_ROWS);
      const range = total <= LOG_ROWS ? `${total} ${total === 1 ? 'linha' : 'linhas'}` :
        top === max ? `últimas ${lines.length} de ${total} linhas` : `linhas ${top + 1}–${top + lines.length} de ${total}`;
      const header = `log · run ${selected.runId.slice(0, 8)} · ${range}`;
      return [
        <Box key={`log-${id}`} flexDirection="column" paddingLeft={4}>
          <Box key="log-header" flexDirection="row" justifyContent="space-between">
            <Text key="log-title" color="inactive" wrap="truncate-end">{`│ ${header}`}</Text>
            <Box key="log-actions" flexDirection="row" flexShrink={0} gap={1}>
              {/* The app sizes the pane to its tree and scrolls it itself, so no wheel reaches the log's window: page it here. */}
              {Svg && top > 0 ? local(`up-logs-${id}`, '↑', () => { p.logTop = Math.max(0, top - LOG_ROWS); }) : null}
              {top < max ? local(`end-logs-${id}`, '↓', () => { p.logTop = null; }) : null}
              {local(`close-logs-${id}`, '×', closeLogs)}
            </Box>
          </Box>
          {changed && job ? <Box key="changed" flexDirection="row" gap={1}>
            <Text color="inactive">│ nova execução</Text>
            {button('select-current-logs', '↻', 'logs', id)}
          </Box> : null}
          {lines.length ? lines.map((line, i) => logLine(line, `log-${selected.runId}-${top + i}`)) :
            <Text key="empty" color="inactive">│ sem saída ainda</Text>}
        </Box>,
      ];
    };
    // Errors are the line the person most needs whole: they wrap, then point at the next step.
    const problemBlock = (id: string) => {
      const job = p.jobs[id];
      const problems = [...diagnostics(id).map(diagnosticText), ...(job?.error ? [job.error] : [])];
      if (!problems.length) return [];
      const hint = job && p.selectedLogs?.id !== id ? '→ clique no nome para abrir o log' + (job.phase === 'no-progress-observed' || /eventos de progresso/.test(job.error ?? '') ?
        ' · confira o "adapter" do módulo' : '') : '';
      return [
        <Box key="problems" flexDirection="column" paddingLeft={4}>
          {problems.slice(0, 2).map((item, i) => <Text key={`problem-${i}`} color="error" wrap="wrap">{item}</Text>)}
          {hint ? <Text key="hint" dimColor wrap="wrap">{hint}</Text> : null}
        </Box>,
      ];
    };
    const row = (id: string) => {
      const job = p.jobs[id], module = p.modules[id];
      const { glyph, color } = statusGlyph(job);
      const time = job ? clock(job.elapsedMs) : '';
      const live = !!job && ACTIVE.has(job.status);
      const head = [
        <Box key="glyph" width={1}><Text color={color} bold>{glyph}</Text></Box>,
        runControl(id),
        // With a run, the name opens and closes its log.
        <Box key="name" flexGrow={1} flexShrink={1} overflow="hidden">{job ?
          <Button key={`logs-${id}`} label={names[id] ?? id} plain dimColor={!module?.enabled || p.busy && p.selectedLogs?.id !== id} onPress={toggleLogs(id)} /> :
          <Text wrap="truncate" bold={!!module?.enabled} dimColor={!module?.enabled}>{names[id] ?? id}</Text>}</Box>,
      ];
      const tail = <Box key="tail" flexDirection="row" flexShrink={0} gap={1}>
        {time ? <Text key="time" dimColor>{time}</Text> : null}
      </Box>;
      // The name takes the free space, so results and actions stay right-aligned at any width.
      // Narrow: a finished result fits the name line; only a live bar takes a second one.
      const middle = <Box key="middle" flexDirection="row" flexShrink={0}>{progress(id, narrow ? 10 : 12)}</Box>;
      return <Box key={`module-${id}`} flexDirection="column">
        <Box key="line" flexDirection="row" gap={1}>{head}{narrow && live ? null : middle}{tail}</Box>
        {narrow && live ? <Box key="progress" flexDirection="row" paddingLeft={4}>{progress(id, 10)}</Box> : null}
        {problemBlock(id)}
        {logBlock(id)}
      </Box>;
    };
    const ids = sortModuleIds(visible(), p.modules, p.jobs, p.sort);
    const configured = ['absent', 'valid'].includes(p.workspace?.moduleConfig?.status ?? 'absent');
    const counts = summaryCounts(ids, p.jobs);
    return <Box key="module-list" flexDirection="column">
      <Box key="toolbar" flexDirection="row" justifyContent="space-between">
        <Box key="summary" flexDirection="row" gap={2}>
          <Box key="counts" flexDirection="row">
            <Text key="passed" color="success">{`${counts.passed}`}</Text>
            <Text key="sep-1" dimColor>/</Text>
            <Text key="failed" color="error">{`${counts.failed}`}</Text>
            <Text key="sep-2" dimColor>/</Text>
            <Text key="total" dimColor>{`${counts.total}`}</Text>
          </Box>
          {enabled().length >= 2 ? button('start-all', '▶ Todos', 'start', 'all', allAllowed()) : null}
          {/* Button takes no color at rest; the whole label is the target and turns red under the pointer. Hidden while nothing failed. */}
          {failedIds().length ? <Box key="failed-action"><Button key="start-failed" label="↻ Apenas com erro" plain hover={{ color: 'error' }}
            dimColor={p.busy || !failedAllowed()} onPress={guarded(async () => { if (failedAllowed()) await startFailed($, expected); })} /></Box> : null}
          {p.busy ? <Text key="busy" dimColor>…</Text> : null}
        </Box>
        <Box key="toolbar-actions" flexDirection="row" gap={1}>
          {ids.length >= 2 ? local('sort', p.sort === 'order' ? '⇅' : `⇅ ${sortLabels[p.sort]}`, () => { p.sort = nextSort(p.sort); }) : null}
          {local('help', '?', () => { p.showHelp = !p.showHelp; })}
        </Box>
      </Box>
      {ids.map(row)}
      {!ids.length && configured && !p.workspace?.error ? <Text key="empty" dimColor>Nenhum módulo em .claude/test-progress.json</Text> : null}
      {p.chooseLogs ? <Text key="choose-logs" dimColor>Clique no nome de um módulo para ver o log.</Text> : null}
      {p.selectedLogs && !ids.includes(p.selectedLogs.id) ? logBlock(p.selectedLogs.id) : null}
      {p.workspace?.error ? <Text key="config-error" color="error" wrap="wrap">{`Configuração: ${p.workspace.error}`}</Text> : null}
      {(p.workspace?.moduleConfig?.diagnostics ?? []).map((item, i) => <Text key={`config-${i}`} color="error" wrap="wrap">{`Configuração: ${diagnosticText(item)}`}</Text>)}
      {(p.stateDiagnostics['*'] ?? []).map((item, i) => <Text key={`state-${i}`} color="error" wrap="wrap">{`Estado: ${diagnosticText(item)}`}</Text>)}
      {p.lastError ? <Text key="last-error" color="error" wrap="wrap">{p.lastError}</Text> : null}
      {p.registrationError ? <Text key="registration" color="error" wrap="wrap">{`Registro: ${p.registrationError}`}</Text> : null}
      {p.showHelp ? legend.map((line, i) => <Text key={`legend-${i}`} dimColor wrap="wrap">{line}</Text>) : null}
    </Box>;
  });
  // With a log open, the wheel moves the log's own window; at its edges, and for the keys, the pane scrolls.
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    await hydrate($);
    if (!p.selectedLogs || e.origin.kind !== 'person' || !e.pointer) return next(e);
    const { top, max } = logWindow(), to = Math.min(max, Math.max(0, top + e.by));
    if (to === top) return next(e);
    p.logTop = to === max ? null : to;
    await publish($);
    return {};
  });
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const existing = await next(e);
    if (e.props?.hasSurvey) return existing;
    await read($, panel);
    await hydrate($);
    const seen = new Set(p.seenRuns);
    const live = (id: string) => { const job = p.jobs[id]!; return ACTIVE.has(job.status) || !!job.recoveryRequired; };
    const failed = (id: string) => { const job = p.jobs[id]!; return ['failed', 'error'].includes(job.status) || (job.failed ?? 0) > 0; };
    const ids = visible().filter(id => p.jobs[id]);
    const active = ids.filter(live), unseenFailures = ids.filter(id => !live(id) && failed(id) && !seen.has(p.jobs[id]!.runId));
    // Nothing running and nothing new to report: the band steps aside.
    if (!active.length && !unseenFailures.length) return existing;
    const passed = ids.filter(id => !live(id) && !failed(id) && p.jobs[id]!.status === 'completed');
    const shown = [...active, ...unseenFailures, ...passed];
    const { Box, Text } = $.ui.resolve(e);
    const names = displayNames();
    const parts = (id: string) => {
      const job = p.jobs[id]!, { glyph, color } = statusGlyph(job), pct = compactPercent(job);
      return { glyph, color, name: names[id] ?? id, orphan: !!job.recoveryRequired,
        progress: job.recoveryRequired || !live(id) ? '' : pct === '—' ? ` ${job.resolved ?? 0}` : ` ${pct}`, dim: pct === '—',
        failed: !job.recoveryRequired && (job.failed ?? 0) > 0 ? ` ✗${job.failed}` : '' };
    };
    const item = (id: string) => {
      const { glyph, color, name, orphan, progress, dim, failed } = parts(id);
      return <Box key={`summary-${id}`} flexDirection="row">
        <Text key="glyph" color={color}>{`${glyph} `}</Text>
        <Text key="name">{name}</Text>
        {orphan ? <Text key="state" color="error">{' órfão'}</Text> :
          progress ? (dim ? <Text key="resolved" dimColor>{progress}</Text> : <Text key="pct">{progress}</Text>) : null}
        {failed ? <Text key="failed" color="error">{failed}</Text> : null}
      </Box>;
    };
    // As many items as the line holds, leaving room for the host's own corner control and the "+N" tail.
    const SEP = '  ·  ', width = (s: string) => [...s].length;
    const itemWidth = (id: string) => { const x = parts(id); return 2 + width(x.name) + (x.orphan ? 6 : width(x.progress)) + width(x.failed); };
    const room = (typeof e.props?.bodyColumns === 'number' ? e.props.bodyColumns : 80) - BAND_RESERVE;
    let fit = 0, used = 0;
    for (const id of shown) {
      const end = used + (fit ? SEP.length : 0) + itemWidth(id), rest = shown.length - fit - 1;
      if (fit && end + (rest ? width(`${SEP}+${rest}`) : 0) > room) break;
      fit++; used = end;
    }
    const children = shown.slice(0, fit).flatMap((id, i) => [...(i ? [<Text key={`sep-${i}`} dimColor>{SEP}</Text>] : []), item(id)]);
    return <Box flexDirection="column">
      {existing ?? null}
      <Box key="band" flexDirection="row" overflow="hidden">
        {children}
        {shown.length > fit ? <Text key="more" dimColor>{`${SEP}+${shown.length - fit}`}</Text> : null}
      </Box>
    </Box>;
  });
};
