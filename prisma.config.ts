import path from "node:path";
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
	schema: path.join("src", "prisma", "schema"),
	migrations: {
		path: path.join("src", "prisma", "migrations")
	},
	views: {
		path: path.join("src", "prisma", "views")
	},
	typedSql: {
		path: path.join("src", "prisma", "queries")
	},
	datasource: {
		url: env("DATABASE_URL")
	}
});
