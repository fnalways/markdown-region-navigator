import * as path from "node:path";
import * as vscode from "vscode";
import {
  IncludeReference,
  ParseResult,
  RegionNode,
  findRegionByName,
  parseMarkdownRegions,
  regionContent
} from "./parser";

const markdownSelector: vscode.DocumentSelector = [
  { language: "markdown", scheme: "file" },
  { pattern: "**/*.md" },
  { pattern: "**/*.mdx" }
];

let diagnostics: vscode.DiagnosticCollection;
let refreshTimer: NodeJS.Timeout | undefined;

export function activate(context: vscode.ExtensionContext): void {
  diagnostics = vscode.languages.createDiagnosticCollection("markdown-regions");
  context.subscriptions.push(diagnostics);

  context.subscriptions.push(
    vscode.languages.registerFoldingRangeProvider(markdownSelector, new RegionFoldingProvider()),
    vscode.languages.registerDocumentSymbolProvider(markdownSelector, new RegionSymbolProvider()),
    vscode.languages.registerDefinitionProvider(markdownSelector, new IncludeDefinitionProvider()),
    vscode.languages.registerCodeLensProvider(markdownSelector, new RegionCodeLensProvider()),
    vscode.commands.registerCommand("markdownRegionNavigator.refreshDiagnostics", () => refreshWorkspaceDiagnostics()),
    vscode.commands.registerCommand("markdownRegionNavigator.goToRegion", goToRegion),
    vscode.commands.registerCommand("markdownRegionNavigator.previewRegion", previewRegion),
    vscode.commands.registerCommand("markdownRegionNavigator.copyIncludeForRegion", copyIncludeForRegion),
    vscode.workspace.onDidOpenTextDocument((document) => scheduleDiagnostics(document)),
    vscode.workspace.onDidSaveTextDocument((document) => scheduleDiagnostics(document)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("markdownRegionNavigator")) {
        void refreshWorkspaceDiagnostics();
      }
    })
  );

  void refreshWorkspaceDiagnostics();
}

export function deactivate(): void {
  diagnostics?.dispose();
}

class RegionFoldingProvider implements vscode.FoldingRangeProvider {
  provideFoldingRanges(document: vscode.TextDocument): vscode.FoldingRange[] {
    const parsed = parseMarkdownRegions(document.getText());
    return parsed.allRegions
      .filter((region) => region.endLine !== undefined && region.endLine > region.startLine)
      .map((region) => new vscode.FoldingRange(region.startLine, region.endLine!, vscode.FoldingRangeKind.Region));
  }
}

class RegionSymbolProvider implements vscode.DocumentSymbolProvider {
  provideDocumentSymbols(document: vscode.TextDocument): vscode.DocumentSymbol[] {
    const parsed = parseMarkdownRegions(document.getText());
    return parsed.regions.map((region) => toSymbol(document, region));
  }
}

class IncludeDefinitionProvider implements vscode.DefinitionProvider {
  async provideDefinition(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Definition | undefined> {
    const include = includeAtPosition(document, position);
    if (!include) {
      return undefined;
    }

    const target = await resolveInclude(document.uri, include);
    if (!target) {
      return undefined;
    }

    if (!include.regionName) {
      return new vscode.Location(target, new vscode.Position(0, 0));
    }

    const targetDocument = await vscode.workspace.openTextDocument(target);
    const parsed = parseMarkdownRegions(targetDocument.getText());
    const region = findRegionByName(parsed, include.regionName);
    if (!region) {
      return undefined;
    }

    return new vscode.Location(target, regionSelectionRange(targetDocument, region));
  }
}

class RegionCodeLensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const config = getConfig();
    const parsed = parseMarkdownRegions(document.getText());
    const lenses: vscode.CodeLens[] = [];

    if (config.showIncludeCodeLens) {
      for (const include of parsed.includes) {
        if (!include.regionName) {
          continue;
        }
        const range = includeLineRange(document, include);
        const target = resolveIncludeSync(document.uri, include);
        if (!target) {
          continue;
        }

        lenses.push(
          new vscode.CodeLens(range, {
            title: "Go to region",
            command: "markdownRegionNavigator.goToRegion",
            arguments: [target, include.regionName]
          }),
          new vscode.CodeLens(range, {
            title: "Preview region",
            command: "markdownRegionNavigator.previewRegion",
            arguments: [target, include.regionName]
          })
        );
      }
    }

    if (config.showRegionCodeLens) {
      for (const region of parsed.allRegions) {
        const range = regionSelectionRange(document, region);
        lenses.push(
          new vscode.CodeLens(range, {
            title: "Copy include",
            command: "markdownRegionNavigator.copyIncludeForRegion",
            arguments: [document.uri, region.name]
          })
        );
      }
    }

    return lenses;
  }
}

