export interface TextRange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

export interface RegionNode {
  name: string;
  startLine: number;
  startCharacter: number;
  endLine?: number;
  endCharacter?: number;
  children: RegionNode[];
  parent?: RegionNode;
}

export interface IncludeReference {
  raw: string;
  pathPart: string;
  regionName?: string;
  lineRange?: string;
  line: number;
  startCharacter: number;
  endCharacter: number;
}

export interface ParserDiagnostic {
  message: string;
  range: TextRange;
  severity: "error" | "warning";
}

export interface ParseResult {
  regions: RegionNode[];
  allRegions: RegionNode[];
  includes: IncludeReference[];
  diagnostics: ParserDiagnostic[];
}

const regionStartPattern = /<!--\s*#region(?:\s+([A-Za-z0-9_.:-]+))?\s*-->/;
const regionEndPattern = /<!--\s*#endregion(?:\s+([A-Za-z0-9_.:-]+))?\s*-->/;
const includePattern = /<!--\s*@include:\s*([^>]*?)\s*-->/g;
const lineRangePattern = /\{([^}]+)\}\s*$/;

export function parseMarkdownRegions(text: string): ParseResult {
  const lines = text.split(/\r?\n/);
  const roots: RegionNode[] = [];
  const allRegions: RegionNode[] = [];
  const includes: IncludeReference[] = [];
  const diagnostics: ParserDiagnostic[] = [];
  const stack: RegionNode[] = [];
  const names = new Map<string, RegionNode[]>();

  for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
    const line = lines[lineNumber];
    collectIncludes(line, lineNumber, includes);

    const start = regionStartPattern.exec(line);
    if (start) {
      const name = start[1];
      const startCharacter = start.index;

      if (!name) {
        diagnostics.push({
          message: "Region marker is missing a name.",
          range: lineRange(lineNumber, startCharacter, start[0].length),
          severity: "warning"
        });
        continue;
      }

      const node: RegionNode = {
        name,
        startLine: lineNumber,
        startCharacter,
        children: []
      };

      const parent = stack[stack.length - 1];
      if (parent) {
        node.parent = parent;
        parent.children.push(node);
      } else {
        roots.push(node);
      }

      stack.push(node);
      allRegions.push(node);

      const sameName = names.get(name) ?? [];
      sameName.push(node);
      names.set(name, sameName);

      if (sameName.length === 2) {
        diagnostics.push({
          message: `Duplicate region name '${name}' in this file. @include resolution will use the first match.`,
          range: markerRange(sameName[0], lines),
          severity: "warning"
        });
      }
      if (sameName.length > 1) {
        diagnostics.push({
          message: `Duplicate region name '${name}' in this file.`,
          range: markerRange(node, lines),
          severity: "warning"
        });
      }

      continue;
    }

    const end = regionEndPattern.exec(line);
    if (end) {
      const expected = stack[stack.length - 1];
      if (!expected) {
        diagnostics.push({
          message: "Unexpected #endregion without a matching #region.",
          range: lineRange(lineNumber, end.index, end[0].length),
          severity: "warning"
        });
        continue;
      }

      const endName = end[1];
      if (endName && endName !== expected.name) {
        diagnostics.push({
          message: `Mismatched #endregion '${endName}'. Expected '${expected.name}'.`,
          range: lineRange(lineNumber, end.index, end[0].length),
          severity: "warning"
        });
      }

      expected.endLine = lineNumber;
      expected.endCharacter = end.index + end[0].length;
      stack.pop();
    }
  }

  for (const unclosed of stack.reverse()) {
    diagnostics.push({
      message: `Region '${unclosed.name}' is not closed.`,
      range: markerRange(unclosed, lines),
      severity: "warning"
    });
  }

  return { regions: roots, allRegions, includes, diagnostics };
}

export function findRegionByName(result: ParseResult, name: string): RegionNode | undefined {
  return result.allRegions.find((region) => region.name === name);
}

export function regionContent(text: string, region: RegionNode): string {
  const lines = text.split(/\r?\n/);
  const start = region.startLine + 1;
  const end = region.endLine ?? lines.length;
  return lines.slice(start, end).join("\n");
}

function collectIncludes(line: string, lineNumber: number, includes: IncludeReference[]): void {
  includePattern.lastIndex = 0;
  for (;;) {
    const match = includePattern.exec(line);
    if (!match) {
      break;
    }

    const raw = match[1].trim();
    const hashIndex = raw.indexOf("#");
    const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const afterHash = hashIndex >= 0 ? raw.slice(hashIndex + 1) : undefined;
    const lineRange = lineRangePattern.exec(raw)?.[1];
    const pathPart = beforeHash.replace(lineRangePattern, "").trim();
    const regionName = afterHash?.replace(lineRangePattern, "").trim();

    includes.push({
      raw,
      pathPart,
      regionName: regionName || undefined,
      lineRange,
      line: lineNumber,
      startCharacter: match.index,
      endCharacter: match.index + match[0].length
    });
  }
}

function markerRange(region: RegionNode, lines: string[]): TextRange {
  return {
    startLine: region.startLine,
    startCharacter: region.startCharacter,
    endLine: region.startLine,
    endCharacter: lines[region.startLine]?.length ?? region.startCharacter
  };
}

function lineRange(line: number, startCharacter: number, length: number): TextRange {
  return {
    startLine: line,
    startCharacter,
    endLine: line,
    endCharacter: startCharacter + length
  };
}
