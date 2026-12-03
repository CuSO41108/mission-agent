// Document Chunker · 多格式分块器（Markdown/Text、代码、CSV、JSON）
// 零 Electron 依赖，提供确定性 sha256 chunk_hash 与中英混合轻量 Token 估算

import crypto from "node:crypto";
import path from "node:path";

export interface ChunkDraft {
  chunkIndex: number;
  chunkHash: string;
  headingPath: string;
  lineStart: number;
  lineEnd: number;
  tokenCount: number;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface ChunkOptions {
  /** 单切片目标 Token 数，默认 480（落在 400–600 区间） */
  targetTokens?: number;
  /** 单切片硬上限 Token 数，默认 600 */
  maxTokens?: number;
  /** 重叠比例（0..0.4），默认 0.15（约 15%） */
  overlapRatio?: number;
}

export interface ChunkDocumentInput {
  text: string;
  fileName?: string;
  extension?: string;
  options?: ChunkOptions;
}

const DEFAULT_TARGET_TOKENS = 480;
const DEFAULT_MAX_TOKENS = 600;
const DEFAULT_OVERLAP_RATIO = 0.15;

export const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".sql",
  ".yaml",
  ".yml",
  ".sh",
  ".bash",
  ".zsh",
  ".css",
  ".scss",
  ".html",
  ".htm",
  ".xml",
  ".toml",
]);

export const CSV_EXTENSIONS = new Set([".csv", ".tsv"]);
export const JSON_EXTENSIONS = new Set([".json"]);