async function goToRegion(targetUri: vscode.Uri, regionName: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument(targetUri);
  const parsed = parseMarkdownRegions(document.getText());
  const region = findRegionByName(parsed, regionName);
  if (!region) {
    void vscode.window.showWarningMessage(`Region '${regionName}' was not found in ${targetUri.fsPath}.`);
    return;
  }

  const editor = await vscode.window.showTextDocument(document);
  const range = regionSelectionRange(document, region);
  editor.selection = new vscode.Selection(range.start, range.start);
  editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
}

async function previewRegion(targetUri: vscode.Uri, regionName: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument(targetUri);
  const parsed = parseMarkdownRegions(document.getText());
  const region = findRegionByName(parsed, regionName);
  if (!region) {
    void vscode.window.showWarningMessage(`Region '${regionName}' was not found in ${targetUri.fsPath}.`);
    return;
  }

  const preview = await vscode.workspace.openTextDocument({
    language: "markdown",
    content: regionContent(document.getText(), region)
  });
  await vscode.window.showTextDocument(preview, { preview: true });
}

async function copyIncludeForRegion(uri: vscode.Uri, regionName: string): Promise<void> {
  const includePath = formatWorkspaceRelativeInclude(uri, regionName);
  await vscode.env.clipboard.writeText(`<!--@include: ${includePath}-->`);
  void vscode.window.showInformationMessage(`Copied include for '${regionName}'.`);
}

async function refreshWorkspaceDiagnostics(): Promise<void> {
  if (!getConfig().enableDiagnostics) {
    diagnostics.clear();
    return;
  }

  const files = await vscode.workspace.findFiles(
    "**/*.{md,mdx}",
    "{**/node_modules/**,**/.git/**,**/out/**,**/.vitepress/dist/**}"
  );
  const parsedByFile = new Map<string, { document?: vscode.TextDocument; text: string; parsed: ParseResult; uri: vscode.Uri }>();
  const regionDefinitions = new Map<string, RegionDefinition>();
  const usedRegions = new Set<string>();

  for (const uri of files) {
    const openDocument = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());
    const text = openDocument ? openDocument.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
    const parsed = parseMarkdownRegions(text);
    parsedByFile.set(uri.toString(), { document: openDocument, text, parsed, uri });

    for (const region of parsed.allRegions) {
      const key = regionKey(uri, region.name);
      if (!regionDefinitions.has(key)) {
        regionDefinitions.set(key, { uri, region });
      }
    }
  }

  const diagnosticsByFile = new Map<string, vscode.Diagnostic[]>();
  for (const item of parsedByFile.values()) {
    diagnosticsByFile.set(item.uri.toString(), toVsCodeDiagnostics(item.parsed.diagnostics, item.text));
  }

  for (const item of parsedByFile.values()) {
    const fileDiagnostics = diagnosticsByFile.get(item.uri.toString()) ?? [];
    for (const include of item.parsed.includes) {
      const includeRange = includeLineRangeFromText(item.text, include);

      if (include.lineRange) {
        fileDiagnostics.push(new vscode.Diagnostic(
          includeRange,
          "Line-range @include is fragile. Use a named #region reference instead.",
          vscode.DiagnosticSeverity.Warning
        ));
      }

      const target = resolveIncludeSync(item.uri, include);
      if (!target) {
        continue;
      }

      try {
        await vscode.workspace.fs.stat(target);
      } catch {
        fileDiagnostics.push(new vscode.Diagnostic(
          includeRange,
          `Included file does not exist: ${include.pathPart}`,
          vscode.DiagnosticSeverity.Error
        ));
        continue;
      }

      if (!include.regionName) {
        continue;
      }

      const key = regionKey(target, include.regionName);
      usedRegions.add(key);
      if (!regionDefinitions.has(key)) {
        fileDiagnostics.push(new vscode.Diagnostic(
          includeRange,
          `Region '${include.regionName}' does not exist in ${include.pathPart}.`,
          vscode.DiagnosticSeverity.Error
        ));
      }
    }
    diagnosticsByFile.set(item.uri.toString(), fileDiagnostics);
  }

  if (getConfig().warnOnUnusedRegions) {
    for (const [key, definition] of regionDefinitions) {
      if (usedRegions.has(key) || /README\.md$/i.test(definition.uri.fsPath)) {
        continue;
      }
      const fileDiagnostics = diagnosticsByFile.get(definition.uri.toString()) ?? [];
      fileDiagnostics.push(new vscode.Diagnostic(
        regionMarkerRange(definition.region),
        `Region '${definition.region.name}' is not referenced by any @include in this workspace.`,
        vscode.DiagnosticSeverity.Hint
      ));
      diagnosticsByFile.set(definition.uri.toString(), fileDiagnostics);
    }
  }

  diagnostics.clear();
  for (const [uriString, fileDiagnostics] of diagnosticsByFile) {
    diagnostics.set(vscode.Uri.parse(uriString), fileDiagnostics);
  }
}

