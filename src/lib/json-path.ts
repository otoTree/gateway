type PathSegment = string | number;
export type JsonPathSegment = PathSegment | "*";

export interface JsonPathMatch {
  path: string;
  value: unknown;
}

const blockedKeys = new Set(["__proto__", "prototype", "constructor"]);

export function getPath(source: unknown, path: string): unknown {
  const segments = pathSegments(path);
  let current = source;
  for (const segment of segments) {
    if (current == null) return undefined;
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
      continue;
    }
    if (typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/**
 * Expands wildcard segments without changing the source object. The returned
 * paths are concrete, so callers can safely use them with setPath while
 * retaining the original array order.
 */
export function expandPaths(source: unknown, path: string): JsonPathMatch[] {
  const segments = wildcardPathSegments(path);
  if (segments.length === 0) return [{ path: "$", value: source }];
  const matches: JsonPathMatch[] = [];
  const visit = (current: unknown, index: number, concrete: PathSegment[]) => {
    if (index >= segments.length) {
      matches.push({ path: formatConcretePath(concrete), value: current });
      return;
    }
    const segment = segments[index];
    if (segment === "*") {
      if (Array.isArray(current)) {
        current.forEach((value, itemIndex) => visit(value, index + 1, [...concrete, itemIndex]));
      } else if (current && typeof current === "object") {
        for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
          if (!blockedKeys.has(key)) visit(value, index + 1, [...concrete, key]);
        }
      }
      return;
    }
    const next = containerGet(current as Record<string, unknown> | unknown[], segment);
    if (next !== undefined) visit(next, index + 1, [...concrete, segment]);
  };
  visit(source, 0, []);
  return matches;
}

export function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const segments = pathSegments(path);
  if (segments.length === 0) {
    target.model = value;
    return;
  }

  let current: Record<string, unknown> | unknown[] = target;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    const nextSegment = segments[index + 1];
    const nextValue = containerGet(current, segment);
    if (!nextValue || typeof nextValue !== "object") {
      containerSet(current, segment, typeof nextSegment === "number" ? [] : {});
    }
    current = containerGet(current, segment) as Record<string, unknown> | unknown[];
  }

  containerSet(current, segments[segments.length - 1], value);
}

export function pathSegments(path: string): PathSegment[] {
  const normalized = path.trim().replace(/^\$\.?/, "");
  const segments: PathSegment[] = [];
  const pattern = /([^[.\]]+)|\[(?:"([^"]+)"|'([^']+)'|(\d+))\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(normalized))) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!raw) continue;
    if (/^\d+$/.test(raw) && match[4]) {
      segments.push(Number(raw));
      continue;
    }
    if (!blockedKeys.has(raw)) segments.push(raw);
  }
  return segments;
}

function wildcardPathSegments(path: string): JsonPathSegment[] {
  const normalized = path.trim().replace(/^\$\.?/, "");
  const segments: JsonPathSegment[] = [];
  const pattern = /([^.[\]]+)|\[(?:"([^"]+)"|'([^']+)'|(\d+)|\*)\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(normalized))) {
    if (match[0].endsWith("[*]")) {
      segments.push("*");
      continue;
    }
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!raw || blockedKeys.has(raw)) continue;
    if (match[4]) segments.push(Number(raw));
    else segments.push(raw);
  }
  return segments;
}

function formatConcretePath(segments: PathSegment[]): string {
  if (!segments.length) return "$";
  return `$.${segments
    .map((segment) => (typeof segment === "number" ? `[${segment}]` : segment))
    .join(".")
    .replace(/\.\[/g, "[")}`;
}

function containerGet(container: Record<string, unknown> | unknown[] | unknown, segment: PathSegment): unknown {
  if (!container || typeof container !== "object") return undefined;
  if (Array.isArray(container) && typeof segment === "number") return container[segment];
  if (!Array.isArray(container) && typeof segment === "string") return (container as Record<string, unknown>)[segment];
  return undefined;
}

function containerSet(container: Record<string, unknown> | unknown[], segment: PathSegment, value: unknown) {
  if (Array.isArray(container) && typeof segment === "number") {
    container[segment] = value;
    return;
  }
  if (!Array.isArray(container) && typeof segment === "string" && !blockedKeys.has(segment)) {
    container[segment] = value;
  }
}
