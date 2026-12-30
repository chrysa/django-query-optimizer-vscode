/**
 * Django Query Optimizer — VS Code extension
 *
 * Reads SARIF 2.1.0 files produced by `pytest --query-analysis --sarif-output`
 * and surfaces the ORM findings as VS Code diagnostics (squiggles + Problems panel).
 *
 * Activation: workspaceContains:**‌/*.sarif
 *
 * Architecture:
 *   SarifParser    — pure SARIF → Diagnostic conversion (no VS Code deps)
 *   SarifWatcher   — FileSystemWatcher that triggers parse + publish on change
 *   DiagnosticsHub — owns the DiagnosticCollection, dispatches per-file sets
 *   StatusBarItem  — tells findings, clean, cleared, missing and unreadable reports apart
 */

import * as path from "path";
import * as vscode from "vscode";

// ── SARIF types (subset of the 2.1.0 spec) ───────────────────────────────────

interface SarifRegion {
  startLine?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
}

interface SarifPhysicalLocation {
  artifactLocation?: { uri?: string; uriBaseId?: string };
  region?: SarifRegion;
}

interface SarifLocation {
  physicalLocation?: SarifPhysicalLocation;
}

interface SarifResult {
  ruleId?: string;
  level?: "error" | "warning" | "note" | "none";
  message?: { text?: string };
  locations?: SarifLocation[];
}

interface SarifRun {
  tool?: { driver?: { name?: string; version?: string } };
  results?: SarifResult[];
  originalUriBaseIds?: Record<string, { uri?: string }>;
}

interface SarifDocument {
  version?: string;
  runs?: SarifRun[];
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const LEVEL_TO_SEVERITY: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  note: vscode.DiagnosticSeverity.Information,
  none: vscode.DiagnosticSeverity.Hint,
};

export interface ParsedFinding {
  /** Workspace-relative or absolute URI string */
  fileUri: string;
  diagnostic: vscode.Diagnostic;
}

/**
 * Convert a SARIF result level string to a VS Code DiagnosticSeverity.
 * Defaults to Warning when the level is absent or unknown.
 */
function toSeverity(level: string | undefined): vscode.DiagnosticSeverity {
  return LEVEL_TO_SEVERITY[level ?? "warning"] ?? vscode.DiagnosticSeverity.Warning;
}

/**
 * Build a zero-based VS Code Range from an optional SARIF region.
 * Falls back to line 0, column 0 when no region is provided.
 */
function toRange(region: SarifRegion | undefined): vscode.Range {
  const startLine = Math.max(0, (region?.startLine ?? 1) - 1);
  const startCol = Math.max(0, (region?.startColumn ?? 1) - 1);
  const endLine = Math.max(startLine, (region?.endLine ?? region?.startLine ?? 1) - 1);
  const endCol = region?.endColumn != null ? Math.max(0, region.endColumn - 1) : startCol;
  return new vscode.Range(startLine, startCol, endLine, endCol);
}

/**
 * Resolve a SARIF artifact URI to an absolute filesystem URI string.
 *
 * Resolution order:
 * 1. Absolute `file://` URI → used as-is.
 * 2. Path with `uriBaseId = "%SRCROOT%"` → resolved against the workspace root.
 * 3. Any other relative path → resolved against `sarifFileDir`.
 */