function scheduleDiagnostics(document: vscode.TextDocument): void {
  if (!isMarkdown(document)) {
    return;
  }
  if (refreshTimer) {
    clearTimeout(refreshTimer);
  }
  refreshTimer = setTimeout(() => {
    void refreshWorkspaceDiagnostics();
  }, 250);
}

function toSymbol(document: vscode.TextDocument, region: RegionNode): vscode.DocumentSymbol {
  const range = fullRegionRange(document, region);
  const selectionRange = regionSelectionRange(document, region);
  const symbol = new vscode.DocumentSymbol(region.name, "Markdown region", vscode.SymbolKind.Namespace, range, selectionRange);
  symbol.children = region.children.map((child) => toSymbol(document, child));
  return symbol;
}

function includeAtPosition(document: vscode.TextDocument, position: vscode.Position): IncludeReference | undefined {
  const parsed = parseMarkdownRegions(document.getText());
  return parsed.includes.find((include) => (
    include.line === position.line &&
    include.startCharacter <= position.character &&
    include.endCharacter >= position.character
  ));
}

async function resolveInclude(sourceUri: vscode.Uri, include: IncludeReference): Promise<vscode.Uri | undefined> {
  return resolveIncludeSync(sourceUri, include);
}

function resolveIncludeSync(sourceUri: vscode.Uri, include: IncludeReference): vscode.Uri | undefined {
  const pathPart = include.pathPart.trim();
  if (!pathPart || /^[a-z]+:\/\//i.test(pathPart)) {
    return undefined;
  }

  if (pathPart.startsWith("/")) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(sourceUri);
    return workspaceFolder ? vscode.Uri.file(path.join(workspaceFolder.uri.fsPath, pathPart.slice(1))) : undefined;
  }

  return vscode.Uri.file(path.resolve(path.dirname(sourceUri.fsPath), pathPart));
}

function formatWorkspaceRelativeInclude(uri: vscode.Uri, regionName: string): string {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) {
    return `${path.basename(uri.fsPath)}#${regionName}`;
  }

  return `${path.relative(workspaceFolder.uri.fsPath, uri.fsPath).split(path.sep).join("/")}#${regionName}`;
}

function toVsCodeDiagnostics(items: import("./parser").ParserDiagnostic[], text: string): vscode.Diagnostic[] {
  return items.map((item) => new vscode.Diagnostic(
    toRange(item.range, text),
    item.message,
    item.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
  ));
}

function includeLineRange(document: vscode.TextDocument, include: IncludeReference): vscode.Range {
  return new vscode.Range(include.line, include.startCharacter, include.line, include.endCharacter);
}

function includeLineRangeFromText(text: string, include: IncludeReference): vscode.Range {
  const line = text.split(/\r?\n/)[include.line] ?? "";
  return new vscode.Range(include.line, include.startCharacter, include.line, Math.min(include.endCharacter, line.length));
}

function fullRegionRange(document: vscode.TextDocument, region: RegionNode): vscode.Range {
  const endLine = region.endLine ?? region.startLine;
  return new vscode.Range(
    region.startLine,
    region.startCharacter,
    endLine,
    document.lineAt(endLine).text.length
  );
}

function regionSelectionRange(document: vscode.TextDocument, region: RegionNode): vscode.Range {
  const line = document.lineAt(region.startLine).text;
  return new vscode.Range(region.startLine, region.startCharacter, region.startLine, line.length);
}

function regionMarkerRange(region: RegionNode): vscode.Range {
  return new vscode.Range(region.startLine, region.startCharacter, region.startLine, region.startCharacter + region.name.length);
}

function toRange(range: import("./parser").TextRange, text: string): vscode.Range {
  const lines = text.split(/\r?\n/);
  const endLine = Math.min(range.endLine, lines.length - 1);
  const endCharacter = Math.min(range.endCharacter, lines[endLine]?.length ?? 0);
  return new vscode.Range(range.startLine, range.startCharacter, endLine, endCharacter);
}

function isMarkdown(document: vscode.TextDocument): boolean {
  return document.languageId === "markdown" || document.fileName.endsWith(".md") || document.fileName.endsWith(".mdx");
}

function regionKey(uri: vscode.Uri, regionName: string): string {
  return `${uri.fsPath}#${regionName}`;
}

function getConfig(): ExtensionConfig {
  const config = vscode.workspace.getConfiguration("markdownRegionNavigator");
  return {
    enableDiagnostics: config.get("enableDiagnostics", true),
    warnOnUnusedRegions: config.get("warnOnUnusedRegions", false),
    showIncludeCodeLens: config.get("showIncludeCodeLens", true),
    showRegionCodeLens: config.get("showRegionCodeLens", true)
  };
}

interface ExtensionConfig {
  enableDiagnostics: boolean;
  warnOnUnusedRegions: boolean;
  showIncludeCodeLens: boolean;
  showRegionCodeLens: boolean;
}

interface RegionDefinition {
  uri: vscode.Uri;
  region: RegionNode;
}
