export function parseArgs(argv = process.argv.slice(2)): Map<string, string | true> {
  const result = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument?.startsWith("--")) continue;
    const equals = argument.indexOf("=");
    if (equals >= 0) {
      result.set(argument.slice(2, equals), argument.slice(equals + 1));
      continue;
    }
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      result.set(argument.slice(2), next);
      index += 1;
    } else {
      result.set(argument.slice(2), true);
    }
  }
  return result;
}

export function stringArg(args: Map<string, string | true>, name: string): string | undefined {
  const value = args.get(name);
  return typeof value === "string" ? value : undefined;
}

export function numberArg(
  args: Map<string, string | true>,
  name: string,
  fallback: number,
): number {
  const value = stringArg(args, name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} 必须是数字`);
  return parsed;
}