function resolveUri(
  uri: string,
  uriBaseId: string | undefined,
  sarifFileDir: string,
  workspaceRoot: string | undefined,
  originalUriBaseIds: Record<string, { uri?: string }> | undefined,
): string {
  if (uri.startsWith("file://")) {
    return uri;
  }

  // Expand a named base ID if it maps to a URI
  const namedBase = uriBaseId ? originalUriBaseIds?.[uriBaseId]?.uri : undefined;
  if (namedBase) {
    const basePath = namedBase.replace(/^file:\/\//, "");
    // A relative base URI is anchored to the SARIF file's directory (falling back
    // to the workspace root) so it never resolves against process.cwd().
    const absoluteBase = path.isAbsolute(basePath)
      ? basePath
      : path.resolve(workspaceRoot ?? sarifFileDir, basePath);
    return vscode.Uri.file(path.resolve(absoluteBase, uri)).toString();
  }

  // %SRCROOT% → workspace root (django-query-optimizer convention)
  if (uriBaseId === "%SRCROOT%" && workspaceRoot) {
    return vscode.Uri.file(path.resolve(workspaceRoot, uri)).toString();
  }

  // Relative path → resolve against the SARIF file's directory
  return vscode.Uri.file(path.resolve(sarifFileDir, uri)).toString();
}

/** The file is not a SARIF report: never the same thing as a report without finding. */
export class SarifError extends Error {}

/**
 * Parse a SARIF 2.1.0 JSON string into a list of {@link ParsedFinding}s.
 *
 * @param json         Raw SARIF JSON text.
 * @param sarifFilePath Absolute path to the SARIF file (used for relative URI resolution).
 * @param workspaceRoot Absolute path to the workspace root (used for %SRCROOT% resolution).
 * @throws {SarifError} when the text is not JSON or has no `runs` list.
 */
export function parseSarif(
  json: string,
  sarifFilePath: string,
  workspaceRoot: string | undefined,
): ParsedFinding[] {
  let doc: SarifDocument | null;
  try {
    doc = JSON.parse(json) as SarifDocument | null;
  } catch (err) {
    throw new SarifError(`not valid JSON (${String(err)})`);
  }

  if (!Array.isArray(doc?.runs)) {
    throw new SarifError("no `runs` list, this is not a SARIF report");
  }

  const sarifDir = path.dirname(sarifFilePath);
  const findings: ParsedFinding[] = [];

  for (const run of doc.runs) {
    const baseIds = run.originalUriBaseIds;
    for (const result of run.results ?? []) {
      const message = result.message?.text ?? result.ruleId ?? "ORM issue detected";
      const severity = toSeverity(result.level);

      const location = result.locations?.[0]?.physicalLocation;
      const artifactUri = location?.artifactLocation?.uri;

      if (!artifactUri) {
        // No location info — attach to a virtual "unknown" file so it still appears
        const range = new vscode.Range(0, 0, 0, 0);
        const diag = new vscode.Diagnostic(range, message, severity);
        diag.source = "django-query-optimizer";
        if (result.ruleId !== undefined) {
          diag.code = result.ruleId;
        }
        findings.push({ fileUri: vscode.Uri.file(sarifFilePath).toString(), diagnostic: diag });
        continue;
      }

      const fileUri = resolveUri(
        artifactUri,
        location?.artifactLocation?.uriBaseId,
        sarifDir,
        workspaceRoot,
        baseIds,
      );

      const range = toRange(location?.region);
      const diag = new vscode.Diagnostic(range, message, severity);
      diag.source = "django-query-optimizer";
      if (result.ruleId !== undefined) {
        diag.code = result.ruleId;
      }

      findings.push({ fileUri, diagnostic: diag });
    }
  }

  return findings;
}

// ── DiagnosticsHub ────────────────────────────────────────────────────────────

/**
 * Owns the VS Code DiagnosticCollection and groups diagnostics by file URI.
 */
class DiagnosticsHub implements vscode.Disposable {
  private readonly _collection: vscode.DiagnosticCollection;

  constructor() {
    this._collection = vscode.languages.createDiagnosticCollection("django-query-optimizer");
  }

  /** Replace all diagnostics with the new set of findings. */
  publish(findings: ParsedFinding[]): void {
    this._collection.clear();
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const { fileUri, diagnostic } of findings) {
      const existing = byFile.get(fileUri) ?? [];
      existing.push(diagnostic);
      byFile.set(fileUri, existing);
    }
    for (const [uri, diags] of byFile) {
      this._collection.set(vscode.Uri.parse(uri), diags);
    }
  }

  /** Total number of diagnostics currently published. */
  get count(): number {
    let total = 0;
    this._collection.forEach((_uri, diags) => (total += diags.length));
    return total;
  }

  clear(): void {
    this._collection.clear();
  }

  dispose(): void {
    this._collection.dispose();
  }
}

// ── Status bar ────────────────────────────────────────────────────────────────

/** What the extension knows about the reports of the workspace. */
export type ReportState =
  | { kind: "loading" }
  | { kind: "cleared" }
  | {
      kind: "loaded";
      findings: number;
      /** Reports read without error. */
      reports: number;
      /** Workspace-relative names of the reports that could not be read. */
      unreadable: string[];
      /** Date of the oldest report read, as shown to the user. */
      oldest?: string;
    };

export interface StatusView {
  text: string;
  tooltip: string;
  /** Read by a screen reader in place of the abbreviation and the icon. */
  label: string;
  error: boolean;
}

const NAME = "Django Query Optimizer";
const RELOAD_HINT = "Click to reload the SARIF files.";

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The check mark only means "reports were read and hold no finding". */
export function describeStatus(state: ReportState): StatusView {
  const view = (text: string, summary: string, details: string[] = [], error = false): StatusView => ({
    text,
    tooltip: [`${NAME}: ${summary}`, ...details, RELOAD_HINT].join("\n"),
    label: `${NAME}, ${summary}`,
    error,
  });
  if (state.kind === "loading") {
    return view("$(loading~spin) DQO", "reading the reports");
  }
  if (state.kind === "cleared") {
    return view("$(circle-slash) DQO: cleared", "findings cleared, reports not read again");
  }
  const { findings, reports, unreadable, oldest } = state;
  const age = oldest === undefined ? [] : [`${reports === 1 ? "Report" : "Oldest report"} from ${oldest}`];
  const found = plural(findings, "finding");
  if (unreadable.length > 0) {
    const failed = plural(unreadable.length, "unreadable report");
    const details = [...unreadable.map((name) => `Could not read ${name}`), "See the output channel for the reason.", ...age];
    const summary = reports === 0 ? failed : `${failed}, ${found} in the others`;
    return view(`$(error) DQO: ${failed}`, summary, details, true);
  }
  if (reports === 0) {
    return view("$(question) DQO: no report", "no SARIF report in this workspace");
  }
  if (findings === 0) {
    return view("$(check) DQO", "no finding", age);
  }
  return view(`$(warning) DQO: ${findings}`, found, age);
}

