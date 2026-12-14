import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout } from "node:timers";
/* cspell: disable-next-line */
import { msToShort, shuffle } from "@oirnoir/util";
import { PrismaPg } from "@prisma/adapter-pg";
import { config as envConfig } from "dotenv";
import {
	type ConfigFile,
	type Subscriptions,
	TMP_DIR,
	type VideoTypeSelector
} from "./constants.ts";
import { PrismaClient } from "./prisma/generated/prisma/client.ts";
import { Source } from "./Source.ts";
import { Channels } from "./structures/Channels.ts";
import { ContentServer } from "./structures/ContentServer.ts";
import { execAsync, splitDiscordMessage } from "./util.ts";

const __dirname = path.dirname(new URL(import.meta.url).pathname);

envConfig({ quiet: true, path: path.join(__dirname, ".env") });

const prismaAdapter = new PrismaPg({
	connectionString: process.env.DATABASE_URL
});

const prisma = new PrismaClient({
	adapter: prismaAdapter
});

const configFile: ConfigFile = JSON.parse(
	fs.readFileSync(path.join(__dirname, "config", "config.json"), "utf8")
);

const channels = new Channels(configFile);
let contentServer: ContentServer | undefined;
let currentlyFetching = false;

let subscriptions: Subscriptions;

async function updateFeeds(): Promise<void> {
	const alreadyFetching = currentlyFetching;
	try {
		if (currentlyFetching) {
			console.log("YouTube Helper: Not fetching because it is already fetching");
			await channels.infoWebhook.send(
				"YouTube Helper: Not fetching because it is already fetching"
			);
			return;
		}
		currentlyFetching = true;
		subscriptions = JSON.parse(
			fs.readFileSync(
				path.join(__dirname, "config", "subscriptions.json"),
				"utf-8"
			)
		) as Subscriptions;
		const subscriptionsArr: { channel: string; types: VideoTypeSelector }[] =
			Object.entries(subscriptions.subscriptions).map(([k, v]) => {
				return {
					channel: k,
					types: {
						videos: v.videos ?? subscriptions.defaultOptions.videos,
						streams: v.streams ?? subscriptions.defaultOptions.streams,
						shorts: v.shorts ?? subscriptions.defaultOptions.shorts
					}
				};
			});
		console.log("Updating yt-dlp");
		const updateOut = await execAsync("yt-dlp -U");
		console.log(updateOut.stdout.toString().trim());
		if (updateOut.stderr.length > 0) {
			console.error(updateOut.stderr);
			console.error(updateOut.error);
			throw new Error("yt-dlp update error; check console for details");
		}
		await shuffle(subscriptionsArr);
		const cookiesPath = path.join(__dirname, "config", "cookies.txt");
		console.log("Loading sources");
		const sources: Source[] = [];
		for (const file of fs
			.readdirSync(path.join(__dirname, "sources"))
			.filter((f) => f.endsWith(".ts"))) {
			const imported = await import(path.join(__dirname, "sources", file));
			const source = new imported.default();
			if (!(source instanceof Source))
				throw new Error("Incorrect class constructed");
			sources.push(source);
		}
		console.log("Starting the timer");
		const start = Date.now();
		for (let i = 0; i < subscriptionsArr.length; i++) {
			const channel = subscriptionsArr[i];
			const channelURI = channel.channel;
			if (channelURI == undefined) throw new Error("Array doesn't work");
			console.log(
				`(${i + 1}/${subscriptionsArr.length}) Fetching channel ${channelURI}...`
			);
			if (fs.existsSync(TMP_DIR)) {
				fs.rmSync(TMP_DIR, { recursive: true });
			}
			fs.mkdirSync(TMP_DIR);
			const source = sources.find((s) => s.identifyURL(channelURI));
			if (source == undefined)
				throw new Error(`No source found for ${channelURI}`);
			const logPrefix = `(${i + 1}/${subscriptionsArr.length}) `;
			await source.scrapeChannel(
				prisma,
				channels,
				channelURI,
				logPrefix,
				cookiesPath,
				channel.types
			);
		}
		console.log(
			`Done! Fetching all channels took ${msToShort(
				Date.now() - start
			)}. See you soon!`
		);
		for (const source of sources) {
			await source.postRunTasks(
				prisma,
				subscriptionsArr,
				configFile.purgeUnsubscribed
			);
		}
		contentServer?.invalidateSearchIndex();
	} finally {
		if (fs.existsSync(TMP_DIR)) {
			fs.rmSync(TMP_DIR, { recursive: true });
		}
		if (!alreadyFetching) {
			currentlyFetching = false;
		}
	}
}

function feedInterval() {
	setTimeout(
		() => {
			feedInterval();
		},
		Math.trunc(Math.random() * 300000 + 900000)
	).unref(); // Minimum of 15 minutes, maximum of 20 minutes
	updateFeeds(); // No await because we give zero shits about its result or waiting for it to finish
}

function main() {
	contentServer = new ContentServer(prisma, configFile, logUncaughtException);
	feedInterval();
}

void main();

async function logUncaughtException(err: unknown): Promise<number> {
	const ts = Date.now();
	console.error("UNCAUGHT (YouTube Helper)");
	console.error(err);
	const stack = (err as Error).stack;
	if (process.env.NODE_ENV == "production") {
		let ping = `<@${configFile.errorPingUser}>`;
		if (stack?.includes("Unknown interaction")) {
			ping = "";
		}
		const text = `${ping} UNCAUGHT (YouTube Helper)\`\`\`Stack:\n${String(
			stack
		)}\n\nInspected:\n${Deno.inspect(err)}\n\`\`\``;
		const msgs = splitDiscordMessage(text, { prepend: "```\n", append: "\n```" });
		for (const msg of msgs) {
			await channels.errWebhook.send(msg);
		}
	}
	return ts;
}

process.on("uncaughtException", (err) => {
	logUncaughtException(err);
});

process.on("unhandledRejection", (err) => {
	logUncaughtException(err);
});

process.on("message", async (message) => {
	if (message == "shutdown") {
		console.log("Shutdown: signal");
		await prisma.$disconnect();
		return process.exit(0);
	}
});
