import { readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dir = join(__dirname, "../src/sources");
const files = readdirSync(dir).filter(
	(f) => f.endsWith(".ts") && f !== "index.ts"
);

const lines = files.map(
	(f) =>
		`export { default as ${f.replace(/\.ts$/, "")} } from './${f.replace(/\.ts$/, "")}';`
);
writeFileSync(
	join(dir, "index.ts"),
	`// Auto-generated file\n${lines.join("\n")}\n`
);