class QueryOptimizerStatusBar implements vscode.Disposable {
  private readonly _item: vscode.StatusBarItem;

  constructor() {
    this._item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this._item.name = NAME;
    this._item.command = "djangoQueryOptimizer.reload";
  }

  show(state: ReportState): void {
    const { text, tooltip, label, error } = describeStatus(state);
    this._item.text = text;
    this._item.tooltip = tooltip;
    this._item.accessibilityInformation = { label, role: "button" };
    this._item.backgroundColor = error ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
    this._item.show();
  }

  hide(): void {
    this._item.hide();
  }

  dispose(): void {
    this._item.dispose();
  }
}

// ── SarifWatcher ─────────────────────────────────────────────────────────────

class SarifWatcher implements vscode.Disposable {
  private _watchers: vscode.Disposable[] = [];
  /** Increased by every load, clear or stop, so an older read that ends late is dropped. */
  private _generation = 0;

  constructor(
    private readonly _hub: DiagnosticsHub,
    private readonly _statusBar: QueryOptimizerStatusBar,
    private readonly _outputChannel: vscode.OutputChannel,
  ) {}

  /** Watches every workspace folder, then reads the existing reports. */
  start(): void {
    this._disposeWatchers();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, this._currentPattern()));
      this._watchers.push(
        watcher,
        watcher.onDidCreate((uri) => this._onSarifChange(uri, "changed")),
        watcher.onDidChange((uri) => this._onSarifChange(uri, "changed")),
        // One deleted report must not wipe the findings of the others: all are read again.
        watcher.onDidDelete((uri) => this._onSarifChange(uri, "deleted")),
      );
    }
    void this.reload();
  }

  /** Stops watching and removes everything shown. */
  stop(): void {
    this._generation++;
    this._disposeWatchers();
    this._hub.clear();
    this._statusBar.hide();
  }

  clear(): void {
    this._generation++;
    this._hub.clear();
    this._statusBar.show({ kind: "cleared" });
  }

  async reload(): Promise<void> {
    const generation = ++this._generation;
    this._statusBar.show({ kind: "loading" });
    const files = await vscode.workspace.findFiles(this._currentPattern());
    const findings: ParsedFinding[] = [];
    const unreadable: string[] = [];
    const dates: number[] = [];
    for (const uri of files) {
      try {
        findings.push(...(await this._parseSarifFile(uri)));
        dates.push((await vscode.workspace.fs.stat(uri)).mtime);
      } catch (err) {
        unreadable.push(vscode.workspace.asRelativePath(uri));
        this._outputChannel.appendLine(`[DQO] Could not read ${uri.fsPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (generation !== this._generation) {
      return;
    }
    this._hub.publish(findings);
    this._statusBar.show({
      kind: "loaded",
      findings: this._hub.count,
      reports: dates.length,
      unreadable,
      ...(dates.length > 0 && { oldest: new Date(Math.min(...dates)).toLocaleString(vscode.env.language) }),
    });
  }

  private async _onSarifChange(uri: vscode.Uri, what: string): Promise<void> {
    this._outputChannel.appendLine(`[DQO] Report ${what} (${uri.fsPath}), reading again`);
    await this.reload();
  }

  private async _parseSarifFile(uri: vscode.Uri): Promise<ParsedFinding[]> {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    return parseSarif(Buffer.from(bytes).toString("utf-8"), uri.fsPath, root);
  }

  private _currentPattern(): string {
    return vscode.workspace
      .getConfiguration("djangoQueryOptimizer")
      .get<string>("sarifPattern", "**/*.sarif");
  }

  private _disposeWatchers(): void {
    this._watchers.forEach((d) => d.dispose());
    this._watchers = [];
  }

  dispose(): void {
    this._generation++;
    this._disposeWatchers();
  }
}

// ── Extension entry points ────────────────────────────────────────────────────

function isEnabled(): boolean {
  return vscode.workspace.getConfiguration("djangoQueryOptimizer").get<boolean>("enabled", true);
}

export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel("Django Query Optimizer");
  const hub = new DiagnosticsHub();
  const statusBar = new QueryOptimizerStatusBar();
  const watcher = new SarifWatcher(hub, statusBar, outputChannel);

  const apply = (): void => (isEnabled() ? watcher.start() : watcher.stop());

  apply();

  context.subscriptions.push(
    outputChannel,
    hub,
    statusBar,
    watcher,
    vscode.commands.registerCommand("djangoQueryOptimizer.reload", async () => {
      await watcher.reload();
      outputChannel.appendLine(`[DQO] Manual reload — ${hub.count} finding(s)`);
    }),
    vscode.commands.registerCommand("djangoQueryOptimizer.clear", () => {
      watcher.clear();
      outputChannel.appendLine("[DQO] Diagnostics cleared");
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("djangoQueryOptimizer")) {
        apply();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(apply),
  );
}

export function deactivate(): void {
  // Disposables registered via context.subscriptions are cleaned up automatically.
}
