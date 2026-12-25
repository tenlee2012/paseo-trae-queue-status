import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// Match Paseo 0.14's client compiler, including its eager Hermes interop.
export async function bundleClient(entry: URL): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(entry)],
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    loader: { ".svg": "text" },
    platform: "neutral",
    target: "es2020",
    mainFields: ["module", "main"],
    supported: { "async-await": false },
    external: [
      "@getpaseo/plugin",
      "@getpaseo/plugin/client",
      "@getpaseo/plugin/client/ui",
      "@tanstack/react-query",
      "react",
      "react/jsx-runtime",
      "react-native",
      "zod",
    ],
    write: false,
  });
  return result.outputFiles[0].text.replaceAll("get: () => from[key]", "value: from[key]");
}

export function evaluateClient<T>(source: string, modules: Record<string, unknown>): T {
  const module = { exports: {} };
  const factory = new Function("require", "module", "exports", source);
  factory(
    (name: string) => {
      if (!Object.prototype.hasOwnProperty.call(modules, name))
        throw new Error(`Unavailable client module: ${name}`);
      return modules[name];
    },
    module,
    module.exports,
  );
  return module.exports as T;
}
