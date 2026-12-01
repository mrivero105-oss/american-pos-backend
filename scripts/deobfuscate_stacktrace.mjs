#!/usr/bin/env node
/**
 * Desofuscador de stacktraces Android R8/ProGuard para Isaac POS Mobile.
 * Uso:
 *   node scripts/deobfuscate_stacktrace.mjs --mapping dist_installers/mappings/mapping-enterpriseDirect-v240409.txt --trace crash.txt
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseProguardMapping(mappingText) {
  const classMap = new Map(); // obfClass -> { originalClass, methods: Map<obfName, Array<{start,end,origName,origStart}>> }
  let current = null;

  for (const rawLine of String(mappingText || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith('#')) continue;

    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      const m = line.match(/^([^\s]+)\s+->\s+([^\s:]+):$/);
      if (m) {
        current = { originalClass: m[1], methods: new Map() };
        classMap.set(m[2], current);
      } else {
        current = null;
      }
      continue;
    }

    if (!current) continue;
    const trimmed = line.trim();
    // Formato método con líneas: 12:25:void doWork(int):140:153 -> a
    const methodMatch = trimmed.match(/^(?:(\d+):(\d+):)?[^\s]+\s+([^\s(]+)\([^)]*\)(?::(\d+)(?::\d+)?)?\s+->\s+([^\s]+)$/);
    if (methodMatch) {
      const start = methodMatch[1] ? Number(methodMatch[1]) : null;
      const end = methodMatch[2] ? Number(methodMatch[2]) : null;
      const origName = methodMatch[3];
      const origStart = methodMatch[4] ? Number(methodMatch[4]) : start;
      const obfName = methodMatch[5];
      if (!current.methods.has(obfName)) current.methods.set(obfName, []);
      current.methods.get(obfName).push({ start, end, origName, origStart });
    }
  }
  return classMap;
}

export function deobfuscateStacktrace(stacktraceText, mappingText) {
  const classMap = parseProguardMapping(mappingText);
  return String(stacktraceText || '')
    .split(/\r?\n/)
    .map((line) => {
      // Frame Java típico: "    at a.b.c(SourceFile:18)"
      const frame = line.match(/^(\s*at\s+)([A-Za-z0-9_$.]+)\.([A-Za-z0-9_$<>]+)\(([^:)]*)(?::(\d+))?\)(.*)$/);
      if (!frame) return line;
      const [, prefix, obfClass, obfMethod, srcFile, lineStr, suffix] = frame;
      const cls = classMap.get(obfClass);
      if (!cls) return line;
      const obfLine = lineStr ? Number(lineStr) : null;
      const candidates = cls.methods.get(obfMethod) || [];
      let chosen = candidates[0] || null;
      if (obfLine !== null && candidates.length > 0) {
        const rangeMatch = candidates.find(
          (c) => c.start !== null && c.end !== null && obfLine >= c.start && obfLine <= c.end
        );
        if (rangeMatch) chosen = rangeMatch;
      }
      const origMethod = chosen ? chosen.origName : obfMethod;
      const resolvedLine = (chosen && obfLine !== null && chosen.start !== null && chosen.origStart !== null)
        ? chosen.origStart + (obfLine - chosen.start)
        : obfLine;
      const simpleOrigFile = `${cls.originalClass.split('.').pop().split('$')[0]}.java`;
      const loc = resolvedLine !== null ? `${simpleOrigFile}:${resolvedLine}` : simpleOrigFile || srcFile;
      return `${prefix}${cls.originalClass}.${origMethod}(${loc})${suffix}`;
    })
    .join('\n');
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : '';
  };
  const mappingPath = getArg('--mapping');
  const tracePath = getArg('--trace');
  if (!mappingPath || !fs.existsSync(mappingPath)) {
    console.error('Uso: node scripts/deobfuscate_stacktrace.mjs --mapping <mapping.txt> [--trace <stack.txt>]');
    process.exit(1);
  }
  const mappingText = fs.readFileSync(mappingPath, 'utf8');
  const traceText = tracePath && tracePath !== '-'
    ? fs.readFileSync(tracePath, 'utf8')
    : fs.readFileSync(0, 'utf8');
  process.stdout.write(deobfuscateStacktrace(traceText, mappingText) + '\n');
}