/**
 * 轻量 CJK + Latin 混合 Token 估算器（无需 tiktoken 原生/WASM 依赖）
 * - CJK 字符按 ~0.85 token/字 估算
 * - 英文/数字按 ~4 字符/token 估算，兼顾空白与标点
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let nonCjkChars = 0;
  let whitespaceCount = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
      (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
      (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility
      (code >= 0x3040 && code <= 0x30ff) || // Hiragana + Katakana
      (code >= 0xac00 && code <= 0xd7af) || // Hangul
      (code >= 0x3000 && code <= 0x303f) || // CJK punctuation
      (code >= 0xff00 && code <= 0xffef) // Fullwidth forms
    ) {
      cjkCount += 1;
    } else if (code === 32 || code === 9 || code === 10 || code === 13) {
      whitespaceCount += 1;
    } else {
      nonCjkChars += 1;
    }
  }

  if (cjkCount === 0 && nonCjkChars === 0) return 0;
  const estimated = Math.ceil(cjkCount * 0.85 + nonCjkChars / 3.8 + whitespaceCount * 0.08);
  return Math.max(1, estimated);
}

/** 确定性内容哈希（sha256 hex） */
export function computeContentHash(content: string | Uint8Array): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/** 确定性切片哈希（绑定 headingPath 与正文，确保复用判断精准） */
export function computeChunkHash(headingPath: string, text: string): string {
  return crypto
    .createHash("sha256")
    .update(`${headingPath}\u0000${text}`, "utf8")
    .digest("hex");
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function resolveOptions(options?: ChunkOptions) {
  const targetTokens = Math.max(64, Math.floor(options?.targetTokens ?? DEFAULT_TARGET_TOKENS));
  const maxTokens = Math.max(targetTokens, Math.floor(options?.maxTokens ?? DEFAULT_MAX_TOKENS));
  const overlapRatio = Math.max(0, Math.min(0.4, options?.overlapRatio ?? DEFAULT_OVERLAP_RATIO));
  const overlapTokens = Math.floor(targetTokens * overlapRatio);
  return { targetTokens, maxTokens, overlapRatio, overlapTokens };
}

interface NumberedLine {
  lineNumber: number; // 1-based
  text: string;
  tokens: number;
}

/**
 * 若单行本身就超出 maxTokens（例如压缩后的单行文本/长段落），按字符窗口安全切分，保留原行号。
 */
function splitOversizedLine(
  line: NumberedLine,
  maxTokens: number,
  overlapTokens: number,
): Array<{ text: string; lineStart: number; lineEnd: number }> {
  const result: Array<{ text: string; lineStart: number; lineEnd: number }> = [];
  const totalChars = line.text.length;
  const approxCharsPerToken = Math.max(1, totalChars / Math.max(1, line.tokens));
  const windowChars = Math.max(80, Math.floor(maxTokens * approxCharsPerToken));
  const stepChars = Math.max(
    40,
    windowChars - Math.floor(overlapTokens * approxCharsPerToken),
  );

  let start = 0;
  while (start < totalChars) {
    let end = Math.min(totalChars, start + windowChars);
    // 尽量在空白或中文句号/逗号处断开
    if (end < totalChars) {
      const searchStart = Math.max(start + Math.floor(windowChars * 0.6), start + 1);
      for (let i = end; i >= searchStart; i -= 1) {
        const ch = line.text[i];
        if (ch === " " || ch === "。" || ch === "，" || ch === "." || ch === "," || ch === ";" || ch === "；") {
          end = i + 1;
          break;
        }
      }
    }
    const slice = line.text.slice(start, end).trim();
    if (slice) {
      result.push({
        text: slice,
        lineStart: line.lineNumber,
        lineEnd: line.lineNumber,
      });
    }
    if (end >= totalChars) break;
    start = Math.max(start + 1, end - (windowChars - stepChars));
  }
  return result;
}

function packLinesWithOverlap(
  lines: NumberedLine[],
  headingPath: string,
  opts: ReturnType<typeof resolveOptions>,
  boundaryPredicate?: (lineText: string, indexInSlice: number) => boolean,
): Array<{ text: string; lineStart: number; lineEnd: number; headingPath: string }> {
  const out: Array<{ text: string; lineStart: number; lineEnd: number; headingPath: string }> = [];
  if (lines.length === 0) return out;

  let cursor = 0;
  while (cursor < lines.length) {
    // 跳过段首纯空行
    while (cursor < lines.length && lines[cursor].text.trim() === "") {
      cursor += 1;
    }
    if (cursor >= lines.length) break;

    // 极端长单行处理
    if (lines[cursor].tokens > opts.maxTokens) {
      const pieces = splitOversizedLine(lines[cursor], opts.maxTokens, opts.overlapTokens);
      for (const piece of pieces) {
        out.push({ ...piece, headingPath });
      }
      cursor += 1;
      continue;
    }

    let end = cursor;
    let accTokens = 0;
    let bestBoundaryEnd = -1;

    while (end < lines.length) {
      const lineTokens = lines[end].tokens;
      if (end > cursor && accTokens + lineTokens > opts.maxTokens) {
        break;
      }
      accTokens += lineTokens;
      end += 1;

      if (accTokens >= opts.targetTokens * 0.75) {
        const nextLine = lines[end];
        const isBlank = nextLine && nextLine.text.trim() === "";
        const isCustomBoundary =
          nextLine && boundaryPredicate ? boundaryPredicate(nextLine.text, end - cursor) : false;
        if (isBlank || isCustomBoundary) {
          bestBoundaryEnd = end;
          if (accTokens >= opts.targetTokens) {
            break;
          }
        }
      }
      if (accTokens >= opts.targetTokens && !boundaryPredicate) {
        // 如果下一行是空行就自然收尾
        if (end < lines.length && lines[end].text.trim() === "") {
          bestBoundaryEnd = end;
          break;
        }
      }
    }

    const chosenEnd = bestBoundaryEnd > cursor ? bestBoundaryEnd : end;
    // 去除尾部纯空行以保证 lineEnd 精确
    let trimmedEnd = chosenEnd;
    while (trimmedEnd > cursor + 1 && lines[trimmedEnd - 1].text.trim() === "") {
      trimmedEnd -= 1;
    }

    const sliceLines = lines.slice(cursor, trimmedEnd);
    const chunkText = sliceLines.map((l) => l.text).join("\n").trimEnd();
    if (chunkText.trim()) {
      out.push({
        text: chunkText,
        lineStart: sliceLines[0].lineNumber,
        lineEnd: sliceLines[sliceLines.length - 1].lineNumber,
        headingPath,
      });
    }

    if (chosenEnd >= lines.length) break;

    // 计算 ~15% overlap 回退起点
    if (opts.overlapTokens > 0) {
      let backTokens = 0;
      let nextCursor = chosenEnd;
      while (nextCursor > cursor + 1 && backTokens < opts.overlapTokens) {
        nextCursor -= 1;
        backTokens += lines[nextCursor].tokens;
      }
      cursor = nextCursor > cursor ? nextCursor : chosenEnd;
    } else {
      cursor = chosenEnd;
    }
  }

  return out;
}

function finalizeDrafts(
  rawChunks: Array<{
    text: string;
    lineStart: number;
    lineEnd: number;
    headingPath: string;
    metadata?: Record<string, unknown>;
  }>,
): ChunkDraft[] {
  return rawChunks
    .filter((chunk) => chunk.text.trim().length > 0)
    .map((chunk, index) => ({
      chunkIndex: index,
      chunkHash: computeChunkHash(chunk.headingPath, chunk.text),
      headingPath: chunk.headingPath,
      lineStart: chunk.lineStart,
      lineEnd: chunk.lineEnd,
      tokenCount: estimateTokens(chunk.text),
      text: chunk.text,
      ...(chunk.metadata ? { metadata: chunk.metadata } : {}),
    }));
}

// ============ 1. Markdown / Plain Text 标题感知分块器 ============

const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const CODE_FENCE_RE = /^(\s*)(`{3,}|~{3,})/;

export function chunkMarkdown(text: string, options?: ChunkOptions): ChunkDraft[] {
  const normalized = normalizeNewlines(text);
  if (!normalized.trim()) return [];

  const opts = resolveOptions(options);
  const rawLines = normalized.split("\n");

  interface Section {
    headingPath: string;
    lines: NumberedLine[];
  }

  const sections: Section[] = [];
  const headingStack: Array<{ level: number; title: string }> = [];
  let currentLines: NumberedLine[] = [];
  let currentHeadingPath = "";
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flushSection = () => {
    if (currentLines.some((l) => l.text.trim() !== "")) {
      sections.push({
        headingPath: currentHeadingPath,
        lines: currentLines,
      });
    }
    currentLines = [];
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineText = rawLines[i];
    const lineNumber = i + 1;

    const fenceMatch = lineText.match(CODE_FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[2];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
    }

    if (!inFence) {
      const headingMatch = lineText.match(MD_HEADING_RE);
      if (headingMatch) {
        flushSection();
        const level = headingMatch[1].length;
        const title = headingMatch[2].trim();
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, title });
        currentHeadingPath = headingStack.map((h) => h.title).join(" > ");
      }
    }

    currentLines.push({
      lineNumber,
      text: lineText,
      tokens: Math.max(1, estimateTokens(lineText)),
    });
  }
  flushSection();

  const rawChunks: Array<{
    text: string;
    lineStart: number;
    lineEnd: number;
    headingPath: string;
  }> = [];

  for (const section of sections) {
    const sectionTokens = section.lines.reduce((acc, l) => acc + l.tokens, 0);
    if (sectionTokens <= opts.maxTokens) {
      let startIdx = 0;
      while (startIdx < section.lines.length && section.lines[startIdx].text.trim() === "") {
        startIdx += 1;
      }
      let endIdx = section.lines.length;
      while (endIdx > startIdx && section.lines[endIdx - 1].text.trim() === "") {
        endIdx -= 1;
      }
      const trimmed = section.lines.slice(startIdx, endIdx);
      if (trimmed.length > 0) {
        rawChunks.push({
          text: trimmed.map((l) => l.text).join("\n"),
          lineStart: trimmed[0].lineNumber,
          lineEnd: trimmed[trimmed.length - 1].lineNumber,
          headingPath: section.headingPath,
        });
      }
    } else {
      rawChunks.push(...packLinesWithOverlap(section.lines, section.headingPath, opts));
    }
  }

  return finalizeDrafts(rawChunks);
}

// ============ 2. 代码文件分块器 ============

const CODE_DECLARATION_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\(|function\b)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/, // Python
  /^\s*class\s+([A-Za-z_][\w]*)\s*[:(]/, // Python / Ruby
  /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]*)\s*\(/, // Go
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_][\w]*)/, // Rust
  /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:class|interface|enum|record)\s+([A-Za-z_][\w]*)/, // Java
  /^\s*(?:CREATE|ALTER)\s+(?:TABLE|VIEW|VIRTUAL\s+TABLE|INDEX|TRIGGER|FUNCTION)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w]*)/i, // SQL
  /^([A-Za-z_][\w.-]*):\s*(?:#.*)?$/, // YAML top-level key
  /^\s*([A-Za-z_][\w]*)\s*\(\)\s*\{/, // Shell function
];

function extractCodeSymbol(lineText: string): string | null {
  for (const pattern of CODE_DECLARATION_PATTERNS) {
    const match = lineText.match(pattern);
    if (match) {
      return match[1] ?? lineText.trim().slice(0, 64);
    }
  }
  return null;
}

export function chunkCode(
  text: string,
  fileName?: string,
  options?: ChunkOptions,
): ChunkDraft[] {
  const normalized = normalizeNewlines(text);
  if (!normalized.trim()) return [];

  const opts = resolveOptions(options);
  const rawLines = normalized.split("\n");
  const numbered: NumberedLine[] = rawLines.map((lineText, idx) => ({
    lineNumber: idx + 1,
    text: lineText,
    tokens: Math.max(1, estimateTokens(lineText)),
  }));

  const baseHeading = fileName ? path.basename(fileName) : "";
  const rawPacked = packLinesWithOverlap(
    numbered,
    baseHeading,
    opts,
    (lineText) => extractCodeSymbol(lineText) !== null,
  );

  // 为每个切片补充命中的首个声明符号到 headingPath，提升代码符号检索可读性与命中率
  const enriched = rawPacked.map((chunk) => {
    const symbols: string[] = [];
    for (const line of chunk.text.split("\n")) {
      const sym = extractCodeSymbol(line);
      if (sym && !symbols.includes(sym)) {
        symbols.push(sym);
        if (symbols.length >= 3) break;
      }
    }
    const headingPath =
      symbols.length > 0
        ? baseHeading
          ? `${baseHeading} > ${symbols.join(", ")}`
          : symbols.join(", ")
        : baseHeading;
    return {
      ...chunk,
      headingPath,
    };
  });

  return finalizeDrafts(enriched);
}

// ============ 3. CSV / TSV 表头保留分块器 ============

export function chunkCsv(
  text: string,
  fileName?: string,
  options?: ChunkOptions,
): ChunkDraft[] {
  const normalized = normalizeNewlines(text);
  const rawLines = normalized.split("\n");
  // 找到第一个非空行作为表头
  let headerIdx = 0;
  while (headerIdx < rawLines.length && rawLines[headerIdx].trim() === "") {
    headerIdx += 1;
  }
  if (headerIdx >= rawLines.length) return [];

  const headerLine = rawLines[headerIdx];
  const headerTokens = Math.max(1, estimateTokens(headerLine));
  const opts = resolveOptions(options);
  const baseHeading = fileName ? path.basename(fileName) : "table";

  const dataLines: NumberedLine[] = [];
  for (let i = headerIdx + 1; i < rawLines.length; i += 1) {
    if (rawLines[i].trim() === "") continue;
    dataLines.push({
      lineNumber: i + 1,
      text: rawLines[i],
      tokens: Math.max(1, estimateTokens(rawLines[i])),
    });
  }

  // 仅有表头的情况
  if (dataLines.length === 0) {
    return finalizeDrafts([
      {
        text: headerLine,
        lineStart: headerIdx + 1,
        lineEnd: headerIdx + 1,
        headingPath: `${baseHeading} > header`,
      },
    ]);
  }

  const rowBudget = Math.max(40, opts.maxTokens - headerTokens - 4);
  const chunks: Array<{
    text: string;
    lineStart: number;
    lineEnd: number;
    headingPath: string;
    metadata?: Record<string, unknown>;
  }> = [];

  let cursor = 0;
  while (cursor < dataLines.length) {
    let end = cursor;
    let accTokens = 0;
    while (end < dataLines.length) {
      const t = dataLines[end].tokens;
      if (end > cursor && accTokens + t > rowBudget) break;
      accTokens += t;
      end += 1;
    }

    const slice = dataLines.slice(cursor, end);
    const firstRowLine = slice[0].lineNumber;
    const lastRowLine = slice[slice.length - 1].lineNumber;
    const body = [headerLine, ...slice.map((l) => l.text)].join("\n");

    chunks.push({
      text: body,
      lineStart: firstRowLine,
      lineEnd: lastRowLine,
      headingPath: `${baseHeading} > rows L${firstRowLine}-L${lastRowLine}`,
      metadata: {
        headerLine: headerIdx + 1,
        rowCount: slice.length,
      },
    });

    cursor = end;
  }

  return finalizeDrafts(chunks);
}

// ============ 4. JSON 结构化分块器 ============

export function chunkJson(
  text: string,
  fileName?: string,
  options?: ChunkOptions,
): ChunkDraft[] {
  const normalized = normalizeNewlines(text);
  if (!normalized.trim()) return [];

  const opts = resolveOptions(options);
  const baseHeading = fileName ? path.basename(fileName) : "json";

  // 如果整份 JSON 本身不超过 maxTokens，保留原始精确行号直接成单块
  if (estimateTokens(normalized) <= opts.maxTokens) {
    const lineCount = normalized.split("\n").length;
    return finalizeDrafts([
      {
        text: normalized.trimEnd(),
        lineStart: 1,
        lineEnd: lineCount,
        headingPath: baseHeading,
      },
    ]);
  }

  // 解析合法 JSON：数组按元素批量保留 schema 提示，对象按顶层 key 切片
  try {
    const parsed: unknown = JSON.parse(normalized);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const sampleKeys =
        parsed[0] && typeof parsed[0] === "object" && !Array.isArray(parsed[0])
          ? Object.keys(parsed[0] as Record<string, unknown>)
          : [];
      const schemaHeader =
        sampleKeys.length > 0 ? `// JSON Array (${parsed.length} items) keys: ${sampleKeys.join(", ")}` : `// JSON Array (${parsed.length} items)`;
      const headerTokens = estimateTokens(schemaHeader);
      const itemBudget = Math.max(60, opts.maxTokens - headerTokens - 8);

      const rawChunks: Array<{
        text: string;
        lineStart: number;
        lineEnd: number;
        headingPath: string;
      }> = [];

      let startIdx = 0;
      while (startIdx < parsed.length) {
        const batch: unknown[] = [];
        let accTokens = 0;
        let idx = startIdx;
        while (idx < parsed.length) {
          const serialized = JSON.stringify(parsed[idx], null, 2);
          const itemTokens = estimateTokens(serialized);
          if (batch.length > 0 && accTokens + itemTokens > itemBudget) {
            break;
          }
          batch.push(parsed[idx]);
          accTokens += itemTokens;
          idx += 1;
          if (accTokens >= opts.targetTokens - headerTokens) break;
        }
        const endIdx = idx - 1;
        const body = `${schemaHeader}\n${JSON.stringify(batch, null, 2)}`;
        rawChunks.push({
          text: body,
          lineStart: 1,
          lineEnd: normalized.split("\n").length,
          headingPath: `${baseHeading} > [${startIdx}..${endIdx}]`,
        });
        startIdx = idx;
      }
      return finalizeDrafts(rawChunks);
    }

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed as Record<string, unknown>);
      const topKeys = entries.map(([k]) => k);
      const schemaHeader = `// JSON Object top-level keys: ${topKeys.join(", ")}`;
      const headerTokens = estimateTokens(schemaHeader);
      const entryBudget = Math.max(60, opts.maxTokens - headerTokens - 8);

      const rawChunks: Array<{
        text: string;
        lineStart: number;
        lineEnd: number;
        headingPath: string;
      }> = [];

      let cursor = 0;
      while (cursor < entries.length) {
        const group: Record<string, unknown> = {};
        const groupKeys: string[] = [];
        let accTokens = 0;
        let idx = cursor;
        while (idx < entries.length) {
          const [key, val] = entries[idx];
          const snippet = JSON.stringify({ [key]: val }, null, 2);
          const t = estimateTokens(snippet);
          if (groupKeys.length > 0 && accTokens + t > entryBudget) {
            break;
          }
          group[key] = val;
          groupKeys.push(key);
          accTokens += t;
          idx += 1;
          if (accTokens >= opts.targetTokens - headerTokens) break;
        }
        const chunkText = `${schemaHeader}\n${JSON.stringify(group, null, 2)}`;
        const keyLabel = groupKeys.slice(0, 3).join(", ");
        // 如果单个 key 仍然过大，用代码行分块器再切分
        if (estimateTokens(chunkText) > opts.maxTokens * 1.2) {
          const subChunks = chunkCode(chunkText, `${baseHeading} > ${keyLabel}`, options);
          for (const sub of subChunks) {
            rawChunks.push({
              text: sub.text,
              lineStart: sub.lineStart,
              lineEnd: sub.lineEnd,
              headingPath: `${baseHeading} > ${keyLabel}`,
            });
          }
        } else {
          rawChunks.push({
            text: chunkText,
            lineStart: 1,
            lineEnd: normalized.split("\n").length,
            headingPath: `${baseHeading} > ${keyLabel}`,
          });
        }
        cursor = idx;
      }
      return finalizeDrafts(rawChunks);
    }
  } catch {
    // 非法 JSON 优雅回退到代码行分块器
  }

  return chunkCode(normalized, fileName, options);
}

// ============ 统一入口 ============

export function chunkDocument(input: ChunkDocumentInput): ChunkDraft[] {
  const ext = (
    input.extension ??
    (input.fileName ? path.extname(input.fileName) : "")
  ).toLowerCase();

  if (CSV_EXTENSIONS.has(ext)) {
    return chunkCsv(input.text, input.fileName, input.options);
  }
  if (JSON_EXTENSIONS.has(ext)) {
    return chunkJson(input.text, input.fileName, input.options);
  }
  if (CODE_EXTENSIONS.has(ext)) {
    return chunkCode(input.text, input.fileName, input.options);
  }
  return chunkMarkdown(input.text, input.options);
}
